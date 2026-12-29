import { NextRequest, NextResponse } from "next/server";
import { withErrors } from "@/lib/api";
import { liveClip } from "@/lib/clips";
import { readSeekIndex, recordingHead } from "@/lib/recording-index";
import { serveDriveFile } from "@/lib/serve-file";
import { publicLimited } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/** The clip's bytes: checked on every request, so a link turned off stops at once. */
async function handleGET(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  // A player asks in pieces (and again on every seek): generous for people, not for a flood.
  const limited = publicLimited(req.headers, "share-video", 240);
  if (limited) return limited;
  const c = await liveClip((await params).token);
  if (!c) return NextResponse.json({ error: "This link isn't active" }, { status: 404 });
  // The whole recording is the browser's own WebM: its length and seek points are written in on the way out, as in the panel.
  const head = c.wholeOf ? await recordingHead({ id: c.wholeOf, drive_file_id: c.fileId, mime: c.mime, duration_sec: c.seconds > 1 ? c.seconds : null }, (await readSeekIndex(c.wholeOf)).index) : null;
  return serveDriveFile(req.headers.get("range"), {
    fileId: c.fileId,
    size: c.size,
    mime: c.mime,
    name: `clip.${c.mime.endsWith("/mp4") ? "mp4" : "webm"}`,
    head,
    cacheControl: "private, no-store",
    extra: { "x-content-type-options": "nosniff", "x-robots-tag": "noindex, nofollow", "referrer-policy": "no-referrer" },
  });
}

export const GET = withErrors(handleGET);
