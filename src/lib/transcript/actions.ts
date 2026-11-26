import { getSupabase } from "@/lib/supabase";
import type { TranscriptActionItem } from "@/lib/types";

/**
 * The action items the AI heard in a meeting's recordings (finished transcripts only), oldest
 * recording first — for the meeting's "did everyone add their tasks?" check.
 */
export async function meetingActionItems(meetingId: string): Promise<(TranscriptActionItem & { recording_id: string })[]> {
  const sb = getSupabase();
  const { data: recs } = await sb.from("meeting_recordings").select("id, created_at").eq("meeting_id", meetingId).eq("status", "ready").order("created_at");
  const ids = (recs ?? []).map((r) => r.id as string);
  if (!ids.length) return [];
  const { data, error } = await sb.from("recording_transcripts").select("recording_id, action_items").in("recording_id", ids).eq("status", "done");
  if (error || !data) return [];
  const byId = new Map(data.map((t) => [t.recording_id as string, (Array.isArray(t.action_items) ? t.action_items : []) as TranscriptActionItem[]]));
  return ids.flatMap((id) => (byId.get(id) ?? []).map((a) => ({ recording_id: id, text: a.text, owner: a.owner ?? null, due: a.due ?? null })));
}
