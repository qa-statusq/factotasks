import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { rateLimited } from "@/lib/rate-limit";
import { broadcast, memberIds, chatGate } from "@/lib/chat/server";
import { CHAT_LIMITS, type ChatSummary } from "@/lib/chat/types";

export const dynamic = "force-dynamic";

const GROUP_COLORS = ["#2563eb", "#0f766e", "#7c3aed", "#b45309", "#be185d", "#57534e", "#15803d", "#c2410c"];

/** Every chat of the signed-in person (pinned first, then newest) and the unread total. */
async function handleGET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const { data, error } = await getSupabase().rpc("chat_list", { p_user: u.uid });
  if (error) return serverError(error);
  const chats = (data ?? []) as ChatSummary[];
  const muted = (c: ChatSummary) => c.notify === "none" || (!!c.muted_until && c.muted_until > new Date().toISOString());
  const unread = chats.reduce((n, c) => n + (muted(c) && !c.mentioned ? 0 : c.unread), 0);
  return NextResponse.json({ chats, unread });
}

/**
 * Open a one-to-one chat ({kind:"dm", user_id}) — the existing one if there is one — or make a group
 * ({kind:"group", title, member_ids}). Anyone may do either. Replies {id}.
 */
async function handlePOST(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const limited = await rateLimited(u.uid, "chat-create", 20, 600);
  if (limited) return limited;
  const b = await readJsonObject(req);
  const sb = getSupabase();
  if (b.kind === "dm") {
    const other = String(b.user_id ?? "");
    if (!isUuid(other)) return fail("Pick a person");
    const { data: person } = await sb.from("users").select("id, is_active").eq("id", other).maybeSingle();
    if (!person) return fail("That person isn't on the team", 404);
    const { data, error } = await sb.rpc("chat_open_dm", { p_a: u.uid, p_b: other });
    if (error) return serverError(error);
    return NextResponse.json({ id: data as string });
  }
  if (b.kind === "group") {
    const title = typeof b.title === "string" ? b.title.trim().slice(0, CHAT_LIMITS.title) : "";
    if (!title) return fail("Give the group a name");
    const ids = Array.isArray(b.member_ids) ? [...new Set(b.member_ids.filter((x: unknown): x is string => isUuid(x)))] : [];
    if (!ids.filter((x) => x !== u.uid).length) return fail("Add at least one person");
    if (ids.length > CHAT_LIMITS.groupMembers - 1) return fail(`A group can have up to ${CHAT_LIMITS.groupMembers} people`);
    const color = GROUP_COLORS[Math.floor(Math.random() * GROUP_COLORS.length)];
    const { data, error } = await sb.rpc("chat_create_group", { p_by: u.uid, p_title: title, p_members: ids, p_color: color });
    if (error) return serverError(error);
    const id = data as string;
    const members = await memberIds(id);
    await broadcast(members, { type: "chat", chat_id: id, seq: 0 });
    return NextResponse.json({ id });
  }
  return fail("Choose a person or a group");
}

export const GET = withErrors(handleGET);
export const POST = withErrors(handlePOST);
