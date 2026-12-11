import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { serverError, memberJson, withErrors } from "@/lib/api";
import { driveConfigured } from "@/lib/google-drive";
import { RECORDING_SELECT, shapeRecording, publicRecording, withCleanupState } from "@/lib/recordings";
import { expireStaleUploads } from "@/lib/recording-uploads";
import { memberSeriesIds, memberMeetingIds } from "@/lib/series-access";

export const dynamic = "force-dynamic";

/** Every meeting recording, newest first (the Recordings screen). Anyone signed in. */
async function handleGET(_req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  after(() => expireStaleUploads());
  if (u.role !== "admin") {
    // Members: the recordings of the series they take part in, and of one-time meetings they were
    // added to — filtered IN THE DATABASE (an inner join on the meeting), so the 200-row page holds
    // their recordings rather than the whole team's newest 200 cut down afterwards.
    // member_recordings (040): the access rule runs in SQL, so the request stays the same size
    // however many meetings they have been part of.
    let { data: rows, error: mErr } = (await getSupabase().rpc("member_recordings", { p_user: u.uid }).select(RECORDING_SELECT).order("created_at", { ascending: false }).limit(200)) as unknown as { data: unknown[] | null; error: unknown };
    if (mErr) {
      // member_recordings not there yet (code deployed before migration 040): filter through the meeting.
      const [mine, oneTime] = await Promise.all([memberSeriesIds(u.uid), memberMeetingIds(u.uid)]);
      const parts = [mine.length ? `series_id.in.(${mine.join(",")})` : "", oneTime.length ? `id.in.(${oneTime.join(",")})` : ""].filter(Boolean).join(",");
      ({ data: rows, error: mErr } = parts ? ((await getSupabase().from("meeting_recordings").select(RECORDING_SELECT.replace("meeting:meetings(", "meeting:meetings!inner(series_id, ")).or(parts, { referencedTable: "meeting" }).order("created_at", { ascending: false }).limit(200)) as unknown as { data: unknown[] | null; error: unknown }) : { data: [], error: null });
    }
    if (mErr) return serverError(mErr);
    return memberJson(u, { recordings: await withCleanupState(((rows ?? []) as unknown as Record<string, unknown>[]).map((r) => publicRecording(shapeRecording(r)))), enabled: driveConfigured() });
  }
  const { data, error } = await getSupabase().from("meeting_recordings").select(RECORDING_SELECT).order("created_at", { ascending: false }).limit(200);
  if (error) return serverError(error);
  return NextResponse.json({ recordings: await withCleanupState(((data ?? []) as unknown as Record<string, unknown>[]).map((r) => publicRecording(shapeRecording(r)))), enabled: driveConfigured() });
}

export const GET = withErrors(handleGET);
