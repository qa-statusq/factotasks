import { NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";

export const dynamic = "force-dynamic";

/**
 * The unfinished action-item jobs this person's open tab should keep moving (components/transcript-runner):
 * every one for an admin, the ones a member started for a member. Ids only — one small read.
 */
export async function GET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  let q = getSupabase().from("recording_transcripts").select("recording_id").eq("status", "running").order("updated_at").limit(10);
  if (u.role !== "admin") q = q.eq("created_by", u.uid);
  const { data, error } = await q;
  // Not set up yet (migration 041) or a blip: nothing to drive — never an error the shell would show.
  if (error) return NextResponse.json({ running: [] });
  return NextResponse.json({ running: (data ?? []).map((r) => r.recording_id as string) });
}
