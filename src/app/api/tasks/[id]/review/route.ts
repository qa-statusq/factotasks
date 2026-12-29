import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, serverError, readJsonObject, memberJson, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { cleanText, isNoData, isUuid, sawRequest, REQUEST_CHANGED } from "@/lib/validate";
import { STATUS_META, isTaskStatus, taskRef, LIMITS } from "@/lib/domain";
import { loadOwnership, loadCard, involved } from "@/lib/tasks";
import { canApprove } from "@/lib/task-access";
import { notifyUsers } from "@/lib/notify";
import { displayName } from "@/lib/name";
import { settlePendingShip } from "@/lib/releases";

/** A version link waiting on this decision (a member added the task to an already-released version). */
async function settleShip(taskId: string, shipped: boolean) {
  await settlePendingShip(taskId, shipped).catch((e) => console.error("[review] pending ship not settled:", e));
}

export const dynamic = "force-dynamic";

/**
 * Decide a pending status request. Body: { action: "approve" | "reject" | "withdraw", note? }.
 *  approve/reject — admins. withdraw — the member who asked (or an admin).
 * Approval back-dates completion to the REQUEST time: the work finished when
 * the member said so, not when the admin got to the queue.
 */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Task not found", 404);
  const b = await readJsonObject(req);
  const action = b.action;
  if (action !== "approve" && action !== "reject" && action !== "withdraw") return fail("Invalid action");
  const note = cleanText(b.note, LIMITS.note) || null;

  const own = await loadOwnership(id);
  if (!own) return fail("Task not found", 404);
  if (!own.requested_status || !isTaskStatus(own.requested_status)) return fail("There is no pending request on this task");
  const to = own.requested_status;
  const sb = getSupabase();
  const actor = displayName(u.firstName, u.lastName) || u.email;

  if (action === "withdraw") {
    if (own.requested_by !== u.uid && !canApprove(u)) return fail("Only the requester can withdraw this request", 403);
    const { error } = await sb.rpc("task_clear_request", { p_task: id, p_actor: u.uid, p_kind: "withdraw", p_note: note });
    if (error) return isNoData(error) ? fail("Task not found", 404) : (error as { code?: string }).code === "P0003" ? fail("This request was already decided — refresh to see the task", 409) : serverError(error);
    await settleShip(id, false);
    after(() => logActivity({ action: "task.withdraw", entityType: "task", entityId: id, summary: `Withdrew request on ${taskRef(own.number)}`, metadata: { number: own.number } }));
    return memberJson(u, { task: await loadCard(id), mode: "withdrawn" });
  }

  if (!canApprove(u)) return fail("Admin access required", 403);
  if (!sawRequest(b.seen, own.requested_at)) return fail(REQUEST_CHANGED, 409);

  if (action === "approve") {
    // A request the panel filed after an app edit ("Shipped on every target …") keeps that note on the
    // approval: the ship re-check reads it to tell a shipped Done from one marked by hand.
    const { data: req } = await sb.from("tasks").select("request_note").eq("id", id).maybeSingle();
    const shipNote = typeof req?.request_note === "string" && req.request_note.startsWith("Shipped") ? req.request_note : null;
    const { error } = await sb.rpc("task_apply_status", {
      p_task: id,
      p_to: to,
      p_actor: u.uid,
      p_kind: "approve",
      p_note: shipNote ? (note ? `${shipNote} — ${note}` : shipNote).slice(0, LIMITS.note) : note,
      p_completed_at: to === "done" ? own.requested_at : null, // the request time (009 also defaults to it)
    });
    if (error) {
      if (isNoData(error)) return fail("Task not found", 404);
      // Someone decided, withdrew or changed this request a moment ago.
      if ((error as { code?: string }).code === "P0003") return fail("This request was already decided — refresh to see the task", 409);
      return serverError(error);
    }
    // Approved Done / Partly released: a version link that waited on it ships now.
    if (to === "done" || to === "partial") await settleShip(id, true);
    const card = await loadCard(id);
    after(async () => {
      await logActivity({
        action: "task.approve",
        entityType: "task",
        entityId: id,
        summary: `Approved ${taskRef(own.number)} → ${STATUS_META[to].label}${note ? ` — ${note}` : ""}`,
        metadata: { number: own.number, to },
      });
      await notifyUsers({
        userIds: [own.requested_by, ...involved(own)],
        kind: "task.approved",
        taskId: id,
        actorId: u.uid,
        message: `${actor} approved ${taskRef(own.number)} “${own.title}” as ${STATUS_META[to].label}${note ? ` — ${note}` : ""}`,
      });
    });
    return memberJson(u, { task: card, mode: "approved" });
  }

  // reject
  const { error } = await sb.rpc("task_clear_request", { p_task: id, p_actor: u.uid, p_kind: "reject", p_note: note });
  if (error) return isNoData(error) ? fail("Task not found", 404) : (error as { code?: string }).code === "P0003" ? fail("This request was already decided — refresh to see the task", 409) : serverError(error);
  // Rejected: the task leaves the already-released version it was added to.
  await settleShip(id, false);
  const card = await loadCard(id);
  after(async () => {
    await logActivity({
      action: "task.reject",
      entityType: "task",
      entityId: id,
      summary: `Rejected ${taskRef(own.number)} → ${STATUS_META[to].label}${note ? ` — ${note}` : ""}`,
      metadata: { number: own.number, to },
    });
    await notifyUsers({
      userIds: [own.requested_by, ...involved(own)],
      kind: "task.rejected",
      taskId: id,
      actorId: u.uid,
      message: `${actor} sent ${taskRef(own.number)} “${own.title}” back${note ? `: ${note}` : " — please review"}`,
    });
  });
  return memberJson(u, { task: card, mode: "rejected" });
}

export const POST = withErrors(handlePOST);
