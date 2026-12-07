import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, ok, serverError, readJsonObject, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { broadcast, canManage, chatForUser, memberIds, forgetChat, chatGate } from "@/lib/chat/server";
import { CHAT_LIMITS, type ChatExtras, type ChatMember, type ChatSummary } from "@/lib/chat/types";
import { canAccessMeeting } from "@/lib/series-access";
import type { SessionUser } from "@/lib/auth";

/** Not yet released: the version being worked on now. */
const OPEN_RELEASE = ["planned", "in_progress", "testing", "submitted"];

/**
 * What the chat is about (header strip): an app group's app and its next version per platform; a
 * meeting group's meeting (only if the caller may open it). Never fails the chat: a missing piece
 * (e.g. before migration 052) is just left out.
 */
async function chatExtras(u: SessionUser, chatId: string, kind: string): Promise<ChatExtras> {
  if (kind === "dm") return {};
  const sb = getSupabase();
  const out: ChatExtras = {};
  if (kind === "app") {
    const { data: c } = await sb.from("chats").select("app:apps(id, name)").eq("id", chatId).maybeSingle();
    const app = (Array.isArray(c?.app) ? c?.app[0] : c?.app) as { id: string; name: string } | undefined;
    if (app) {
      const { data: rel } = await sb.from("releases").select("platform, version_name, planned_date, status, created_at").eq("app_id", app.id).in("status", OPEN_RELEASE).order("planned_date", { ascending: true, nullsFirst: false }).order("created_at", { ascending: true }).limit(20);
      const next: NonNullable<ChatExtras["app"]>["next"] = [];
      for (const r of rel ?? []) {
        if (next.some((x) => x.platform === r.platform)) continue;
        next.push({ platform: r.platform as "android" | "ios", version_name: r.version_name as string, planned_date: (r.planned_date as string | null) ?? null, status: r.status as string });
      }
      next.sort((a, b) => (a.platform === "android" ? -1 : 1) - (b.platform === "android" ? -1 : 1));
      out.app = { id: app.id, name: app.name, next };
    }
  } else {
    const { data: c, error } = await sb.from("chats").select("meeting:meetings(id, title, held_at, series_id)").eq("id", chatId).maybeSingle();
    const m = error ? null : ((Array.isArray(c?.meeting) ? c?.meeting[0] : c?.meeting) as { id: string; title: string; held_at: string; series_id: string | null } | undefined);
    if (m && (await canAccessMeeting(u, m))) out.meeting = { id: m.id, title: m.title, held_at: m.held_at };
  }
  return out;
}

export const dynamic = "force-dynamic";

async function load(params: Promise<{ id: string }>) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return { res: u };
  const chatClosed = await chatGate(u);
  if (chatClosed) return { res: chatClosed };
  const { id } = await params;
  if (!isUuid(id)) return { res: fail("Chat not found", 404) };
  const access = await chatForUser(u.uid, id);
  if (!access) return { res: fail("Chat not found", 404) };
  return { u, id, access };
}

/** Read time (053) is asked for until the database says the column isn't there; then rechecked every 10 min. */
let readTimeOffUntil = 0;
/** Delivered marks (054): the same, one step earlier. */
let receiptsOffUntil = 0;
const PEOPLE = "role, last_read_seq, joined_at, user:users(id, first_name, last_name, color, is_active, title, last_seen_at)";
async function chatMembers(chatId: string) {
  const sb = getSupabase();
  if (Date.now() >= receiptsOffUntil) {
    const r = await sb.from("chat_members").select(`${PEOPLE}, last_read_at, last_delivered_seq`).eq("chat_id", chatId).order("joined_at");
    if (!r.error || r.error.code !== "42703") return r;
    receiptsOffUntil = Date.now() + 600_000;
  }
  if (Date.now() >= readTimeOffUntil) {
    const r = await sb.from("chat_members").select(`${PEOPLE}, last_read_at`).eq("chat_id", chatId).order("joined_at");
    if (!r.error || r.error.code !== "42703") return r;
    readTimeOffUntil = Date.now() + 600_000;
  }
  return sb.from("chat_members").select(PEOPLE).eq("chat_id", chatId).order("joined_at");
}

