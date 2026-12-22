import { getSupabase } from "@/lib/supabase";
import { isUuid } from "@/lib/validate";
import { itemRef } from "@/lib/task-drafts";
import { readItem } from "./owners";
import type { TranscriptActionItem } from "@/lib/types";

/** A saved item's reference: "<recording>:<place in its list>:<hash of its words>" (task-drafts' ActionDraft.ref). */
export function parseItemRef(ref: unknown): { recordingId: string; index: number } | null {
  const m = typeof ref === "string" ? /^([0-9a-f-]{36}):(\d{1,4}):[0-9a-z]+$/i.exec(ref) : null;
  return m && isUuid(m[1]) ? { recordingId: m[1].toLowerCase(), index: Number(m[2]) } : null;
}

/**
 * Note on a recording's action item which task it became (or already was), so the meeting page, the review
 * list and the MOM all know it is on the list however the task is worded. Only an item of `meetingId`'s own
 * recordings. Best effort: the task itself is already saved, so a failure is only logged.
 */
export async function markItemTask(meetingId: string, ref: unknown, number: number): Promise<void> {
  const r = parseItemRef(ref);
  if (!r) return;
  try {
    const sb = getSupabase();
    for (let i = 0; i < 3; i++) {
      const { data, error } = await sb.from("recording_transcripts").select("action_items, updated_at, recording:meeting_recordings!inner(meeting_id)").eq("recording_id", r.recordingId).eq("status", "done").eq("recording.meeting_id", meetingId).maybeSingle();
      if (error) throw error;
      const items = (data?.action_items ?? []) as TranscriptActionItem[];
      // The list may have been made again since ("Find again"): the same place must still hold the same item.
      if (!data || !Array.isArray(items) || !items[r.index] || itemRef({ recording_id: r.recordingId, index: r.index, text: readItem(items[r.index]).text }) !== ref) return;
      const next = items.map((a, n) => (n === r.index ? { ...a, task_number: number } : a));
      // Compare-and-set: two items marked at the same moment never lose one.
      const { data: saved, error: e2 } = await sb.from("recording_transcripts").update({ action_items: next }).eq("recording_id", r.recordingId).eq("updated_at", data.updated_at as string).select("recording_id");
      if (e2) throw e2;
      if (saved?.length) return;
    }
  } catch (e) {
    console.error("[action-item] couldn't note its task:", e);
  }
}
