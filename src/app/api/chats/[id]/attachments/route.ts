import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, serverError, readCappedBody, storageFail, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { rateLimited } from "@/lib/rate-limit";
import { MAX_INLINE_BYTES, cleanFileName, imageSize, isImageMime, resolveMime } from "@/lib/attachments";
import { driveConfigured, ensureFolder, uploadBytes, deleteFile } from "@/lib/google-drive";
import { chatForUser, chatGate } from "@/lib/chat/server";
import { CHAT_ATT_COLS, CHAT_FILES_FOLDER } from "@/lib/chat/files";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MB = 1024 * 1024;

/**
 * Upload ONE file for a message being written (multipart field `file`, up to the one-request size; larger
 * files use ./upload). It belongs to no message until the message is sent; an unsent file is removed
 * the next night. The type is sniffed from the bytes, never trusted from the name.
 */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const { id } = await params;
  if (!isUuid(id)) return fail("Chat not found", 404);
  const declaredLen = Number(req.headers.get("content-length") || 0);
  if (declaredLen > MAX_INLINE_BYTES + 64 * 1024) return fail(`Files must be under ${Math.round(MAX_INLINE_BYTES / MB)} MB`, 413);
  if (!driveConfigured()) return fail("File storage isn't set up on this server yet", 400);
  const [access, limited, raw] = await Promise.all([chatForUser(u.uid, id), rateLimited(u.uid, "upload", 40, 60), readCappedBody(req, MAX_INLINE_BYTES + 64 * 1024)]);
  if (!access) return fail("Chat not found", 404);
  if (limited) return limited;
  if (access.archived) return fail("This chat is read-only", 400);
  if (!raw) return fail(`Files must be under ${Math.round(MAX_INLINE_BYTES / MB)} MB`, 413);
  if (declaredLen && raw.byteLength < declaredLen) return fail("The file didn't arrive completely — try again", 400);
  let form: FormData;
  try {
    form = await new Response(raw, { headers: { "content-type": req.headers.get("content-type") || "" } }).formData();
  } catch {
    return fail("The file couldn't be read — try again");
  }
  const file = form.get("file");
  if (!(file instanceof Blob)) return fail("No file received");
  if (file.size === 0) return fail("That file is empty");
  if (file.size > MAX_INLINE_BYTES) return fail(`Files must be under ${Math.round(MAX_INLINE_BYTES / MB)} MB`, 413);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const name = cleanFileName((file as File).name || "file");
  const mime = resolveMime(bytes, name, file.type || null);
  if (!mime) return fail("That file type isn't allowed (images, PDF, text, office documents, zip, video, audio, APK/AAB)");
  const dims = isImageMime(mime) ? imageSize(bytes, mime) : null;

  let driveId: string;
  try {
    driveId = await uploadBytes(name, mime, bytes, await ensureFolder(CHAT_FILES_FOLDER));
  } catch (e) {
    return storageFail(e, "Couldn't store the file");
  }
  const { data, error } = await getSupabase()
    .from("chat_attachments")
    .insert({ chat_id: id, uploaded_by: u.uid, file_name: name, mime, size_bytes: bytes.length, drive_file_id: driveId, width: dims?.width ?? null, height: dims?.height ?? null })
    .select(CHAT_ATT_COLS)
    .single();
  if (error) {
    await deleteFile(driveId).catch(() => undefined);
    return serverError(error);
  }
  return NextResponse.json({ attachment: data });
}

export const POST = withErrors(handlePOST);
