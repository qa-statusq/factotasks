"use client";

import Link from "next/link";
import { Skeleton } from "@/components/ui/skeleton";
import { likelyTask } from "@/lib/action-match";
import { DUP_MAX_ITEMS, type SameTask } from "@/lib/task-dup";
import { SameTaskCard, checkSame, takeTask } from "@/components/same-task";
import { Collapse } from "@/components/ui/collapse";
import { cn } from "@/lib/cn";
import { useEffect, useMemo, useState } from "react";
import { Button, buttonClass } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Avatar } from "@/components/ui/avatar";
import { Spinner } from "@/components/ui/misc";
import { StatusBadge } from "@/components/ui/task-chips";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { useSession } from "@/components/providers/session-provider";
import { useTaskComposer } from "@/components/task-composer";
import { VoiceTasksButton } from "@/components/meeting-voice-button";
import { useCachedFetch, mutate } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { taskRef } from "@/lib/domain";
import { isNoApps } from "@/lib/meeting-agenda";
import { When } from "@/components/ui/live-time";
import { IconCheck, IconPlus, IconChevronDown, IconChevronUp, IconMic, IconRefresh, IconX } from "@/components/ui/icons";
import type { GivenPack } from "@/app/api/meetings/[id]/given/route";
import type { MomTemplate, MomView } from "@/lib/mom";
import type { TaskCard } from "@/lib/types";
import { MomCard, MomFormatPicker } from "@/components/meeting-mom";
import { SectionBoundary } from "@/components/section-boundary";
import { splitNames } from "@/lib/person-match";

// The MOM mail (render + editor) lives in ./meeting-mom; re-exported for existing imports.
export { renderMom } from "@/components/meeting-mom";

type MeetingLite = {
  id: string;
  title: string;
  status: "open" | "finalized";
  app_ids?: string[] | null;
  series_id?: string | null;
};

/* ------------------------------------------------------------------ */
/* Action item ↔ task: a cheap word-overlap guess, no AI call.         */
/* ------------------------------------------------------------------ */


/**
 * An open meeting has its agenda to work on: this part starts once it is closed, or as soon as there is
 * something to work with — a task linked early, or action items / decisions heard in a recording.
 */
export function showsFollowUp(finalized: boolean, given: Pick<GivenPack, "tasks" | "action_items" | "decisions"> | null | undefined) {
  return finalized || !!(given && (given.tasks.length || given.action_items?.length || given.decisions?.length));
}

/**
 * (041) After a meeting: the tasks people add to it (the check), then its MOM mail.
 *
 *   1. Members add the tasks they were given ("Add a task" here, or by attaching a task to this meeting's series).
 *   2. An admin sees every one, who hasn't added any yet and the action items the recording heard,
 *      and marks the list checked (undo any time to add what was missed).
 *   3. Then makes the MOM from those tasks, edits it in place, and finalizes it — everyone on the
 *      meeting sees the final MOM; unfinalize to change it again.
 */
