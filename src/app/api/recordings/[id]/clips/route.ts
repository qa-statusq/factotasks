import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, ok, readCappedBody, serverError, storageFail, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { logActivity } from "@/lib/activity";
import { rateLimited } from "@/lib/rate-limit";
import { deleteFile, ensureFolder, uploadBytes } from "@/lib/google-drive";
import { loadRecording } from "@/lib/recordings";
import { plainMp4 } from "@/lib/plain-mp4";
import { patchWebmHead } from "@/lib/webm-duration";
import { hashToken, newToken } from "@/lib/share-links";
import { cleanClipAsk, clipLength } from "@/lib/clip-rules";
import { CLIP_COLS, CLIPS_FOLDER, clipsMissing, MAX_CLIPS_PER_RECORDING, wholeMissing } from "@/lib/clips";
import { LIMITS } from "@/lib/domain";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

const NEEDS = "Public links need the database update (071)";
const NEEDS_WHOLE = "Sharing the whole recording by public link needs the database update (072)";
const MIMES = ["video/mp4", "video/webm", "audio/mp4", "audio/webm"];

async function admin(params: Promise<{ id: string }>) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (u.role !== "admin") return fail("Only admins make public links", 403);
  const { id } = await params;
  if (!isUuid(id)) return fail("Recording not found", 404);
  return { u, id };
}

