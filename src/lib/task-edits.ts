import { after } from "next/server";
import { getSupabase } from "./supabase";
import type { SessionUser } from "./auth";
import { logActivity } from "./activity";
import { adminIds, notifyUsers } from "./notify";
import { displayName } from "./name";
import { PLATFORM_META, PRIORITY_META, STATUS_META, TYPE_META, isTaskStatus, taskRef, type Priority, type TaskType } from "./domain";
import { sawRequest, REQUEST_CHANGED } from "./validate";
import { syncTargets, syncGeneralApps, loadOwnership, loadCard, validateTaskRefs, type TaskPatch } from "./tasks";
import { resyncShipStatus } from "./releases";
import { getSettings } from "./settings";
import { USER_BRIEF_COLS, embeddedUser } from "./users";
import type { TaskCard, TaskEditChange, TaskEditRequest } from "./types";

/**
 * Task edit requests (068): under any approval policy but "none", a MEMBER's change to a task's fields
 * waits for an admin; the task stays as it is. One waiting edit per task — a newer one is merged in.
 * Approving applies it exactly as an admin's own save (applyTaskEdit). Without 068 the callers fall
 * back to saving at once, as before.
 */

export const editsMissing = (e: unknown) => {
  const code = (e as { code?: string } | null)?.code;
  return code === "PGRST205" || code === "42P01";
};

export class EditConflict extends Error {}

type Ownership = NonNullable<Awaited<ReturnType<typeof loadOwnership>>>;

/* ------------------------------ applying ------------------------------- */

/**
 * Write a (validated) edit to the task: its columns, apps, people. A member's edit never applies a move
 * the approval policy guards (re-derived shipped status): that is filed as a status request.
 * Tells the newly assigned people (and admins about such a status request) after the response.
 */
export async function applyTaskEdit(actor: SessionUser, id: string, own: Ownership, patch: TaskPatch, assignees: string[] | undefined): Promise<{ card: TaskCard | null; fields: string[] }> {
  const sb = getSupabase();
  const { targets, general_app_ids, ...cols } = patch;
  if (Object.keys(cols).length) {
    const { error } = await sb.from("tasks").update(cols).eq("id", id);
    if (error) throw error;
  }
  // Becoming an app task clears its general apps; becoming a general task about apps clears its targets.
  let added: string[] = [];
  if (targets) await syncTargets(id, targets);
  if (general_app_ids) await syncGeneralApps(id, targets?.length ? [] : general_app_ids);
  else if (targets?.length) await syncGeneralApps(id, []);
  if (general_app_ids?.length && !targets) await syncTargets(id, []);
  if (assignees) {
    const next = new Set(assignees);
    const cur = new Set(own.assignee_ids);
    added = [...next].filter((x) => !cur.has(x));
    const removed = [...cur].filter((x) => !next.has(x));
    if (removed.length) {
      const { error } = await sb.from("task_assignees").delete().eq("task_id", id).in("user_id", removed);
      if (error) throw error;
    }
    if (added.length) {
      const { error } = await sb.from("task_assignees").upsert(added.map((uid) => ({ task_id: id, user_id: uid, assigned_by: actor.uid })), { onConflict: "task_id,user_id", ignoreDuplicates: true });
      if (error) throw error;
    }
  }
  // Apps changed: a removed app may have been a shipped one, so Partly released / Done that shipping set
  // is re-derived from what the task ships on now.
  const resynced = targets || general_app_ids?.length ? await resyncShipStatus([id], actor, "apps changed", actor.role === "admin" ? {} : { policy: (await getSettings(true)).approval_policy }) : [];
  const asked = resynced.find((r) => r.requested);
  const card = await loadCard(id);
  const who = displayName(actor.firstName, actor.lastName) || actor.email;
  const fields = [...Object.keys(patch), ...(assignees ? ["assignees"] : [])];
  after(async () => {
    if (asked && isTaskStatus(asked.to)) {
      await notifyUsers({ userIds: await adminIds(), kind: "task.requested", taskId: id, actorId: actor.uid, message: `${who} wants ${taskRef(own.number)} “${own.title}” marked ${STATUS_META[asked.to].label} — needs your approval` });
    }
    if (added.length) await notifyUsers({ userIds: added, kind: "task.assigned", taskId: id, actorId: actor.uid, message: `${who} assigned you ${taskRef(own.number)} “${own.title}”` });
  });
  return { card, fields };
}

