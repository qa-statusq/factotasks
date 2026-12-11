import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, readCappedBody, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { loadMeeting } from "@/lib/meetings";
import { canAccessMeeting } from "@/lib/series-access";
import { momEditorIds } from "@/lib/mom";
import { rateLimited } from "@/lib/rate-limit";
import { GeminiError, geminiConfigured } from "@/lib/gemini";
import { isNoApps } from "@/lib/meeting-agenda";
import { istToday } from "@/lib/ist";
import { displayName } from "@/lib/name";
import { audioPart, draftTasks, MAX_AUDIO_BYTES, MAX_NOTES_CHARS, type DraftContext } from "@/lib/task-drafts";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * Tasks of a meeting, spoken or pasted as rough notes → task drafts to check (nothing is created
 * here; the person reviews the list and creates the tasks). Admins and the meeting's MOM editors.
 *   body: the recording itself (Content-Type audio/…, up to 10 minutes)  or  JSON { notes }
 */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Meeting not found", 404);
  const m = await loadMeeting(id);
  if (!m || !(await canAccessMeeting(u, m))) return fail("Meeting not found", 404);
  if (u.role !== "admin" && !(await momEditorIds(m as { id: string; series_id: string | null })).includes(u.uid))
    return fail("Only an admin or a meeting manager can add tasks by voice", 403);
  if (!geminiConfigured()) return fail("Voice tasks aren't set up on this server yet", 503);
  const limited = await rateLimited(u.uid, "task-drafts", 12, 600);
  if (limited) return limited;

  const type = (req.headers.get("content-type") || "").toLowerCase();
  let input: Parameters<typeof draftTasks>[0];
  if (type.startsWith("audio/")) {
    const buf = await readCappedBody(req, MAX_AUDIO_BYTES);
    if (!buf) return fail("The recording is too long — keep it under 10 minutes", 413);
    const part = await audioPart(new Uint8Array(buf), type);
    if (!part) return fail("No sound was recorded — check the microphone and try again");
    input = { audio: part };
  } else {
    const buf = await readCappedBody(req, MAX_NOTES_CHARS * 4 + 1024);
    if (!buf) return fail("The notes are too long — paste them in two parts", 413);
    let notes = "";
    try {
      notes = String((JSON.parse(new TextDecoder().decode(buf)) as { notes?: unknown }).notes ?? "").trim();
    } catch {
      return fail("Couldn't read the notes");
    }
    if (!notes) return fail("Paste or type the notes first");
    if (notes.length > MAX_NOTES_CHARS) return fail("The notes are too long — paste them in two parts", 413);
    input = { notes };
  }

  // The names the AI may use: the team, and the meeting's apps (every app when it isn't limited).
  const sb = getSupabase();
  // An open meeting of a series follows the series' apps (as meeting_pack and action-drafts do); a closed one keeps its own.
  let appIds = (m.app_ids as string[] | null) ?? [];
  if (m.series_id && m.status !== "finalized") {
    const { data: ser } = await sb.from("meeting_series").select("app_ids").eq("id", m.series_id as string).maybeSingle();
    if (ser && Array.isArray((ser as { app_ids?: unknown }).app_ids)) appIds = (ser as { app_ids: string[] }).app_ids;
  }
  const [users, apps] = await Promise.all([
    sb.from("users").select("first_name, last_name, email").eq("is_active", true),
    isNoApps(appIds)
      ? Promise.resolve({ data: [] as { name: string }[], error: null })
      : appIds.length
        ? sb.from("apps").select("name").in("id", appIds).neq("status", "archived")
        : sb.from("apps").select("name").neq("status", "archived"),
  ]);
  if (users.error || apps.error) return fail("Couldn't read the team", 500);
  const ctx: DraftContext = {
    people: [...new Set((users.data ?? []).map((x) => displayName(x.first_name, x.last_name) || x.email.split("@")[0]).filter(Boolean))],
    apps: (apps.data ?? []).map((a) => a.name),
    today: istToday(),
    meetingTitle: m.title as string,
  };

  try {
    const drafts = await draftTasks(input, ctx);
    return NextResponse.json({ drafts });
  } catch (e) {
    if (e instanceof GeminiError) {
      console.error("[task-drafts] AI service:", e.status, e.message);
      return fail(
        e.status === 429
          ? e.daily
            ? "Today's free AI allowance is used up — type the tasks, or try again tomorrow"
            : "The AI is busy — try again in a minute"
          : "The AI couldn't read it this time — try again",
        e.status === 429 ? 429 : 503,
      );
    }
    throw e;
  }
}

export const POST = withErrors(handlePOST);
