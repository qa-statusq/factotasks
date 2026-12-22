import { getSupabase } from "./supabase";
import { deleteFile } from "./google-drive";
import { hashToken, TOKEN_RE } from "./share-links";

/**
 * Public clips (071 recording_clips): one part of a recording, cut in the admin's browser and saved as
 * its own small file, opened with /share/clip/<token> without signing in. The file holds ONLY that part,
 * so the link can't reach the rest of the meeting. Ended or turned off = 404 at once; the file goes too.
 */
export const CLIPS_FOLDER = "Public clips";
export const MAX_CLIPS_PER_RECORDING = 20;
export const CLIP_COLS = "id, title, from_sec, to_sec, created_at, expires_at, views, last_viewed_at";

/** The table isn't there yet (migration 071 not run). */
export const clipsMissing = (e: { code?: string; message?: string } | null | undefined) => !!e && (e.code === "42P01" || e.code === "PGRST205" || /recording_clips.*(does not exist|schema cache)/i.test(e.message ?? ""));

export interface LiveClip {
  id: string;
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
  const { data } = await getSupabase().from("recording_clips").select("id, title, from_sec, to_sec, mime, size_bytes, drive_file_id, expires_at, revoked_at, views, recording:meeting_recordings(created_at, meeting:meetings(held_at))").eq("token_hash", hashToken(token)).maybeSingle();
  if (!data || data.revoked_at || !data.drive_file_id || (data.expires_at && Date.parse(data.expires_at as string) <= Date.now())) return null;
  type M = { held_at: string } | null;
  type R = { created_at: string; meeting: M | M[] } | null;
  const rec = (Array.isArray(data.recording) ? data.recording[0] : data.recording) as unknown as R;
  const meeting = Array.isArray(rec?.meeting) ? rec.meeting[0] : rec?.meeting;
  return { id: data.id as string, title: data.title as string, seconds: Number(data.to_sec) - Number(data.from_sec), mime: data.mime as string, size: Number(data.size_bytes), fileId: data.drive_file_id as string, heldAt: meeting?.held_at ?? rec?.created_at ?? null, views: Number(data.views ?? 0) };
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