/* ------------------------------ old vs new ------------------------------ */

export type Current = {
  title: string;
  description: string | null;
  type: string;
  priority: string;
  due_date: string | null;
  labels: string[];
  zoho_ids: string[];
  estimate_hours: number | null;
  series_id: string | null;
  origin_meeting_id: string | null;
  targets: string[]; // "appId:platform"
  general_app_ids: string[];
  assignees: string[];
};

async function currentOf(id: string): Promise<Current | null> {
  const sb = getSupabase();
  const [{ data: t, error }, { data: tg }, { data: ga }, { data: as }] = await Promise.all([
    sb.from("tasks").select("title, description, type, priority, due_date, labels, zoho_ids, estimate_hours, series_id, origin_meeting_id").eq("id", id).maybeSingle(),
    sb.from("task_targets").select("app_id, platform").eq("task_id", id),
    sb.from("task_general_apps").select("app_id").eq("task_id", id),
    sb.from("task_assignees").select("user_id").eq("task_id", id),
  ]);
  if (error) throw error;
  if (!t) return null;
  return {
    title: t.title as string,
    description: (t.description as string | null) ?? null,
    type: t.type as string,
    priority: t.priority as string,
    due_date: (t.due_date as string | null) ?? null,
    labels: (t.labels as string[] | null) ?? [],
    zoho_ids: (t.zoho_ids as string[] | null) ?? [],
    estimate_hours: t.estimate_hours == null ? null : Number(t.estimate_hours),
    series_id: (t.series_id as string | null) ?? null,
    origin_meeting_id: (t.origin_meeting_id as string | null) ?? null,
    targets: (tg ?? []).map((r) => `${r.app_id}:${r.platform}`),
    general_app_ids: (ga ?? []).map((r) => r.app_id as string),
    assignees: (as ?? []).map((r) => r.user_id as string),
  };
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && new Set([...a, ...b]).size === a.length;

/** The keys of `patch` (+ "assignees") whose value really differs from the task now. */
export function changedKeys(cur: Current, patch: TaskPatch, assignees: string[] | null | undefined): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    let same: boolean;
    if (k === "targets") same = sameSet((v as { app_id: string; platform: string }[]).map((t) => `${t.app_id}:${t.platform}`), cur.targets);
    else if (k === "labels" || k === "zoho_ids" || k === "general_app_ids") same = sameSet(v as string[], cur[k]);
    else if (k === "estimate_hours") same = (v == null ? null : Number(v)) === cur.estimate_hours;
    else same = (v ?? null) === ((cur as Record<string, unknown>)[k] ?? null);
    if (!same) out.push(k);
  }
  if (assignees && !sameSet(assignees, cur.assignees)) out.push("assignees");
  return out;
}

const LABELS: Record<string, string> = {
  title: "Title",
  description: "Description",
  type: "Type",
  priority: "Priority",
  due_date: "Due date",
  labels: "Labels",
  zoho_ids: "Zoho task IDs",
  estimate_hours: "Estimate",
  series_id: "Meeting series",
  origin_meeting_id: "Given in meeting",
  targets: "Apps & platforms",
  general_app_ids: "Apps (general task)",
  assignees: "Assigned to",
};

