import { NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { chatForUser, type ChatAccess, chatGate } from "@/lib/chat/server";
import type { SessionUser } from "@/lib/auth";
import { getSupabase } from "@/lib/supabase";

/** The signed-in member, the chat and the message id of a /api/chats/[id]/messages/[msgId] call — or the error to send. */
export async function messageContext(params: Promise<{ id: string; msgId: string }>): Promise<{ u: SessionUser; access: ChatAccess; chatId: string; msgId: string } | { res: NextResponse }> {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return { res: u };
  const chatClosed = await chatGate(u);
  if (chatClosed) return { res: chatClosed };
  const { id, msgId } = await params;
  if (!isUuid(id) || !isUuid(msgId)) return { res: fail("Message not found", 404) };
  const access = await chatForUser(u.uid, id);
  if (!access) return { res: fail("Chat not found", 404) };
  // The message must be OF this chat, checked before anything is written (edit / delete look only at the sender).
  const { data: own, error } = await getSupabase().from("chat_messages").select("id").eq("id", msgId).eq("chat_id", id).maybeSingle();
  if (error) return { res: fail("Something went wrong. Please try again.", 503) };
  if (!own) return { res: fail("Message not found", 404) };
  return { u, access, chatId: id, msgId };
}

/** The database's own refusals, as answers. */
export function chatRpcError(error: { code?: string; message?: string }): NextResponse | null {
  if (error.code === "P0010") return fail("Message not found", 404);
  if (error.code === "P0011") return fail("This chat is read-only", 400);
  if (error.code === "P0013") return fail(error.message || "Not allowed", 403);
  return null;
}
