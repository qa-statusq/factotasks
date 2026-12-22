import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, memberJson, readJsonObject, serverError, withErrors } from "@/lib/api";
import { getSupabase } from "@/lib/supabase";
import { cleanText, isUuid, parseUuidList } from "@/lib/validate";
import { LIMITS, TITLE_INPUT_MAX, taskRef } from "@/lib/domain";
import { canSeeTask } from "@/lib/visibility";
import { canEditTask } from "@/lib/task-access";
import { involved, loadCard, loadOwnership, meetingNotHeldYet, validateTaskRefs } from "@/lib/tasks";
import { applyTaskEdit } from "@/lib/task-edits";
import { loadMeeting } from "@/lib/meetings";
import { canAccessMeeting } from "@/lib/series-access";
import { reuseComment } from "@/lib/task-dup";
import { markItemTask } from "@/lib/transcript/mark-item";
import { logActivity } from "@/lib/activity";
import { notifyUsers } from "@/lib/notify";
import { displayName } from "@/lib/name";
import { rateLimited } from "@/lib/rate-limit";
import { istDate } from "@/lib/time";

export const dynamic = "force-dynamic";

/**
 * "Use this task" instead of creating a duplicate. Body: { title, description?, add_ids?, meeting_id?, action_ref? }.
 * What was new in the wording goes in as a comment; people asked for are added (anyone may add themselves, others
 * only by someone who may edit the task); with a meeting the task counts as given in it (070) and joins its series
 * when it has none, exactly as a new task would. The task itself is never reworded or reopened.
 */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Task not found", 404);
  const limited = await rateLimited(u.uid, "task-reuse", 60, 60);
  if (limited) return limited;
  const b = await readJsonObject(req);
  const title = (cleanText(b.title, TITLE_INPUT_MAX) ?? "").replace(/\s+/g, " ");
  const description = cleanText(b.description, LIMITS.description) ?? "";
  const asked = b.add_ids === undefined ? [] : parseUuidList(b.add_ids, LIMITS.assigneesPerTask);
  if (!asked) return fail("Those people can't be added");
  const [own, visible] = await Promise.all([loadOwnership(id), canSeeTask(u, id)]);
  if (!own || !visible) return fail("Task not found", 404);

  const meeting = isUuid(b.meeting_id) ? await loadMeeting(String(b.meeting_id)) : null;
  if (b.meeting_id && (!meeting || !(await canAccessMeeting(u, meeting)))) return fail("Meeting not found", 404);
  const meetingId = meeting ? (meeting.id as string) : null;

  // Checked before anything is written.
  const mayEdit = canEditTask(u, own);
  const add = asked.filter((x) => !own.assignee_ids.includes(x) && (mayEdit || x === u.uid));
  const next = [...own.assignee_ids, ...add];
  if (next.length > LIMITS.assigneesPerTask) return fail(`A task can have at most ${LIMITS.assigneesPerTask} people`);
  if (add.length) {
    const refErr = await validateTaskRefs({}, next, { id });
    if (refErr) return fail(refErr);
  }

  const sb = getSupabase();
  const { data: task, error: tErr } = await sb.from("tasks").select("title, description, series_id").eq("id", id).maybeSingle();
  if (tErr) return serverError(tErr);
  if (!task) return fail("Task not found", 404);

  if (meetingId && meeting) {
    const held = !(await meetingNotHeldYet(meetingId));
    const row = { meeting_id: meetingId, task_id: id, added_by: u.uid };
    const pin = () => sb.from("meeting_tasks").upsert(row, { onConflict: "meeting_id,task_id", ignoreDuplicates: true });
    let link = held ? await sb.from("meeting_tasks").upsert({ ...row, given: true }, { onConflict: "meeting_id,task_id" }) : await pin();
    // Before 070 there is no such mark: the task is at least pinned to the meeting.
    if (link.error && held && /given/.test(link.error.message ?? "")) link = await pin();
    if (link.error) return serverError(link.error);
    if (meeting.series_id && !task.series_id) {
      const { error } = await sb.from("tasks").update({ series_id: meeting.series_id }).eq("id", id).is("series_id", null);
      if (error) return serverError(error);
    }
    await markItemTask(meetingId, b.action_ref, own.number);
  }
  if (add.length) await applyTaskEdit(u, id, own, {}, next);

  const body = reuseComment({
    title,
    description,
    existing: { title: task.title as string, description: (task.description as string | null) ?? null },
    meeting: meeting ? { title: meeting.title as string, day: istDate(meeting.held_at as string) } : null,
  }).slice(0, LIMITS.comment);
  if (body) {
    const { error } = await sb.from("task_comments").insert({ task_id: id, user_id: u.uid, body });
    if (error) return serverError(error);
  }
  const actor = displayName(u.firstName, u.lastName) || u.email;
  after(async () => {
    await logActivity({ action: "task.reuse", entityType: "task", entityId: id, summary: `Used ${taskRef(own.number)} instead of adding the same task again${meeting ? ` (“${meeting.title}”)` : ""}`, metadata: { number: own.number } });
    if (body) await notifyUsers({ userIds: involved(own).filter((x): x is string => !!x && !add.includes(x)), kind: "task.comment", taskId: id, actorId: u.uid, message: `${actor} asked for ${taskRef(own.number)} “${own.title}” again${meeting ? ` in “${meeting.title}”` : ""}` });
  });
  return memberJson(u, { task: await loadCard(id), left_out: asked.filter((x) => !own.assignee_ids.includes(x) && !add.includes(x)).length });
}

export const POST = withErrors(handlePOST);
