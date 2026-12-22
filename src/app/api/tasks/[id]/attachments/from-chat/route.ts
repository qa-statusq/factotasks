import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, readJsonObject, serverError, withErrors } from "@/lib/api";
import { getSupabase } from "@/lib/supabase";
import { isUuid } from "@/lib/validate";
import { LIMITS, taskRef } from "@/lib/domain";
import { canSeeTask } from "@/lib/visibility";
import { loadOwnership } from "@/lib/tasks";
import { broadcast, chatForUser, memberIds, messageJson } from "@/lib/chat/server";
import { rateLimitedLocal } from "@/lib/rate-limit";
import { ATTACHMENTS_FOLDER } from "@/lib/attachments";
import { copyFile, deleteFile, ensureFolder } from "@/lib/google-drive";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * "Make a task" from a chat message: copy that message's files onto the task (stored copies — the chat's
 * own files are trimmed after 3 months, the task's stay). Only someone in the chat who can see the task.
 * `message_id`: the message the task was made from gets the task's number (its "Create task?" chip then
 * goes for everyone, on every device) — by the person who made the task or used it instead of a duplicate.
 */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Task not found", 404);
  const b = await readJsonObject(req);
  const chatId = typeof b.chat_id === "string" && isUuid(b.chat_id) ? b.chat_id : null;
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids.filter((x): x is string => typeof x === "string" && isUuid(x)))].slice(0, 10) : [];
  const messageId = typeof b.message_id === "string" && isUuid(b.message_id) ? b.message_id : null;
  if (!chatId || (!ids.length && !messageId)) return fail("Nothing to copy");
  const limited = rateLimitedLocal(u.uid, "task-from-chat", 20, 60);
  if (limited) return limited;
  const sb = getSupabase();
  const [own, visible, access, files, counted] = await Promise.all([
    loadOwnership(id),
    canSeeTask(u, id),
    chatForUser(u.uid, chatId),
    ids.length
      ? sb.from("chat_attachments").select("id, file_name, mime, size_bytes, width, height, drive_file_id, message:chat_messages(deleted_at)").eq("chat_id", chatId).in("id", ids)
      : Promise.resolve({ data: [], error: null }),
    sb.from("task_attachments").select("id", { count: "exact", head: true }).eq("task_id", id),
  ]);
  if (!own || !visible) return fail("Task not found", 404);
  if (!access) return fail("Chat not found", 404);
  if (files.error) return serverError(files.error);
  const linked = messageId ? await linkMessage(chatId, messageId, own.number) : false;
  const room = LIMITS.attachmentsPerTask - (counted.count ?? 0);
  const usable = (files.data ?? []).filter((f) => f.drive_file_id && !(Array.isArray(f.message) ? f.message[0] : f.message)?.deleted_at).slice(0, Math.max(0, room));
  if (!usable.length) return NextResponse.json({ copied: 0, linked });
  const folder = await ensureFolder(ATTACHMENTS_FOLDER);
  const results = await Promise.all(
    usable.map(async (f) => {
      let copy: string | null = null;
      try {
        copy = await copyFile(f.drive_file_id as string, `${taskRef(own.number)} — ${f.file_name}`, folder);
        const { error } = await sb.from("task_attachments").insert({ task_id: id, uploaded_by: u.uid, file_name: f.file_name, mime: f.mime, size_bytes: f.size_bytes, drive_file_id: copy, width: f.width ?? null, height: f.height ?? null });
        if (error) throw error;
        return true;
      } catch (e) {
        console.error("[task-from-chat] copy failed:", e);
        if (copy) await deleteFile(copy).catch(() => undefined);
        return false;
      }
    })
  );
  return NextResponse.json({ copied: results.filter(Boolean).length, failed: results.filter((x) => !x).length, linked });
}

/**
 * The message the task was made from carries the task's number (a task card under it; "Create task?" skips
 * messages with task numbers), and everyone's copy updates live. Best effort: a failed write only leaves the
 * chip showing (each browser still hides it for the person who made the task).
 */
async function linkMessage(chatId: string, messageId: string, taskNumber: number): Promise<boolean> {
  const sb = getSupabase();
  try {
    const { data: m, error } = await sb.from("chat_messages").select("id, task_numbers").eq("id", messageId).eq("chat_id", chatId).eq("kind", "text").is("deleted_at", null).maybeSingle();
    if (error || !m) return false;
    const numbers = (m.task_numbers as number[] | null) ?? [];
    if (!numbers.includes(taskNumber)) {
      const { error: upd } = await sb.from("chat_messages").update({ task_numbers: [...numbers, taskNumber] }).eq("id", messageId).is("deleted_at", null);
      if (upd) throw upd;
    }
    after(async () => {
      const msg = await messageJson(messageId);
      if (msg) await broadcast(await memberIds(chatId), { type: "update", chat_id: chatId, seq: msg.seq, message: msg });
    });
    return true;
  } catch (e) {
    console.error("[task-from-chat] linking the message failed:", e);
    return false;
  }
}

export const POST = withErrors(handlePOST);
