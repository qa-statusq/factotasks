import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, serverError, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { getSupabase } from "@/lib/supabase";
import { chatForUser, chatGate } from "@/lib/chat/server";
import type { ChatMessage } from "@/lib/chat/types";

export const dynamic = "force-dynamic";

const URL_RE = /https?:\/\/[^\s<>"')\]]+/g;

/** The chat details' lists: ?kind=files | links | pinned (newest first, up to 100). */
async function handleGET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const { id } = await params;
  if (!isUuid(id) || !(await chatForUser(u.uid, id))) return fail("Chat not found", 404);
  const kind = new URL(req.url).searchParams.get("kind");
  const sb = getSupabase();
  if (kind === "files") {
    const { data, error } = await sb
      .from("chat_attachments")
      .select("id, file_name, mime, size_bytes, width, height, created_at, uploaded_by, message:chat_messages!inner(seq, deleted_at, parent_id, also_in_chat)")
      .eq("chat_id", id)
      .not("message_id", "is", null)
      .is("message.deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) return serverError(error);
    return NextResponse.json({
      files: (data ?? []).map((f) => {
        const m = (Array.isArray(f.message) ? f.message[0] : f.message) as { seq: number; parent_id: string | null; also_in_chat: boolean } | null;
        // parent_id / also_in_chat: a thread-only reply's "Show" opens its thread (it isn't in the chat's list).
        return { id: f.id, file_name: f.file_name, mime: f.mime, size_bytes: Number(f.size_bytes), width: f.width, height: f.height, created_at: f.created_at, uploaded_by: f.uploaded_by, seq: m?.seq ?? null, parent_id: m?.parent_id ?? null, also_in_chat: !!m?.also_in_chat };
      }),
    });
  }
  if (kind === "links") {
    const { data, error } = await sb
      .from("chat_messages")
      .select("seq, sender_id, body, created_at, parent_id, also_in_chat")
      .eq("chat_id", id)
      .is("deleted_at", null)
      .eq("kind", "text")
      .or("body.ilike.*http://*,body.ilike.*https://*")
      .order("seq", { ascending: false })
      .limit(100);
    if (error) return serverError(error);
    const links: { url: string; seq: number; sender_id: string | null; created_at: string; parent_id: string | null; also_in_chat: boolean }[] = [];
    for (const m of data ?? [])
      for (const raw of (m.body as string).match(URL_RE) ?? [])
        links.push({ url: raw.replace(/[.,;:!?]+$/, ""), seq: m.seq as number, sender_id: m.sender_id as string | null, created_at: m.created_at as string, parent_id: (m.parent_id as string | null) ?? null, also_in_chat: !!m.also_in_chat });
    return NextResponse.json({ links: links.slice(0, 150) });
  }
  if (kind === "pinned") {
    const { data: rows, error } = await sb.from("chat_messages").select("id").eq("chat_id", id).not("pinned_at", "is", null).order("pinned_at", { ascending: false }).limit(50);
    if (error) return serverError(error);
    const msgs = await Promise.all((rows ?? []).map((r) => sb.rpc("chat_message_get", { p_msg: r.id }).then((x) => x.data as ChatMessage | null)));
    return NextResponse.json({ pinned: msgs.filter(Boolean) });
  }
  return fail("Choose files, links or pinned");
}

export const GET = withErrors(handleGET);
