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
  const recs = await visibleRecordings(getSupabase(), u, ids);
  const cards: MomentCard[] = recs.map((r) => {
    const m = Array.isArray(r.meeting) ? r.meeting[0] : r.meeting;
    return { id: r.id, meeting: m?.title ?? r.name, held_at: m?.held_at ?? r.created_at };
  });
  return NextResponse.json({ cards }, { headers: { "cache-control": "private, no-store" } });
}

export const GET = withErrors(handleGET);
