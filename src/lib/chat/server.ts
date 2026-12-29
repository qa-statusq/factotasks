import { SignJWT } from "jose";
import { NextResponse } from "next/server";
import { chatOpenTo, getSettings } from "@/lib/settings";
import { getSupabase } from "@/lib/supabase";
import { pushToUsers } from "@/lib/push";
import { logError } from "@/lib/error-log";
import type { ChatEvent, ChatMessage, ChatRole } from "@/lib/chat/types";
import { flatBody } from "@/lib/chat/moment";

/**
 * Chat on the server: who may see a chat, live delivery to members' private channels, and the push
 * notification after a message. Every chat route goes through chatForUser — a person outside a chat
 * gets "not found", so even its existence stays private.
 */

/** Chat switched off for this person (Settings → Chat): every chat route answers 403 (never 401 — that signs out). */
export async function chatGate(u: { role: string }): Promise<NextResponse | null> {
  const { chat_access } = await getSettings();
  return chatOpenTo(chat_access, u.role) ? null : NextResponse.json({ error: "Chat is switched off" }, { status: 403 });
}

export interface ChatAccess {
  id: string;
  kind: "dm" | "group" | "app";
  archived: boolean;
  role: ChatRole;
  title: string | null;
}

export async function chatForUser(userId: string, chatId: string): Promise<ChatAccess | null> {
  const { data } = await getSupabase()
    .from("chat_members")
    .select("role, chat:chats(id, kind, title, archived_at, app:apps(name))")
    .eq("chat_id", chatId)
    .eq("user_id", userId)
    .maybeSingle();
  const c = (Array.isArray(data?.chat) ? data?.chat[0] : data?.chat) as { id: string; kind: ChatAccess["kind"]; title: string | null; archived_at: string | null; app: { name: string } | { name: string }[] | null } | undefined;
  if (!data || !c) return null;
  const app = Array.isArray(c.app) ? c.app[0] : c.app;
  return { id: c.id, kind: c.kind, archived: !!c.archived_at, role: data.role as ChatRole, title: c.kind === "app" ? (app?.name ?? null) : c.title };
}

/* ---------------- hot-path cache ---------------- */

/** A chat's settings and members, as the hot paths (send, typing, read marks, reactions) need them. */
export interface ChatContext {
  id: string;
  kind: ChatAccess["kind"];
  title: string | null;
  archived: boolean;
  members: { id: string; role: ChatRole; active: boolean }[];
}

const CTX_TTL_MS = 15_000;
const ctxCache = new Map<string, { at: number; p: Promise<ChatContext | null> }>();

/**
 * Cached for 15 s per server instance (dropped at once when this instance changes the members), so a
 * send costs one database trip. Safe for writes: chat_send / chat_react / chat_edit check membership
 * and read-only themselves — the cache only picks who gets the live event. Never use it to guard reads.
 */
export function chatContext(chatId: string): Promise<ChatContext | null> {
  const hit = ctxCache.get(chatId);
  if (hit && Date.now() - hit.at < CTX_TTL_MS) return hit.p;
  const p = (async () => {
    const { data, error } = await getSupabase()
      .from("chats")
      .select("id, kind, title, archived_at, app:apps(name), chat_members(user_id, role, user:users(is_active))")
      .eq("id", chatId)
      .maybeSingle();
    if (error || !data) return null;
    const app = (Array.isArray(data.app) ? data.app[0] : data.app) as { name: string } | null;
    const rows = (data.chat_members ?? []) as unknown as { user_id: string; role: ChatRole; user: { is_active: boolean } | { is_active: boolean }[] | null }[];
    return {
      id: data.id as string,
      kind: data.kind as ChatAccess["kind"],
      title: data.kind === "app" ? (app?.name ?? null) : ((data.title as string | null) ?? null),
      archived: !!data.archived_at,
      members: rows.map((r) => {
        const usr = Array.isArray(r.user) ? r.user[0] : r.user;
        return { id: r.user_id, role: r.role, active: usr?.is_active !== false };
      }),
    };
  })();
  ctxCache.set(chatId, { at: Date.now(), p });
  p.then((v) => v === null && ctxCache.delete(chatId), () => ctxCache.delete(chatId));
  if (ctxCache.size > 2000) for (const k of [...ctxCache.keys()].slice(0, 500)) ctxCache.delete(k);
  return p;
}

