"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Sheet } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { Textarea, controlClass } from "@/components/ui/field";
import { Dropdown } from "@/components/ui/dropdown";
import { PeoplePicker } from "@/components/ui/people-picker";
import { DateInput } from "@/components/ui/date-input";
import { Spinner } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { useCachedFetch, mutate, mutatePrefix } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { timeoutSignal } from "@/lib/compat";
import { cn } from "@/lib/cn";
import { LIMITS, TASK_TYPES, TYPE_META, type TaskType } from "@/lib/domain";
import { isNoApps } from "@/lib/meeting-agenda";
import { IconMic, IconPlus, IconX, IconCheck, IconAlert, IconFile, IconAndroid, IconApple } from "@/components/ui/icons";
import type { AppOverview, TaskCard, UserBrief } from "@/lib/types";
import type { TaskDraft } from "@/lib/task-drafts";

/**
 * Tasks of a meeting by voice (Gujarati / English, mixed) or from pasted rough notes: the AI words
 * each one in plain English, the admin or meeting manager checks the list — people, app and due
 * date per task — and creates them all, given in this meeting. Nothing is created before that.
 */

const MAX_SEC = 600;
const GENERAL = "";
type Platform = "android" | "ios";
const TYPE_OPTIONS = TASK_TYPES.map((t) => ({ value: t, label: TYPE_META[t].label }));

interface Row {
  key: string;
  title: string;
  description: string;
  heard: string;
  /**
   * "app": an app task — ships in that app's next release, on the chosen platforms (release-tracked).
   * "general": not released; `app_id` (optional) is only the app it is about.
   */
  scope: "general" | "app";
  app_id: string;
  platforms: Platform[];
  type: TaskType;
  assignee_ids: string[];
  due: string;
  /** Set once created (the row is then locked). */
  created?: { id: string; number: number };
  /** Came back from this device's saved list (checked against the meeting's tasks before it is offered again). */
  restored?: boolean;
  error?: string;
}

interface MeetingRef {
  id: string;
  title: string;
  series_id: string | null;
  app_ids?: string[] | null;
}

const newKey = () => Math.random().toString(36).slice(2, 10);
const storeKey = (id: string) => `ft-voice-tasks:${id}`;
/** The tasks still to create, kept on this device (written at once — the sheet may close in the same moment). */
function saveOpen(meetingId: string, list: Row[]) {
  try {
    const open = list.filter((r) => !r.created);
    if (open.length) localStorage.setItem(storeKey(meetingId), JSON.stringify(open));
    else localStorage.removeItem(storeKey(meetingId));
  } catch {
    /* private mode: the list just isn't kept */
  }
}
const sameTitle = (s: string) => s.toLowerCase().replace(/[^p{L}p{N}]+/gu, " ").trim();
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

