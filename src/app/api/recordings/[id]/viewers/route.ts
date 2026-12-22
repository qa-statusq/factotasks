import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, serverError, withErrors } from "@/lib/api";
import { getSupabase } from "@/lib/supabase";
import { isUuid } from "@/lib/validate";
import { loadRecording } from "@/lib/recordings";
import { canAccessRecording } from "@/lib/series-access";
import { chatGate } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/**
 * Who may open this recording, for "Share in chat" (the rule of member_recordings: admins, the series'
 * people, or a one-time meeting's people). With ?chat=<id>,<id> how many people of those chats can't (`cants`
 * per chat, `cant` together) — only for chats the asker is in.
 */
async function handleGET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const { id } = await params;
  if (!isUuid(id)) return fail("Recording not found", 404);
  const rec = await loadRecording(id);
  if (!rec || !(await canAccessRecording(u, rec.meeting))) return fail("Recording not found", 404);
  const sb = getSupabase();
  const series = rec.meeting?.series?.id;
  const [users, people] = await Promise.all([
    sb.from("users").select("id, role").eq("is_active", true),
    series ? sb.from("meeting_series_members").select("user_id").eq("series_id", series) : sb.from("meeting_members").select("user_id").eq("meeting_id", rec.meeting_id),
  ]);
  if (users.error || people.error) return serverError((users.error ?? people.error)!);
  const listed = new Set((people.data ?? []).map((p) => p.user_id as string));
  const active = users.data ?? [];
  const can = new Set(active.filter((p) => p.role === "admin" || listed.has(p.id as string)).map((p) => p.id as string));
  const chat = req.nextUrl.searchParams.get("chat");
  if (chat) {
    const chats = [...new Set(chat.split(","))].slice(0, 10);
    if (!chats.every(isUuid)) return fail("Chat not found", 404);
    const { data, error } = await sb.from("chat_members").select("chat_id, user_id").in("chat_id", chats);
    if (error) return serverError(error);
    const here = new Set(active.map((p) => p.id as string));
    const cants: Record<string, number> = {};
    for (const c of chats) {
      const ids = (data ?? []).filter((m) => m.chat_id === c).map((m) => m.user_id as string);
      if (!ids.includes(u.uid)) return fail("Chat not found", 404);
      cants[c] = ids.filter((x) => here.has(x) && !can.has(x)).length;
    }
    return NextResponse.json({ cants, cant: Object.values(cants).reduce((a, b) => a + b, 0) }, { headers: { "Cache-Control": "private, no-store" } });
  }
  return NextResponse.json({ user_ids: [...can] }, { headers: { "Cache-Control": "private, max-age=30" } });
}

export const GET = withErrors(handleGET);
