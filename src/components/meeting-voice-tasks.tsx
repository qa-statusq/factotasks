"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import type { ActionDraft, TaskDraft } from "@/lib/task-drafts";
import { ZohoChip } from "@/components/ui/task-chips";
import { DUP_MAX_ITEMS, type SameTask } from "@/lib/task-dup";
import { SameTaskCard, checkSame, takeTask } from "@/components/same-task";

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
  /** Zoho task IDs said / written for it (removable before it is made). */
  zoho_ids?: string[];
  /** Set once created (the row is then locked). */
  created?: { id: string; number: number; existing?: boolean };
  /** The task it already is (null = checked, none; missing = not checked yet). Waits for a choice. */
  same?: SameTask | null;
  /** Came back from this device's saved list (checked against the meeting's tasks before it is offered again). */
  restored?: boolean;
  /** Made from a recording's action item: which one (so it is never offered twice). */
  ref?: string;
  error?: string;
}

interface MeetingRef {
  id: string;
  title: string;
  series_id: string | null;
  app_ids?: string[] | null;
}

/** "voice": spoken / pasted tasks; "actions": the recording's action items. Each keeps its own list. */
export type DraftSource = "voice" | "actions";

const newKey = () => Math.random().toString(36).slice(2, 10);
const storeKey = (id: string, source: DraftSource) => (source === "actions" ? `ft-action-tasks:${id}` : `ft-voice-tasks:${id}`);
/** The tasks still to create, kept on this device (written at once — the sheet may close in the same moment). */
function saveOpen(meetingId: string, list: Row[], source: DraftSource) {
  try {
    const open = list.filter((r) => !r.created);
    if (open.length) localStorage.setItem(storeKey(meetingId, source), JSON.stringify(open));
    else localStorage.removeItem(storeKey(meetingId, source));
  } catch {
    /* private mode: the list just isn't kept */
  }
}

/**
 * Action items already handled on this device: `done` = made into a task (never offered again),
 * `skipped` = removed from the list (can be brought back).
 */
interface Handled {
  done: string[];
  skipped: string[];
}
const handledKey = (id: string) => `ft-action-tasks-handled:${id}`;
export function readHandled(meetingId: string): Handled {
  try {
    const h = JSON.parse(localStorage.getItem(handledKey(meetingId)) || "null") as Partial<Handled> | null;
    return { done: Array.isArray(h?.done) ? h.done : [], skipped: Array.isArray(h?.skipped) ? h.skipped : [] };
  } catch {
    return { done: [], skipped: [] };
  }
}
function writeHandled(meetingId: string, h: Handled) {
  try {
    // Bounded: a meeting never has more than a few hundred items.
    localStorage.setItem(handledKey(meetingId), JSON.stringify({ done: [...new Set(h.done)].slice(-500), skipped: [...new Set(h.skipped)].slice(-500) }));
  } catch {
    /* private mode */
  }
}
const markHandled = (meetingId: string, ref: string, as: keyof Handled) => {
  const h = readHandled(meetingId);
  writeHandled(meetingId, { done: as === "done" ? [...h.done, ref] : h.done.filter((x) => x !== ref), skipped: as === "skipped" ? [...h.skipped, ref] : h.skipped.filter((x) => x !== ref) });
};

const sameTitle = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