/** Old → new, in words (names for people, apps, series, meetings), one row per changed field. */
async function describe(cur: Current, patch: TaskPatch, assignees: string[] | null | undefined, keys: string[]): Promise<TaskEditChange[]> {
  const sb = getSupabase();
  const appIds = new Set<string>();
  const userIds = new Set<string>();
  const seriesIds = new Set<string>();
  const meetingIds = new Set<string>();
  for (const k of keys) {
    if (k === "targets") [...cur.targets.map((x) => x.split(":")[0]), ...(patch.targets ?? []).map((t) => t.app_id)].forEach((a) => appIds.add(a));
    if (k === "general_app_ids") [...cur.general_app_ids, ...(patch.general_app_ids ?? [])].forEach((a) => appIds.add(a));
    if (k === "assignees") [...cur.assignees, ...(assignees ?? [])].forEach((x) => userIds.add(x));
    if (k === "series_id") [cur.series_id, patch.series_id].forEach((x) => x && seriesIds.add(x));
    if (k === "origin_meeting_id") [cur.origin_meeting_id, patch.origin_meeting_id].forEach((x) => x && meetingIds.add(x));
  }
  const none = Promise.resolve({ data: [] as Record<string, unknown>[] });
  const [apps, users, series, meetings] = await Promise.all([
    appIds.size ? sb.from("apps").select("id, name").in("id", [...appIds]) : none,
    userIds.size ? sb.from("users").select(USER_BRIEF_COLS).in("id", [...userIds]) : none,
    seriesIds.size ? sb.from("meeting_series").select("id, name").in("id", [...seriesIds]) : none,
    meetingIds.size ? sb.from("meetings").select("id, title, held_at").in("id", [...meetingIds]) : none,
  ]);
  const appName = new Map(((apps.data ?? []) as Record<string, unknown>[]).map((a) => [a.id as string, a.name as string]));
  const userName = new Map(((users.data ?? []) as Record<string, unknown>[]).map((u) => { const b = embeddedUser(u); return [u.id as string, b ? displayName(b.first_name, b.last_name) || b.email : "Someone"]; }));
  const seriesName = new Map(((series.data ?? []) as Record<string, unknown>[]).map((s) => [s.id as string, s.name as string]));
  const meetingName = new Map(((meetings.data ?? []) as Record<string, unknown>[]).map((m) => [m.id as string, `${m.title as string} · ${String(m.held_at).slice(0, 10)}`]));
  const target = (k: string) => {
    const [a, p] = k.split(":");
    return `${appName.get(a) ?? "App"} · ${PLATFORM_META[p as "android" | "ios"]?.label ?? p}`;
  };
  const sorted = (xs: string[]) => [...xs].sort((a, b) => a.localeCompare(b));
  return keys.map((k): TaskEditChange => {
    const label = LABELS[k] ?? k;
    switch (k) {
      case "type":
        return { field: k, label, kind: "text", from: TYPE_META[cur.type as TaskType]?.label ?? cur.type, to: TYPE_META[patch.type as TaskType]?.label ?? patch.type ?? null };
      case "priority":
        return { field: k, label, kind: "text", from: PRIORITY_META[cur.priority as Priority]?.label ?? cur.priority, to: PRIORITY_META[patch.priority as Priority]?.label ?? patch.priority ?? null };
      case "due_date":
        return { field: k, label, kind: "date", from: cur.due_date, to: patch.due_date ?? null };
      case "estimate_hours":
        return { field: k, label, kind: "text", from: cur.estimate_hours == null ? null : `${cur.estimate_hours} h`, to: patch.estimate_hours == null ? null : `${patch.estimate_hours} h` };
      case "labels":
      case "zoho_ids":
        return { field: k, label, kind: "list", from: cur[k], to: (patch[k] as string[]) ?? [] };
      case "targets":
        return { field: k, label, kind: "list", from: sorted(cur.targets.map(target)), to: sorted((patch.targets ?? []).map((t) => target(`${t.app_id}:${t.platform}`))) };
      case "general_app_ids":
        return { field: k, label, kind: "list", from: sorted(cur.general_app_ids.map((a) => appName.get(a) ?? "App")), to: sorted((patch.general_app_ids ?? []).map((a) => appName.get(a) ?? "App")) };
      case "assignees":
        return { field: k, label, kind: "list", from: sorted(cur.assignees.map((x) => userName.get(x) ?? "Someone")), to: sorted((assignees ?? []).map((x) => userName.get(x) ?? "Someone")) };
      case "series_id":
        return { field: k, label, kind: "text", from: cur.series_id ? (seriesName.get(cur.series_id) ?? "A series") : null, to: patch.series_id ? (seriesName.get(patch.series_id) ?? "A series") : null };
      case "origin_meeting_id":
        return { field: k, label, kind: "text", from: cur.origin_meeting_id ? (meetingName.get(cur.origin_meeting_id) ?? "A meeting") : null, to: patch.origin_meeting_id ? (meetingName.get(patch.origin_meeting_id) ?? "A meeting") : null };
      default:
        return { field: k, label, kind: "text", from: ((cur as Record<string, unknown>)[k] as string | null) ?? null, to: ((patch as Record<string, unknown>)[k] as string | null) ?? null };
    }
  });
}

