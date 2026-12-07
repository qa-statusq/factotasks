import { SignJWT } from "jose";
import { getSupabase } from "@/lib/supabase";
import { pushToUsers } from "@/lib/push";
import { logError } from "@/lib/error-log";
import type { ChatEvent, ChatMessage, ChatRole } from "@/lib/chat/types";

/**
 * Chat on the server: who may see a chat, live delivery to members' private channels, and the push
 * notification after a message. Every chat route goes through chatForUser — a person outside a chat
 * gets "not found", so even its existence stays private.
 */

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

export const canManage = (a: ChatAccess) => a.kind === "group" && (a.role === "owner" || a.role === "admin");

export async function memberIds(chatId: string): Promise<string[]> {
  const { data } = await getSupabase().from("chat_members").select("user_id").eq("chat_id", chatId);
  return (data ?? []).map((r) => r.user_id as string);
}

/* ---------------- live delivery (Supabase Realtime) ---------------- */

export function realtimeConfigured(): boolean {
  return !!(process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY && process.env.SUPABASE_JWT_SECRET);
}

const TOKEN_TTL_S = 60 * 60;

/** A one-hour pass for the browser: opens only the person's own channel (policy on realtime.messages). */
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
export async function notifyMessage(chatId: string, chatTitle: string, kind: ChatAccess["kind"], senderId: string, senderName: string, msg: ChatMessage): Promise<void> {
  try {
    const sb = getSupabase();
    const now = new Date().toISOString();
    const [{ data: members }, { data: viewing }] = await Promise.all([
      sb.from("chat_members").select("user_id, notify, muted_until, user:users(is_active)").eq("chat_id", chatId).neq("user_id", senderId),
      sb.from("chat_viewing").select("user_id").eq("chat_id", chatId).gt("until", now),
    ]);
    const watching = new Set((viewing ?? []).map((v) => v.user_id as string));
    const mentioned = new Set(msg.mentions);
    const to = (members ?? [])
      .filter((m) => {
        const u = (Array.isArray(m.user) ? m.user[0] : m.user) as { is_active?: boolean } | null;
        if (u?.is_active === false || watching.has(m.user_id as string)) return false;
        const isMention = mentioned.has(m.user_id as string);
        if (isMention) return true;
        if (m.notify === "none" || m.notify === "mentions") return false;
        return !(m.muted_until && (m.muted_until as string) > now);
      })
      .map((m) => m.user_id as string);
    if (!to.length) return;
    const text = msg.body.trim() ? msg.body.replace(/\s+/g, " ").trim() : msg.attachments.length ? (msg.attachments.length === 1 ? "Sent a file" : `Sent ${msg.attachments.length} files`) : "";
    const preview = text.length > 120 ? `${text.slice(0, 119)}…` : text;
    await pushToUsers(to, {
      title: kind === "dm" ? senderName : `${chatTitle} · ${senderName}`,
      body: preview,
      url: `/chat/${chatId}`,
      tag: `chat:${chatId}`,
      kind: "chat.message",
    });
  } catch (e) {
    console.error("[chat] notify failed:", e);
  }
}