export function VoiceTasksSheet({ meeting, seriesName, onClose, onCreated }: { meeting: MeetingRef; seriesName: string | null; onClose: () => void; onCreated: () => void }) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const { data: usersData } = useCachedFetch<{ users: UserBrief[] }>("/api/users");
  const { data: appsData } = useCachedFetch<{ apps: AppOverview[] }>("/api/apps");
  const allUsers = useMemo(() => (usersData?.users ?? []).filter((u) => u.is_active !== false), [usersData]);
  // The meeting's apps (every app when it isn't limited to some); "no apps" → general tasks only.
  const apps = useMemo(() => {
    const list = (appsData?.apps ?? []).filter((a) => a.status !== "archived");
    const ids = meeting.app_ids ?? [];
    if (isNoApps(ids)) return [];
    return ids.length ? list.filter((a) => ids.includes(a.id)) : list;
  }, [appsData, meeting.app_ids]);
  const defaultApp = apps.length === 1 ? apps[0].id : GENERAL;

  // The list survives a closed sheet or a reload until the tasks are created.
  const [rows, setRows] = useState<Row[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(storeKey(meeting.id)) || "null") as Row[] | null;
      return Array.isArray(saved)
        ? saved.filter((r) => !r.created).map((r) => ({ ...r, restored: true, scope: r.scope ?? (r.app_id ? "app" : "general"), platforms: r.platforms ?? ["android", "ios"], type: r.type ?? "feature" }))
        : [];
    } catch {
      return [];
    }
  });
  const [restored] = useState(rows.length > 0);
  useEffect(() => saveOpen(meeting.id, rows), [rows, meeting.id]);
  // A saved task that is already in the meeting (created before, e.g. the list wasn't cleared in time)
  // is never offered again.
  const { data: given } = useCachedFetch<{ tasks: TaskCard[] }>(`/api/meetings/${meeting.id}/given`);
  useEffect(() => {
    if (!given?.tasks) return;
    const made = new Set(given.tasks.map((t) => sameTitle(t.title)));
    const id = window.setTimeout(() => setRows((rs) => (rs.some((r) => r.restored && !r.created && made.has(sameTitle(r.title))) ? rs.filter((r) => !(r.restored && !r.created && made.has(sameTitle(r.title)))) : rs)), 0);
    return () => window.clearTimeout(id);
  }, [given]);

  const [mode, setMode] = useState<"speak" | "notes">("speak");
  const [adding, setAdding] = useState(rows.length === 0);
  const [reading, setReading] = useState(false);
  const [notes, setNotes] = useState("");
  const [creating, setCreating] = useState<null | { done: number; total: number }>(null);

  const nameToId = useCallback(
    (name: string | null) => {
      if (!name) return [];
      const n = name.trim().toLowerCase();
      const u = allUsers.find((x) => [x.first_name, x.last_name].filter(Boolean).join(" ").toLowerCase() === n || (x.name ?? "").toLowerCase() === n);
      return u ? [u.id] : [];
    },
    [allUsers],
  );
  const appToId = useCallback((name: string | null) => (name && apps.find((a) => a.name.toLowerCase() === name.toLowerCase())?.id) || defaultApp, [apps, defaultApp]);
  // The platforms an app is on (an app task ships on these unless some are switched off).
  const platformsOf = useCallback((appId: string): Platform[] => {
    const a = apps.find((x) => x.id === appId);
    return a ? [...(a.has_android ? (["android"] as const) : []), ...(a.has_ios ? (["ios"] as const) : [])] : [];
  }, [apps]);

  // Who can be assigned on an app: its members (the server refuses others); a general task: anyone.
  const eligible = useCallback(
    (appId: string) => {
      if (!appId) return allUsers;
      const a = (appsData?.apps ?? []).find((x) => x.id === appId);
      const ok = new Set((a?.members ?? []).map((m) => m.user.id));
      return allUsers.filter((u) => ok.has(u.id));
    },
    [allUsers, appsData],
  );

  function addDrafts(drafts: TaskDraft[]) {
    if (!drafts.length) {
      toast("No tasks were found in that — try saying who does what, one task at a time", "error");
      return;
    }
    setRows((rs) => [
      ...rs,
      ...drafts.map((d) => {
        const app_id = appToId(d.app);
        const ok = new Set(eligible(app_id).map((u) => u.id));
        const scope: Row["scope"] = d.kind === "app" && app_id ? "app" : "general";
        return { key: newKey(), title: d.title, description: d.description, heard: d.heard, scope, app_id, platforms: platformsOf(app_id), type: d.type ?? "feature", assignee_ids: nameToId(d.owner).filter((id) => ok.has(id)), due: d.due ?? "" };
      }),
    ]);
    setAdding(false);
    toast(`${drafts.length} task${drafts.length === 1 ? "" : "s"} found — check them, then create`);
  }

  async function readAudio(blob: Blob) {
    setReading(true);
    let res: Response | null = null;
    try {
      res = await fetch(`/api/meetings/${meeting.id}/task-drafts`, { method: "POST", headers: { "Content-Type": blob.type || "audio/webm" }, body: blob, signal: timeoutSignal(125_000) });
    } catch {
      res = null;
    }
    const data = res ? ((await res.json().catch(() => ({}))) as { drafts?: TaskDraft[]; error?: string }) : {};
    setReading(false);
    if (!res?.ok || !data.drafts) return toast(data.error || "Couldn't reach the server — check the connection and try again", "error");
    addDrafts(data.drafts);
  }
  async function readNotes() {
    setReading(true);
    const r = await postJson<{ drafts?: TaskDraft[]; error?: string }>(`/api/meetings/${meeting.id}/task-drafts`, { notes }, "POST", 125_000);
    setReading(false);
    if (!r.ok || !r.data?.drafts) return toast(r.data?.error || "Couldn't read the notes — try again", "error");
    setNotes("");
    addDrafts(r.data.drafts);
  }

  const update = (key: string, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch, error: undefined } : r)));
  const remove = (key: string) => setRows((rs) => rs.filter((r) => r.key !== key));
  const pending = rows.filter((r) => !r.created);
  const noTitle = pending.filter((r) => !r.title.trim());
  const noApp = pending.filter((r) => r.scope === "app" && (!r.app_id || !r.platforms.length));
  const invalid = [...new Set([...noTitle, ...noApp])];

  async function createAll() {
    if (!pending.length || invalid.length || creating) return;
    let done = 0;
    let failed = 0;
    let list = rows;
    setCreating({ done, total: pending.length });
    // One at a time, in the list's order (task numbers follow it); a created row is locked, so a
    // retry after a failure creates only what is left — never a task twice.
    for (const r of pending) {
      // An app task ships on its platforms (release-tracked); a general task only names its app.
      const isApp = r.scope === "app" && !!r.app_id;
      const targets = isApp ? r.platforms.filter((p) => platformsOf(r.app_id).includes(p)).map((platform) => ({ app_id: r.app_id, platform })) : [];
      const general_app_ids = !isApp && r.app_id ? [r.app_id] : [];
      const res = await postJson<{ task?: TaskCard; error?: string }>("/api/tasks", {
        title: r.title.trim(),
        description: r.description.trim() || null,
        type: r.type,
        priority: "medium",
        due_date: r.due || null,
        assignee_ids: r.assignee_ids,
        targets,
        general_app_ids,
        series_id: meeting.series_id,
        origin_meeting_id: meeting.id,
      });
      if (res.ok && res.data?.task) {
        const t = res.data.task;
        const mark = (rs: Row[]) => rs.map((x) => (x.key === r.key ? { ...x, created: { id: t.id, number: t.number }, error: undefined } : x));
        list = mark(list);
        saveOpen(meeting.id, list); // at once: a created task must never be offered again
        setRows(mark);
      } else {
        failed++;
        setRows((rs) => rs.map((x) => (x.key === r.key ? { ...x, error: res.data?.error || "Couldn't create this task" } : x)));
      }
      done++;
      setCreating({ done, total: pending.length });
    }
    setCreating(null);
    mutatePrefix("/api/tasks");
    mutate("/api/dashboard");
    mutatePrefix("/api/apps");
    mutatePrefix("/api/meetings/");
    onCreated();
    if (failed) {
      toast(`${done - failed} created · ${failed} need a fix — see the red notes`, "error");
      return;
    }
    toast(`${done} task${done === 1 ? "" : "s"} created in this meeting`);
    saveOpen(meeting.id, []);
    setRows([]);
    onClose();
  }

  async function close() {
    if (reading || creating) return;
    if (pending.length && !(await confirm({ title: "Close the list?", message: `${pending.length} task${pending.length === 1 ? " is" : "s are"} not created yet. The list is kept on this device — open Voice tasks again to finish it.`, confirmLabel: "Close" }))) return;
    onClose();
  }



  return (
    <Sheet
      title="Voice tasks"
      description={`Speak or paste the tasks given in ${seriesName || meeting.title}. Check each one, then create them all.`}
      onClose={close}
      wide
      footer={
        pending.length > 0 ? (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <p className="min-w-0 flex-1 text-[12px] text-ink-subtle">
              {creating
                ? `Creating ${Math.min(creating.done + 1, creating.total)} of ${creating.total}…`
                : noTitle.length
                  ? `${noTitle.length} task${noTitle.length === 1 ? " needs" : "s need"} a title`
                  : noApp.length
                    ? `${noApp.length} app task${noApp.length === 1 ? " needs" : "s need"} an app and a platform`
                  : `${pending.length} task${pending.length === 1 ? "" : "s"} will be added to this meeting${meeting.series_id ? " and carried until done" : ""}.`}
            </p>
            <div className="flex items-center gap-2 [&>*]:flex-1 sm:[&>*]:flex-none">
              <Button variant="secondary" onClick={close} disabled={!!creating || reading}>
                Close
              </Button>
              <Button onClick={createAll} disabled={!!creating || reading || !!invalid.length}>
                {creating ? <Spinner /> : <IconCheck size={15} />} Create {pending.length} task{pending.length === 1 ? "" : "s"}
              </Button>
            </div>
          </div>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-4">
        {restored && rows.length > 0 && !rows.some((r) => r.created) && (
          <p className="rounded-lg bg-canvas px-3 py-2 text-[12px] text-ink-muted">The list you were working on is back. Create the tasks, or remove the ones you don&apos;t need.</p>
        )}

        {adding || rows.length === 0 ? (
          <section className="overflow-hidden rounded-xl border border-line">
            <div className="flex items-center gap-3 border-b border-line/70 bg-canvas/50 px-4 py-2.5">
              <Segmented
                size="sm"
                value={mode}
                onChange={(v) => !reading && setMode(v)}
                options={[
                  { value: "speak", label: "Speak" },
                  { value: "notes", label: "Paste notes" },
                ]}
                aria-label="How to add tasks"
              />
              {rows.length > 0 && (
                <button type="button" onClick={() => setAdding(false)} disabled={reading} className="ml-auto text-[12px] text-ink-subtle hover:text-ink hover:underline">
                  Back to the list
                </button>
              )}
            </div>
            {mode === "speak" ? <Recorder busy={reading} onDone={readAudio} /> : (
              <div className="flex flex-col gap-3 p-4">
                <Textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  rows={8}
                  maxLength={12_000}
                  disabled={reading}
                  placeholder={"Rough notes are fine — Gujarati, English or both, one task per line if you can.\n\nYashbhai – InOut ma offline punching add karvanu, Friday sudhi\nKishan: KBY vs MiniFASNet liveness compare kari ne result batavjo"}
                />
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <p className="min-w-0 flex-1 text-[12px] text-ink-subtle">Each task is written in plain English. Nothing is created until you check the list.</p>
                  <Button onClick={readNotes} disabled={reading || !notes.trim()}>
                    {reading ? <Spinner /> : <IconFile size={14} />} {reading ? "Reading…" : "Read tasks"}
                  </Button>
                </div>
              </div>
            )}
          </section>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <p className="min-w-0 flex-1 text-[13px] font-semibold text-ink">
              {pending.length} task{pending.length === 1 ? "" : "s"} to create
              {rows.length > pending.length && <span className="font-normal text-ink-subtle"> · {rows.length - pending.length} created</span>}
            </p>
            <Button variant="secondary" size="sm" onClick={() => setAdding(true)} disabled={!!creating}>
              <IconMic size={13} /> Add more
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={!!creating}
              onClick={() => setRows((rs) => [...rs, { key: newKey(), title: "", description: "", heard: "", scope: "general", app_id: defaultApp, platforms: platformsOf(defaultApp), type: "feature", assignee_ids: [], due: "" }])}
            >
              <IconPlus size={13} /> Blank task
            </Button>
          </div>
        )}

        {rows.length > 0 && (
          <ol className="flex flex-col gap-3">
            {rows.map((r, i) => (
              <DraftCard key={r.key} n={i + 1} row={r} apps={apps} platformsOf={platformsOf} users={eligible(r.app_id)} locked={!!r.created || !!creating} onChange={(p) => update(r.key, p)} onRemove={() => remove(r.key)} eligible={eligible} />
            ))}
          </ol>
        )}
      </div>
    </Sheet>
  );
}

function DraftCard({
  n,
  row,
  apps,
  platformsOf,
  users,
  locked,
  onChange,
  onRemove,
  eligible,
}: {
  n: number;
  row: Row;
  apps: AppOverview[];
  platformsOf: (appId: string) => Platform[];
  users: UserBrief[];
  locked: boolean;
  onChange: (p: Partial<Row>) => void;
  onRemove: () => void;
  eligible: (appId: string) => UserBrief[];
}) {
  const done = !!row.created;
  return (
    <li className={cn("overflow-hidden rounded-xl border bg-surface", done ? "border-emerald-200 bg-emerald-50/40" : row.error ? "border-red-300" : "border-line")}>
      <div className="flex items-start gap-2 px-3 pt-3 sm:gap-3 sm:px-4">
        <span className={cn("mt-2 grid size-5 shrink-0 place-items-center rounded-full text-[11px] font-semibold sm:size-6 sm:text-[11.5px]", done ? "bg-emerald-600 text-white" : "bg-canvas text-ink-muted ring-1 ring-inset ring-line")}>
          {done ? <IconCheck size={12} /> : n}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <input
            value={row.title}
            onChange={(e) => onChange({ title: e.target.value })}
            maxLength={LIMITS.title}
            disabled={locked}
            placeholder="Task title"
            aria-label={`Task ${n} title`}
            className={cn(controlClass, "h-9 border-transparent px-2 text-[14px] font-semibold hover:border-line focus:border-ink disabled:bg-transparent disabled:text-ink", !row.title.trim() && "border-red-300")}
          />
          <textarea
            value={row.description}
            onChange={(e) => onChange({ description: e.target.value })}
            maxLength={LIMITS.description}
            disabled={locked}
            rows={Math.min(6, Math.max(2, Math.ceil(row.description.length / 45)))}
            placeholder="Details (optional)"
            aria-label={`Task ${n} details`}
            className={cn(controlClass, "max-h-48 resize-none border-transparent px-2 py-1.5 text-[13px] leading-relaxed text-ink-muted [field-sizing:content] hover:border-line focus:border-ink disabled:bg-transparent")}
          />
          {row.heard && (
            <p className="flex items-start gap-1.5 px-2 text-[11.5px] text-ink-subtle" title="What was said for this task">
              <IconMic size={11} className="mt-0.5 shrink-0" />
              <span className="min-w-0 italic">“{row.heard}”</span>
            </p>
          )}
        </div>
        {!locked && (
          <button type="button" onClick={onRemove} className="tap -mr-1 mt-1 shrink-0 rounded-md p-2 text-ink-subtle sm:mr-0 hover:bg-canvas hover:text-red-600" aria-label={`Remove task ${n}`} title="Remove">
            <IconX size={14} />
          </button>
        )}
      </div>

      {done ? (
        <p className="px-3 pb-3 pt-1 text-[12px] text-emerald-700 sm:pl-[3.25rem]">
          Created as{" "}
          <a href={`/tasks/${row.created!.id}`} target="_blank" rel="noreferrer" className="font-semibold underline underline-offset-2">
            T-{row.created!.number}
          </a>
        </p>
      ) : (
        <div className="flex flex-col gap-2.5 px-3 pb-3 pt-2.5 sm:pb-3.5 sm:pl-[3.25rem] sm:pr-4">
          <TaskKind row={row} apps={apps} platformsOf={platformsOf} locked={locked} eligible={eligible} onChange={onChange} />
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,8.5rem)_minmax(0,9.5rem)]">
            <div className="col-span-2 min-w-0 sm:col-span-1">
              <PeoplePicker users={users} value={row.assignee_ids} onChange={(ids) => onChange({ assignee_ids: ids })} max={LIMITS.assigneesPerTask} placeholder="Assign people…" />
            </div>
            <div className="min-w-0" title="Type">
              <Dropdown value={row.type} onChange={(v) => onChange({ type: v as TaskType })} options={TYPE_OPTIONS} disabled={locked} />
            </div>
            <div className="min-w-0">
              <DateInput value={row.due} onChange={(v) => onChange({ due: v })} placeholder="Due date" />
            </div>
          </div>
          {row.error && (
            <p className="flex items-start gap-1.5 text-[12px] text-red-600">
              <IconAlert size={13} className="mt-0.5 shrink-0" /> {row.error}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * What the task is: General (not released; an app only as its topic) or App task (ships in that
 * app's next release on the chosen platforms, tracked in its release log).
 */
function TaskKind({
  row,
  apps,
  platformsOf,
  locked,
  eligible,
  onChange,
}: {
  row: Row;
  apps: AppOverview[];
  platformsOf: (appId: string) => Platform[];
  locked: boolean;
  eligible: (appId: string) => UserBrief[];
  onChange: (p: Partial<Row>) => void;
}) {
  const app = apps.find((a) => a.id === row.app_id);
  const onPlatforms = platformsOf(row.app_id);
  // People who can't work on the new app drop out (the server refuses them).
  const setApp = (id: string, extra: Partial<Row> = {}) => {
    const ok = new Set(eligible(id).map((u) => u.id));
    onChange({ app_id: id, platforms: platformsOf(id), assignee_ids: row.assignee_ids.filter((x) => ok.has(x)), ...extra });
  };
  const setScope = (s: Row["scope"]) => {
    if (s === row.scope) return;
    // An app task needs an app: keep the one chosen, or the only one there is.
    if (s === "app" && !row.app_id && apps.length === 1) return setApp(apps[0].id, { scope: s });
    onChange({ scope: s, platforms: platformsOf(row.app_id) });
  };
  const togglePlatform = (p: Platform) => onChange({ platforms: row.platforms.includes(p) ? row.platforms.filter((x) => x !== p) : [...row.platforms, p] });
  const chip = (on: boolean, off: boolean) =>
    cn("inline-flex h-8 items-center gap-1 rounded-md px-2.5 text-[12px] font-semibold ring-1 ring-inset transition-colors", on ? "bg-ink text-on-ink ring-ink" : "bg-surface text-ink-muted ring-line hover:text-ink", off && "cursor-not-allowed opacity-40 hover:text-ink-muted");
  const needApp = row.scope === "app" && !row.app_id;
  const needPlatform = row.scope === "app" && !!row.app_id && !row.platforms.length;

  return (
    <div className="rounded-lg border border-line/80 bg-canvas/40 p-2 sm:p-2.5">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        {apps.length ? (
          <Segmented
            size="sm"
            value={row.scope}
            onChange={(v) => !locked && setScope(v)}
            options={[
              { value: "general", label: "General task" },
              { value: "app", label: "App task" },
            ]}
            aria-label="General or app task"
            className="w-full sm:w-auto [&>button]:flex-1"
          />
        ) : (
          <span className="shrink-0 text-[12px] font-semibold text-ink">General task</span>
        )}
        {apps.length > 0 && (
          <div className="min-w-0 flex-1">
            <Dropdown
              value={row.app_id}
              onChange={(v) => setApp(v)}
              options={row.scope === "app" ? [{ value: GENERAL, label: "Pick the app…" }, ...apps.map((a) => ({ value: a.id, label: a.name }))] : [{ value: GENERAL, label: "No app (team-wide)" }, ...apps.map((a) => ({ value: a.id, label: `About ${a.name}` }))]}
              disabled={locked}
            />
          </div>
        )}
      </div>

      {row.scope === "app" && app && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="mr-0.5 text-[11.5px] text-ink-subtle">Ships on</span>
          <button type="button" disabled={locked || !app.has_android} onClick={() => togglePlatform("android")} aria-pressed={row.platforms.includes("android")} className={chip(row.platforms.includes("android"), !app.has_android)} title={app.has_android ? "Android" : "Not on Android"}>
            <IconAndroid size={12} /> Android
          </button>
          <button type="button" disabled={locked || !app.has_ios} onClick={() => togglePlatform("ios")} aria-pressed={row.platforms.includes("ios")} className={chip(row.platforms.includes("ios"), !app.has_ios)} title={app.has_ios ? "iOS" : "Not on iOS"}>
            <IconApple size={12} /> iOS
          </button>
          {!onPlatforms.length && <span className="basis-full text-[11.5px] text-red-600">This app has no platform yet — set one under Apps.</span>}
        </div>
      )}

      <p className={cn("mt-2 text-[11.5px] leading-snug", needApp || needPlatform ? "text-red-600" : "text-ink-subtle")}>
        {row.scope === "app"
          ? needApp
            ? "Pick the app this task ships in."
            : needPlatform
              ? "Pick at least one platform."
              : `Goes into ${app?.name ?? "the app"}'s next release (${row.platforms.map((p) => (p === "ios" ? "iOS" : "Android")).join(" + ")}) and is tracked in its release log.`
          : app
            ? `Not released — listed under ${app.name} as a general task (research, testing, design, follow-up…).`
            : "Not released and not tied to an app — a team-wide task."}
      </p>
    </div>
  );
}

/* ---------------- the recorder ---------------- */

function Recorder({ busy, onDone }: { busy: boolean; onDone: (b: Blob) => void }) {
  const [state, setState] = useState<"idle" | "starting" | "recording">("idle");
  const [sec, setSec] = useState(0);
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const stream = useRef<MediaStream | null>(null);
  const ctx = useRef<AudioContext | null>(null);
  const timer = useRef<number | null>(null);
  const raf = useRef<number | null>(null);
  const cancelled = useRef(false);
  const heardSound = useRef(false);

  const cleanup = useCallback(() => {
    if (timer.current) window.clearInterval(timer.current);
    if (raf.current) cancelAnimationFrame(raf.current);
    timer.current = raf.current = null;
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    void ctx.current?.close().catch(() => {});
    ctx.current = null;
    setLevel(0);
  }, []);
  useEffect(
    () => () => {
      cancelled.current = true;
      if (rec.current?.state === "recording") rec.current.stop();
      cleanup();
    },
    [cleanup],
  );

  async function start() {
    setError(null);
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) return setError("This browser can't record sound — use Chrome, Edge or Safari, or paste notes instead.");
    setState("starting");
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      stream.current = s;
      const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((t) => MediaRecorder.isTypeSupported(t));
      const r = new MediaRecorder(s, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 32_000 });
      chunks.current = [];
      cancelled.current = false;
      heardSound.current = false;
      r.ondataavailable = (e) => e.data.size && chunks.current.push(e.data);
      r.onstop = () => {
        cleanup();
        setState("idle");
        if (cancelled.current) return;
        const blob = new Blob(chunks.current, { type: (r.mimeType || mime || "audio/webm").split(";")[0] });
        if (!heardSound.current) return setError("No sound reached the microphone — check that the right microphone is on, then try again.");
        onDone(blob);
      };
      r.start(1000);
      rec.current = r;
      // Live level, so it's clear the microphone hears you.
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ac = new AC();
      ctx.current = ac;
      const an = ac.createAnalyser();
      an.fftSize = 512;
      ac.createMediaStreamSource(s).connect(an);
      const buf = new Uint8Array(an.fftSize);
      const tick = () => {
        an.getByteTimeDomainData(buf);
        let peak = 0;
        for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
        const l = Math.min(1, peak / 64);
        if (l > 0.08) heardSound.current = true;
        setLevel(l);
        raf.current = requestAnimationFrame(tick);
      };
      tick();
      const t0 = Date.now();
      setSec(0);
      timer.current = window.setInterval(() => {
        const s2 = (Date.now() - t0) / 1000;
        setSec(s2);
        if (s2 >= MAX_SEC && rec.current?.state === "recording") rec.current.stop();
      }, 250);
      setState("recording");
    } catch (e) {
      cleanup();
      setState("idle");
      setError((e as Error)?.name === "NotAllowedError" ? "The microphone is blocked — allow it in the browser's address bar, then try again." : "Couldn't start the microphone — check it's connected, then try again.");
    }
  }
  const stop = () => rec.current?.state === "recording" && rec.current.stop();
  const discard = () => {
    cancelled.current = true;
    stop();
  };

  const recording = state === "recording";
  const bars = 24;
  return (
    <div className="flex flex-col items-center gap-4 px-4 py-6 text-center">
      {busy ? (
        <>
          <span className="grid size-16 place-items-center rounded-full bg-canvas ring-1 ring-inset ring-line">
            <Spinner />
          </span>
          <div>
            <p className="text-[14px] font-semibold text-ink">Reading your tasks…</p>
            <p className="mt-0.5 text-[12px] text-ink-subtle">This takes up to a minute. Keep this open.</p>
          </div>
        </>
      ) : (
        <>
          <button
            type="button"
            onClick={recording ? stop : start}
            disabled={state === "starting"}
            aria-label={recording ? "Stop and read the tasks" : "Start speaking"}
            className={cn(
              "relative grid size-16 place-items-center rounded-full shadow-sm transition-[transform,background-color] active:scale-95 disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink/40",
              recording ? "bg-red-600 text-white hover:bg-red-700" : "bg-ink text-on-ink hover:bg-ink-hover",
            )}
          >
            {recording && <span className="absolute inset-0 animate-ping rounded-full bg-red-500/30" aria-hidden />}
            {recording ? <span className="size-5 rounded-[4px] bg-white" /> : state === "starting" ? <Spinner /> : <IconMic size={24} />}
          </button>

          {recording ? (
            <>
              <div className="flex h-8 items-center gap-[3px]" aria-hidden>
                {Array.from({ length: bars }, (_, i) => {
                  const shape = 1 - Math.abs(i - (bars - 1) / 2) / (bars / 2);
                  const h = 4 + Math.round(level * 28 * (0.35 + 0.65 * shape) * (0.75 + ((i * 37) % 10) / 40));
                  return <span key={i} className="w-[3px] rounded-full bg-red-500/80 transition-[height] duration-75" style={{ height: `${h}px` }} />;
                })}
              </div>
              <div>
                <p className="font-mono text-[15px] font-semibold tabular-nums text-ink">
                  {mmss(sec)} <span className="font-normal text-ink-subtle">/ {mmss(MAX_SEC)}</span>
                </p>
                <p className="mt-0.5 text-[12px] text-ink-subtle">Speak the tasks one by one. Tap the button when you&apos;re done.</p>
              </div>
              <div className="flex gap-2">
                <Button variant="secondary" size="sm" onClick={discard}>
                  Discard
                </Button>
                <Button size="sm" onClick={stop}>
                  <IconCheck size={14} /> Done — read tasks
                </Button>
              </div>
            </>
          ) : (
            <>
              <div>
                <p className="text-[14px] font-semibold text-ink">Tap to speak the tasks</p>
                <p className="mt-0.5 text-[12px] text-ink-subtle">Gujarati, English or both · up to 10 minutes</p>
              </div>
              <ul className="w-full max-w-md space-y-1.5 rounded-lg bg-canvas/70 px-4 py-3 text-left text-[12px] text-ink-muted">
                <li>
                  <span className="font-medium text-ink">One task at a time:</span> who, what, which app, by when.
                </li>
                <li className="italic text-ink-subtle">“Yashbhai, InOut ma offline punching add karvanu chhe, Friday sudhi.”</li>
                <li>
                  <span className="font-medium text-ink">Pause between tasks</span> — each becomes its own line to check.
                </li>
              </ul>
            </>
          )}
        </>
      )}
      {error && (
        <p className="flex max-w-md items-start gap-1.5 rounded-md bg-red-50 px-3 py-2 text-left text-[12px] text-red-700">
          <IconAlert size={13} className="mt-0.5 shrink-0" /> {error}
        </p>
      )}
    </div>
  );
}
