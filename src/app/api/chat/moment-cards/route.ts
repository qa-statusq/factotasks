import { NextRequest, NextResponse } from "next/server";
import { chatGate } from "@/lib/chat/server";
import { requireAccessUser } from "@/lib/guard";
import { withErrors } from "@/lib/api";
import { getSupabase } from "@/lib/supabase";
import { isUuid } from "@/lib/validate";
import { rateLimitedLocal } from "@/lib/rate-limit";
import { visibleRecordings } from "@/lib/ask-run";
import type { MomentCard } from "@/lib/chat/moment";

export const dynamic = "force-dynamic";

/** The recordings behind shared moments (?ids=): only those the caller may open come back. */
async function handleGET(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const ids = [...new Set((req.nextUrl.searchParams.get("ids") ?? "").split(",").filter(isUuid))].slice(0, 40);
  if (!ids.length) return NextResponse.json({ cards: [] });
  const limited = rateLimitedLocal(u.uid, "chat-moment-cards", 60, 60);
  if (limited) return limited;
  const sb = getSupabase();
  const recs = await visibleRecordings(sb, u, ids);
  if (!recs.length) return NextResponse.json({ cards: [] });
  const seen = recs.map((r) => r.id);
  const [files, lists] = await Promise.all([
    sb.from("meeting_recordings").select("id, mime, duration_sec, drive_file_id").in("id", seen),
    // Where each point starts, so an older card also knows where its point ends. Missing (before 061) = a minute.
    sb.from("recording_transcripts").select("recording_id, topics").in("recording_id", seen).eq("status", "done"),
  ]);
  if (files.error) throw files.error;
  const file = new Map((files.data ?? []).map((f) => [f.id as string, f]));
  const points = new Map((lists.data ?? []).map((l) => [l.recording_id as string, Array.isArray(l.topics) ? (l.topics as { at?: unknown }[]).map((t) => Number(t?.at)).filter(Number.isFinite) : []]));
  const cards: MomentCard[] = recs.map((r) => {
    const m = Array.isArray(r.meeting) ? r.meeting[0] : r.meeting;
    const f = file.get(r.id);
    return { id: r.id, meeting: m?.title ?? r.name, held_at: m?.held_at ?? r.created_at, duration: f?.duration_sec ? Number(f.duration_sec) : null, audio: String(f?.mime ?? "").startsWith("audio/"), gone: !f?.drive_file_id, points: points.get(r.id) ?? [] };
  });
  return NextResponse.json({ cards }, { headers: { "cache-control": "private, no-store" } });
}

export const GET = withErrors(handleGET);
