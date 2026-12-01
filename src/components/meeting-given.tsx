"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { Button, buttonClass } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Avatar } from "@/components/ui/avatar";
import { Spinner } from "@/components/ui/misc";
import { DateInput } from "@/components/ui/date-input";
import { Switch } from "@/components/ui/switch";
import { StatusBadge } from "@/components/ui/task-chips";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { useSession } from "@/components/providers/session-provider";
import { useTaskComposer } from "@/components/task-composer";
import { useCachedFetch, mutate } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { copyText } from "@/lib/compat";
import { openMail, devicePlatform } from "@/lib/compose-mail";
import { taskRef } from "@/lib/domain";
import { isNoApps } from "@/lib/meeting-agenda";
import { cn } from "@/lib/cn";
import { When } from "@/components/ui/live-time";
import {
  IconCheck,
  IconPlus,
  IconSend,
  IconX,
  IconAlert,
  IconChevronDown,
  IconChevronUp,
  IconMic,
  IconLock,
  IconRefresh,
  IconFile,
} from "@/components/ui/icons";
import type {
  GivenPack,
  GivenActionItem,
} from "@/app/api/meetings/[id]/given/route";
import type { MomDraft, MomView } from "@/lib/mom";
import type { TaskCard } from "@/lib/types";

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

const STOP = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "into",
  "that",
  "this",
  "will",
  "should",
  "have",
  "app",
  "add",
  "make",
  "create",
  "new",
  "all",
  "are",
  "our",
  "use",
]);
const words = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOP.has(w)),
  );
function likelyTask(item: GivenActionItem, tasks: TaskCard[]): TaskCard | null {
  const a = words(item.text);
  if (!a.size) return null;
  let best: { t: TaskCard; s: number } | null = null;
  for (const t of tasks) {
    const b = words(`${t.title} ${t.description ?? ""}`);
    let hit = 0;
    for (const w of a) if (b.has(w)) hit++;
    const s = hit / a.size;
    if (s >= 0.5 && (!best || s > best.s)) best = { t, s };
  }
  return best?.t ?? null;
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
  }>(momKey, { enabled: finalized || !!given?.tasks.length });
  const mom = momData?.mom ?? null;

  // An open meeting has its agenda to work on; this starts once it is closed (or tasks are linked early).
  if (!given || (!finalized && !given.tasks.length)) return null;
  return (
    <>
      <GivenTasksCard
        meeting={meeting}
        seriesName={seriesName}
        pack={given}
        refresh={refreshGiven}
        momFinal={mom?.status === "final"}
      />
      {/* Admins once the list is checked; MOM editors once a draft exists; everyone else once it's final. */}
      {mom &&
        (isAdmin
          ? !!given.checked || !!mom.draft
          : !!mom.draft && (mom.status === "final" || !!mom.can_edit)) && (
          <MomCard
            meetingId={meeting.id}
            title={seriesName || meeting.title}
            view={mom}
            checked={!!given.checked}
            onChange={refreshMom}
          />
        )}
    </>
  );
}