export function VoiceTasksSheet({
  meeting,
  seriesName,
  onClose,
  onCreated,
  source = "voice",
  actionDrafts,
}: {
  meeting: MeetingRef;
  seriesName: string | null;
  onClose: () => void;
  onCreated: () => void;
  /** "actions": the list starts from the recording's action items (`actionDrafts`); no speaking. */
  source?: DraftSource;
  actionDrafts?: ActionDraft[];
}) {
  const fromActions = source === "actions";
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
      const saved = JSON.parse(localStorage.getItem(storeKey(meeting.id, source)) || "null") as Row[] | null;
      return Array.isArray(saved)
        ? saved.filter((r) => !r.created).map((r) => ({ ...r, restored: true, same: undefined, scope: r.scope ?? (r.app_id ? "app" : "general"), platforms: r.platforms ?? ["android", "ios"], type: r.type ?? "feature" }))
        : [];
    } catch {
      return [];
    }
  });
  const [restored] = useState(rows.length > 0);
  useEffect(() => saveOpen(meeting.id, rows, source), [rows, meeting.id, source]);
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
  const [adding, setAdding] = useState(rows.length === 0 && !fromActions);
  const [reading, setReading] = useState(false);
  const [notes, setNotes] = useState("");
  const [creating, setCreating] = useState<null | { done: number; total: number }>(null);

  // Names (exactly as the server's people list writes them) → user ids, each once.
  const namesToIds = useCallback(
    (names: string[] | undefined) => {
      const out: string[] = [];
      for (const name of names ?? []) {
        const n = name.trim().toLowerCase();
        const u = allUsers.find((x) => [x.first_name, x.last_name].filter(Boolean).join(" ").toLowerCase() === n || (x.name ?? "").toLowerCase() === n || x.email?.split("@")[0].toLowerCase() === n);
        if (u && !out.includes(u.id)) out.push(u.id);
      }
      return out;
    },
    [allUsers],
  );
  const appToId = useCallback((name: string | null) => (name && apps.find((a) => a.name.toLowerCase() === name.toLowerCase())?.id) || defaultApp, [apps, defaultApp]);
  // The platforms an app is on (an app task ships on these unless some are switched off).
  const platformsOf = useCallback((appId: string): Platform[] => {
    const a = apps.find((x) => x.id === appId);
    return a ? [...(a.has_android ? (["android"] as const) : []), ...(a.has_ios ? (["ios"] as const) : [])] : [];
  }, [apps]);

  // Who can be assigned on an app task: the app's members (the server refuses others). A general task
  // (even one about an app) takes anyone — pass "" for it.
  const eligible = useCallback(
    (appId: string) => {
      if (!appId) return allUsers;
      const a = (appsData?.apps ?? []).find((x) => x.id === appId);
      const ok = new Set((a?.members ?? []).map((m) => m.user.id));
      return allUsers.filter((u) => ok.has(u.id));
    },
    [allUsers, appsData],
  );

  const toRow = useCallback(
    (d: TaskDraft & { ref?: string }): Row => {
      const app_id = appToId(d.app);
      const people = namesToIds(d.owners);
      // Everyone named stays on the task: an app task needs its people to be the app's members, so when
      // someone named isn't, the task becomes a general task about that app instead of losing them.
      const members = new Set(eligible(app_id).map((u) => u.id));
      const scope: Row["scope"] = d.kind === "app" && app_id && people.every((id) => members.has(id)) ? "app" : "general";
      return { key: newKey(), title: d.title, description: d.description, heard: d.heard, scope, app_id, platforms: platformsOf(app_id), type: d.type ?? "feature", assignee_ids: people, due: d.due ?? "", ...(d.zoho_ids?.length ? { zoho_ids: d.zoho_ids } : {}), ...(d.ref ? { ref: d.ref } : {}) };
    },
    [appToId, eligible, namesToIds, platformsOf],
  );

  function addDrafts(drafts: TaskDraft[]) {
    if (!drafts.length) {
      toast("No tasks were found in that — try saying who does what, one task at a time", "error");
      return;
    }
    setRows((rs) => [...rs, ...drafts.map(toRow)]);
    setAdding(false);
    toast(`${drafts.length} task${drafts.length === 1 ? "" : "s"} found — check them, then create`);
  }

  // Action items: the list starts with every item not yet handled on this device (once people and
  // apps are loaded, so owners and apps resolve). A saved list from before keeps its edits.
  const [handled, setHandled] = useState<Handled>(() => (fromActions ? readHandled(meeting.id) : { done: [], skipped: [] }));
  const seeded = useRef(!fromActions);
  const [ready, setReady] = useState(!fromActions);
  useEffect(() => {
    if (seeded.current || !usersData || !appsData) return;
    const id = window.setTimeout(() => {
      if (seeded.current) return;
      seeded.current = true;
      const h = readHandled(meeting.id);
      const hide = new Set([...h.done, ...h.skipped]);
      setRows((rs) => {
        const have = new Set(rs.map((r) => r.ref).filter(Boolean));
        const titles = new Set(rs.map((r) => sameTitle(r.title)));
        const fresh = (actionDrafts ?? []).filter((d) => !hide.has(d.ref) && !have.has(d.ref) && !titles.has(sameTitle(d.title)));
        return fresh.length ? [...rs, ...fresh.map(toRow)] : rs;
      });
      setReady(true);
    }, 0);
    return () => window.clearTimeout(id);
  }, [usersData, appsData, actionDrafts, meeting.id, toRow]);
  const skippedDrafts = useMemo(() => {
    const inList = new Set(rows.map((r) => r.ref).filter(Boolean));
    const skipped = new Set(handled.skipped);
    return (actionDrafts ?? []).filter((d) => skipped.has(d.ref) && !inList.has(d.ref));
  }, [actionDrafts, handled.skipped, rows]);
  function bringBackSkipped() {
    const refs = new Set(skippedDrafts.map((d) => d.ref));
    const h = readHandled(meeting.id);
    const next = { done: h.done, skipped: h.skipped.filter((x) => !refs.has(x)) };
    writeHandled(meeting.id, next);
    setHandled(next);
    setRows((rs) => [...rs, ...skippedDrafts.map(toRow)]);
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
  const remove = (key: string) => {
    // A removed action item stays out of the list on this device (it can be brought back).
    const ref = rows.find((r) => r.key === key && !r.created)?.ref;
    if (ref) {
      markHandled(meeting.id, ref, "skipped");
      setHandled(readHandled(meeting.id));
    }
    setRows((rs) => rs.filter((r) => r.key !== key));
  };
  const open = rows.filter((r) => !r.created);
  // One that looks like an existing task is made only after "Create a new one anyway".
  const repeats = open.filter((r) => r.same);
  const pending = open.filter((r) => !r.same);

  // New rows are compared with the tasks there already are, all together, once each.
  const [checking, setChecking] = useState(false);
  const asked = useRef(new Set<string>());
  useEffect(() => {
    if (!usersData || !appsData) return;
    const todo = rows.filter((r) => !r.created && r.same === undefined && r.title.trim() && !asked.current.has(r.key)).slice(0, DUP_MAX_ITEMS);
    if (!todo.length || checking) return;
    const id = window.setTimeout(async () => {
      for (const r of todo) asked.current.add(r.key);
      setChecking(true);
      const found = await checkSame(todo.map((r) => ({ title: r.title, description: r.description, app_ids: r.app_id ? [r.app_id] : [] })), 25_000);
      if (found) {
        const by = new Map(todo.map((r, i) => [r.key, found[i] ?? null]));
        setRows((rs) => rs.map((r) => (by.has(r.key) && !r.created && r.same === undefined ? { ...r, same: by.get(r.key) } : r)));
      }
      setChecking(false);
    }, 0);
    return () => window.clearTimeout(id);
  }, [rows, usersData, appsData, checking]);

  const [using, setUsing] = useState<string | null>(null);
  async function takeExisting(r: Row, addIds: string[]) {
    if (!r.same || using || creating) return;
    setUsing(r.key);
    const same = r.same;
    const res = await takeTask(same.id, { title: r.title.trim(), description: r.description.trim(), add_ids: addIds, meeting_id: meeting.id, action_ref: r.ref });
    setUsing(null);
    if (!res.task) return toast(res.error ?? "Couldn't use that task", "error");
    if (r.ref) markHandled(meeting.id, r.ref, "done");
    setRows((rs) => rs.map((x) => (x.key === r.key ? { ...x, created: { id: same.id, number: same.number, existing: true }, same: null, error: undefined } : x)));
    onCreated();
    toast(`Using T-${same.number} — it is on this meeting's list`);
  }
  const noTitle = pending.filter((r) => !r.title.trim());
  const noApp = pending.filter((r) => r.scope === "app" && (!r.app_id || !r.platforms.length));
  const invalid = [...new Set([...noTitle, ...noApp])];

  async function createAll() {
    if (!pending.length || invalid.length || creating || checking || using) return;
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
        ...(r.zoho_ids?.length ? { zoho_ids: r.zoho_ids } : {}),
        series_id: meeting.series_id,
        origin_meeting_id: meeting.id,
        ...(r.ref ? { action_ref: r.ref, action_meeting_id: meeting.id } : {}),
      });
      if (res.ok && res.data?.task) {
        const t = res.data.task;
        const mark = (rs: Row[]) => rs.map((x) => (x.key === r.key ? { ...x, created: { id: t.id, number: t.number }, error: undefined } : x));
        list = mark(list);
        saveOpen(meeting.id, list, source); // at once: a created task must never be offered again
        if (r.ref) markHandled(meeting.id, r.ref, "done");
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
    toast(`${done} task${done === 1 ? "" : "s"} created in this meeting${repeats.length ? ` · ${repeats.length} still need${repeats.length === 1 ? "s" : ""} your choice` : ""}`);
    if (repeats.length) return; // the ones that may exist already stay on the list
    saveOpen(meeting.id, [], source);
    setRows([]);
    onClose();
  }

  async function close() {
    if (reading || creating) return;
    if (open.length && !(await confirm({ title: "Close the list?", message: `${open.length} task${open.length === 1 ? " is" : "s are"} not created yet. The list is kept on this device — open ${fromActions ? "Tasks from action items" : "Voice tasks"} again to finish it.`, confirmLabel: "Close" }))) return;
    onClose();
  }



  return (
    <Sheet
      title={fromActions ? "Tasks from action items" : "Voice tasks"}
      description={
        fromActions
          ? `The tasks the recording heard in ${seriesName || meeting.title}. Check each one, then create them all.`
          : `Speak or paste the tasks given in ${seriesName || meeting.title}. Check each one, then create them all.`
      }
      onClose={close}
      wide
      footer={
        pending.length > 0 ? (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <p className="min-w-0 flex-1 text-[12px] text-ink-subtle">
              {creating
                ? `Creating ${Math.min(creating.done + 1, creating.total)} of ${creating.total}…`
                : checking
                  ? "Checking which of these you already have as tasks…"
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
              <Button onClick={createAll} disabled={!!creating || reading || checking || !!using || !!invalid.length}>
                {creating || checking ? <Spinner /> : <IconCheck size={15} />} {checking ? "Checking…" : `Create ${pending.length} task${pending.length === 1 ? "" : "s"}`}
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

        {fromActions && rows.length === 0 ? (
          <div className="rounded-xl border border-line bg-canvas/50 px-4 py-6 text-center">
            <p className="text-[13.5px] font-semibold text-ink">{ready ? "Nothing left to create" : "Loading…"}</p>
            {ready && <p className="mt-1 text-[12.5px] text-ink-subtle">Every task the recording heard is already a task of this meeting, or was removed from this list.</p>}
            {skippedDrafts.length > 0 && (
              <Button variant="secondary" size="sm" className="mt-3" onClick={bringBackSkipped}>
                Bring back {skippedDrafts.length} removed
              </Button>
            )}
          </div>
        ) : !fromActions && (adding || rows.length === 0) ? (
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
              {repeats.length > 0 && <span className="font-normal text-ink-subtle"> · {repeats.length} may already exist</span>}
              {rows.length > open.length && <span className="font-normal text-ink-subtle"> · {rows.length - open.length} done</span>}
            </p>
            {fromActions ? (
              skippedDrafts.length > 0 && (
                <Button variant="secondary" size="sm" onClick={bringBackSkipped} disabled={!!creating} title="Put the action items you removed back on the list">
                  Bring back {skippedDrafts.length} removed
                </Button>
              )
            ) : (
              <Button variant="secondary" size="sm" onClick={() => setAdding(true)} disabled={!!creating}>
                <IconMic size={13} /> Add more
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              disabled={!!creating}
              onClick={() => setRows((rs) => [...rs, { key: newKey(), title: "", description: "", heard: "", scope: "general", app_id: defaultApp, platforms: platformsOf(defaultApp), type: "feature", assignee_ids: [], due: "", same: null }])}
            >
              <IconPlus size={13} /> Blank task
            </Button>
          </div>
        )}

        {rows.length > 0 && (
          <ol className="flex flex-col gap-3">
            {rows.map((r, i) => (
              <DraftCard key={r.key} n={i + 1} row={r} heardLabel={fromActions ? "What the recording heard" : "What was said for this task"} apps={apps} platformsOf={platformsOf} users={eligible(r.scope === "app" ? r.app_id : "")} locked={!!r.created || !!creating} onChange={(p) => update(r.key, p)} onRemove={() => remove(r.key)} eligible={eligible} people={allUsers} using={using === r.key} onUse={(ids) => void takeExisting(r, ids)} />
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
  heardLabel,
  apps,
  platformsOf,
  users,
  locked,
  onChange,
  onRemove,
  eligible,
  people,
  using,
  onUse,
}: {
  n: number;
  row: Row;
  heardLabel: string;
  apps: AppOverview[];
  platformsOf: (appId: string) => Platform[];
  users: UserBrief[];
  locked: boolean;
  onChange: (p: Partial<Row>) => void;
  onRemove: () => void;
  eligible: (appId: string) => UserBrief[];
  people: UserBrief[];
  using: boolean;
  onUse: (addIds: string[]) => void;
}) {
  const done = !!row.created;
  // Looks like an existing task: only that choice is shown; the rest of the form comes with "Create a new one anyway".
  const same = !done && row.same ? row.same : null;
  const label = "mb-1 block text-[11.5px] font-medium text-ink-muted";
  return (
    <li className={cn("overflow-hidden rounded-xl border bg-surface", done ? "border-emerald-200 bg-emerald-50/40" : row.error ? "border-red-300" : "border-line")}>
      <div className={cn("flex items-center gap-2 border-b px-3 py-1.5 sm:px-4", done ? "border-emerald-200/70" : "border-line/70 bg-canvas/40")}>
        <span className={cn("grid size-5 shrink-0 place-items-center rounded-full text-[11px] font-semibold", done ? "bg-emerald-600 text-white" : "bg-surface text-ink-muted ring-1 ring-inset ring-line")}>
          {done ? <IconCheck size={12} /> : n}
        </span>
        <span className="min-w-0 flex-1 text-[12px] font-medium text-ink-muted">
          Task {n}
          {done && (
            <span className="text-emerald-700">
              {" "}· {row.created!.existing ? "already there as" : "created as"}{" "}
              <a href={`/tasks/${row.created!.id}`} target="_blank" rel="noreferrer" className="font-semibold underline underline-offset-2">
                T-{row.created!.number}
              </a>
            </span>
          )}
        </span>
        {!locked && (
          <button type="button" onClick={onRemove} className="tap -mr-1.5 shrink-0 rounded-md p-1.5 text-ink-subtle hover:bg-canvas hover:text-red-600" aria-label={`Remove task ${n}`} title="Remove">
            <IconX size={14} />
          </button>
        )}
      </div>

      <div className="flex flex-col gap-3 px-3 pt-3 sm:px-4 sm:pt-3.5">
        <div>
          <label htmlFor={`vt-title-${row.key}`} className={label}>
            Title
          </label>
          <input
            id={`vt-title-${row.key}`}
            value={row.title}
            onChange={(e) => onChange({ title: e.target.value })}
            maxLength={LIMITS.title}
            disabled={locked}
            placeholder="What has to be done"
            className={cn(controlClass, "h-10 text-[14.5px] font-semibold disabled:bg-transparent disabled:text-ink", !row.title.trim() && !locked && "border-red-300")}
          />
        </div>
        {same && <SameTaskCard same={same} people={people.filter((p) => row.assignee_ids.includes(p.id)).map((p) => ({ id: p.id, name: p.name }))} busy={using} onUse={onUse} onCreate={() => onChange({ same: null })} />}
        {!same && <div>
          <label htmlFor={`vt-desc-${row.key}`} className={label}>
            Details <span className="font-normal text-ink-subtle">(optional)</span>
          </label>
          <GrowingTextarea
            id={`vt-desc-${row.key}`}
            value={row.description}
            onChange={(v) => onChange({ description: v })}
            maxLength={LIMITS.description}
            disabled={locked}
            placeholder="Which screen, what exactly, anything that was said about it"
          />
        </div>}
        {!same && row.heard && (
          <p className="flex items-start gap-1.5 rounded-md bg-canvas/60 px-2.5 py-1.5 text-[12px] leading-snug text-ink-subtle" title={heardLabel}>
            <IconMic size={12} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words italic">“{row.heard}”</span>
          </p>
        )}
        {!same && !!row.zoho_ids?.length && (
          <div className="flex flex-wrap items-center gap-1.5">
            {row.zoho_ids.map((z) => (
              <ZohoChip key={z} id={z} onRemove={locked ? undefined : () => onChange({ zoho_ids: row.zoho_ids!.filter((x) => x !== z) })} />
            ))}
          </div>
        )}
      </div>

      {done || same ? (
        <div className="pb-3" />
      ) : (
        <div className="flex flex-col gap-2.5 px-3 pb-3 pt-3 sm:px-4 sm:pb-4">
          <TaskKind row={row} apps={apps} platformsOf={platformsOf} locked={locked} eligible={eligible} onChange={onChange} />
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,9rem)_minmax(0,10rem)]">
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

/** A textarea at least three lines tall that grows with its text (scrolls past ~16 lines). */
function GrowingTextarea({ id, value, onChange, maxLength, disabled, placeholder }: { id: string; value: string; onChange: (v: string) => void; maxLength: number; disabled: boolean; placeholder: string }) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const fit = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`; // + the borders
  }, []);
  useLayoutEffect(fit, [value, fit]);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // A narrower or wider sheet re-wraps the text.
    let w = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth !== w) {
        w = el.clientWidth;
        fit();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);
  return (
    <textarea
      ref={ref}
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      maxLength={maxLength}
      disabled={disabled}
      rows={3}
      placeholder={placeholder}
      className={cn(controlClass, "block min-h-[5.5rem] max-h-[26rem] resize-none overflow-y-auto px-3 py-2 text-[13.5px] leading-relaxed disabled:bg-transparent")}
    />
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
  // On an APP task, people who can't work on the app drop out (the server refuses them); a general
  // task (even about an app) keeps everyone.
  const keepFor = (scope: Row["scope"], id: string) => {
    if (scope !== "app") return row.assignee_ids;
    const ok = new Set(eligible(id).map((u) => u.id));
    return row.assignee_ids.filter((x) => ok.has(x));
  };
  const setApp = (id: string, extra: Partial<Row> = {}) => {
    const scope = extra.scope ?? row.scope;
    onChange({ app_id: id, platforms: platformsOf(id), assignee_ids: keepFor(scope, id), ...extra });
  };
  const setScope = (s: Row["scope"]) => {
    if (s === row.scope) return;
    // An app task needs an app: keep the one chosen, or the only one there is.
    if (s === "app" && !row.app_id && apps.length === 1) return setApp(apps[0].id, { scope: s });
    onChange({ scope: s, platforms: platformsOf(row.app_id), assignee_ids: keepFor(s, row.app_id) });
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
