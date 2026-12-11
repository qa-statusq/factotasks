import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, serverError, withErrors } from "@/lib/api";
import { getSupabase } from "@/lib/supabase";
import { isUuid } from "@/lib/validate";
import { chatForUser, chatGate } from "@/lib/chat/server";
import type { ChatReceipt } from "@/lib/chat/types";

export const dynamic = "force-dynamic";

/**
 * "Message info" for one of MY messages: when it was sent, and for each other member whether and when it
 * reached them and was read. Before 054 there are no times: delivered / read come from the read marks.
 */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string; msgId: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const { id, msgId } = await params;
  if (!isUuid(id) || !isUuid(msgId)) return fail("Message not found", 404);
  // A read: membership checked fresh (the 15 s cache is for writes only).
  const found = await chatForUser(u.uid, id);
  if (!found) return fail("Chat not found", 404);
  const sb = getSupabase();
  const { data: msg, error } = await sb.from("chat_messages").select("id, seq, sender_id, created_at, deleted_at").eq("id", msgId).eq("chat_id", id).maybeSingle();
  if (error) return serverError(error);
  if (!msg || msg.sender_id !== u.uid) return fail("Message not found", 404);
  let receipts: ChatReceipt[];
  const r = await sb.rpc("chat_message_receipts", { p_msg: msgId });
  if (!r.error) receipts = (r.data ?? []) as ChatReceipt[];
  else if ((r.error as { code?: string }).code === "PGRST202") {
    const { data: mem, error: me } = await sb.from("chat_members").select("user_id, last_read_seq").eq("chat_id", id).neq("user_id", u.uid);
    if (me) return serverError(me);
    receipts = (mem ?? []).map((m) => {
      const read = Number(m.last_read_seq) >= Number(msg.seq);
      return { user_id: m.user_id as string, delivered: read, read, delivered_at: null, read_at: null };
    });
  } else return serverError(r.error);
  return NextResponse.json({ sent_at: msg.created_at, receipts });
}

export const GET = withErrors(handleGET);
