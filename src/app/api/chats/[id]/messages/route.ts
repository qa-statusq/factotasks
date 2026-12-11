import { NextRequest, NextResponse, after } from "next/server";
import { logError } from "@/lib/error-log";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { rateLimitedLocal } from "@/lib/rate-limit";
import { displayName } from "@/lib/name";
import { broadcast, cachedAccess, chatContext, chatForUser, memberIds, messageJson, notifyMessage, threadParticipants, chatGate, forgetChat } from "@/lib/chat/server";
import { CHAT_LIMITS, taskNumbersIn, type ChatMessage } from "@/lib/chat/types";

export const dynamic = "force-dynamic";

/** chat_send_live missing (051 not run yet): use chat_send until this time, then look again. */
let liveOffUntil = 0;
/** Quoting needs 054 (p_reply); before it is run a quoted send goes without the quote. Rechecked every 60 s. */
let replyOffUntil = 0;
/** The database couldn't deliver a message live (051 present but realtime.send failed): logged at most every 10 min per instance. */
let liveFailLoggedAt = 0;

const seqParam = (v: string | null) => (v && /^\d{1,15}$/.test(v) ? Number(v) : null);

/**
 * A page of messages: newest by default, ?before=<seq> for older, ?after=<seq> for what came since,
 * ?around=<seq> for the window around one message, ?thread=<root id>[&after=<seq>] for a thread.
 */