/** The chat as the list shows it, plus its members (name, role, how far each has read). */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const r = await load(params);
  if ("res" in r) return r.res;
  const sb = getSupabase();
  const [list, members, extras] = await Promise.all([
    sb.rpc("chat_list", { p_user: r.u.uid }),
    chatMembers(r.id),
    chatExtras(r.u, r.id, r.access.kind).catch(() => ({}) as ChatExtras),
  ]);
  if (list.error) return serverError(list.error);
  if (members.error) return serverError(members.error);
  // A hidden one-to-one chat isn't in the list: opening it shows it again.
  let chat = ((list.data ?? []) as ChatSummary[]).find((c) => c.id === r.id);
  if (!chat) {
    await sb.from("chat_members").update({ hidden_at: null }).eq("chat_id", r.id).eq("user_id", r.u.uid);
    const again = await sb.rpc("chat_list", { p_user: r.u.uid });
    chat = ((again.data ?? []) as ChatSummary[]).find((c) => c.id === r.id);
  }
  if (!chat) return fail("Chat not found", 404);
  const people: ChatMember[] = (members.data ?? []).map((m) => {
    const p = (Array.isArray(m.user) ? m.user[0] : m.user) as Omit<ChatMember, "role" | "last_read_seq" | "last_read_at" | "last_delivered_seq">;
    const extra = m as unknown as { last_read_at?: string | null; last_delivered_seq?: number | string | null };
    return { ...p, role: m.role as ChatMember["role"], last_read_seq: Number(m.last_read_seq), last_read_at: extra.last_read_at ?? null, ...(extra.last_delivered_seq != null ? { last_delivered_seq: Number(extra.last_delivered_seq) } : {}) };
  });
  return NextResponse.json({ chat, members: people, extras });
}

/**
 * Change a chat. Anyone, for themselves: {notify}, {muted_until} (ISO or null), {pinned}, {hidden} (one-to-one
 * only). Group owners/admins: {title}.
 */
async function handlePATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const r = await load(params);
  if ("res" in r) return r.res;
  const b = await readJsonObject(req);
  const sb = getSupabase();
  if (typeof b.title === "string") {
    if (!canManage(r.access)) return fail("Only the group's owner or admins can rename it", 403);
    const title = b.title.trim().slice(0, CHAT_LIMITS.title);
    if (!title) return fail("Give the group a name");
    if (title !== r.access.title) {
      const { error } = await sb.from("chats").update({ title }).eq("id", r.id);
      if (error) return serverError(error);
      const { data: me } = await sb.rpc("chat_user_name", { p_user: r.u.uid });
      await sb.rpc("chat_system", { p_chat: r.id, p_body: `${me} renamed the group to “${title}”` });
      forgetChat(r.id);
      await broadcast(await memberIds(r.id), { type: "chat", chat_id: r.id, seq: 0 });
    }
    return ok();
  }
  const patch: Record<string, unknown> = {};
  if (b.notify !== undefined) {
    if (!["all", "mentions", "none"].includes(b.notify)) return fail("Invalid notification setting");
    patch.notify = b.notify;
  }
  if (b.muted_until !== undefined) {
    if (b.muted_until === null) patch.muted_until = null;
    else {
      const t = Date.parse(String(b.muted_until));
      if (!Number.isFinite(t)) return fail("Invalid mute time");
      patch.muted_until = new Date(Math.min(t, Date.now() + 10 * 365 * 86400_000)).toISOString();
    }
  }
  if (b.pinned !== undefined) patch.pinned_at = b.pinned ? new Date().toISOString() : null;
  if (b.hidden !== undefined) {
    if (r.access.kind !== "dm") return fail("Only a one-to-one chat can be hidden");
    patch.hidden_at = b.hidden ? new Date().toISOString() : null;
  }
  if (!Object.keys(patch).length) return fail("Nothing to change");
  const { error } = await sb.from("chat_members").update(patch).eq("chat_id", r.id).eq("user_id", r.u.uid);
  if (error) return serverError(error);
  forgetChat(r.id);
  await broadcast([r.u.uid], { type: "chat", chat_id: r.id, seq: 0 });
  return ok();
}

/** Leave a group. An app group follows the app's members; a one-to-one chat is hidden instead. */
async function handleDELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const r = await load(params);
  if ("res" in r) return r.res;
  if (r.access.kind === "app") return fail("App groups follow the app's members — ask an admin to change them", 400);
  const sb = getSupabase();
  if (r.access.kind === "dm") {
    await sb.from("chat_members").update({ hidden_at: new Date().toISOString() }).eq("chat_id", r.id).eq("user_id", r.u.uid);
    forgetChat(r.id);
    await broadcast([r.u.uid], { type: "removed", chat_id: r.id, seq: 0 });
    return ok();
  }
  const { error } = await sb.rpc("chat_remove_member", { p_chat: r.id, p_by: r.u.uid, p_user: r.u.uid });
  if (error) return serverError(error);
  forgetChat(r.id);
  await Promise.all([broadcast([r.u.uid], { type: "removed", chat_id: r.id, seq: 0 }), memberIds(r.id).then((ids) => broadcast(ids, { type: "chat", chat_id: r.id, seq: 0 }))]);
  return ok();
}

export const GET = withErrors(handleGET);
export const PATCH = withErrors(handlePATCH);
export const DELETE = withErrors(handleDELETE);
