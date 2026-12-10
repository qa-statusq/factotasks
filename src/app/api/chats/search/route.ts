import { NextRequest, NextResponse } from "next/server";
import { chatGate } from "@/lib/chat/server";
import { requireAccessUser } from "@/lib/guard";
import { serverError, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { rateLimited } from "@/lib/rate-limit";
import { getSupabase } from "@/lib/supabase";

export const dynamic = "force-dynamic";

/**
 * Search your chats (?q=, optional ?chat=<id>): every word must appear; newest first, up to 40.
 * ?files=1 searches the names of files sent in your chats instead (up to 30, newest first).
 */
async function handleGET(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const limited = await rateLimited(u.uid, "chat-search", 60, 60);
  if (limited) return limited;
  const sp = new URL(req.url).searchParams;
  const q = (sp.get("q") ?? "").trim().slice(0, 200);
  if (q.length < 2) return NextResponse.json({ results: [] });
  const chat = sp.get("chat");
  if (sp.get("files") === "1") return searchFiles(u.uid, q);
  const { data, error } = await getSupabase().rpc("chat_search", { p_user: u.uid, p_q: q, p_chat: isUuid(chat) ? chat : null, p_limit: 40 });
  if (error) return serverError(error);
  return NextResponse.json({ results: data ?? [] });
}

async function searchFiles(uid: string, q: string) {
  const sb = getSupabase();
  const { data: mine, error: e1 } = await sb.from("chat_members").select("chat_id").eq("user_id", uid);
  if (e1) return serverError(e1);
  const chats = (mine ?? []).map((r: { chat_id: string }) => r.chat_id);
  if (!chats.length) return NextResponse.json({ files: [] });
  // Each word must be in the name; LIKE wildcards typed by the user count as plain characters.
  const words = q.split(/\s+/).filter(Boolean).slice(0, 6).map((w) => w.replace(/[\\%_]/g, (c) => `\\${c}`));
  let query = sb
    .from("chat_attachments")
    .select("id, chat_id, file_name, mime, size_bytes, created_at, uploaded_by, chat_messages!inner(seq, parent_id, also_in_chat, deleted_at)")
    .in("chat_id", chats)
    .is("chat_messages.deleted_at", null);
  for (const w of words) query = query.ilike("file_name", `%${w}%`);
  const { data, error } = await query.order("created_at", { ascending: false }).limit(30);
  if (error) return serverError(error);
  type Row = { id: string; chat_id: string; file_name: string; mime: string; size_bytes: number; created_at: string; uploaded_by: string | null; chat_messages: { seq: number; parent_id: string | null; also_in_chat: boolean | null } | { seq: number; parent_id: string | null; also_in_chat: boolean | null }[] };
  const files = ((data ?? []) as unknown as Row[]).map(({ chat_messages, ...f }) => {
    const m = Array.isArray(chat_messages) ? chat_messages[0] : chat_messages;
    return { ...f, seq: m?.seq ?? null, parent_id: m?.parent_id ?? null, also_in_chat: !!m?.also_in_chat };
  });
  return NextResponse.json({ files });
}

export const GET = withErrors(handleGET);