async function handleGET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const { id } = await params;
  if (!isUuid(id)) return fail("Chat not found", 404);
  const [access] = await Promise.all([chatForUser(u.uid, id), chatContext(id)]); // opening a chat warms the send cache
  if (!access) return fail("Chat not found", 404);
  const sp = new URL(req.url).searchParams;
  const thread = sp.get("thread");
  if (thread) {
    if (!isUuid(thread)) return fail("Thread not found", 404);
    const { data, error } = await getSupabase().rpc("chat_thread_page", { p_chat: id, p_root: thread, p_after: seqParam(sp.get("after")), p_limit: 500 });
    if (error) return serverError(error);
    if (!(data as { root: unknown }).root) return fail("That message is gone", 404);
    return NextResponse.json(data);
  }
  const around = seqParam(sp.get("around"));
  if (around !== null) {
    const { data, error } = await getSupabase().rpc("chat_messages_around", { p_chat: id, p_seq: around, p_half: 25 });
    if (error) return serverError(error);
    return NextResponse.json(data);
  }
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
 * Send: {body, client_id, files?: attachment ids, mentions?: user ids, mention_all?, parent_id? (a thread reply),
 * also? (the reply shown in the chat too)}. The same client_id twice (a retry)
 * returns the first message, never a second one. Members get it live; the rest by push.
 */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const { id } = await params;
  if (!isUuid(id)) return fail("Chat not found", 404);
  // Hot path: one database trip when warm (the chat's members are cached; chat_send re-checks membership).
  const limited = rateLimitedLocal(u.uid, "chat-send", 30, 10);
  if (limited) return limited;
  const [found, b] = await Promise.all([cachedAccess(u.uid, id), readJsonObject(req)]);
  if (!found) return fail("Chat not found", 404);
  const { access, ctx } = found;
  if (access.archived) return fail("This app is archived — its group is read-only", 400);

  const body = typeof b.body === "string" ? b.body.replace(/\r\n/g, "\n").replace(/^\s*\n|\s+$/g, "") : "";
  if (body.length > CHAT_LIMITS.body) return fail(`A message can be up to ${CHAT_LIMITS.body} characters`);
  const files = Array.isArray(b.files) ? [...new Set(b.files.filter((x: unknown): x is string => isUuid(x)))] : [];
  if (files.length > CHAT_LIMITS.files) return fail(`Up to ${CHAT_LIMITS.files} files per message`);
  if (!body.trim() && !files.length) return fail("Write a message first");
  const clientId = isUuid(b.client_id) ? (b.client_id as string) : null;
  if (!clientId) return fail("Invalid message");

  const sb = getSupabase();
  let members: string[];
  if (ctx) {
    members = ctx.members.map((m) => m.id);
    if (access.kind === "dm" && ctx.members.some((m) => m.id !== u.uid && !m.active)) return fail("This person has left the team — the chat is read-only", 400);
  } else {
    members = await memberIds(id);
    if (access.kind === "dm") {
      const other = members.find((m) => m !== u.uid);
      if (other) {
        const { data: p } = await sb.from("users").select("is_active").eq("id", other).maybeSingle();
        if (p && !p.is_active) return fail("This person has left the team — the chat is read-only", 400);
      }
    }
  }
  // The cached list (15 s) can miss someone who just joined (Discuss in chat, the app-members trigger) —
  // a mention of a person not in it reads the members fresh before it is dropped.
  if (ctx && Array.isArray(b.mentions) && b.mentions.some((x: unknown) => isUuid(x) && !members.includes(x))) {
    members = await memberIds(id);
    forgetChat(id);
  }
  const memberSet = new Set(members);
  let mentions = Array.isArray(b.mentions) ? [...new Set(b.mentions.filter((x: unknown): x is string => isUuid(x) && memberSet.has(x) && x !== u.uid))].slice(0, 50) : [];
  // @all: groups only; in a big group, owners and admins only.
  if (b.mention_all === true && access.kind !== "dm" && /(^|\s)@all\b/i.test(body)) {
    if (members.length >= CHAT_LIMITS.mentionAllOpenTo && access.role !== "owner" && access.role !== "admin" && u.role !== "admin") {
      return fail(`In groups of ${CHAT_LIMITS.mentionAllOpenTo} or more, only the group's owners and admins can use @all`, 403);
    }
    mentions = members.filter((m) => m !== u.uid);
  }
  const parentId = isUuid(b.parent_id) ? (b.parent_id as string) : null;
  const replyTo = isUuid(b.reply_to) && Date.now() >= replyOffUntil ? (b.reply_to as string) : null;

  const args = {
    p_chat: id,
    p_sender: u.uid,
    p_body: body,
    p_parent: parentId,
    p_client: clientId,
    p_mentions: mentions,
    p_tasks: taskNumbersIn(body),
    p_files: files,
    p_also: !!parentId && b.also === true,
    ...(replyTo ? { p_reply: replyTo } : {}),
  };
  // 051: the database delivers the message itself (one trip sooner). Before 051 is run: chat_send + our broadcast.
  const send = async (a: Record<string, unknown>) => {
    let r = Date.now() >= liveOffUntil ? await sb.rpc("chat_send_live", a) : { data: null, error: { code: "PGRST202" } as { code?: string; message?: string } };
    if (r.error && (r.error as { code?: string }).code === "PGRST202") {
      const plain = await sb.rpc("chat_send", a);
      // chat_send takes these arguments but chat_send_live doesn't: 051 is what's missing.
      if (!plain.error || (plain.error as { code?: string }).code !== "PGRST202") liveOffUntil = Date.now() + 60_000;
      r = plain;
    }
    return r;
  };
  let { data, error } = await send(args);
  if (error && (error as { code?: string }).code === "PGRST202" && "p_reply" in args) {
    // 054 not run yet: send without the quote rather than not at all.
    replyOffUntil = Date.now() + 60_000;
    const { p_reply: _drop, ...plain } = args;
    ({ data, error } = await send(plain));
  }
  if (error) {
    const code = (error as { code?: string }).code;
    if (code === "P0010") return fail("Chat not found", 404);
    if (code === "P0011") return fail("This chat is read-only", 400);
    if (code === "P0012") return fail("That message is gone — the thread was removed", 410);
    return serverError(error);
  }
  const res = data as { message: ChatMessage; duplicate: boolean; live?: boolean };
  if (!res.duplicate) {
    const name = displayName(u.firstName, u.lastName) || u.email.split("@")[0];
    after(async () => {
      if (!res.live) {
        if (Date.now() >= liveOffUntil && Date.now() - liveFailLoggedAt > 600_000) {
          liveFailLoggedAt = Date.now();
          void logError("server", { route: "chat/live-send", message: "Database live delivery failed — sent by the server instead (check Realtime)" });
        }
        await broadcast(members, { type: "message", chat_id: id, seq: res.message.seq, message: res.message });
      }
      if (parentId) {
        // The root's reply count and repliers changed: everyone's copy updates.
        const [root, participants] = await Promise.all([messageJson(parentId), threadParticipants(parentId)]);
        if (root) await broadcast(members, { type: "update", chat_id: id, seq: root.seq, message: root });
        await notifyMessage(id, access.title ?? "Chat", access.kind, u.uid, name, res.message, { participants });
      } else {
        await notifyMessage(id, access.title ?? "Chat", access.kind, u.uid, name, res.message);
      }
    });
  }
  return NextResponse.json({ message: res.message });
}

export const GET = withErrors(handleGET);
export const POST = withErrors(handlePOST);
