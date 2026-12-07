import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, ok, serverError, readJsonObject, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { broadcast, canManage, chatForUser, memberIds, forgetChat, chatGate } from "@/lib/chat/server";
import { CHAT_LIMITS } from "@/lib/chat/types";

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
  if (access.kind !== "group") return { res: fail(access.kind === "app" ? "App groups follow the app's members" : "People can't be added to a one-to-one chat — start a group", 400) };
  if (!canManage(access)) return { res: fail("Only the group's owner or admins can change its people", 403) };
  return { u, id, access };
}

/** Add people to a group: {user_ids}. */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const r = await load(params);
  if ("res" in r) return r.res;
  const b = await readJsonObject(req);
  const ids = Array.isArray(b.user_ids) ? [...new Set(b.user_ids.filter((x: unknown): x is string => isUuid(x)))].slice(0, CHAT_LIMITS.groupMembers) : [];
  if (!ids.length) return fail("Pick at least one person");
  const { data, error } = await getSupabase().rpc("chat_add_members", { p_chat: r.id, p_by: r.u.uid, p_users: ids });
  if (error) return serverError(error);
  const added = (data ?? []) as string[];
  if (!added.length) return fail("They're already in the group (or the group is full)");
  forgetChat(r.id);
  await broadcast(await memberIds(r.id), { type: "chat", chat_id: r.id, seq: 0 });
  return ok({ added });
}

/** Remove someone: ?user=<id>. The owner can remove anyone; admins only members. */
async function handleDELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const r = await load(params);
  if ("res" in r) return r.res;
  const target = new URL(req.url).searchParams.get("user") ?? "";
  if (!isUuid(target)) return fail("Pick a person");
  if (target === r.u.uid) return fail("Use Leave group to leave");
  const sb = getSupabase();
  const { data: m } = await sb.from("chat_members").select("role").eq("chat_id", r.id).eq("user_id", target).maybeSingle();
  if (!m) return fail("They're not in this group", 404);
  if (r.access.role !== "owner" && m.role !== "member") return fail("Only the owner can remove an admin", 403);
  const before = await memberIds(r.id);
  const { error } = await sb.rpc("chat_remove_member", { p_chat: r.id, p_by: r.u.uid, p_user: target });
  if (error) return serverError(error);
  forgetChat(r.id);
  await Promise.all([broadcast([target], { type: "removed", chat_id: r.id, seq: 0 }), broadcast(before.filter((x) => x !== target), { type: "chat", chat_id: r.id, seq: 0 })]);
  return ok();
}

/** Make someone an admin or a member again: {user_id, role}. Owner only. */
async function handlePATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const r = await load(params);
  if ("res" in r) return r.res;
  if (r.access.role !== "owner") return fail("Only the owner can change roles", 403);
  const b = await readJsonObject(req);
  const target = String(b.user_id ?? "");
  if (!isUuid(target) || target === r.u.uid) return fail("Pick a person");
  if (!["admin", "member"].includes(b.role)) return fail("Invalid role");
  const { error, count } = await getSupabase().from("chat_members").update({ role: b.role }, { count: "exact" }).eq("chat_id", r.id).eq("user_id", target);
  if (error) return serverError(error);
  if (!count) return fail("They're not in this group", 404);
  forgetChat(r.id);
  await broadcast(await memberIds(r.id), { type: "chat", chat_id: r.id, seq: 0 });
  return ok();
}

export const POST = withErrors(handlePOST);
export const DELETE = withErrors(handleDELETE);
export const PATCH = withErrors(handlePATCH);