export function MeetingFollowUp({
  meeting,
  seriesName,
}: {
  meeting: MeetingLite;
  seriesName: string | null;
}) {
  const givenKey = `/api/meetings/${meeting.id}/given`;
  const momKey = `/api/meetings/${meeting.id}/mom`;
  const { isAdmin } = useSession();
  const finalized = meeting.status === "finalized";
  const { data: given, refresh: refreshGiven } =
    useCachedFetch<GivenPack>(givenKey);
  const { data: momData, refresh: refreshMom } = useCachedFetch<{
    mom: MomView & { can_edit?: boolean };
  }>(momKey, { enabled: showsFollowUp(finalized, given) });
  const mom = momData?.mom ?? null;
  // A one-time meeting picks its MOM format here (remembered once the MOM is made); a series has its own.
  const [picked, setPicked] = useState<MomTemplate | null>(null);
  const template = meeting.series_id ? mom?.template : (picked ?? mom?.template);

  // A closed meeting always has this part: its space is held while it loads, so the page never jumps.
  if (!given) return finalized ? <FollowUpSkeleton mom /> : null;
  if (!showsFollowUp(finalized, given)) return null;
  const momWaiting = !momData && (finalized || !!given.checked);
  return (
    <>
      <SectionBoundary name="meeting-given">
        <GivenTasksCard
          meeting={meeting}
          seriesName={seriesName}
          pack={given}
          refresh={refreshGiven}
          momFinal={mom?.status === "final"}
          momDraft={!!mom?.draft}
          onMom={refreshMom}
          template={template}
          onTemplate={meeting.series_id ? undefined : setPicked}
        />
      </SectionBoundary>
      {momWaiting && <FollowUpSkeleton />}
      {/* Admins and MOM editors once the list is checked (or a draft exists); everyone else once it's final. */}
      {mom &&
        (isAdmin || mom.can_edit
          ? !!given.checked || !!mom.draft
          : !!mom.draft && (mom.status === "final" || !!mom.can_edit)) && (
          <SectionBoundary name="meeting-mom">
            <div id="meeting-mom" className="scroll-mt-20">
            <MomCard
              meetingId={meeting.id}
              view={mom}
              checked={!!given.checked}
              onChange={refreshMom}
              actionsLeft={given.action_items.filter((it) => !it.task_number && !likelyTask(it, given.tasks)).length}
              decisionsCount={given.decisions?.length ?? 0}
              seriesMeeting={!!meeting.series_id}
              template={template}
              onTemplate={meeting.series_id ? undefined : setPicked}
            />
            </div>
          </SectionBoundary>
        )}
    </>
  );
}

/** Placeholder while the tasks check (and the MOM) load: about their size, so nothing below moves. */
function FollowUpSkeleton({ mom = false }: { mom?: boolean }) {
  const block = (lines: number) => (
    <section className="rounded-xl border border-line bg-surface p-4" aria-hidden>
      <Skeleton className="h-4 w-48" />
      <div className="mt-3 flex flex-col gap-2">
        {Array.from({ length: lines }, (_, i) => (
          <Skeleton key={i} className={i % 3 === 2 ? "h-3 w-2/3" : "h-3 w-full"} />
        ))}
      </div>
    </section>
  );
  return mom ? (
    <>
      {block(2)}
      {block(9)}
    </>
  ) : (
    block(9)
  );
}