/** Members, title or archive changed here: the next hot-path call reads them fresh. */
export function forgetChat(chatId: string): void {
  ctxCache.delete(chatId);
}

/** The person's place in a cached chat context (null = not a member as far as the cache knows). */
function accessIn(ctx: ChatContext | null, userId: string): ChatAccess | null {
  const me = ctx?.members.find((m) => m.id === userId);
  return ctx && me ? { id: ctx.id, kind: ctx.kind, archived: ctx.archived, role: me.role, title: ctx.title } : null;
}

/** From the cache; someone it doesn't list (just added) is looked up fresh. For writes only (see chatContext). */
export async function cachedAccess(userId: string, chatId: string): Promise<{ access: ChatAccess; ctx: ChatContext | null } | null> {
  const ctx = await chatContext(chatId);
  const hit = accessIn(ctx, userId);
  if (hit) return { access: hit, ctx };
  forgetChat(chatId);
  const access = await chatForUser(userId, chatId);
  return access ? { access, ctx: null } : null;
}

export async function cachedMemberIds(chatId: string): Promise<string[]> {
  return (await chatContext(chatId))?.members.map((m) => m.id) ?? memberIds(chatId);
}

export const canManage = (a: ChatAccess) => a.kind === "group" && (a.role === "owner" || a.role === "admin");

export async function memberIds(chatId: string): Promise<string[]> {
  const { data } = await getSupabase().from("chat_members").select("user_id").eq("chat_id", chatId);
  return (data ?? []).map((r) => r.user_id as string);
}

/* ---------------- live delivery (Supabase Realtime) ---------------- */

function realtimeConfigured(): boolean {
  return !!(process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY && process.env.SUPABASE_JWT_SECRET);
}

// Short, so a signed-out or deactivated person's live channel closes soon (the browser asks for a new one 5 min before the end).
const TOKEN_TTL_S = 15 * 60;

/** A 15-minute pass for the browser: opens only the person's own channel (policy on realtime.messages). */
export async function realtimeToken(userId: string): Promise<{ url: string; key: string; token: string; expires_at: number } | null> {
  if (!realtimeConfigured()) return null;
  const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL_S;
  const token = await new SignJWT({ role: "authenticated" })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(userId)
    .setAudience("authenticated")
    .setIssuedAt()
    .setExpirationTime(exp)
    .sign(new TextEncoder().encode(process.env.SUPABASE_JWT_SECRET!));
  return { url: process.env.SUPABASE_URL!, key: process.env.SUPABASE_ANON_KEY!, token, expires_at: exp * 1000 };
}

/**
 * The event to each person's channel, in one request. Never throws: the message is already stored, and
 * every browser catches up from the server (by number) when it misses an event.
 */
