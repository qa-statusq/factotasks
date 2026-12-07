import { NextRequest, NextResponse, after } from "next/server";
import { getSupabase } from "@/lib/supabase";
import { fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { broadcast, cachedMemberIds } from "@/lib/chat/server";
import { chatRpcError, messageContext } from "@/lib/chat/message-route";
import type { ChatMessage } from "@/lib/chat/types";

export const dynamic = "force-dynamic";

/** Pin / unpin a message for the whole chat: {on}. */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string; msgId: string }> }) {
  const c = await messageContext(params);
  if ("res" in c) return c.res;
  const b = await readJsonObject(req);
  const { data, error } = await getSupabase().rpc("chat_pin", { p_msg: c.msgId, p_user: c.u.uid, p_on: b.on !== false });
  if (error) return chatRpcError(error) ?? serverError(error);
  const msg = data as ChatMessage;
  if (msg.chat_id !== c.chatId) return fail("Message not found", 404);
  after(async () => broadcast(await cachedMemberIds(c.chatId), { type: "update", chat_id: c.chatId, seq: msg.seq, message: msg }));
  return NextResponse.json({ message: msg });
}

export const POST = withErrors(handlePOST);
