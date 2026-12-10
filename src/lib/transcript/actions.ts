import { getSupabase } from "@/lib/supabase";
import type { TranscriptActionItem } from "@/lib/types";

export type MeetingActionItem = TranscriptActionItem & { recording_id: string; /** Its place in that recording's list (a stable reference). */ index: number };

/**
 * The action items the AI heard in a meeting's recordings, oldest recording first, and whether the
 * list is FINAL: the meeting has at least one ready recording and every ready recording's action
 * items are done (none still running, failed or never started).
 */
export async function meetingActionState(meetingId: string): Promise<{ final: boolean; items: MeetingActionItem[] }> {
  const sb = getSupabase();
  const { data: recs } = await sb.from("meeting_recordings").select("id, created_at").eq("meeting_id", meetingId).eq("status", "ready").order("created_at");
  const ids = (recs ?? []).map((r) => r.id as string);
  if (!ids.length) return { final: false, items: [] };
  const { data, error } = await sb.from("recording_transcripts").select("recording_id, status, action_items").in("recording_id", ids);
  if (error || !data) return { final: false, items: [] };
  const done = new Map(
    (data as { recording_id: string; status: string; action_items: unknown }[])
      .filter((t) => t.status === "done")
      .map((t) => [t.recording_id, (Array.isArray(t.action_items) ? t.action_items : []) as TranscriptActionItem[]]),
  );
  const items = ids.flatMap((id) => (done.get(id) ?? []).map((a, index) => ({ ...a, owner: a.owner ?? null, due: a.due ?? null, recording_id: id, index })));
  return { final: ids.every((id) => done.has(id)), items };
}

/** The action items heard in a meeting's recordings (finished transcripts only), oldest recording first. */
export async function meetingActionItems(meetingId: string): Promise<MeetingActionItem[]> {
  return (await meetingActionState(meetingId)).items;
}