/* ------------------------------ requests ------------------------------- */

/**
 * File (or merge into the waiting) edit request. Only fields that really change are kept; an edit that
 * changes nothing any more drops the request. Returns the number of fields waiting.
 */
export async function fileTaskEdit(u: SessionUser, id: string, own: Ownership, patch: TaskPatch, assignees: string[] | undefined, note: string | null): Promise<number> {
  const sb = getSupabase();
  const { data: prev, error: pErr } = await sb.from("task_edit_requests").select("patch, assignees").eq("task_id", id).maybeSingle();
  if (pErr) throw pErr;
  const merged: TaskPatch = { ...((prev?.patch as TaskPatch | undefined) ?? {}), ...patch };
  const people = assignees ?? ((prev?.assignees as string[] | null) ?? undefined);
  const cur = await currentOf(id);
  if (!cur) throw new EditConflict("Task not found");
  const keys = changedKeys(cur, merged, people);
  if (!keys.length) {
    if (prev) await sb.from("task_edit_requests").delete().eq("task_id", id);
    return 0;
  }
  const kept = Object.fromEntries(keys.filter((k) => k !== "assignees").map((k) => [k, (merged as Record<string, unknown>)[k]]));
  const { error } = await sb.from("task_edit_requests").upsert({ task_id: id, patch: kept, assignees: keys.includes("assignees") ? people : null, note, requested_by: u.uid, requested_at: new Date().toISOString() }, { onConflict: "task_id" });
  if (error) throw error;
  const who = displayName(u.firstName, u.lastName) || u.email;
  const what = keys.map((k) => (LABELS[k] ?? k).toLowerCase()).join(", ");
  after(async () => {
    await logActivity({ action: "task.edit_request", entityType: "task", entityId: id, summary: `Asked to edit ${taskRef(own.number)} (${what})`, metadata: { number: own.number, fields: keys } });
    await notifyUsers({ userIds: await adminIds(), kind: "task.requested", taskId: id, actorId: u.uid, url: "/approvals", message: `${who} wants to edit ${taskRef(own.number)} “${own.title}” (${what}) — needs your approval` });
  });
  return keys.length;
}

/** How many edits wait (admins' badge). 0 without 068. */
export async function countTaskEdits(): Promise<number> {
  const { count, error } = await getSupabase().from("task_edit_requests").select("task_id", { count: "exact", head: true });
  return error ? 0 : (count ?? 0);
}

/** Waiting edits (all, or one task's), each with the task and its old → new rows. */
export async function listTaskEdits(taskId?: string): Promise<TaskEditRequest[]> {
  const sb = getSupabase();
  let q = sb.from("task_edit_requests").select(`task_id, patch, assignees, note, requested_at, requester:users!task_edit_requests_requested_by_fkey(${USER_BRIEF_COLS})`).order("requested_at", { ascending: true }).limit(200);
  if (taskId) q = q.eq("task_id", taskId);
  const { data, error } = await q;
  if (error) {
    if (editsMissing(error)) return [];
    throw error;
  }
  const rows = await Promise.all(
    ((data ?? []) as Record<string, unknown>[]).map(async (r): Promise<TaskEditRequest | null> => {
      const id = r.task_id as string;
      const [cur, card] = await Promise.all([currentOf(id), loadCard(id)]);
      if (!cur || !card) return null;
      const patch = (r.patch as TaskPatch) ?? {};
      const people = (r.assignees as string[] | null) ?? undefined;
      const keys = changedKeys(cur, patch, people);
      // An admin has since made the task look exactly as asked: nothing left to decide.
      if (!keys.length) {
        await sb.from("task_edit_requests").delete().eq("task_id", id).eq("requested_at", r.requested_at as string);
        return null;
      }
      return { task: card, changes: await describe(cur, patch, people, keys), note: (r.note as string | null) ?? null, requested_by: embeddedUser(r.requester), requested_at: r.requested_at as string };
    })
  );
  return rows.filter((r): r is TaskEditRequest => !!r);
}

