import { NextRequest, NextResponse, after } from "next/server";
import { getSupabase } from "@/lib/supabase";
import { fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { rateLimitedLocal } from "@/lib/rate-limit";
import { broadcast, cachedMemberIds, notifyReaction } from "@/lib/chat/server";
import { chatRpcError, messageContext } from "@/lib/chat/message-route";
import type { ChatMessage } from "@/lib/chat/types";

export const dynamic = "force-dynamic";

/** One emoji, no letters or digits (an emoji with its skin tone / joiners). */
const EMOJI = /^(?=.*\p{Extended_Pictographic})[\p{Extended_Pictographic}\p{Emoji_Component}‍️]{1,16}$/u;

/** Add or take back a reaction: {emoji}. */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string; msgId: string }> }) {
  const c = await messageContext(params);
  if ("res" in c) return c.res;
  const [limited, b] = await Promise.all([rateLimitedLocal(c.u.uid, "chat-react", 60, 60), readJsonObject(req)]);
  if (limited) return limited;
  const emoji = typeof b.emoji === "string" ? b.emoji.trim() : "";
  if (!EMOJI.test(emoji) || emoji.length > 16) return fail("Pick an emoji");
  const { data, error } = await getSupabase().rpc("chat_react", { p_msg: c.msgId, p_user: c.u.uid, p_emoji: emoji });
  if (error) return chatRpcError(error) ?? serverError(error);
  const msg = data as ChatMessage;
  if (msg.chat_id !== c.chatId) return fail("Message not found", 404);
  after(async () => {
    await broadcast(await cachedMemberIds(c.chatId), { type: "update", chat_id: c.chatId, seq: msg.seq, message: msg });
    // The author hears about it on their devices (only when added, never their own).
    await notifyReaction(c.chatId, msg, c.u.uid, emoji);
  });
  return NextResponse.json({ message: msg });
}

export const POST = withErrors(handlePOST);
