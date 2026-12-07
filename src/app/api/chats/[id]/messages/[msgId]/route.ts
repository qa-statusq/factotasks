import { NextRequest, NextResponse, after } from "next/server";
import { getSupabase } from "@/lib/supabase";
import { fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { rateLimited } from "@/lib/rate-limit";
import { deleteFile, driveConfigured } from "@/lib/google-drive";
import { broadcast, memberIds, messageJson } from "@/lib/chat/server";
import { chatRpcError, messageContext } from "@/lib/chat/message-route";
import { CHAT_LIMITS, taskNumbersIn, type ChatMessage } from "@/lib/chat/types";

export const dynamic = "force-dynamic";

/** Everyone's copy of the message (and of its thread root, whose count may have changed) updates live. */
async function announce(chatId: string, msg: ChatMessage) {
  const members = await memberIds(chatId);
  await broadcast(members, { type: "update", chat_id: chatId, seq: msg.seq, message: msg });
  if (msg.parent_id) {
    const root = await messageJson(msg.parent_id);
    if (root) await broadcast(members, { type: "update", chat_id: chatId, seq: root.seq, message: root });
  }
}

/** Edit your own message (24 h): {body, mentions?}. */
async function handlePATCH(req: NextRequest, { params }: { params: Promise<{ id: string; msgId: string }> }) {
  const c = await messageContext(params);
  if ("res" in c) return c.res;
  const [limited, b] = await Promise.all([rateLimited(c.u.uid, "chat-edit", 30, 60), readJsonObject(req)]);
  if (limited) return limited;
  const body = typeof b.body === "string" ? b.body.replace(/\r\n/g, "\n").replace(/^\s*\n|\s+$/g, "") : "";
  if (body.length > CHAT_LIMITS.body) return fail(`A message can be up to ${CHAT_LIMITS.body} characters`);
  const members = new Set(await memberIds(c.chatId));
  const mentions = Array.isArray(b.mentions) ? [...new Set(b.mentions.filter((x: unknown): x is string => isUuid(x) && members.has(x) && x !== c.u.uid))].slice(0, 50) : [];
  const { data, error } = await getSupabase().rpc("chat_edit", { p_msg: c.msgId, p_user: c.u.uid, p_body: body, p_mentions: mentions, p_tasks: taskNumbersIn(body) });
  if (error) return chatRpcError(error) ?? serverError(error);
  const msg = data as ChatMessage;
  if (msg.chat_id !== c.chatId) return fail("Message not found", 404);
  after(() => announce(c.chatId, msg));
  return NextResponse.json({ message: msg });
}

/** Delete your own message: its text and files go for everyone ("Message deleted" stays). */
async function handleDELETE(_req: NextRequest, { params }: { params: Promise<{ id: string; msgId: string }> }) {
  const c = await messageContext(params);
  if ("res" in c) return c.res;
  const { data, error } = await getSupabase().rpc("chat_delete", { p_msg: c.msgId, p_user: c.u.uid });
  if (error) return chatRpcError(error) ?? serverError(error);
  const res = data as { message: ChatMessage; files: string[] };
  if (res.message.chat_id !== c.chatId) return fail("Message not found", 404);
  after(async () => {
    await announce(c.chatId, res.message);
    if (driveConfigured()) for (const f of res.files) await deleteFile(f).catch(() => undefined);
  });
  return NextResponse.json({ message: res.message });
}

export const PATCH = withErrors(handlePATCH);
export const DELETE = withErrors(handleDELETE);
