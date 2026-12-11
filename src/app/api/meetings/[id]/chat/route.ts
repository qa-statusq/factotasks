import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, serverError, withErrors } from "@/lib/api";
import { getSupabase } from "@/lib/supabase";
import { isUuid } from "@/lib/validate";
import { canAccessMeeting } from "@/lib/series-access";
import { rateLimitedLocal } from "@/lib/rate-limit";
import { broadcast, memberIds, chatGate, forgetChat } from "@/lib/chat/server";
import { CHAT_LIMITS } from "@/lib/chat/types";
import { istDate } from "@/lib/time";

export const dynamic = "force-dynamic";

/**
 * "Discuss in chat": a meeting of a series opens the SERIES' group (one for every date, 055; titled with
 * the series name, its people); a one-time meeting its own group (titled with the date). Made the first
 * time (the caller owns it), afterwards the same group, with the caller added if they aren't in it.
 * Only people who can open the meeting. Without 055 a series meeting falls back to a group per meeting.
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
  const { data: m } = await sb.from("meetings").select("id, title, held_at, series_id, series:meeting_series(name, color)").eq("id", id).maybeSingle();
  if (!m || !(await canAccessMeeting(u, m as { id: string; series_id: string | null }))) return fail("Meeting not found", 404);
  const people = m.series_id
    ? await sb.from("meeting_series_members").select("user_id").eq("series_id", m.series_id)
    : await sb.from("meeting_members").select("user_id").eq("meeting_id", id);
  if (people.error) return serverError(people.error);
  const ids = [...new Set((people.data ?? []).map((r) => r.user_id as string))].filter((x) => x !== u.uid).slice(0, CHAT_LIMITS.groupMembers - 1);
  const series = (Array.isArray(m.series) ? m.series[0] : m.series) as { name?: string; color?: string } | null;
  const color = series?.color ?? null;
  const byMeeting = () =>
    sb.rpc("chat_meeting_group", { p_meeting: id, p_by: u.uid, p_title: `${m.title as string} · ${istDate(m.held_at as string)}`.slice(0, CHAT_LIMITS.title), p_members: ids, p_color: color });
  let { data, error } = m.series_id
    ? await sb.rpc("chat_series_group", { p_series: m.series_id, p_by: u.uid, p_title: (series?.name || (m.title as string)).slice(0, CHAT_LIMITS.title), p_members: ids, p_color: color })
    : await byMeeting();
  if (error && m.series_id && (error as { code?: string }).code === "PGRST202") ({ data, error } = await byMeeting());
  if (error) {
    if ((error as { code?: string }).code === "PGRST202") return fail("Chat for meetings isn't switched on yet (migration 052)", 503);
    return serverError(error);
  }
  const res = data as { id: string; created: boolean };
  forgetChat(res.id); // people were just added: this instance's cached member list is stale
  await broadcast(await memberIds(res.id), { type: "chat", chat_id: res.id, seq: 0 });
  return NextResponse.json(res);
}

export const POST = withErrors(handlePOST);