function GivenTasksCard({
  meeting,
  seriesName,
  pack: data,
  refresh,
  momFinal,
  momDraft = false,
  onMom,
  template,
  onTemplate,
}: {
  meeting: MeetingLite;
  seriesName: string | null;
  pack: GivenPack;
  refresh: () => void;
  momFinal: boolean;
  momDraft?: boolean;
  onMom?: () => void;
  /** The MOM's format (undefined while the MOM loads), and how to pick it (one-time meetings only). */
  template?: MomTemplate;
  onTemplate?: (v: MomTemplate) => void;
}) {
  const key = `/api/meetings/${meeting.id}/given`;
  // Admins and the meeting's MOM editors run the check (every task, who is missing, mark done / open again).
  const isAdmin = useSession().isAdmin || !!data.can_check;
  const composer = useTaskComposer();
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const { confirm } = useDialog();
  const [momBusy, setMomBusy] = useState(false);
  // "Make MOM from action items" with decisions heard too: first ask which of the two.
  const [momPick, setMomPick] = useState(false);

  // Before the list is checked: a MOM written from the recording alone — its action items, with or without its decisions.
  async function momFromActions(withDecisions: boolean) {
    if (momBusy) return;
    setMomPick(false);
    const askReplace = () =>
      confirm({
        title: "Replace the MOM draft?",
        message: `The draft is written again from the ${withDecisions ? (data.action_items.length ? "action items and decisions" : "decisions") : "action items"} only; edits you made to its lines are replaced.`,
        confirmLabel: "Write it again",
      });
    if (momDraft && !(await askReplace())) return;
    type Res = { mom?: { draft?: { warning?: string | null } | null }; error?: string; code?: string };
    // The MOM's own options (complete-by date, switches) are kept; a draft made meanwhile in another tab is asked about first.
    const send = (replace: boolean) => postJson<Res>(`/api/meetings/${meeting.id}/mom`, { action: "make", actions: "only", decisions: withDecisions, ...(onTemplate && template ? { template } : {}), keep_settings: true, if_no_draft: !replace }, "POST", 125_000);
    setMomBusy(true);
    let r = await send(momDraft);
    if (r.status === 409 && r.data?.code === "draft_exists") {
      setMomBusy(false);
      onMom?.();
      if (!(await askReplace())) return;
      setMomBusy(true);
      r = await send(true);
    }
    setMomBusy(false);
    if (!r.ok || !r.data?.mom) return toast(r.data?.error || "Couldn't make the MOM", "error");
    onMom?.();
    toast(r.data.mom.draft?.warning || "MOM ready below — check it, then finalize", r.data.mom.draft?.warning ? "error" : "success");
    setTimeout(() => document.getElementById("meeting-mom")?.scrollIntoView({ behavior: "smooth", block: "start" }), 400);
  }

  // An action item's owner (a name from the meeting's people) becomes the assignee; none named = nobody yet
  // (never the admin who happens to click). Its spoken deadline goes into the description.
  // "Sanket Santoki, Kashish Shah" (an action item given to several people) → every one of them.
  const ownerIds = (owner?: string | null) => {
    const out: string[] = [];
    for (const name of splitNames(owner ?? "")) {
      const n = name.toLowerCase();
      const p = data.people.find((x) => x.name.trim().toLowerCase() === n || [x.first_name, x.last_name].filter(Boolean).join(" ").toLowerCase() === n);
      if (p && !out.includes(p.id)) out.push(p.id);
    }
    return out;
  };
  const addTask = (prefill?: {
    title?: string;
    description?: string | null;
    owner?: string | null;
    due?: string | null;
    fromItem?: boolean;
    ref?: string;
  }) =>
    composer.open({
      // On the meeting's series too: it shows in the next meetings until it's done (carried forward).
      series_id: meeting.series_id ?? null,
      series_name: seriesName,
      origin_meeting_id: meeting.id,
      origin_meeting_title: meeting.title,
      app_id:
        meeting.app_ids?.length === 1 && !isNoApps(meeting.app_ids)
          ? meeting.app_ids[0]
          : null,
      title: prefill?.title,
      ...(prefill?.ref ? { action_ref: prefill.ref, action_meeting_id: meeting.id } : {}),
      ...(prefill?.fromItem
        ? {
            assignee_ids: ownerIds(prefill.owner),
            description:
              [prefill.description, prefill.due ? `Deadline said in the meeting: ${prefill.due}` : ""].filter(Boolean).join(String.fromCharCode(10).repeat(2)) || undefined,
          }
        : {}),
      onCreated: () => {
        refresh();
        mutate(`/api/meetings/${meeting.id}`);
      },
    });

  async function setChecked(checked: boolean) {
    setBusy(true);
    const r = await postJson<{ error?: string }>(key, { checked });
    setBusy(false);
    if (!r.ok) return toast(r.data?.error || "Couldn't save", "error");
    toast(
      checked
        ? "List marked done — you can make the MOM now"
        : "List opened again — add what was missed",
    );
    setExpanded(false);
    refresh();
  }

  const missing = useMemo(
    () => data.people.filter((p) => p.count === 0),
    [data],
  );
  // Who still has nothing on the list comes first: that's who to remind.
  const people = useMemo(
    () =>
      [...data.people].sort(
        (a, b) => Number(a.count > 0) - Number(b.count > 0),
      ),
    [data],
  );
  const [allPeople, setAllPeople] = useState(false);
  const items = useMemo(
    () =>
      data.action_items.map((it, i) => ({
        it,
        i,
        // Noted on the item when it was made or linked; else judged by its words.
        match: it.task_number ? (data.tasks.find((t) => t.number === it.task_number) ?? { id: null, number: it.task_number, title: "" }) : likelyTask(it, data.tasks),
      })),
    [data],
  );
  const notAdded = items.filter((x) => !x.match);
  // Older cached packs have no decisions list.
  const decisions = data.decisions ?? [];
  // Action items stay folded (a long list); opened, they show what still has to be added — the rest on request.
  const [itemsOpen, setItemsOpen] = useState(false);
  const [showAddedItems, setShowAddedItems] = useState(false);
  const shownItems = showAddedItems || !notAdded.length ? items : notAdded;
  // Opened: the ones not on this meeting's list are compared with every task there is, so a task from an
  // earlier meeting is linked instead of made again. Compared once per wording.
  const [existing, setExisting] = useState<Record<string, SameTask | null>>({});
  const [using, setUsing] = useState<string | null>(null);
  const toCheck = notAdded.filter((x) => x.it.ref && !(x.it.ref in existing)).slice(0, DUP_MAX_ITEMS);
  const checkKey = itemsOpen ? toCheck.map((x) => x.it.ref).join("|") : "";
  useEffect(() => {
    if (!checkKey) return;
    let live = true;
    const list = toCheck;
    void checkSame(list.map((x) => ({ title: x.it.title || x.it.text, description: x.it.description ?? x.it.text })), 25_000).then((found) => {
      if (live) setExisting((e) => ({ ...e, ...Object.fromEntries(list.map((x, i) => [x.it.ref!, found?.[i] ?? null])) }));
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkKey]);
  async function linkExisting(it: (typeof items)[number]["it"], same: SameTask) {
    if (using) return;
    setUsing(it.ref ?? null);
    const r = await takeTask(same.id, { title: it.title || it.text, description: it.description ?? "", meeting_id: meeting.id, action_ref: it.ref });
    setUsing(null);
    if (!r.task) return toast(r.error ?? "Couldn't use that task", "error");
    toast(`${taskRef(same.number)} is on this meeting's list — no new task was made`);
    refresh();
    mutate(`/api/meetings/${meeting.id}`);
  }

  // ---- Member: add yours, see yours. ----
  if (!isAdmin) {
    return (
      <section className="rounded-xl border border-line bg-surface p-3 sm:p-4">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="min-w-0 flex-1">
            <h2 className="text-[13px] font-semibold text-ink">
              Your tasks from this meeting
            </h2>
            <p className="text-[12px] text-ink-subtle">
              {data.checked
                ? "The list is checked. Something still missing? Add it — it joins the meeting's list."
                : "Add each task you were given in this meeting, so nothing written down gets missed."}
            </p>
          </div>
          <Button
            size="sm"
            onClick={() => addTask()}
            className="w-full justify-center sm:w-auto"
          >
            <IconPlus size={14} /> New task
          </Button>
        </div>
        {data.tasks.length > 0 && (
          <TaskRows tasks={data.tasks} className="mt-3" />
        )}
      </section>
    );
  }

  // ---- Admin, checked: one quiet line. ----
  if (data.checked && !expanded) {
    return (
      <section className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2.5 text-[13px] sm:px-4">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-50 text-emerald-700">
          <IconCheck size={13} />
        </span>
        <span className="min-w-0 flex-1 basis-[12rem] break-words text-ink-muted">
          <b className="font-semibold text-ink">
            {data.tasks.length} task{data.tasks.length === 1 ? "" : "s"}
          </b>{" "}
          from this meeting checked
          {data.checked.by ? ` by ${data.checked.by.name}` : ""} ·{" "}
          <When iso={data.checked.at} />
        </span>
        <Button variant="secondary" size="sm" onClick={() => setExpanded(true)}>
          Show list <IconChevronDown size={13} />
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => setChecked(false)}
          disabled={busy || momFinal}
          title={
            momFinal
              ? "Unfinalize the MOM first"
              : "Open the list again to add a missed task"
          }
        >
          {busy ? <Spinner /> : <IconRefresh size={13} />} Undo check
        </Button>
        {momFinal && <p className="w-full text-[11.5px] text-ink-subtle">The MOM is final — unfinalize it first to change this list.</p>}
      </section>
    );
  }

  // ---- Admin: the check itself. ----
  return (
    <section className="overflow-hidden rounded-xl border border-line bg-surface">
      <header className="flex flex-col gap-2 border-b border-line/80 px-3 py-3 sm:flex-row sm:items-center sm:px-4">
        <div className="min-w-0 flex-1">
          <h2 className="text-[13px] font-semibold text-ink">
            Tasks from this meeting
          </h2>
          <p className="text-[12px] text-ink-subtle">
            {data.tasks.length} added
            {missing.length > 0
              ? ` · ${missing.length} ${missing.length === 1 ? "person hasn't" : "people haven't"} added any yet`
              : data.people.length
                ? " · everyone has added at least one"
                : ""}
            {notAdded.length > 0
              ? ` · ${notAdded.length} action item${notAdded.length === 1 ? "" : "s"} from the recording not found`
              : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" onClick={() => addTask()}>
            <IconPlus size={14} /> New task
          </Button>
          <VoiceTasksButton
            meeting={meeting}
            seriesName={seriesName}
            onCreated={() => {
              refresh();
              mutate(`/api/meetings/${meeting.id}`);
            }}
          />
          {data.checked ? (
            <>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setChecked(false)}
                disabled={busy || momFinal}
                title={momFinal ? "Unfinalize the MOM first" : undefined}
              >
                <IconRefresh size={13} /> Undo check
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setExpanded(false)}
              >
                Hide <IconChevronUp size={13} />
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              onClick={() => setChecked(true)}
              disabled={busy || !data.tasks.length}
              title={
                data.tasks.length
                  ? "Every task from this meeting is in"
                  : "No tasks added yet"
              }
            >
              {busy ? <Spinner /> : <IconCheck size={14} />} Mark list done
            </Button>
          )}
        </div>
        {!data.checked && !data.tasks.length && <p className="text-[11.5px] text-ink-subtle sm:hidden">Mark list done turns on once a task is added.</p>}
        {data.checked && momFinal && <p className="text-[11.5px] text-ink-subtle">The MOM is final — unfinalize it first to change this list.</p>}
      </header>

      <div className={cn("grid grid-cols-1 divide-y divide-line/70 lg:divide-x lg:divide-y-0", data.people.length > 0 && "lg:grid-cols-[minmax(0,1fr)_240px]")}>
        <div className="min-w-0 p-3 sm:p-4">
          {data.tasks.length ? (
            <TaskRows tasks={data.tasks} />
          ) : (
            <p className="text-[12.5px] text-ink-subtle">
              {meeting.series_id ? (
                <>
                  No tasks yet. Ask the team to add the tasks they were given —
                  with <b>New task</b> on this meeting, or by picking this
                  meeting&apos;s series in a task&apos;s <b>Meeting</b> field.
                </>
              ) : (
                <>
                  No tasks yet. Ask the meeting&apos;s people to add the tasks
                  they were given with <b>New task</b> on this meeting.
                </>
              )}
            </p>
          )}

          {(items.length > 0 || decisions.length > 0) && (
            <div className="mt-4 overflow-hidden rounded-lg border border-line/70">
              <button
                type="button"
                onClick={() => setItemsOpen((v) => !v)}
                aria-expanded={itemsOpen}
                className="flex w-full items-center gap-2 bg-canvas/50 px-3 py-2 text-left text-[12.5px] hover:bg-canvas"
              >
                <IconMic size={13} className="shrink-0 text-ink-muted" />
                <span className="min-w-0 flex-1">
                  <span className="font-medium text-ink">
                    {items.length ? "Action items from the recording" : "Decisions from the recording"}
                  </span>
                  <span className="text-ink-subtle">
                    {items.length > 0 && (
                      <>
                        {" "}
                        · {items.length}
                        {notAdded.length ? ` · ${notAdded.length} not added yet` : " · all added"}
                      </>
                    )}
                    {decisions.length > 0 && (items.length ? ` · ${decisions.length} ${decisions.length === 1 ? "decision" : "decisions"}` : ` · ${decisions.length}`)}
                  </span>
                </span>
                <span className="shrink-0 text-[12px] text-ink-subtle">
                  {itemsOpen ? "Hide" : "Show"}
                </span>
                {itemsOpen ? (
                  <IconChevronUp
                    size={14}
                    className="shrink-0 text-ink-subtle"
                  />
                ) : (
                  <IconChevronDown
                    size={14}
                    className="shrink-0 text-ink-subtle"
                  />
                )}
              </button>
              <Collapse open={itemsOpen}>
                  {isAdmin && !data.checked && !momFinal && onTemplate && template && (
                    <div className="flex flex-col gap-2 border-t border-line/70 bg-canvas/40 px-3 pt-2.5 sm:flex-row sm:items-center">
                      <p className="min-w-0 flex-1 text-[12px] font-medium text-ink">MOM format</p>
                      <MomFormatPicker value={template} onChange={onTemplate} disabled={momBusy} />
                    </div>
                  )}
                  {isAdmin && !data.checked && !momFinal && (
                    <div className={cn("flex flex-col gap-2 bg-canvas/40 px-3 py-2.5 sm:flex-row sm:items-center", !(onTemplate && template) && "border-t border-line/70")}>
                      {momPick ? (
                        <>
                          <p className="min-w-0 flex-1 text-[12px] font-medium text-ink">What should the MOM have?</p>
                          <div className="flex shrink-0 flex-wrap gap-2">
                            <Button size="sm" variant="secondary" onClick={() => void momFromActions(false)}>
                              Action items only
                            </Button>
                            <Button size="sm" onClick={() => void momFromActions(true)}>
                              Action items and decisions
                            </Button>
                            <Button size="sm" variant="secondary" onClick={() => setMomPick(false)} aria-label="Cancel">
                              <IconX size={13} />
                            </Button>
                          </div>
                        </>
                      ) : (
                        <>
                          <p className="min-w-0 flex-1 text-[12px] text-ink-muted">
                            No need to wait for everyone&apos;s tasks: write the MOM straight from {items.length ? "these action items" : "these decisions"}.
                          </p>
                          <Button
                            size="sm"
                            onClick={() => (items.length && decisions.length ? setMomPick(true) : void momFromActions(!items.length))}
                            disabled={momBusy}
                            className="shrink-0"
                          >
                            {momBusy ? <Spinner /> : null} {momBusy ? "Writing…" : `${momDraft ? "Write MOM again" : "Make MOM"} from ${items.length ? "action items" : "decisions"}`}
                          </Button>
                        </>
                      )}
                    </div>
                  )}
                  {items.length === 0 ? null : shownItems.length > 0 ? (
                    <ul className="divide-y divide-line/60 border-t border-line/70">
                      {shownItems.map(({ it, match, i }) => (
                        <li
                          key={i}
                          className={cn("flex flex-col gap-1.5 px-3 py-2 text-[12.5px]", !match && it.ref && existing[it.ref] ? "sm:gap-2 sm:pb-3" : "sm:flex-row sm:items-start sm:gap-2")}
                        >
                          <span className="min-w-0 flex-1 break-words">
                            <span className="text-ink">{it.text}</span>
                            {(it.owner || it.due) && (
                              <span className="block text-[11.5px] text-ink-subtle">
                                {[it.owner, it.due].filter(Boolean).join(" · ")}
                              </span>
                            )}
                          </span>
                          {match && !match.id ? (
                            <Badge tone="success" className="shrink-0 self-start">Added · {taskRef(match.number)}</Badge>
                          ) : match ? (
                            <Link
                              href={`/tasks/${match.id}`}
                              className="shrink-0 self-start"
                              title={match.title}
                            >
                              <Badge tone="success">
                                {it.task_number ? "Added" : "Looks added"} · {taskRef(match.number)}
                              </Badge>
                            </Link>
                          ) : it.ref && existing[it.ref] ? (
                            <SameTaskCard same={existing[it.ref]!} busy={using === it.ref} onUse={() => void linkExisting(it, existing[it.ref!]!)} onCreate={() => setExisting((e) => ({ ...e, [it.ref!]: null }))} />
                          ) : (
                            <button
                              type="button"
                              onClick={() =>
                                addTask({
                                  title: (it.title || it.text).slice(0, 200),
                                  description: it.description ?? null,
                                  owner: it.owner,
                                  due: it.due,
                                  fromItem: true,
                                  ref: it.ref,
                                })
                              }
                              className={buttonClass(
                                "secondary",
                                "sm",
                                "h-7 shrink-0 self-start px-2 text-[12px]",
                              )}
                            >
                              <IconPlus size={12} /> Add as task
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="border-t border-line/70 px-3 py-2 text-[12px] text-ink-subtle">
                      Every action item looks added.
                    </p>
                  )}
                  {items.length > notAdded.length && notAdded.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowAddedItems((v) => !v)}
                      className="w-full border-t border-line/70 px-3 py-1.5 text-left text-[12px] text-ink-subtle hover:bg-canvas hover:text-ink"
                    >
                      {showAddedItems
                        ? "Show only the ones not added"
                        : `Also show the ${items.length - notAdded.length} already added`}
                    </button>
                  )}
                  {decisions.length > 0 && (
                    <div className="border-t border-line/70">
                      {items.length > 0 && (
                        <p className="bg-canvas/40 px-3 py-1.5 text-[11.5px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
                          Decisions · {decisions.length}
                        </p>
                      )}
                      <ul className="divide-y divide-line/60">
                        {decisions.map((d, i) => (
                          <li key={i} className="px-3 py-2 text-[12.5px]">
                            <span className="break-words text-ink">{d.text}</span>
                            {(d.owner || d.due) && <span className="block text-[11.5px] text-ink-subtle">{[d.owner, d.due].filter(Boolean).join(" · ")}</span>}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
              </Collapse>
            </div>
          )}
        </div>

        {data.people.length > 0 && (
        <div className="min-w-0 p-3 sm:p-4">
          <h3 className="mb-2 text-[12px] font-medium text-ink-muted">
            Who added
          </h3>
          {data.people.length ? (
            <ul className="flex flex-col gap-1.5">
              {(allPeople ? people : people.slice(0, PEEK)).map((p) => (
                <li
                  key={p.id}
                  className="flex items-center gap-2 text-[12.5px]"
                >
                  <Avatar user={p} size="xs" />
                  <span className="min-w-0 flex-1 truncate text-ink" title={p.name}>
                    {p.name}
                  </span>
                  {p.count ? (
                    <span className="shrink-0 tabular-nums text-ink-muted">
                      {p.count}
                    </span>
                  ) : (
                    <Badge
                      tone="warning"
                      className="shrink-0"
                      title="No task from this meeting is theirs yet"
                    >
                      none yet
                    </Badge>
                  )}
                </li>
              ))}
            </ul>
          ) : null}
          {people.length > PEEK && (
            <button
              type="button"
              onClick={() => setAllPeople((v) => !v)}
              className="mt-2 text-[12px] text-ink-subtle hover:text-ink hover:underline"
            >
              {allPeople ? "Show less" : `Show all ${people.length}`}
            </button>
          )}
        </div>
        )}
      </div>
    </section>
  );
}

const PEEK = 8;

function TaskRows({
  tasks,
  className,
}: {
  tasks: TaskCard[];
  className?: string;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? tasks : tasks.slice(0, PEEK);
  return (
    <div className={className}>
      <ul className="divide-y divide-line/60">
        {shown.map((t) => (
          <li
            key={t.id}
            className="flex items-start gap-2 py-2 text-[13px] sm:items-center sm:py-1.5"
          >
            <span className="w-12 shrink-0 tabular-nums text-ink-subtle sm:w-14">
              {taskRef(t.number)}
            </span>
            <span className="min-w-0 flex-1">
              <Link
                href={`/tasks/${t.id}`}
                className="line-clamp-2 break-words text-ink hover:text-brand-700 sm:line-clamp-1"
                title={t.title}
              >
                {t.title}
              </Link>
              <span className="block truncate text-[11.5px] text-ink-subtle sm:hidden" title={t.assignees.map((a) => a.name).join(", ") || t.created_by?.name || undefined}>
                {t.assignees.map((a) => a.name).join(", ") ||
                  t.created_by?.name ||
                  ""}
              </span>
            </span>
            <span className="hidden min-w-0 max-w-[10rem] truncate text-[12px] text-ink-subtle sm:inline" title={t.assignees.map((a) => a.name).join(", ") || t.created_by?.name || undefined}>
              {t.assignees.map((a) => a.name).join(", ") ||
                t.created_by?.name ||
                ""}
            </span>
            <span className="shrink-0">
              <StatusBadge status={t.status} />
            </span>
          </li>
        ))}
      </ul>
      {tasks.length > PEEK && (
        <button
          type="button"
          onClick={() => setAll((v) => !v)}
          className="mt-1.5 inline-flex items-center gap-1 text-[12px] text-ink-subtle hover:text-ink hover:underline"
        >
          {all ? (
            <>
              Show less <IconChevronUp size={12} />
            </>
          ) : (
            <>
              Show all {tasks.length} <IconChevronDown size={12} />
            </>
          )}
        </button>
      )}
    </div>
  );
}
