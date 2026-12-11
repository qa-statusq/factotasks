import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, serverError, readJsonObject, storageFail, withErrors } from "@/lib/api";
import { isUniqueViolation, isUuid } from "@/lib/validate";
import { rateLimited } from "@/lib/rate-limit";
import { LIMITS } from "@/lib/domain";
import { MAX_INLINE_BYTES, cleanFileName, imageSize, isImageMime, mimeByName, resolveMime } from "@/lib/attachments";
import { createUploadSession, deleteFile, driveConfigured, ensureFolder, findUpload, streamFile } from "@/lib/google-drive";
import { issueTicket, readTicket } from "@/lib/upload-ticket";
import { chatForUser, chatGate } from "@/lib/chat/server";
import { CHAT_ATT_COLS, CHAT_FILES_FOLDER } from "@/lib/chat/files";

export const dynamic = "force-dynamic";

const STAMP = "ft_upload";
const MB = 1024 * 1024;

function sameOrigin(req: NextRequest): string | null {
  const origin = req.headers.get("origin");
  if (!origin) return null;
  try {
    const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
    return new URL(origin).host === host ? origin : null;
  } catch {
    return null;
  }
}

/** Start a large chat file (over the one-request size, up to 500 MB): {name, size} → {url, token, chunk}. */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const { id } = await params;
  if (!isUuid(id)) return fail("Chat not found", 404);
  const b = await readJsonObject(req);
  const name = cleanFileName(typeof b.name === "string" ? b.name : "");
  const size = Number(b.size);
  if (!Number.isInteger(size) || size <= 0) return fail("That file is empty");
  if (size > LIMITS.attachmentBytes) return fail(`Files must be under ${Math.round(LIMITS.attachmentBytes / MB)} MB`, 413);
  const mime = mimeByName(name);
  if (!mime) return fail("That file type isn't allowed (images, PDF, text, office documents, zip, video, audio, APK/AAB)");
  if (!driveConfigured()) return fail(`Files over ${Math.round(MAX_INLINE_BYTES / MB)} MB need the team storage to be set up`, 400);
  const origin = sameOrigin(req);
  if (!origin) return fail("Upload from the panel itself", 403);
  const [access, limited] = await Promise.all([chatForUser(u.uid, id), rateLimited(u.uid, "upload", 40, 60)]);
  if (!access) return fail("Chat not found", 404);
  if (limited) return limited;
  if (access.archived) return fail("This chat is read-only", 400);
  const { token, nonce } = issueTicket({ t: id, u: u.uid, s: size, f: name });
  try {
    const url = await createUploadSession(name, mime, size, { parent: await ensureFolder(CHAT_FILES_FOLDER), origin, appProperties: { [STAMP]: nonce } });
    return NextResponse.json({ url, token, chunk: 32 * MB });
  } catch (e) {
    return storageFail(e, "Couldn't start the upload");
  }
}

/** Finish a large chat file: {token} → {attachment}. Size and type checked like any upload. Safe to repeat. */
async function handlePUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const { id } = await params;
  if (!isUuid(id)) return fail("Chat not found", 404);
  const b = await readJsonObject(req);
  const ticket = readTicket(b.token);
  if (!ticket || ticket.t !== id || ticket.u !== u.uid) return fail("This upload has expired — add the file again", 410);
  if (!(await chatForUser(u.uid, id))) return fail("Chat not found", 404);
  let file: Awaited<ReturnType<typeof findUpload>>;
  try {
    file = await findUpload(STAMP, ticket.n, b.file_id);
  } catch (e) {
    return storageFail(e, "Couldn't check the upload");
  }
  if (!file) return fail("The file didn't finish uploading — add it again", 409);
  const sb = getSupabase();
  const { data: existing } = await sb.from("chat_attachments").select(CHAT_ATT_COLS).eq("chat_id", id).eq("drive_file_id", file.id).maybeSingle();
  if (existing) return NextResponse.json({ attachment: existing });
  const reject = async (msg: string, status = 400) => {
    await deleteFile(file.id).catch(() => undefined);
    return fail(msg, status);
  };
  if (file.size !== ticket.s) return reject("The upload arrived incomplete — add the file again", 409);
  let head: Uint8Array;
  try {
    const r = await streamFile(file.id, "bytes=0-65535");
    head = new Uint8Array(await r.arrayBuffer()).subarray(0, 65536);
  } catch (e) {
    return storageFail(e, "Couldn't check the upload");
  }
  const mime = resolveMime(head, ticket.f, null);
  if (!mime) return reject("That file type isn't allowed (images, PDF, text, office documents, zip, video, audio, APK/AAB)");
  const dims = isImageMime(mime) ? imageSize(head, mime) : null;
  const { data, error } = await sb
    .from("chat_attachments")
    .insert({ chat_id: id, uploaded_by: u.uid, file_name: ticket.f, mime, size_bytes: file.size, drive_file_id: file.id, width: dims?.width ?? null, height: dims?.height ?? null })
    .select(CHAT_ATT_COLS)
    .single();
  if (error) {
    // A retried finish that raced the first one (064: one row per file): the file is that row's now —
    // hand it back, and never delete the file under it.
    if (isUniqueViolation(error)) {
      const { data: won } = await sb.from("chat_attachments").select(CHAT_ATT_COLS).eq("chat_id", id).eq("drive_file_id", file.id).maybeSingle();
      if (won) return NextResponse.json({ attachment: won });
      return serverError(error);
    }
    await deleteFile(file.id).catch(() => undefined);
    return serverError(error);
  }
  return NextResponse.json({ attachment: data });
}

export const POST = withErrors(handlePOST);
export const PUT = withErrors(handlePUT);
