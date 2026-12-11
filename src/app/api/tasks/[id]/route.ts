import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { ok, fail, serverError, readJsonObject, memberJson, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { isUuid } from "@/lib/validate";
import { STATUS_META, isTaskStatus, taskRef } from "@/lib/domain";
import { resyncShipStatus } from "@/lib/releases";
import { taskPatch, validateTaskRefs, syncTargets, loadOwnership, loadCard, involved, syncGeneralApps, autoOrigin, meetingNotHeldYet } from "@/lib/tasks";
import { canSeeTask, visibleAppIds } from "@/lib/visibility";
import { deleteFile } from "@/lib/google-drive";
import { canApprove, canChangeStatus, canDeleteTask, canEditTask } from "@/lib/task-access";
import { adminIds, notifyUsers } from "@/lib/notify";
import { getSettings } from "@/lib/settings";
import { displayName } from "@/lib/name";
import { USER_BRIEF_COLS, embedded, embeddedUser } from "@/lib/users";
import { memberSeriesIds, memberMeetingIds, canAccessSeries, canUseOriginMeeting } from "@/lib/series-access";
import { rateLimited } from "@/lib/rate-limit";
import type { TaskCard, TaskDetail } from "@/lib/types";

export const dynamic = "force-dynamic";

const NOTE_COLS = `id, kind, body, link_url, link_label, created_at, author:users!meeting_notes_created_by_fkey(${USER_BRIEF_COLS}), meeting:meetings(id, title, held_at, series_id)` as const;

/** Resolve a task id OR its human number (T-12 → /tasks/12) to the uuid. */
async function resolveId(idOrNumber: string): Promise<string | null> {
  if (isUuid(idOrNumber)) return idOrNumber.toLowerCase();
  const m = /^(?:T-?)?(\d{1,9})$/i.exec(idOrNumber);
  if (!m) return null;
  const { data } = await getSupabase().from("tasks").select("id").eq("number", Number(m[1])).maybeSingle();
  return (data?.id as string | undefined) ?? null;
}

/** Full task: card + description + timeline + comments + attachments + MOM
 * notes, and what THIS caller may do. Five independent reads in parallel. */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id: raw } = await params;
  const id = await resolveId(raw);
  if (!id) return fail("Task not found", 404);
  const sb = getSupabase();

  const isAdmin = u.role === "admin";
  const none = Promise.resolve({ data: [] as never[], error: null });
  // A task's meetings and minutes: admins see them all, a series member those of their series.
  const [seriesIds, oneTimeIds] = isAdmin ? [null, null] : await Promise.all([memberSeriesIds(u.uid), memberMeetingIds(u.uid)]);
  const meetingsVisible = isAdmin || (seriesIds?.length ?? 0) > 0 || (oneTimeIds?.length ?? 0) > 0;
  // A meeting this person may see: one of their series', or a one-time meeting they were added to.
  const inSeries = (sid: unknown, mid?: unknown) => isAdmin || (typeof sid === "string" ? !!seriesIds?.includes(sid) : typeof mid === "string" && !!oneTimeIds?.includes(mid));
  const [main, log, comments, attachments, notes, pins, visible, origin, removedFiles] = await Promise.all([
    sb.from("tasks").select(`task_card, description, created_by, status, approver:users!tasks_approved_by_fkey(${USER_BRIEF_COLS})`).eq("id", id).maybeSingle(),
    sb.from("task_status_log").select(`id, kind, from_status, to_status, note, created_at, actor:users(${USER_BRIEF_COLS})`).eq("task_id", id).order("created_at", { ascending: false }).limit(200),
    sb.from("task_comments").select(`id, body, created_at, edited_at, author:users(${USER_BRIEF_COLS})`).eq("task_id", id).order("created_at", { ascending: true }).limit(500),
    sb.from("task_attachments").select(`id, file_name, mime, size_bytes, width, height, created_at, uploader:users(${USER_BRIEF_COLS})`).eq("task_id", id).order("created_at", { ascending: true }),
    meetingsVisible ? sb.from("meeting_notes").select(NOTE_COLS).eq("task_id", id).order("created_at", { ascending: false }).limit(100) : none,
    meetingsVisible ? sb.from("meeting_tasks").select("created_at, meeting:meetings(id, title, held_at, status, series_id, series:meeting_series(name, color))").eq("task_id", id).order("created_at", { ascending: false }).limit(50) : none,
    canSeeTask(u, id),
    // (041) Read on its own and allowed to fail: the panel keeps working before migration 041 runs.
    meetingsVisible ? sb.from("tasks").select("origin:meetings!tasks_origin_meeting_id_fkey(id, title, held_at, series_id)").eq("id", id).maybeSingle() : Promise.resolve({ data: null, error: null }),
    // (065) Files the storage cleanup removed: their names stay on the task. Allowed to fail (before 065).
    sb.from("task_removed_files").select("attachment_id, file_name, size_bytes, removed_at").eq("task_id", id).order("removed_at", { ascending: true }).limit(200),
  ]);
  if (main.error) return serverError(main.error);
  if (!main.data || !visible) return fail("Task not found", 404);
  for (const r of [log, comments, attachments, notes, pins]) if (r.error) return serverError(r.error);

  const card = main.data.task_card as TaskCard;
  const ownership = { created_by: main.data.created_by as string | null, status: main.data.status as string, assignee_ids: card.assignees.map((a) => a.id) };
  const detail: TaskDetail = {
    ...card,
    description: (main.data.description as string | null) ?? null,
    approved_by: embeddedUser(main.data.approver),
    log: (log.data || []).map((r) => ({
      id: r.id as string,
      kind: r.kind as TaskDetail["log"][number]["kind"],
      from_status: (r.from_status as TaskCard["status"] | null) ?? null,
      to_status: (r.to_status as TaskCard["status"] | null) ?? null,
      note: (r.note as string | null) ?? null,
      created_at: r.created_at as string,
      actor: embeddedUser(r.actor),
    })),
    comments: (comments.data || []).map((r) => ({
      id: r.id as string,
      body: r.body as string,
      created_at: r.created_at as string,
      edited_at: (r.edited_at as string | null) ?? null,
      author: embeddedUser(r.author),
    })),
    attachments: (attachments.data || []).map((r) => ({
      id: r.id as string,
      file_name: r.file_name as string,
      mime: r.mime as string,
      size_bytes: r.size_bytes as number,
      width: (r.width as number | null) ?? null,
      height: (r.height as number | null) ?? null,
      created_at: r.created_at as string,
      uploaded_by: embeddedUser(r.uploader),
    })),
    removed_files: removedFiles.error ? [] : (removedFiles.data || []).map((r) => ({ id: r.attachment_id as string, file_name: r.file_name as string, size_bytes: Number(r.size_bytes ?? 0), removed_at: r.removed_at as string })),
    meeting_notes: (notes.data || []).filter((r) => { const mt = embedded<{ id?: string; series_id?: string | null }>(r.meeting); return inSeries(mt?.series_id, mt?.id); }).map((r) => ({
      id: r.id as string,
      kind: r.kind as TaskDetail["meeting_notes"][number]["kind"],
      body: r.body as string,
      link_url: (r.link_url as string | null) ?? null,
      link_label: (r.link_label as string | null) ?? null,
      created_at: r.created_at as string,
      author: embeddedUser(r.author),
      meeting: embedded<{ id: string; title: string; held_at: string }>(r.meeting) ?? { id: "", title: "Meeting", held_at: r.created_at as string },
    })),
    meetings: (pins.data || [])
      .map((r) => embedded<{ id: string; title: string; held_at: string; status: "open" | "finalized"; series_id?: string | null; series: unknown }>(r.meeting))
      .filter((m): m is NonNullable<typeof m> => !!m && inSeries(m.series_id, m.id))
      .map((m) => ({ id: m.id, title: m.title, held_at: m.held_at, status: m.status, series: embedded<{ name: string; color: string }>(m.series) }))
      .sort((a, b) => b.held_at.localeCompare(a.held_at)),
    origin_meeting: (() => {
      const om = origin.error ? null : embedded<{ id: string; title: string; held_at: string; series_id?: string | null }>((origin.data as { origin?: unknown } | null)?.origin);
      return om && inSeries(om.series_id, om.id) ? { id: om.id, title: om.title, held_at: om.held_at } : null;
    })(),
    can: {
      edit: canEditTask(u, ownership),
      delete: canDeleteTask(u, ownership),
      status: canChangeStatus(u, ownership),
      approve: canApprove(u),
    },
  };
  return memberJson(u, { task: detail });
}

