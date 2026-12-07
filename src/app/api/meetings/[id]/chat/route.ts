import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, serverError, withErrors } from "@/lib/api";
import { getSupabase } from "@/lib/supabase";
import { isUuid } from "@/lib/validate";
import { canAccessMeeting } from "@/lib/series-access";
import { rateLimitedLocal } from "@/lib/rate-limit";
import { broadcast, memberIds, chatGate } from "@/lib/chat/server";
import { CHAT_LIMITS } from "@/lib/chat/types";
import { istDate } from "@/lib/time";

export const dynamic = "force-dynamic";

/**
 * "Discuss in chat": the meeting's group — made the first time (its series' people, or a one-time
 * meeting's own people; the caller owns it), afterwards the same group, with the caller added if
 * they aren't in it. Only people who can open the meeting.
 */
async function handlePOST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const { id } = await params;
  if (!isUuid(id)) return fail("Meeting not found", 404);
  const limited = rateLimitedLocal(u.uid, "meeting-chat", 20, 60);
  if (limited) return limited;
  const sb = getSupabase();
  const { data: m } = await sb.from("meetings").select("id, title, held_at, series_id, series:meeting_series(color)").eq("id", id).maybeSingle();
  if (!m || !(await canAccessMeeting(u, m as { id: string; series_id: string | null }))) return fail("Meeting not found", 404);
  const people = m.series_id
    ? await sb.from("meeting_series_members").select("user_id").eq("series_id", m.series_id)
    : await sb.from("meeting_members").select("user_id").eq("meeting_id", id);
  if (people.error) return serverError(people.error);
  const ids = [...new Set((people.data ?? []).map((r) => r.user_id as string))].filter((x) => x !== u.uid).slice(0, CHAT_LIMITS.groupMembers - 1);
  const series = (Array.isArray(m.series) ? m.series[0] : m.series) as { color?: string } | null;
  const title = `${m.title as string} · ${istDate(m.held_at as string)}`.slice(0, CHAT_LIMITS.title);
  const { data, error } = await sb.rpc("chat_meeting_group", { p_meeting: id, p_by: u.uid, p_title: title, p_members: ids, p_color: series?.color ?? null });
  if (error) {
    if ((error as { code?: string }).code === "PGRST202") return fail("Chat for meetings isn't switched on yet (migration 052)", 503);
    return serverError(error);
  }
  const res = data as { id: string; created: boolean };
  await broadcast(await memberIds(res.id), { type: "chat", chat_id: res.id, seq: 0 });
  return NextResponse.json(res);
}

export const POST = withErrors(handlePOST);
