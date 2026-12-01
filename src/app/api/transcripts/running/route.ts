import { NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { withErrors } from "@/lib/api";

export const dynamic = "force-dynamic";

/**
 * The unfinished action-item jobs this person's open tab should keep moving (components/transcript-runner):
 * admins only (they make action items). Ids only — one small read.
 */
async function handleGET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  // Only admins make (and so drive) action items.
  if (u.role !== "admin") return NextResponse.json({ running: [] });
  const { data, error } = await getSupabase().from("recording_transcripts").select("recording_id").eq("status", "running").order("updated_at").limit(10);
  // Not set up yet (migration 041) or a blip: nothing to drive — never an error the shell would show.
  if (error) return NextResponse.json({ running: [] });
  return NextResponse.json({ running: (data ?? []).map((r) => r.recording_id as string) });
}

export const GET = withErrors(handleGET);