/** Edit fields (admin, creator or assignee). Status changes go via /status. */
async function handlePATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const limited = await rateLimited(u.uid, "task-edit", 120, 60);
  if (limited) return limited;
  const { id: raw } = await params;
  const id = await resolveId(raw);
  if (!id) return fail("Task not found", 404);
  const own = await loadOwnership(id);
  if (!own) return fail("Task not found", 404);
  if (!canEditTask(u, own)) return fail("You can only edit tasks you created or are assigned to", 403);

  const b = await readJsonObject(req);
  const v = taskPatch(b, true);
  if ("error" in v) return fail(v.error);
  // A due date, once set, is the admins' to move: a member may add one to a task
  // that has none, never change or clear it. (Resending the same date is fine.)
  if (u.role !== "admin" && "due_date" in v.patch && own.due_date && v.patch.due_date !== own.due_date) {
    return fail("Only an admin can change the due date once it is set", 403);
  }
  if (Object.keys(v.patch).length === 0 && !v.assignees) return fail("Nothing to update");
  if (!(await canSeeTask(u, id))) return fail("Task not found", 404);
  if (v.patch.series_id && !(await canAccessSeries(u, v.patch.series_id))) return fail("You can attach a task only to a meeting series you take part in");
  if ("origin_meeting_id" in v.patch || v.patch.series_id) {
    // The form always sends the field. Unchanged → nothing to write; a link to a meeting this person
    // can't open (so their form showed none) is not theirs to clear.
    const { data: cur, error: curErr } = await getSupabase().from("tasks").select("origin_meeting_id, series_id").eq("id", id).maybeSingle();
    const was = curErr ? null : ((cur as { origin_meeting_id?: string | null } | null)?.origin_meeting_id ?? null);
    // Newly attached to a series whose meeting is already closed: given in that meeting (unless it already says where).
    if (!curErr && !was && v.patch.series_id && v.patch.series_id !== (cur as { series_id?: string | null } | null)?.series_id) {
      const auto = await autoOrigin(v.patch.series_id);
      if (auto) v.patch.origin_meeting_id = auto;
    }
    if (curErr || was === (v.patch.origin_meeting_id ?? null) || (was && !(await canUseOriginMeeting(u, was)))) delete v.patch.origin_meeting_id;
    else if (v.patch.origin_meeting_id && !(await canUseOriginMeeting(u, v.patch.origin_meeting_id))) return fail("You can only link a task to a meeting you take part in");
    else if (v.patch.origin_meeting_id && (await meetingNotHeldYet(v.patch.origin_meeting_id))) delete v.patch.origin_meeting_id;
  }
  const refErr = await validateTaskRefs(v.patch, v.assignees, { id }, await visibleAppIds(u));
  if (refErr) return fail(refErr);

  const sb = getSupabase();
  const { targets, general_app_ids, ...cols } = v.patch;
  if (Object.keys(cols).length) {
    const { error } = await sb.from("tasks").update(cols).eq("id", id);
    if (error) return serverError(error);
  }
  // Becoming an app task clears its general apps; becoming a general task about apps clears its targets.
  let added: string[] = [];
  try {
    if (targets) await syncTargets(id, targets);
    if (general_app_ids) await syncGeneralApps(id, targets?.length ? [] : general_app_ids);
    else if (targets?.length) await syncGeneralApps(id, []);
    if (general_app_ids?.length && !targets) await syncTargets(id, []);
    if (v.assignees) {
      const next = new Set(v.assignees);
      const cur = new Set(own.assignee_ids);
      added = [...next].filter((x) => !cur.has(x));
      const removed = [...cur].filter((x) => !next.has(x));
      if (removed.length) {
        const { error: e } = await sb.from("task_assignees").delete().eq("task_id", id).in("user_id", removed);
        if (e) throw e;
      }
      if (added.length) {
        const { error: e } = await sb.from("task_assignees").upsert(added.map((uid) => ({ task_id: id, user_id: uid, assigned_by: u.uid })), { onConflict: "task_id,user_id", ignoreDuplicates: true });
        if (e) throw e;
      }
    }
  } catch (e) {
    // A part of the edit that failed must not come back as saved.
    return serverError(e);
  }
  // Apps changed: a removed app may have been a shipped one, so Partly released / Done that
  // shipping set is re-derived from what the task ships on now.
  // A member's edit never applies a move the approval policy guards: it is filed as a request.
  const resynced = targets || general_app_ids?.length
    ? await resyncShipStatus([id], u, "apps changed", u.role === "admin" ? {} : { policy: (await getSettings(true)).approval_policy })
    : [];
  const asked = resynced.find((r) => r.requested);
  const card = await loadCard(id);
  const actor = displayName(u.firstName, u.lastName) || u.email;
  const fields = [...Object.keys(v.patch), ...(v.assignees ? ["assignees"] : [])];
  after(async () => {
    await logActivity({ action: "task.update", entityType: "task", entityId: id, summary: `Edited ${taskRef(own.number)} (${fields.join(", ")})`, metadata: { number: own.number } });
    if (asked && isTaskStatus(asked.to)) {
      await notifyUsers({
        userIds: await adminIds(),
        kind: "task.requested",
        taskId: id,
        actorId: u.uid,
        message: `${actor} wants ${taskRef(own.number)} “${own.title}” marked ${STATUS_META[asked.to].label} — needs your approval`,
      });
    }
    if (added.length) {
      await notifyUsers({ userIds: added, kind: "task.assigned", taskId: id, actorId: u.uid, message: `${actor} assigned you ${taskRef(own.number)} “${own.title}”` });
    }
  });
  return memberJson(u, { task: card });
}

