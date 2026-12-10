import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, ok, serverError, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { canSeeTask } from "@/lib/visibility";
import { loadOwnership } from "@/lib/tasks";
import { canChangeStatus } from "@/lib/task-access";
import { rateLimited } from "@/lib/rate-limit";
import { isMissingSchema } from "@/lib/stale-nudge";

export const dynamic = "force-dynamic";

/**
 * "Still on it" on a stale-task nudge (056): records a touch on the task so the daily job
 * doesn't ask again for another N working days. Nothing goes to the activity log and the
 * task itself is not changed. Admins, the creator and assignees may answer.
 */
async function handlePOST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Task not found", 404);
  const limited = await rateLimited(u.uid, "still-on-it", 30, 60);
  if (limited) return limited;

  const [own, visible] = await Promise.all([loadOwnership(id), canSeeTask(u, id)]);
  if (!own || !visible) return fail("Task not found", 404);
  if (!canChangeStatus(u, own)) return fail("Only an admin, the creator or an assignee can answer for this task", 403);
  if (own.status !== "in_progress") return fail("This task isn't in progress any more", 409);

  const { error } = await getSupabase()
    .from("task_nudges")
    .upsert({ task_id: id, touched_at: new Date().toISOString(), touched_by: u.uid }, { onConflict: "task_id" });
  if (error) return isMissingSchema(error) ? fail("This isn't available yet", 503) : serverError(error);
  return ok();
}

export const POST = withErrors(handlePOST);
