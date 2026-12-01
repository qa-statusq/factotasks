import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, memberJson, readJsonObject, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { loadRecording, type RecordingRow } from "@/lib/recordings";
import { canAccessRecording } from "@/lib/series-access";
import { DriveError } from "@/lib/google-drive";
import { GeminiError, geminiConfigured } from "@/lib/gemini";
import { getSupabase } from "@/lib/supabase";
import { loadTranscript, shapeTranscript, startTranscript, step, TranscriptError, type TranscribableRecording } from "@/lib/transcript/run";

export const dynamic = "force-dynamic";
// One unit = reading ~30 minutes of audio from storage and the AI picking out its points: well
// under a minute usually; never the whole meeting in one request.
export const maxDuration = 300;

async function guard(id: string) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return { res: u };
  if (!isUuid(id)) return { res: fail("Recording not found", 404) };
  const rec = await loadRecording(id);
  if (!rec || !(await canAccessRecording(u, rec.meeting))) return { res: fail("Recording not found", 404) };
  return { u, rec };
}

function transcribable(rec: RecordingRow): TranscribableRecording | null {
  if (rec.status !== "ready" || !rec.drive_file_id || !rec.duration_sec) return null;
  return { id: rec.id, name: rec.name, mime: rec.mime, drive_file_id: rec.drive_file_id, duration_sec: rec.duration_sec, meetingTitle: rec.meeting?.title ?? null, meetingId: rec.meeting_id ?? null };
}

/** The action items as they stand: { transcript: RecordingTranscript | null, enabled }. */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const g = await guard(id);
  if (g.res) return g.res;
  try {
    const row = await loadTranscript(id);
    // Members read finished action items only; a job in progress (or failed) is the admins' business.
    const shown = row && (g.u.role === "admin" || row.status === "done") ? shapeTranscript(row) : null;
    return memberJson(g.u, { transcript: shown, enabled: geminiConfigured() });
  } catch (e) {
    if (e instanceof TranscriptError) return fail(e.message, e.status);
    throw e;
  }
}

/**
 * Body { action: "start" | "next" | "restart" }.
 *   start / restart — queue the job and answer at once (the background runner and the cron do the
 *     work, so no page has to stay open). "restart" throws the old result away (admins, or anyone
 *     once it failed).
 *   next — do ONE unit of work and return { transcript, busy? } (what the runner calls).
 * A free-tier limit answers 429 { error, retry_after_sec, daily }; the job stays where it was.
 */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const g = await guard(id);
  if (g.res) return g.res;
  const { u, rec } = g;
  // Making action items spends the shared free AI allowance: admins only (starting, redoing and the background work).
  if (u.role !== "admin") return NextResponse.json({ error: "Only an admin can make action items" }, { status: 403 });
  const b = await readJsonObject(req);
  const action = b.action === "restart" ? "restart" : b.action === "start" ? "start" : b.action === "cancel" ? "cancel" : "next";
  // Cancel: the job and whatever it found so far go; the recording is back to "no action items".
  // A unit still in flight finds its row gone and stops without saving.
  if (action === "cancel") {
    const { error } = await getSupabase().from("recording_transcripts").delete().eq("recording_id", id);
    if (error) return fail("Couldn't cancel — try again", 500);
    return memberJson(u, { transcript: null });
  }
  if (!geminiConfigured()) return fail("Transcripts aren't set up on this server yet (no Gemini API key)", 503);
  const t = transcribable(rec);
  if (!t) return fail(rec.status === "ready" ? "This recording has no length saved, so it can't be transcribed" : "The recording is still being saved", 409);
  try {
    let row = await loadTranscript(id);
    if (action === "restart") {
      if (row && u.role !== "admin" && row.status !== "failed") return fail("Only an admin can redo this", 403);
      row = await startTranscript(t, u.uid);
      return memberJson(u, { transcript: shapeTranscript(row) });
    }
    if (!row) {
      if (action !== "start") return fail("Nothing has been started", 404);
      row = await startTranscript(t, u.uid);
      return memberJson(u, { transcript: shapeTranscript(row) });
    }
    if (action === "start" || row.status !== "running") return memberJson(u, { transcript: shapeTranscript(row) });
    const out = await step(t);
    return memberJson(u, { transcript: shapeTranscript(out.row), ...(out.busy ? { busy: true, retry_after_sec: 5 } : {}) });
  } catch (e) {
    if (e instanceof GeminiError) {
      if (e.status === 429) return NextResponse.json({ error: e.message, retry_after_sec: e.retryAfterSec ?? 30, daily: e.daily }, { status: 429 });
      console.error("[transcript] AI service:", e.status, e.message);
      return NextResponse.json({ error: e.message, retry_after_sec: 20 }, { status: 503 });
    }
    if (e instanceof DriveError) {
      console.error("[transcript] storage:", e.message);
      return NextResponse.json({ error: "Couldn't read the recording from storage — try again", retry_after_sec: 15 }, { status: 503 });
    }
    if (e instanceof TranscriptError) return fail(e.message, e.status);
    console.error("[transcript] failed:", e);
    return fail("Something went wrong while transcribing", 500);
  }
}

export const GET = withErrors(handleGET);
export const POST = withErrors(handlePOST);