export async function broadcast(userIds: string[], event: ChatEvent): Promise<void> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key || !userIds.length) return;
  const messages = [...new Set(userIds)].map((id) => ({ topic: `user:${id}`, event: "chat", payload: event, private: true }));
  try {
    for (let i = 0; i < messages.length; i += 100) {
      const res = await fetch(`${url}/realtime/v1/api/broadcast`, {
        method: "POST",
        headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ messages: messages.slice(i, i + 100) }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`broadcast ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
  } catch (e) {
    console.error("[chat] broadcast failed:", e);
    void logError("server", { route: "chat/broadcast", message: String((e as Error)?.message ?? e) });
  }
}

/* ---------------- push after a message ---------------- */

/**
 * Members who should hear about a message: not the sender, active, the chat not muted (a mention gets
 * through anyway), their notify setting allows it, and not looking at this chat right now.
 */
export async function notifyMessage(chatId: string, chatTitle: string, kind: ChatAccess["kind"], senderId: string, senderName: string, msg: ChatMessage, thread?: { participants: string[] }): Promise<void> {
  try {
    const sb = getSupabase();
    const now = new Date().toISOString();
    const [{ data: members }, { data: viewing }, { chat_access }] = await Promise.all([
      sb.from("chat_members").select("user_id, notify, muted_until, user:users(is_active, role)").eq("chat_id", chatId).neq("user_id", senderId),
      sb.from("chat_viewing").select("user_id").eq("chat_id", chatId).gt("until", now),
      getSettings(),
    ]);
    const watching = new Set((viewing ?? []).map((v) => v.user_id as string));
    const mentioned = new Set(msg.mentions);
    // A thread reply: the root's author and everyone who replied hear about it (the whole chat only when it
    // was also sent to the chat). Muted / off still wins, a mention still gets through.
    const following = new Set(thread?.participants ?? []);
    const toEveryone = !thread || msg.also_in_chat;
    const to = (members ?? [])
      .filter((m) => {
        const u = (Array.isArray(m.user) ? m.user[0] : m.user) as { is_active?: boolean; role?: "admin" | "member" } | null;
        if (u?.is_active === false || watching.has(m.user_id as string)) return false;
        // Settings → Chat closed to their role (e.g. admins only): no push they could only open to a 403.
        if (!chatOpenTo(chat_access, u?.role ?? "member")) return false;
        const isMention = mentioned.has(m.user_id as string);
        if (isMention) return true;
        if (m.notify === "none") return false;
        if (m.muted_until && (m.muted_until as string) > now) return false;
        if (following.has(m.user_id as string)) return true;
        if (!toEveryone || m.notify === "mentions") return false;
        return true;
      })
      .map((m) => m.user_id as string);
    if (!to.length) return;
    const text = msg.body.trim() ? flatBody(msg.body) : msg.attachments.length ? (msg.attachments.length === 1 ? "Sent a file" : `Sent ${msg.attachments.length} files`) : "";
    const preview = text.length > 120 ? `${text.slice(0, 119)}…` : text;
    await pushToUsers(to, {
      title: thread ? `${senderName} replied in a thread${kind === "dm" ? "" : ` · ${chatTitle}`}` : kind === "dm" ? senderName : `${chatTitle} · ${senderName}`,
      body: preview,
      url: msg.parent_id ? `/chat/${chatId}?thread=${msg.parent_id}` : `/chat/${chatId}`,
      tag: `chat:${chatId}`,
      kind: "chat.message",
    });
  } catch (e) {
    console.error("[chat] notify failed:", e);
  }
}

/**
 * A post from the panel in a group (weekly digest, "is live") reaches the group like a message would:
 * not to people looking at the chat, nor those who muted it, turned it off or hear only mentions, nor
 * when Chat is closed to their role. `except`: people told already (the one who released, say).
 * `tag`: a push with the same tag replaces it on the device (one notification per release).
 */
export async function pushPanelPost(chatId: string, payload: { title: string; body: string; tag?: string }, except: string[] = []): Promise<void> {
  try {
    const to = await panelPostRecipients(chatId, except);
    if (!to.length) return;
    const body = payload.body.replace(/\s+/g, " ").trim();
    await pushToUsers(to, { title: payload.title.slice(0, 120), body: body.length > 180 ? `${body.slice(0, 179)}…` : body, url: `/chat/${chatId}`, tag: payload.tag ?? `chat:${chatId}`, kind: "chat.message" });
  } catch (e) {
    console.error("[chat] panel post push failed:", e);
  }
}

/** Who a panel post in this group would push to (same rules as pushPanelPost). */
export async function panelPostRecipients(chatId: string, except: string[] = []): Promise<string[]> {
  const sb = getSupabase();
  {
    const now = new Date().toISOString();
    const [{ data: members }, { data: viewing }, { chat_access }] = await Promise.all([
      sb.from("chat_members").select("user_id, notify, muted_until, user:users(is_active, role)").eq("chat_id", chatId),
      sb.from("chat_viewing").select("user_id").eq("chat_id", chatId).gt("until", now),
      getSettings(),
    ]);
    const skip = new Set([...except, ...(viewing ?? []).map((v) => v.user_id as string)]);
    const to = (members ?? [])
      .filter((m) => {
        const u = (Array.isArray(m.user) ? m.user[0] : m.user) as { is_active?: boolean; role?: "admin" | "member" } | null;
        if (u?.is_active === false || skip.has(m.user_id as string)) return false;
        if (!chatOpenTo(chat_access, u?.role ?? "member")) return false;
        if (m.notify === "none" || m.notify === "mentions") return false;
        return !(m.muted_until && (m.muted_until as string) > now);
      })
      .map((m) => m.user_id as string);
    return to;
  }
}

/** Who is in a thread: the root's author and everyone who replied (not deleted). */
export async function threadParticipants(rootId: string): Promise<string[]> {
  const sb = getSupabase();
  const [{ data: root }, { data: replies }] = await Promise.all([
    sb.from("chat_messages").select("sender_id").eq("id", rootId).maybeSingle(),
    sb.from("chat_messages").select("sender_id").eq("parent_id", rootId).is("deleted_at", null).limit(500),
  ]);
  return [...new Set([root?.sender_id, ...(replies ?? []).map((r) => r.sender_id)].filter((x): x is string => !!x))];
}

/** A message as it now stands (after an edit, delete, reaction, pin or new reply). */
export async function messageJson(messageId: string): Promise<ChatMessage | null> {
  const { data } = await getSupabase().rpc("chat_message_get", { p_msg: messageId });
  return (data as ChatMessage | null) ?? null;
}

/* ---------------- push after a reaction ---------------- */

/**
 * "Asha reacted 👍 to: <your message>" — to the message's author only, when a reaction is ADDED (not
 * taken back) by someone else. Like a mention it is personal: "mentions only" still hears it; off,
 * muted, an inactive author or one looking at this chat right now doesn't. One per message on the
 * device (tag), so a burst of reactions shows as the latest one.
 */
export async function notifyReaction(chatId: string, msg: ChatMessage, reactorId: string, emoji: string): Promise<void> {
  try {
    const author = msg.sender_id;
    if (!author || author === reactorId || msg.kind !== "text" || msg.deleted_at) return;
    if (!msg.reactions?.some((r) => r.emoji === emoji && r.user_ids.includes(reactorId))) return; // taken back
    const sb = getSupabase();
    const now = new Date().toISOString();
    const [{ data: member }, { data: viewing }, { data: chat }, { data: reactor }, { chat_access }] = await Promise.all([
      sb.from("chat_members").select("notify, muted_until, user:users(is_active, role)").eq("chat_id", chatId).eq("user_id", author).maybeSingle(),
      sb.from("chat_viewing").select("user_id").eq("chat_id", chatId).eq("user_id", author).gt("until", now).maybeSingle(),
      sb.from("chats").select("kind, title").eq("id", chatId).maybeSingle(),
      sb.from("users").select("first_name, last_name, email").eq("id", reactorId).maybeSingle(),
      getSettings(),
    ]);
    if (!member || viewing) return;
    const u = (Array.isArray(member.user) ? member.user[0] : member.user) as { is_active?: boolean; role?: "admin" | "member" } | null;
    if (u?.is_active === false || !chatOpenTo(chat_access, u?.role ?? "member")) return;
    if (member.notify === "none" || (member.muted_until && (member.muted_until as string) > now)) return;
    const who = [reactor?.first_name, reactor?.last_name].filter(Boolean).join(" ").trim() || reactor?.email?.split("@")[0] || "Someone";
    const text = flatBody(msg.body) || "your message";
    const quote = text.length > 120 ? `${text.slice(0, 119)}…` : text;
    const where = chat?.kind === "dm" || !chat?.title ? "" : ` · ${chat.title}`;
    await pushToUsers([author], {
      title: `${who} reacted ${emoji}${where}`.slice(0, 120),
      body: `to: “${quote}”`,
      url: msg.parent_id ? `/chat/${chatId}?thread=${msg.parent_id}` : `/chat/${chatId}?m=${msg.seq}`,
      tag: `react:${msg.id}`,
      kind: "chat.message",
    });
  } catch (e) {
    console.error("[chat] reaction push failed:", e);
  }
}
