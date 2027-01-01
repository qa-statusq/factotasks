import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, serverError, readCappedBody, storageFail, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { isUuid } from "@/lib/validate";
import { uploadChunk, uploadStatus, DriveError, DRIVE_CHUNK_BYTES } from "@/lib/google-drive";
import { loadRecording, publicRecording, RECORDING_SELECT, shapeRecording } from "@/lib/recordings";
import { canKeepUploading } from "@/lib/series-access";

export const dynamic = "force-dynamic";

/** Far above any real meeting; stops an upload that never ends from filling the storage. */
const MAX_RECORDING_BYTES = 8 * 1024 ** 3;

/**
 * One chunk of the file, relayed to the Drive upload session.
 *   headers: x-chunk-offset (bytes already sent), x-chunk-total ("*" while the
 *   recording still runs, the real size with the last chunk), x-duration-sec
 *   (with the last chunk); body: the chunk (≤ 8 MiB, a multiple of 256 KiB
 *   unless it is the last; may be empty with a total to close the upload).
 * Replies { received } while more is needed, { done: true, recording } once
 * Google has the whole file. GET returns where the upload stands, so a
 * browser that lost its connection can resume.
 */
async function handlePUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Recording not found", 404);
  const rec = await loadRecording(id);
  if (!rec || !(await canKeepUploading(u, rec))) return fail("Recording not found", 404);
  if (rec.status !== "uploading" || !rec.upload_uri) return fail("This recording is not being uploaded", 409);
  const offset = Number(req.headers.get("x-chunk-offset") ?? "NaN");
  // The total comes from the browser only: size_bytes is overwritten with progress while a live
  // recording uploads, so it is never a safe "final size" to declare to the storage.
  const totalRaw = req.headers.get("x-chunk-total") ?? "*";
  const total = totalRaw === "*" ? null : Number(totalRaw);
  if (!Number.isInteger(offset) || offset < 0) return fail("Bad chunk offset");
  if (total === 0 && offset === 0) {
    // Stopped before the capture produced a byte: there is no recording to keep.
    await getSupabase().from("meeting_recordings").delete().eq("id", id);
    return NextResponse.json({ done: true, empty: true, received: 0, recording: null });
  }
  if (offset > MAX_RECORDING_BYTES || (total ?? 0) > MAX_RECORDING_BYTES) return fail("This recording is too large", 413);
  if (total != null && (!Number.isInteger(total) || total <= 0 || offset > total)) return fail("Bad total size");
  // Never buffer more than one chunk, whatever the request declares.
  const body = await readCappedBody(req, DRIVE_CHUNK_BYTES);
  if (!body) return fail("Chunk too large", 413);
  const last = total != null && offset + body.byteLength === total;
  if (!body.byteLength && !last) return fail("Empty chunk");
  if (total != null && offset + body.byteLength > total) return fail("Chunk runs past the end of the file");
  if (!last && body.byteLength % (256 * 1024) !== 0) return fail("Chunk must be a multiple of 256 KiB");
  const durationRaw = req.headers.get("x-duration-sec");
  const duration = durationRaw ? Number(durationRaw) : null;

  try {
    const r = await uploadChunk(rec.upload_uri, body, offset, total);
    const sb = getSupabase();
    if (!r.done) {
      // Size and length so far, so the meeting's card shows a recording that is really happening
      // (every ~30 s: each write moves the change counter that every open tab watches).
      // The first piece is written at once: a row without bytes counts as a recording that never began.
      if (!rec.size_bytes || Date.parse(rec.updated_at) < Date.now() - 30_000) {
        after(async () => {
          await sb.from("meeting_recordings").update({ size_bytes: r.received, ...(duration != null && Number.isFinite(duration) && duration >= 0 ? { duration_sec: Math.round(duration) } : {}) }).eq("id", id);
        });
      }
      return NextResponse.json({ done: false, received: r.received });
    }
    const { data: saved, error } = await sb
      .from("meeting_recordings")
      .update({
        status: "ready",
        drive_file_id: r.file?.id ?? null,
        upload_uri: null,
        size_bytes: r.file?.size ? Number(r.file.size) : (total ?? rec.size_bytes),
        ...(duration != null && Number.isFinite(duration) && duration >= 0 ? { duration_sec: Math.round(duration) } : {}),
      })
      .eq("id", id)
      .select(RECORDING_SELECT)
      .single();
    if (error) return serverError(error);
    after(() => logActivity({ action: "meeting.record", entityType: "meeting", entityId: rec.meeting_id, summary: `Recording saved: “${rec.name}”` }));
    return NextResponse.json({ done: true, received: total ?? offset + body.byteLength, recording: saved ? publicRecording(shapeRecording(saved as unknown as Record<string, unknown>)) : null });
  } catch (e) {
    if (e instanceof DriveError && e.status === 404) {
      await getSupabase().from("meeting_recordings").update({ status: "failed", upload_uri: null }).eq("id", id);
      return fail("The upload session expired — record again", 410);
    }
    return storageFail(e, "Couldn't save this part of the recording");
  }
}

async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Recording not found", 404);
  const rec = await loadRecording(id);
  if (!rec || !(await canKeepUploading(u, rec))) return fail("Recording not found", 404);
  if (rec.status !== "uploading" || !rec.upload_uri) return NextResponse.json({ done: rec.status === "ready", received: rec.status === "ready" ? rec.size_bytes : 0, recording: rec.status === "ready" ? publicRecording(rec) : null });
  try {
    // Ask with an open total ("bytes */*"): declaring size_bytes (progress so far) as the final
    // size would make the storage reject the query, or finish the file mid-recording.
    const s = await uploadStatus(rec.upload_uri, null);
    return NextResponse.json({ done: s.done, received: s.received });
  } catch (e) {
    return storageFail(e, "Couldn't check the upload");
  }
}

export const PUT = withErrors(handlePUT);
export const GET = withErrors(handleGET);
