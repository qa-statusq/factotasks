import { getSupabase } from "@/lib/supabase";
import { uploadStatus, uploadChunk, DriveError } from "@/lib/google-drive";
import { RECORDING_SELECT, shapeRecording, loadRecording, type RecordingRow } from "@/lib/recordings";
import { SIGN_IN_WAIT_MS } from "@/lib/recorder/upload";

/**
 * Close an open upload with whatever has already arrived at the storage. Used when the
 * browser leaves mid-recording (beacon), when the panel comes back, and by the stale sweep.
 *  - nothing arrived → the row is deleted (there is no recording to keep)
 *  - the storage has it all / it can be closed → the row becomes ready
 *  - the storage lost the session → the row is marked failed
 */
export async function closeUpload(rec: RecordingRow, durationSec?: number | null): Promise<{ done: boolean; empty?: boolean; recovered?: boolean; recording: RecordingRow | null }> {
  const sb = getSupabase();
  if (rec.status === "ready") return { done: true, recording: rec };
  if (rec.status !== "uploading" || !rec.upload_uri) return { done: false, recording: rec };
  try {
    // Open total: size_bytes holds progress during a live upload, never a final size to declare.
    // Closing below declares exactly what the storage reports it has.
    const st = await uploadStatus(rec.upload_uri, null);
    let file = st.file;
    if (!st.done) {
      if (st.received <= 0) {
        await sb.from("meeting_recordings").delete().eq("id", rec.id);
        return { done: false, empty: true, recording: null };
      }
      const closed = await uploadChunk(rec.upload_uri, new ArrayBuffer(0), st.received, st.received);
      if (!closed.done) return { done: false, recording: rec };
      file = closed.file;
    }
    const { data: hit, error } = await sb
      .from("meeting_recordings")
      .update({ status: "ready", drive_file_id: file?.id ?? null, upload_uri: null, size_bytes: file?.size ? Number(file.size) : st.received || rec.size_bytes, ...(durationSec != null ? { duration_sec: Math.round(durationSec) } : {}) })
      .eq("id", rec.id)
      .eq("status", "uploading")
      .select("id");
    if (error) throw error;
    // Another close (the unload beacon and the return visit overlap) got there first: same outcome, no second audit row.
    return { done: true, recovered: !st.done && !!hit?.length, recording: await loadRecording(rec.id) };
  } catch (e) {
    if (e instanceof DriveError && e.status === 404) {
      await sb.from("meeting_recordings").update({ status: "failed", upload_uri: null }).eq("id", rec.id);
      return { done: false, recording: await loadRecording(rec.id) };
    }
    throw e;
  }
}

/**
 * How long an open upload may sit without a chunk before it counts as abandoned (the browser sends one
 * at least every 5 s) — longer than the recorder waits for a new sign-in after its session died, so a
 * recording paused on that wait is never closed under it (its next chunk would get 409).
 */
const UPLOAD_IDLE_MS = SIGN_IN_WAIT_MS + 5 * 60_000;

/** The storage forgets an open upload after a week: past that nothing can be closed any more. */
const UPLOAD_GONE_MS = 8 * 86_400_000;

/**
 * Tidy uploads nobody is feeding any more, so the lists never show a "recording" that is not happening. What
 * counts is what the STORAGE has (closeUpload asks it): nothing arrived = the row is removed, otherwise what
 * arrived is kept. Never by the row's own size, and never early: a phone that lost its connection in the
 * first minute is still recording, and taking its row away made the whole recording fail.
 */
let lastSweep = 0;
export async function expireStaleUploads(): Promise<void> {
  // Once a minute per instance; and never a write that touches no row (every
  // statement on this table moves the change counter every open tab watches).
  if (Date.now() - lastSweep < 60_000) return;
  lastSweep = Date.now();
  const sb = getSupabase();
  const now = Date.now();
  const { data } = await sb.from("meeting_recordings").select(RECORDING_SELECT).eq("status", "uploading").lt("updated_at", new Date(now - UPLOAD_IDLE_MS).toISOString()).limit(10);
  for (const row of (data ?? []) as unknown as Record<string, unknown>[]) {
    const rec = shapeRecording(row);
    try {
      if (!rec.upload_uri) throw new Error("no upload session");
      await closeUpload(rec, rec.duration_sec ?? null);
    } catch (e) {
      // The storage didn't answer: the next sweep tries again, until it can't help any more.
      // (A lost session is settled inside closeUpload.)
      if (!rec.upload_uri || now - Date.parse(rec.updated_at) > UPLOAD_GONE_MS) await sb.from("meeting_recordings").update({ status: "failed", upload_uri: null }).eq("id", rec.id).eq("status", "uploading");
      console.error("[recordings] could not close an abandoned upload:", e);
    }
  }
}
