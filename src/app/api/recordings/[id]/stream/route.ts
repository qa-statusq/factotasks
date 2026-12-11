import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, storageFail, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { loadRecording } from "@/lib/recordings";
import { canAccessRecording } from "@/lib/series-access";
import { readSeekIndex, recordingHead } from "@/lib/recording-index";
import { serveDriveFile } from "@/lib/serve-file";

export const dynamic = "force-dynamic";

/**
 * The video itself, streamed from Drive through the panel's own sign-in —
 * members never need Google access. Answers by byte range in pieces of at
 * most 16 MiB (see lib/serve-file), so playing, seeking anywhere and
 * downloading work for a recording of any length. A WebM from the browser's
 * recorder gets its Duration and seek index written into the header on the
 * way out. `?download=1` sends it as a file with its real name (admins).
 */
async function handleGET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Recording not found", 404);
  const rec = await loadRecording(id);
  if (!rec || rec.status !== "ready") return fail("Recording not found", 404);
  // The access check and the seek-index read side by side (every seek is a request): the index
  // is only used once access is confirmed.
  const [allowed, { index }] = await Promise.all([canAccessRecording(u, rec.meeting), readSeekIndex(id)]);
  if (!allowed) return fail("Recording not found", 404);
  // (065) The storage cleanup removed the video; the recording's action items and topics stay.
  if (!rec.drive_file_id) return fail("The video of this recording was removed to save space", 410);
  const download = !!new URL(req.url).searchParams.get("download");
  if (download && u.role !== "admin") return fail("Only admins download recordings", 403);
  try {
    const head = await recordingHead({ id, drive_file_id: rec.drive_file_id, mime: rec.mime, duration_sec: rec.duration_sec }, index);
    return await serveDriveFile(req.headers.get("range"), {
      fileId: rec.drive_file_id,
      size: rec.size_bytes,
      mime: rec.mime || "video/webm",
      name: rec.name,
      download,
      cacheControl: "private, no-store",
      head,
    });
  } catch (e) {
    return storageFail(e, "Couldn't read the recording");
  }
}

export const GET = withErrors(handleGET);
