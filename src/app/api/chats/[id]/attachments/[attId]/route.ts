import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, serverError, storageFail, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { serveDriveFile } from "@/lib/serve-file";
import { chatForUser, chatGate } from "@/lib/chat/server";
import { isOfficeDoc, officePreview } from "@/lib/doc-preview";

export const dynamic = "force-dynamic";

/** A chat file, to the chat's members only, by byte range. `?download=1` saves it with its name. */
async function handleGET(req: NextRequest, { params }: { params: Promise<{ id: string; attId: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const { id, attId } = await params;
  if (!isUuid(id) || !isUuid(attId)) return fail("File not found", 404);
  const [access, row] = await Promise.all([
    chatForUser(u.uid, id),
    getSupabase().from("chat_attachments").select("id, file_name, mime, size_bytes, drive_file_id, preview_file_id, message_id, uploaded_by, message:chat_messages(deleted_at)").eq("id", attId).eq("chat_id", id).maybeSingle(),
  ]);
  if (row.error) return serverError(row.error);
  const att = row.data;
  const msg = (Array.isArray(att?.message) ? att?.message[0] : att?.message) as { deleted_at: string | null } | null | undefined;
  // A file of a deleted message, or one not sent yet (only its uploader sees it), is gone for everyone else.
  if (!access || !att || !att.drive_file_id || msg?.deleted_at || (!att.message_id && att.uploaded_by !== u.uid)) return fail("File not found", 404);
  const sp = new URL(req.url).searchParams;
  // HTML only ever runs sandboxed (?run=1, see proxy.ts); opened any other way it downloads.
  const download = !!sp.get("download") || att.mime === "image/svg+xml" || (att.mime === "text/html" && sp.get("run") !== "1");
  // ?preview=1 on a Word / Excel / PowerPoint file: its PDF (made once, then kept).
  if (sp.get("preview") && isOfficeDoc(att.mime as string)) {
    try {
      const pv = await officePreview("chat_attachments", { id: att.id as string, mime: att.mime as string, file_name: att.file_name as string, drive_file_id: att.drive_file_id as string, preview_file_id: att.preview_file_id as string | null });
      return await serveDriveFile(req.headers.get("range"), { fileId: pv.id, size: pv.size, mime: "application/pdf", name: `${(att.file_name as string).replace(/\.[^.]+$/, "")}.pdf`, cacheControl: "private, no-cache", ifNoneMatch: req.headers.get("if-none-match"), extra: { "x-content-type-options": "nosniff" } });
    } catch (e) {
      return storageFail(e, "Couldn't make a preview of this document — download it instead");
    }
  }
  try {
    return await serveDriveFile(req.headers.get("range"), {
      fileId: att.drive_file_id as string,
      size: Number(att.size_bytes),
      mime: (att.mime as string) || "application/octet-stream",
      name: att.file_name as string,
      download,
      cacheControl: "private, no-cache",
      ifNoneMatch: req.headers.get("if-none-match"),
      extra: { "x-content-type-options": "nosniff" },
    });
  } catch (e) {
    return storageFail(e, "Couldn't read the file");
  }
}

export const GET = withErrors(handleGET);