function GivenTasksCard({
  meeting,
  seriesName,
  pack: data,
  refresh,
  momFinal,
}: {
  meeting: MeetingLite;
  seriesName: string | null;
  pack: GivenPack;
  refresh: () => void;
  momFinal: boolean;
}) {
  const key = `/api/meetings/${meeting.id}/given`;
  const { isAdmin } = useSession();
  const composer = useTaskComposer();
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);

  // An action item's owner (a name from the meeting's people) becomes the assignee; none named = nobody yet
  // (never the admin who happens to click). Its spoken deadline goes into the description.
  const ownerIds = (owner?: string | null) => {
    if (!owner) return [];
    const n = owner.trim().toLowerCase();
    const p = data.people.find(
      (x) =>
        x.name.trim().toLowerCase() === n ||
        [x.first_name, x.last_name].filter(Boolean).join(" ").toLowerCase() ===
          n,
    );
    return p ? [p.id] : [];
  };
  const addTask = (prefill?: {
    title?: string;
    owner?: string | null;
    due?: string | null;
    fromItem?: boolean;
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
      ...(prefill?.fromItem
        ? {
            assignee_ids: ownerIds(prefill.owner),
            description: prefill.due
              ? `Deadline said in the meeting: ${prefill.due}`
              : undefined,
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
        match: likelyTask(it, data.tasks),
      })),
    [data],
  );
  const notAdded = items.filter((x) => !x.match);
  // Action items stay folded (a long list); opened, they show what still has to be added — the rest on request.
  const [itemsOpen, setItemsOpen] = useState(false);
  const [showAddedItems, setShowAddedItems] = useState(false);
  const shownItems = showAddedItems || !notAdded.length ? items : notAdded;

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

      <div className="grid grid-cols-1 divide-y divide-line/70 lg:grid-cols-[minmax(0,1fr)_240px] lg:divide-x lg:divide-y-0">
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

          {items.length > 0 && (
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
                    Action items from the recording
                  </span>
                  <span className="text-ink-subtle">
                    {" "}
                    · {items.length}
                    {notAdded.length
                      ? ` · ${notAdded.length} not added yet`
                      : " · all added"}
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
              {itemsOpen && (
                <>
                  {shownItems.length > 0 ? (
                    <ul className="divide-y divide-line/60 border-t border-line/70">
                      {shownItems.map(({ it, match, i }) => (
                        <li
                          key={i}
                          className="flex flex-col gap-1.5 px-3 py-2 text-[12.5px] sm:flex-row sm:items-start sm:gap-2"
                        >
                          <span className="min-w-0 flex-1 break-words">
                            <span className="text-ink">{it.text}</span>
                            {(it.owner || it.due) && (
                              <span className="block text-[11.5px] text-ink-subtle">
                                {[it.owner, it.due].filter(Boolean).join(" · ")}
                              </span>
                            )}
                          </span>
                          {match ? (
                            <Link
                              href={`/tasks/${match.id}`}
                              className="shrink-0 self-start"
                              title={match.title}
                            >
                              <Badge tone="success">
                                Looks added · {taskRef(match.number)}
                              </Badge>
                            </Link>
                          ) : (
                            <button
                              type="button"
                              onClick={() =>
                                addTask({
                                  title: it.text.slice(0, 200),
                                  owner: it.owner,
                                  due: it.due,
                                  fromItem: true,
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
                </>
              )}
            </div>
          )}
        </div>

        <div className="min-w-0 p-3 sm:p-4">
          <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-ink-subtle">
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
          ) : (
            <p className="text-[12px] text-ink-subtle">
              The meeting has no members to check.
            </p>
          )}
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

/* ------------------------------------------------------------------ */
/* MOM mail                                                            */
/* ------------------------------------------------------------------ */

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The mail as HTML (pastes into Gmail with headings and bullets) and as plain text. */
export function renderMom(d: MomDraft): { html: string; text: string } {
  const html: string[] = [
    `<p>${esc(d.greeting)}</p>`,
    `<p>${esc(d.intro)}</p>`,
  ];
  const text: string[] = [d.greeting, "", d.intro, ""];
  for (const g of d.groups) {
    if (g.app) {
      html.push(`<p style="margin:16px 0 4px"><b><u>${esc(g.app)}</u></b></p>`);
      text.push(g.app.toUpperCase(), "");
    }
    for (const s of g.sections) {
      if (!s.lines.length) continue;
      html.push(
        `<p style="margin:10px 0 2px"><b>${esc(s.heading)}</b></p><ul style="margin:0 0 6px;padding-left:22px">${s.lines.map((l) => `<li>${esc(l.text)}</li>`).join("")}</ul>`,
      );
      text.push(s.heading, ...s.lines.map((l) => `• ${l.text}`), "");
    }
  }
  html.push(`<p>Best regards,<br>${esc(d.signature)}</p>`);
  text.push("Best regards,", d.signature);
  return { html: html.join(""), text: text.join("\n") };
}

async function copyRich(html: string, text: string): Promise<boolean> {
  try {
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      const done = await Promise.race([
        navigator.clipboard
          .write([
            new ClipboardItem({
              "text/html": new Blob([html], { type: "text/html" }),
              "text/plain": new Blob([text], { type: "text/plain" }),
            }),
          ])
          .then(() => true),
        new Promise<false>((r) => setTimeout(() => r(false), 2500)),
      ]);
      if (done) return true;
    }
  } catch {
    /* fall back to plain text */
  }
  return copyText(text);
}

/** One editable line of text that looks like the mail until clicked. */
function EditableText({
  value,
  onSave,
  editable,
  className,
  multiline,
}: {
  value: string;
  onSave: (v: string) => void;
  editable: boolean;
  className?: string;
  multiline?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  if (!editable) return <span className={className}>{value}</span>;
  if (editing) {
    const done = (v: string) => {
      const t = v.replace(/\s+/g, " ").trim();
      if (t && t !== value) onSave(t);
      setEditing(false);
    };
    const common = {
      autoFocus: true,
      defaultValue: value,
      onBlur: (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) =>
        done(e.target.value),
      onKeyDown: (
        e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
      ) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          (e.target as HTMLElement).blur();
        }
        if (e.key === "Escape") setEditing(false);
      },
      className:
        "w-full min-w-0 rounded border border-line bg-canvas px-1.5 py-1 text-[16px] outline-none focus:border-ink/40 sm:py-0.5 sm:text-[length:inherit]",
    };
    return multiline ? (
      <textarea rows={2} {...common} />
    ) : (
      <input {...common} />
    );
  }
  return (
    <button
      type="button"
      onClick={() => setEditing(true)}
      className={cn(
        "max-w-full break-words rounded text-left decoration-dotted underline-offset-4 hover:bg-canvas hover:underline",
        className,
      )}
      title="Click to edit"
    >
      {value}
    </button>
  );
}

function MomCard({
  meetingId,
  title,
  view,
  checked,
  onChange,
}: {
  meetingId: string;
  title: string;
  view: MomView & { can_edit?: boolean };
  checked: boolean;
  onChange: () => void;
}) {
  const url = `/api/meetings/${meetingId}/mom`;
  const { isAdmin } = useSession();
  const { toast } = useToast();
  const { confirm } = useDialog();
  const [busy, setBusy] = useState<null | "make" | "save" | "final">(null);
  // Unsaved edits live here; otherwise the saved copy from the server is shown (another admin's change included).
  const [local, setLocal] = useState<MomDraft | null>(null);
  const draft = local ?? view.draft;
  const dirty = local !== null;
  const [deadline, setDeadline] = useState(view.deadline);
  const [includeOpen, setIncludeOpen] = useState(view.include_open);
  const [includeDone, setIncludeDone] = useState(view.include_done);
  const [settings, setSettings] = useState(isAdmin && !view.draft);
  const final = view.status === "final";
  // Admins, and the members picked to edit the MOM: edit and finalize a draft. Making and unfinalizing stay with admins.
  const editable = (isAdmin || !!view.can_edit) && !final;

  async function act(
    body: Record<string, unknown>,
    which: "make" | "save" | "final",
    okMsg: string,
  ) {
    setBusy(which);
    const r = await postJson<{ mom?: MomView; error?: string }>(url, body);
    setBusy(null);
    if (!r.ok || !r.data?.mom) {
      toast(r.data?.error || "Couldn't save the MOM", "error");
      return false;
    }
    mutate(url, { mom: { ...r.data.mom, can_edit: view.can_edit } });
    setLocal(null);
    onChange();
    if (r.data.mom.draft?.warning && which === "make")
      toast(r.data.mom.draft.warning, "error");
    else toast(okMsg);
    return true;
  }

  async function make() {
    if (
      draft &&
      !(await confirm({
        title: "Make the MOM again?",
        message:
          "It is rebuilt from the tasks as they are now; edits you made to the lines are replaced.",
        confirmLabel: "Make again",
      }))
    )
      return;
    if (
      await act(
        {
          action: "make",
          deadline,
          include_open: includeOpen,
          include_done: includeDone,
        },
        "make",
        "MOM ready — check it, then finalize",
      )
    )
      setSettings(false);
  }
  const saveEdits = () =>
    draft && act({ action: "save", draft }, "save", "Changes saved");
  async function finalize() {
    if (
      dirty &&
      draft &&
      !(await act({ action: "save", draft }, "save", "Changes saved"))
    )
      return;
    await act(
      { action: "finalize" },
      "final",
      "MOM finalized — everyone on the meeting can see it",
    );
  }

  const edit = (fn: (d: MomDraft) => MomDraft) => {
    if (draft) setLocal(fn(draft));
  };
  const mapLine = (
    gi: number,
    si: number,
    f: (
      lines: MomDraft["groups"][number]["sections"][number]["lines"],
    ) => MomDraft["groups"][number]["sections"][number]["lines"],
  ) =>
    edit((d) => ({
      ...d,
      groups: d.groups
        .map((g, a) =>
          a !== gi
            ? g
            : {
                ...g,
                sections: g.sections
                  .map((s, b) => (b !== si ? s : { ...s, lines: f(s.lines) }))
                  .filter((s) => s.lines.length),
              },
        )
        .filter((g) => g.sections.length),
    }));

  const rendered = useMemo(() => (draft ? renderMom(draft) : null), [draft]);
  const total =
    draft?.groups.reduce(
      (n, g) => n + g.sections.reduce((m, s) => m + s.lines.length, 0),
      0,
    ) ?? 0;
  // The mail with people, subject and text filled in: the Gmail app on a phone, Gmail on the web on a
  // computer. The formatted copy (bold headings) also goes on the clipboard to paste over the plain text.
  const sendByMail = () => {
    if (!draft || !rendered) return;
    const { bodyIncluded, target } = openMail({ to: draft.recipients.map((r) => r.email), subject: draft.subject, body: rendered.text });
    void copyRich(rendered.html, rendered.text);
    toast(
      bodyIncluded
        ? target === "gmail-web"
          ? "Gmail opened with the mail filled in. For bold headings, select the body and paste — the formatted copy is on your clipboard."
          : "Opening the mail app with the mail filled in…"
        : "The mail is too long to fill in — paste it into the body (it's copied).",
    );
  };
  const onPhone = typeof navigator !== "undefined" && devicePlatform() !== "desktop";

  return (
    <section className="overflow-hidden rounded-xl border border-line bg-surface">
      <header className="flex flex-col gap-2 border-b border-line/80 px-3 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:px-4">
        <div className="flex min-w-0 flex-1 items-start gap-2 sm:items-center">
          <IconFile
            size={15}
            className="mt-0.5 shrink-0 text-ink-muted sm:mt-0"
          />
          <div className="min-w-0 flex-1">
            <h2 className="flex items-center gap-2 text-[13px] font-semibold text-ink">
              MOM <span className="font-normal text-ink-subtle">(minutes of the meeting)</span>
              {final ? (
                <Badge tone="success">Final</Badge>
              ) : draft ? (
                <Badge tone="warning">Draft</Badge>
              ) : null}
            </h2>
            <p className="text-[12px] text-ink-subtle">
              {final ? (
                <>
                  Finalized{view.finalized_by ? ` by ${view.finalized_by}` : ""}
                  {view.finalized_at && (
                    <>
                      {" "}
                      · <When iso={view.finalized_at} />
                    </>
                  )}
                </>
              ) : draft ? (
                dirty ? (
                  "Unsaved changes"
                ) : (
                  "Click any line to edit it. Finalize the MOM when it's right — then everyone on the meeting sees it."
                )
              ) : (
                `Made from the ${checked ? "checked " : ""}tasks of ${title}.`
              )}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {draft && rendered && (
            <>
              <Button
                variant="secondary"
                size="sm"
                onClick={async () =>
                  (await copyText(draft.subject))
                    ? toast("Subject copied")
                    : toast("Couldn't copy", "error")
                }
              >
                Copy subject
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={async () =>
                  (await copyRich(rendered.html, rendered.text))
                    ? toast("Mail copied — paste it into the mail body")
                    : toast("Couldn't copy", "error")
                }
              >
                Copy mail
              </Button>
              {isAdmin && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={sendByMail}
                  title={onPhone ? "A new mail in the Gmail app with the people, subject and text filled in" : "A new Gmail message with the people, subject and text filled in"}
                >
                  <IconSend size={13} /> {onPhone ? "Open in Gmail app" : "Open in Gmail"}
                </Button>
              )}
            </>
          )}
          {isAdmin && final && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                act(
                  { action: "unfinalize" },
                  "final",
                  "Back to draft — edit and finalize again",
                )
              }
              disabled={!!busy}
            >
              {busy === "final" ? <Spinner /> : <IconLock size={13} />}{" "}
              Unfinalize MOM
            </Button>
          )}
          {editable && draft && (
            <>
              {dirty && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={saveEdits}
                  disabled={!!busy}
                >
                  {busy === "save" ? <Spinner /> : null} Save changes
                </Button>
              )}
              <Button
                size="sm"
                onClick={finalize}
                disabled={!!busy || total === 0}
              >
                {busy === "final" ? <Spinner /> : <IconCheck size={14} />}{" "}
                Finalize MOM
              </Button>
            </>
          )}
        </div>
        {editable && draft && total === 0 && <p className="w-full text-[11.5px] text-ink-subtle">Add at least one task line to finalize — or make the MOM again.</p>}
      </header>

      {isAdmin && !final && (settings || !draft) && (
        <div className="flex flex-col gap-3 border-b border-line/70 bg-canvas/50 px-3 py-3 sm:flex-row sm:flex-wrap sm:items-end sm:gap-x-4 sm:px-4">
          <label className="flex flex-col gap-1 text-[12px] text-ink-muted">
            Tasks to complete by
            <DateInput
              value={deadline}
              onChange={setDeadline}
              clearable={false}
            />
          </label>
          <div className="flex flex-col gap-2 pb-0.5">
            <Switch
              checked={includeOpen}
              onChange={setIncludeOpen}
              label="Also list the meeting's other open tasks"
            />
            <Switch
              checked={includeDone}
              onChange={setIncludeDone}
              label="List tasks already completed"
            />
          </div>
          <div className="flex items-center gap-2 sm:ml-auto [&>*]:flex-1 sm:[&>*]:flex-none">
            {draft && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setSettings(false)}
              >
                Cancel
              </Button>
            )}
            <Button
              size="sm"
              onClick={make}
              disabled={!!busy || !deadline || (!checked && !draft)}
              title={!checked ? "Mark the task list done first" : undefined}
            >
              {busy === "make" ? <Spinner /> : null}{" "}
              {draft ? "Make again" : "Make MOM"}
            </Button>
          </div>
          {!checked && (
            <p className="w-full text-[11.5px] text-amber-700">
              Mark the task list done first, so the MOM has every task.
            </p>
          )}
        </div>
      )}

      {busy === "make" && !draft && (
        <div className="flex items-center gap-2 px-3 py-8 text-[13px] text-ink-muted sm:px-4">
          <Spinner /> Writing the lines…
        </div>
      )}

      {draft && (
        <div className="break-words px-3 py-4 text-[13.5px] leading-relaxed text-ink sm:px-4">
          {isAdmin && editable && !settings && (
            <div className="-mt-1 mb-3 flex justify-end">
              <button
                type="button"
                onClick={() => setSettings(true)}
                className="text-[12px] text-ink-subtle hover:text-ink hover:underline"
              >
                Make again with new tasks or a new date…
              </button>
            </div>
          )}
          {isAdmin && editable && !checked && (
            <p className="mb-3 flex items-start gap-1.5 rounded-md bg-amber-50 px-2.5 py-1.5 text-[12px] text-amber-800">
              <IconAlert size={13} className="mt-0.5 shrink-0" /> The task list
              is open again. Add what was missed, mark it done, then make the
              MOM again.
            </p>
          )}
          {editable && draft.warning && (
            <p className="mb-3 flex items-start gap-1.5 rounded-md bg-amber-50 px-2.5 py-1.5 text-[12px] text-amber-800">
              <IconAlert size={13} className="mt-0.5 shrink-0" />{" "}
              {draft.warning}
            </p>
          )}
          <div className="mb-3 border-b border-line/70 pb-2 text-[12.5px]">
            {isAdmin && (
              <div className="truncate">
                <span className="text-ink-subtle">To </span>
                {draft.recipients.length ? (
                  draft.recipients.map((r) => r.name || r.email).join(", ")
                ) : (
                  <span className="text-ink-subtle">
                    no members on this meeting — add them in the mail
                  </span>
                )}
              </div>
            )}
            <div className="flex min-w-0 gap-1">
              <span className="shrink-0 text-ink-subtle">Subject </span>
              <EditableText
                value={draft.subject}
                editable={editable}
                onSave={(v) => edit((d) => ({ ...d, subject: v }))}
                className="font-semibold"
              />
            </div>
          </div>
          <EditableText
            value={draft.greeting}
            editable={editable}
            onSave={(v) => edit((d) => ({ ...d, greeting: v }))}
          />
          <div className="mt-2">
            <EditableText
              value={draft.intro}
              editable={editable}
              multiline
              onSave={(v) => edit((d) => ({ ...d, intro: v }))}
            />
          </div>
          {total === 0 && (
            <p className="mt-3 text-ink-subtle">No tasks to list.</p>
          )}
          {draft.groups.map((g, gi) => (
            <div key={g.app ?? "all"} className="mt-3">
              {g.app && <p className="mt-4 font-bold underline">{g.app}</p>}
              {g.sections.map((s, si) => (
                <div key={s.key} className="mt-2">
                  <p className="font-semibold">{s.heading}</p>
                  <ul className="ml-4 list-disc sm:ml-5">
                    {s.lines.map((l) => (
                      <li key={l.task_id || l.text} className="group">
                        <span className="inline-flex w-full max-w-full items-start gap-1">
                          <span className="min-w-0 flex-1">
                            <EditableText
                              value={l.text}
                              editable={editable}
                              multiline
                              onSave={(v) =>
                                mapLine(gi, si, (ls) =>
                                  ls.map((x) =>
                                    x === l ? { ...x, text: v } : x,
                                  ),
                                )
                              }
                            />
                          </span>
                          {editable && (
                            <button
                              type="button"
                              onClick={() =>
                                mapLine(gi, si, (ls) =>
                                  ls.filter((x) => x !== l),
                                )
                              }
                              className="mt-0.5 shrink-0 rounded p-1 text-ink-subtle opacity-60 hover:bg-canvas sm:p-0.5 sm:opacity-40 hover:text-red-600 hover:opacity-100 focus:opacity-100 group-hover:opacity-100"
                              aria-label="Leave this line out"
                              title="Leave this line out"
                            >
                              <IconX size={12} />
                            </button>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ))}
          <p className="mt-4">Best regards,</p>
          <EditableText
            value={draft.signature}
            editable={editable}
            onSave={(v) => edit((d) => ({ ...d, signature: v }))}
          />
        </div>
      )}
    </section>
  );
}
