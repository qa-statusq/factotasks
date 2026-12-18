import { NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { memberJson, serverError, withErrors } from "@/lib/api";
import { decisionsOf, type Decision, type TopicMark } from "@/lib/decisions";

export const dynamic = "force-dynamic";

const SELECT = "id, created_at, meeting:meetings(id, title, held_at, series:meeting_series(name, color))";
type Rec = { id: string; created_at: string; meeting: { id: string; title: string; held_at: string; series: { name: string; color: string } | null } | null };

/**
 * The decisions log: every decision heard in the meeting recordings this person may open, newest
 * meeting first, each with the moment of the recording it was discussed (when the time index knows it).
 */
async function handleGET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const sb = getSupabase();
  // Same reach as the Recordings screen: admins every recording, members those of their meetings (member_recordings, 040).
  const recs = (u.role === "admin"
    ? await sb.from("meeting_recordings").select(SELECT).eq("status", "ready").order("created_at", { ascending: false }).limit(400)
    : await sb.rpc("member_recordings", { p_user: u.uid }).select(SELECT).eq("status", "ready").order("created_at", { ascending: false }).limit(400)) as unknown as { data: Rec[] | null; error: unknown };
  if (recs.error) return serverError(recs.error);
  const byId = new Map((recs.data ?? []).map((r) => [r.id, r]));
  if (!byId.size) return memberJson(u, { decisions: [] });

  const ids = [...byId.keys()];
  const rows: { recording_id: string; action_items: unknown; topics: TopicMark[] | null }[] = [];
  for (let i = 0; i < ids.length; i += 150) {
    const part = ids.slice(i, i + 150);
    let res = (await sb.from("recording_transcripts").select("recording_id, action_items, topics").eq("status", "done").in("recording_id", part)) as unknown as { data: typeof rows | null; error: unknown };
    // Without 061 there is no time index: decisions still show, just without a moment to jump to.
    if (res.error) res = (await sb.from("recording_transcripts").select("recording_id, action_items").eq("status", "done").in("recording_id", part)) as unknown as { data: typeof rows | null; error: unknown };
    if (res.error) return serverError(res.error);
    rows.push(...(res.data ?? []));
  }

  const decisions: Decision[] = [];
  for (const r of rows) {
    const rec = byId.get(r.recording_id);
    if (!rec) continue;
    decisions.push(...decisionsOf(r.recording_id, r.action_items, Array.isArray(r.topics) ? r.topics : null, rec.meeting));
  }
  const when = (d: Decision) => d.meeting?.held_at ?? byId.get(d.recording_id)?.created_at ?? "";
  decisions.sort((a, b) => when(b).localeCompare(when(a)) || (a.at ?? 0) - (b.at ?? 0));
  return memberJson(u, { decisions });
}

export const GET = withErrors(handleGET);