/** Delete (admin; creator while still "todo"). */
/* ---- stored files of a deleted task ---- */
type StoredFile = { storage_path?: string | null; drive_file_id?: string | null; preview_file_id?: string | null };

/** Best effort, a few at a time, after the response: Drive files and any legacy bucket objects. */
async function removeStoredFiles(files: StoredFile[], tag: string): Promise<void> {
  const driveIds = files.flatMap((f) => [f.drive_file_id, f.preview_file_id]).filter((x): x is string => !!x);
  for (let i = 0; i < driveIds.length; i += 4) await Promise.all(driveIds.slice(i, i + 4).map((d) => deleteFile(d).catch(() => undefined)));
  // Only rows that really live in the legacy bucket (Drive-backed ones have no storage path).
  const paths = files.map((f) => f.storage_path).filter((p): p is string => !!p);
  if (paths.length) {
    const { error } = await getSupabase().storage.from("attachments").remove(paths);
    if (error) console.error(`[${tag}] attachment cleanup failed:`, error);
  }
}

async function handleDELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id: raw } = await params;
  const id = await resolveId(raw);
  if (!id) return fail("Task not found", 404);
  const own = await loadOwnership(id);
  if (!own) return fail("Task not found", 404);
  if (!canDeleteTask(u, own)) return fail("Only an admin can delete a task once work has started", 403);
  // The task row goes FIRST (its attachment rows cascade); the stored files are removed only once
  // that succeeded — a failed delete must never leave a task whose files are already gone.
  const sb = getSupabase();
  const { data: files, error: fErr } = await sb.from("task_attachments").select("storage_path, drive_file_id, preview_file_id").eq("task_id", id);
  if (fErr) return serverError(fErr);
  const { error } = await sb.from("tasks").delete().eq("id", id);
  if (error) return serverError(error);
  after(() => removeStoredFiles((files ?? []) as StoredFile[], "tasks"));
  after(() =>
    logActivity({ action: "task.delete", entityType: "task", entityId: id, summary: `Deleted ${taskRef(own.number)} “${own.title}”`, metadata: { number: own.number } })
  );
  // Involved people (minus the actor) hear about it.
  after(() =>
    notifyUsers({ userIds: involved(own), kind: "task.deleted", taskId: null, actorId: u.uid, message: `${displayName(u.firstName, u.lastName) || u.email} deleted ${taskRef(own.number)} “${own.title}”` })
  );
  return ok();
}

export const GET = withErrors(handleGET);
export const PATCH = withErrors(handlePATCH);
export const DELETE = withErrors(handleDELETE);