/**
 * Decide a waiting edit. approve (admin): applied as an admin's save; reject (admin) / withdraw (the
 * member who asked, or an admin): dropped. The row is taken first, so two admins can't apply it twice;
 * a failed apply puts it back.
 */
export async function decideTaskEdit(u: SessionUser, taskId: string, action: "approve" | "reject" | "withdraw", note: string | null, seen?: unknown): Promise<{ mode: string; task: TaskCard | null }> {
  const sb = getSupabase();
  const { data: req } = await sb.from("task_edit_requests").select("task_id, patch, assignees, note, requested_by, requested_at").eq("task_id", taskId).maybeSingle();
  if (!req) throw new EditConflict("This edit was already decided — refresh to see the task");
  const isAdmin = u.role === "admin";
  if (action === "withdraw" ? req.requested_by !== u.uid && !isAdmin : !isAdmin) throw Object.assign(new Error(action === "withdraw" ? "Only the person who asked can withdraw this edit" : "Admin access required"), { status: 403 });
  if (action !== "withdraw" && !sawRequest(seen, req.requested_at as string)) throw new EditConflict(REQUEST_CHANGED);
  const own = await loadOwnership(taskId);
  if (!own) throw new EditConflict("Task not found");
  const { data: took, error: tErr } = await sb.from("task_edit_requests").delete().eq("task_id", taskId).eq("requested_at", req.requested_at as string).select("task_id");
  if (tErr) throw tErr;
  if (!took?.length) throw new EditConflict("This edit was already decided — refresh to see the task");
  const who = displayName(u.firstName, u.lastName) || u.email;
  const ref = taskRef(own.number);

  if (action !== "approve") {
    after(async () => {
      await logActivity({ action: action === "withdraw" ? "task.edit_withdraw" : "task.edit_reject", entityType: "task", entityId: taskId, summary: `${action === "withdraw" ? "Withdrew" : "Sent back"} the edit of ${ref}${note ? ` — ${note}` : ""}`, metadata: { number: own.number } });
      if (action === "reject") await notifyUsers({ userIds: [req.requested_by as string], kind: "task.rejected", taskId, actorId: u.uid, message: `${who} sent back your edit of ${ref} “${own.title}”${note ? ` — ${note}` : ""}` });
    });
    return { mode: action === "withdraw" ? "withdrawn" : "rejected", task: await loadCard(taskId) };
  }

  const patch = { ...((req.patch as TaskPatch) ?? {}) };
  const people = (req.assignees as string[] | null) ?? undefined;
  try {
    const refErr = await validateTaskRefs(patch, people, { id: taskId }, null);
    if (refErr) throw new EditConflict(refErr);
    const { card, fields } = await applyTaskEdit(u, taskId, own, patch, people);
    after(async () => {
      await logActivity({ action: "task.update", entityType: "task", entityId: taskId, summary: `Approved the edit of ${ref} (${fields.join(", ")})`, metadata: { number: own.number } });
      await notifyUsers({ userIds: [req.requested_by as string], kind: "task.approved", taskId, actorId: u.uid, message: `${who} approved your edit of ${ref} “${own.title}”` });
    });
    return { mode: "approved", task: card };
  } catch (e) {
    const { error } = await sb.from("task_edit_requests").insert(req);
    if (error) console.error("[task-edits] couldn't put the request back:", error);
    throw e;
  }
}
