import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { rateLimited } from "@/lib/rate-limit";
import { displayName } from "@/lib/name";
import { broadcast, chatForUser, memberIds, notifyMessage } from "@/lib/chat/server";
import { CHAT_LIMITS, taskNumbersIn, type ChatMessage } from "@/lib/chat/types";

export const dynamic = "force-dynamic";

const seqParam = (v: string | null) => (v && /^\d{1,15}$/.test(v) ? Number(v) : null);

/** A page of messages: newest by default, ?before=<seq> for older, ?after=<seq> for what came since. */
async function handleGET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id) || !(await chatForUser(u.uid, id))) return fail("Chat not found", 404);
  const sp = new URL(req.url).searchParams;
  const { data, error } = await getSupabase().rpc("chat_messages_page", {
    p_chat: id,
    p_before: seqParam(sp.get("before")),
    p_after: seqParam(sp.get("after")),
    p_limit: Math.min(Number(sp.get("limit")) || CHAT_LIMITS.page, 200),
  });
  if (error) return serverError(error);
  return NextResponse.json(data);
}

/**
 * Send: {body, client_id, files?: attachment ids, mentions?: user ids}. The same client_id twice (a retry)
 * returns the first message, never a second one. Members get it live; the rest by push.
 */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Chat not found", 404);
  const [access, limited, b] = await Promise.all([chatForUser(u.uid, id), rateLimited(u.uid, "chat-send", 30, 10), readJsonObject(req)]);
  if (!access) return fail("Chat not found", 404);
  if (limited) return limited;
  if (access.archived) return fail("This app is archived — its group is read-only", 400);

  const body = typeof b.body === "string" ? b.body.replace(/\r\n/g, "\n").replace(/^\s*\n|\s+$/g, "") : "";
  if (body.length > CHAT_LIMITS.body) return fail(`A message can be up to ${CHAT_LIMITS.body} characters`);
  const files = Array.isArray(b.files) ? [...new Set(b.files.filter((x: unknown): x is string => isUuid(x)))] : [];
  if (files.length > CHAT_LIMITS.files) return fail(`Up to ${CHAT_LIMITS.files} files per message`);
  if (!body.trim() && !files.length) return fail("Write a message first");
  const clientId = isUuid(b.client_id) ? (b.client_id as string) : null;
  if (!clientId) return fail("Invalid message");

  const sb = getSupabase();
  const members = await memberIds(id);
  if (access.kind === "dm") {
    const other = members.find((m) => m !== u.uid);
    if (other) {
      const { data: p } = await sb.from("users").select("is_active").eq("id", other).maybeSingle();
      if (p && !p.is_active) return fail("This person has left the team — the chat is read-only", 400);
    }
  }
  const memberSet = new Set(members);
  const mentions = Array.isArray(b.mentions) ? [...new Set(b.mentions.filter((x: unknown): x is string => isUuid(x) && memberSet.has(x) && x !== u.uid))].slice(0, 50) : [];

  const { data, error } = await sb.rpc("chat_send", {
    p_chat: id,
    p_sender: u.uid,
    p_body: body,
    p_parent: null,
    p_client: clientId,
    p_mentions: mentions,
    p_tasks: taskNumbersIn(body),
    p_files: files,
  });
  if (error) {
    const code = (error as { code?: string }).code;
    if (code === "P0010") return fail("Chat not found", 404);
    if (code === "P0011") return fail("This chat is read-only", 400);
    return serverError(error);
  }
  const res = data as { message: ChatMessage; duplicate: boolean };
  if (!res.duplicate) {
    const name = displayName(u.firstName, u.lastName) || u.email.split("@")[0];
    after(async () => {
      await broadcast(members, { type: "message", chat_id: id, seq: res.message.seq, message: res.message });
      await notifyMessage(id, access.title ?? "Chat", access.kind, u.uid, name, res.message);
    });
  }
  return NextResponse.json({ message: res.message });
}

export const GET = withErrors(handleGET);
export const POST = withErrors(handlePOST);
