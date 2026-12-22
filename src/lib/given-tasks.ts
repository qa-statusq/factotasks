import { getSupabase } from "@/lib/supabase";

/**
 * The tasks given in a meeting: the ones made for it (tasks.origin_meeting_id) and the ones that already
 * existed and were given again (070 meeting_tasks.given — "Use this task" instead of a duplicate). A plain
 * pin is only an agenda item and never counts. Before 070 only the first kind.
 */
export async function givenTaskIds(meetingId: string): Promise<{ ids: string[]; error: unknown }> {
  const sb = getSupabase();
  const [own, again] = await Promise.all([
    sb.from("tasks").select("id").eq("origin_meeting_id", meetingId).limit(500),
    sb.from("meeting_tasks").select("task_id").eq("meeting_id", meetingId).eq("given", true).limit(500),
  ]);
  if (own.error) return { ids: [], error: own.error };
  const ids = new Set(((own.data ?? []) as { id: string }[]).map((t) => t.id));
  if (!again.error) for (const r of (again.data ?? []) as { task_id: string }[]) ids.add(r.task_id);
  return { ids: [...ids], error: null };
}