/** The recording's links that still work (admins). The token is never stored, so it isn't listed. */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const a = await admin(params);
  if (a instanceof NextResponse) return a;
  const read = (cols: string) => getSupabase().from("recording_clips").select(cols).eq("recording_id", a.id).is("revoked_at", null).or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`).order("created_at", { ascending: false });
  let res = await read(`${CLIP_COLS}, whole`);
  const before072 = wholeMissing(res.error);
  if (before072) res = await read(CLIP_COLS);
  if (res.error) return clipsMissing(res.error) ? fail(NEEDS, 503) : serverError(res.error);
  const rows = (res.data ?? []) as unknown as Record<string, unknown>[];
  return NextResponse.json({ clips: rows.map((c) => ({ ...c, whole: c.whole === true, from_sec: Number(c.from_sec), to_sec: Number(c.to_sec) })), whole_ready: !before072 });
}

/** Is it the kind of file it says? (MP4: "ftyp" at 4; WebM: the EBML mark.) */
function rightBytes(b: Uint8Array, mime: string): boolean {
  if (b.length < 1000) return false;
  return mime.endsWith("/mp4") ? String.fromCharCode(...b.subarray(4, 8)) === "ftyp" : b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
}

/**
 * Save a clip cut in the browser: the bytes as the body, { title, from, to, days } (JSON, encoded) in X-Clip.
 * { title, whole: true, days } without a body = a link to the whole recording (its own video, nothing copied).
 */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const a = await admin(params);
  if (a instanceof NextResponse) return a;
  const rec = await loadRecording(a.id);
  if (!rec || rec.status !== "ready") return fail("Recording not found", 404);
  let raw: unknown = null;
  try {
    raw = JSON.parse(decodeURIComponent(req.headers.get("x-clip") ?? ""));
  } catch {
    /* refused below */
  }
  const ask = cleanClipAsk(raw, rec.duration_sec);
  if (typeof ask === "string") return fail(ask);
  if (ask.whole && !rec.drive_file_id) return fail("The video of this recording was removed to save space", 410);
  const mime = ask.whole ? rec.mime || "video/webm" : (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!ask.whole && !MIMES.includes(mime)) return fail("This browser made a clip that can't be shared — use Chrome or Edge");
  const limited = await rateLimited(a.u.uid, "clip", 30, 3600);
  if (limited) return limited;
  const sb = getSupabase();
  const { count, error: cErr } = await sb.from("recording_clips").select("id", { count: "exact", head: true }).eq("recording_id", a.id).is("revoked_at", null).or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`);
  if (cErr) return clipsMissing(cErr) ? fail(NEEDS, 503) : serverError(cErr);
  if ((count ?? 0) >= MAX_CLIPS_PER_RECORDING) return fail(`Up to ${MAX_CLIPS_PER_RECORDING} links per recording — turn an old one off first`);
  const token = newToken();
  const row = { recording_id: a.id, title: ask.title, from_sec: ask.from, to_sec: ask.to, token_hash: hashToken(token), created_by: a.u.uid, expires_at: ask.days ? new Date(Date.now() + ask.days * 86_400_000).toISOString() : null };
  if (ask.whole) {
    // Never the recording's file id on the row: turning the link off deletes the file a row holds.
    const { data, error } = await sb.from("recording_clips").insert({ ...row, mime, whole: true }).select(CLIP_COLS).single();
    if (error) return wholeMissing(error) ? fail(NEEDS_WHOLE, 503) : serverError(error);
    after(() => logActivity({ action: "recording.clip", entityType: "recording", entityId: a.id, summary: `Made a public link to the whole recording of “${rec.meeting?.title ?? "a meeting"}”: ${ask.title}` }));
    return NextResponse.json({ clip: { ...data, whole: true, from_sec: Number(data.from_sec), to_sec: Number(data.to_sec) }, path: `/share/clip/${token}` });
  }
  const body = await readCappedBody(req, LIMITS.attachmentInlineBytes);
  if (!body) return fail("The clip is too large — pick a shorter part", 413);
  let bytes = new Uint8Array(body);
  if (!rightBytes(bytes, mime)) return fail("The clip didn't arrive complete — try again");
  // A browser's WebM carries no length: write it in, so the player shows it and can jump.
  const patch = mime.endsWith("/webm") ? patchWebmHead(bytes, ask.to - ask.from) : null;
  if (patch) {
    const fixed = new Uint8Array(patch.head.length + bytes.length - patch.replaces);
    fixed.set(patch.head, 0);
    fixed.set(bytes.subarray(patch.replaces), patch.head.length);
    bytes = fixed;
  }
  // And its MP4 comes in fragments, which phones play badly: made an ordinary one.
  if (mime.endsWith("/mp4")) bytes = plainMp4(bytes) ?? bytes;
  let fileId: string;
  try {
    fileId = await uploadBytes(`${ask.title}.${mime.endsWith("/mp4") ? "mp4" : "webm"}`, mime, bytes, await ensureFolder(CLIPS_FOLDER));
  } catch (e) {
    return storageFail(e, "Couldn't save the clip");
  }
  const { data, error } = await sb
    .from("recording_clips")
    .insert({ ...row, mime, size_bytes: bytes.length, drive_file_id: fileId })
    .select(CLIP_COLS)
    .single();
  if (error) {
    after(() => deleteFile(fileId).catch(() => undefined));
    return serverError(error);
  }
  after(() => logActivity({ action: "recording.clip", entityType: "recording", entityId: a.id, summary: `Made a public link to ${clipLength(ask.to - ask.from)} of “${rec.meeting?.title ?? "a meeting"}”: ${ask.title}` }));
  return NextResponse.json({ clip: { ...data, from_sec: Number(data.from_sec), to_sec: Number(data.to_sec) }, path: `/share/clip/${token}` });
}

/** Turn a link off: ?clip=<id>. It stops at once; its file is deleted (the cron tries again if that fails). */
async function handleDELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const a = await admin(params);
  if (a instanceof NextResponse) return a;
  const clip = req.nextUrl.searchParams.get("clip");
  if (!clip || !isUuid(clip)) return fail("Link not found", 404);
  const sb = getSupabase();
  const { data, error } = await sb.from("recording_clips").update({ revoked_at: new Date().toISOString() }).eq("id", clip).eq("recording_id", a.id).is("revoked_at", null).select("title, drive_file_id").maybeSingle();
  if (error) return serverError(error);
  if (!data) return fail("Link not found or already off", 404);
  after(async () => {
    await logActivity({ action: "recording.clip_off", entityType: "recording", entityId: a.id, summary: `Turned off the public link “${data.title}”` });
    if (!data.drive_file_id) return;
    await deleteFile(data.drive_file_id as string);
    await sb.from("recording_clips").update({ drive_file_id: null }).eq("id", clip);
  });
  return ok();
}

export const GET = withErrors(handleGET);
export const POST = withErrors(handlePOST);
export const DELETE = withErrors(handleDELETE);
