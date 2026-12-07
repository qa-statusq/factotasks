import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, serverError, withErrors } from "@/lib/api";
import { getSupabase } from "@/lib/supabase";
import { isUuid } from "@/lib/validate";
import { chatGate } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/**
 * Who may open this task (for "Share in chat": only offer people who can see it). The same rule as SQL
 * task_row_visible: admins see everything; a member sees an app task on one of their apps, and a general
 * task they're assigned to or created. Active people only.
 * Answers only to someone who can see the task themselves.
 */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const { id } = await params;
  if (!isUuid(id)) return fail("Task not found", 404);
  const sb = getSupabase();
  if (u.role !== "admin") {
    const { data: ok } = await sb.rpc("task_visible", { p_task: id, p_user: u.uid });
    if (ok !== true) return fail("Task not found", 404);
  }
  const { data: task, error } = await sb.from("tasks").select("app_ids, assignee_ids, created_by").eq("id", id).maybeSingle();
  if (error) return serverError(error);
  if (!task) return fail("Task not found", 404);
  const appIds = (task.app_ids as string[] | null) ?? [];
  const [{ data: users, error: ue }, members] = await Promise.all([
    sb.from("users").select("id, role").eq("is_active", true),
    appIds.length ? sb.from("app_members").select("user_id").in("app_id", appIds) : Promise.resolve({ data: [] as { user_id: string }[], error: null }),
  ]);
  if (ue) return serverError(ue);
  if (members.error) return serverError(members.error);
  const onApps = new Set((members.data ?? []).map((m) => m.user_id as string));
  const onTask = new Set([...(((task.assignee_ids as string[] | null) ?? [])), task.created_by as string]);
  const ids = (users ?? [])
    .filter((p) => p.role === "admin" || (appIds.length ? onApps.has(p.id as string) : onTask.has(p.id as string)))
    .map((p) => p.id as string);
  return NextResponse.json({ user_ids: ids, app_ids: appIds }, { headers: { "Cache-Control": "private, max-age=30" } });
}

export const GET = withErrors(handleGET);
