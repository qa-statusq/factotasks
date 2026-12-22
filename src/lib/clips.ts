import { getSupabase } from "./supabase";
import { deleteFile } from "./google-drive";
import { hashToken, TOKEN_RE } from "./share-links";

/**
 * Public clips (071 recording_clips): one part of a recording, cut in the admin's browser and saved as
 * its own small file, opened with /share/clip/<token> without signing in. The file holds ONLY that part,
 * so the link can't reach the rest of the meeting. Ended or turned off = 404 at once; the file goes too.
 * A link to the WHOLE recording (072 `whole`) plays the recording's own video and never holds a file id,
 * so nothing here can ever delete the recording.
 */
export const CLIPS_FOLDER = "Public clips";
export const MAX_CLIPS_PER_RECORDING = 20;
export const CLIP_COLS = "id, title, from_sec, to_sec, created_at, expires_at, views, last_viewed_at";

/** The table isn't there yet (migration 071 not run). */
export const clipsMissing = (e: { code?: string; message?: string } | null | undefined) => !!e && (e.code === "42P01" || e.code === "PGRST205" || /recording_clips.*(does not exist|schema cache)/i.test(e.message ?? ""));

/** The `whole` column isn't there yet (migration 072 not run). */
export const wholeMissing = (e: { code?: string; message?: string } | null | undefined) => !!e && (e.code === "42703" || e.code === "PGRST204") && /whole/i.test(e.message ?? "");

export interface LiveClip {
  id: string;
  /** Set for a link to the whole recording: its id (the bytes are the recording's own). */
  wholeOf: string | null;
  title: string;
  seconds: number;
  mime: string;
  size: number;
  fileId: string;
  heldAt: string | null;
  views: number;
}

/** The clip behind a link, or null: unknown, ended, turned off. */
export async function liveClip(token: string): Promise<LiveClip | null> {
  if (!TOKEN_RE.test(token)) return null;
  const cols = "id, title, from_sec, to_sec, mime, size_bytes, drive_file_id, expires_at, revoked_at, views, recording:meeting_recordings(id, status, mime, size_bytes, drive_file_id, created_at, meeting:meetings(held_at))";
  const read = (c: string) => getSupabase().from("recording_clips").select(c).eq("token_hash", hashToken(token)).maybeSingle();
  let res = await read(`${cols}, whole`);
  if (wholeMissing(res.error)) res = await read(cols);
  const data = res.data as unknown as Record<string, unknown> | null;
  if (!data || data.revoked_at || (data.expires_at && Date.parse(data.expires_at as string) <= Date.now())) return null;
  type M = { held_at: string } | null;
  type R = { id: string; status: string; mime: string; size_bytes: number; drive_file_id: string | null; created_at: string; meeting: M | M[] } | null;
  const rec = (Array.isArray(data.recording) ? data.recording[0] : data.recording) as unknown as R;
  const whole = data.whole === true;
  // The whole recording: gone once its video is (the storage cleanup, or deleted).
  const file = whole ? (rec?.status === "ready" ? rec : null) : (data as { mime: string; size_bytes: number; drive_file_id: string | null });
  if (!file?.drive_file_id) return null;
  const meeting = Array.isArray(rec?.meeting) ? rec.meeting[0] : rec?.meeting;
  return { id: data.id as string, title: data.title as string, wholeOf: whole ? rec!.id : null, seconds: Number(data.to_sec) - Number(data.from_sec), mime: file.mime || "video/webm", size: Number(file.size_bytes), fileId: file.drive_file_id, heldAt: meeting?.held_at ?? rec?.created_at ?? null, views: Number(data.views ?? 0) };
}

/** Count an opening of the page (link previews made by chat apps are not people). */
export async function countView(c: LiveClip, userAgent: string | null): Promise<void> {
  if (/bot|crawl|spider|preview|facebookexternalhit|whatsapp|slack|telegram|skype|discord/i.test(userAgent ?? "")) return;
  await getSupabase().from("recording_clips").update({ views: c.views + 1, last_viewed_at: new Date().toISOString() }).eq("id", c.id);
}

/** The stored files of these recordings' clips (for deleting them with the recording). */
export async function clipFilesOf(recordingIds: string[]): Promise<string[]> {
  if (!recordingIds.length) return [];
  const { data, error } = await getSupabase().from("recording_clips").select("drive_file_id").in("recording_id", recordingIds).not("drive_file_id", "is", null);
  if (error) {
    if (!clipsMissing(error)) throw error;
    return [];
  }
  return (data ?? []).map((r) => r.drive_file_id as string);
}

export async function clipFilesOfMeeting(meetingId: string): Promise<string[]> {
  const { data, error } = await getSupabase().from("meeting_recordings").select("id").eq("meeting_id", meetingId);
  if (error) throw error;
  return clipFilesOf((data ?? []).map((r) => r.id as string));
}

/** Files of links that ended or were turned off (a failed delete is tried again). From the store-check cron. */
export async function removeEndedClips(limit = 20): Promise<number> {
  const sb = getSupabase();
  const { data, error } = await sb.from("recording_clips").select("id, drive_file_id").not("drive_file_id", "is", null).or(`revoked_at.not.is.null,expires_at.lte.${new Date().toISOString()}`).limit(limit);
  if (error) {
    if (!clipsMissing(error)) console.error("[clips] ended:", error.message);
    return 0;
  }
  let n = 0;
  for (const c of data ?? []) {
    try {
      await deleteFile(c.drive_file_id as string);
      await sb.from("recording_clips").update({ drive_file_id: null }).eq("id", c.id);
      n++;
    } catch (e) {
      console.error("[clips] removing a file:", e);
    }
  }
  return n;
}
