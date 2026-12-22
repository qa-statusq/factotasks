import { NextRequest, NextResponse } from "next/server";
import { withErrors } from "@/lib/api";
import { liveClip } from "@/lib/clips";
import { serveDriveFile } from "@/lib/serve-file";

export const dynamic = "force-dynamic";

/** The clip's bytes: checked on every request, so a link turned off stops at once. */
async function handleGET(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const c = await liveClip((await params).token);
  if (!c) return NextResponse.json({ error: "This link isn't active" }, { status: 404 });
  return serveDriveFile(req.headers.get("range"), {
    fileId: c.fileId,
    size: c.size,
    mime: c.mime,
    name: `clip.${c.mime.endsWith("/mp4") ? "mp4" : "webm"}`,
    cacheControl: "private, no-store",
    extra: { "x-content-type-options": "nosniff", "x-robots-tag": "noindex, nofollow", "referrer-policy": "no-referrer" },
  });
}

export const GET = withErrors(handleGET);
