import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, memberJson, readJsonObject, withErrors } from "@/lib/api";
import { rateLimitedLocal } from "@/lib/rate-limit";
import { GeminiError, geminiConfigured } from "@/lib/gemini";
import { ASK_MAX_CHARS } from "@/lib/ask";
import { isUuid } from "@/lib/validate";
import { loadAskContext, planQuestion, runPlan } from "@/lib/ask-run";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Whether "Ask" is offered (the search shows the scope only when the AI is set up). */
async function handleGET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  return NextResponse.json({ enabled: geminiConfigured() });
}

/**
 * "Ask the panel": { q } → { target, answer, tasks? | meetings? | messages? }. The AI only turns the
 * question into search fields; the rows come from the asker's own view (lib/ask-run.ts).
 */
async function handlePOST(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (!geminiConfigured()) return fail("Ask isn't set up on this server yet", 503);
  const limited = rateLimitedLocal(u.uid, "ask", 10, 60) ?? rateLimitedLocal(u.uid, "ask-hour", 80, 3600);
  if (limited) return limited;
  const b = await readJsonObject(req);
  const q = typeof b.q === "string" ? b.q.replace(/\s+/g, " ").trim().slice(0, ASK_MAX_CHARS) : "";
  if (q.length < 3) return fail("Type a question first");
  // Asked from a recording's player: about that recording only (runDiscussions still checks it may be opened).
  const recordingId = typeof b.recording_id === "string" && isUuid(b.recording_id) ? b.recording_id.toLowerCase() : null;
  const ctx = await loadAskContext(u, recordingId);
  let plan;
  try {
    plan = await planQuestion(q, ctx);
  } catch (e) {
    if (e instanceof GeminiError) {
      console.error("[ask] AI service:", e.status, e.message);
      return fail(e.status === 429 ? "The AI is busy or today's allowance is used up — try again later" : "Couldn't understand that just now — try again", e.status === 429 ? 429 : 503);
    }
    throw e;
  }
  return memberJson(u, await runPlan(u, plan, ctx.today));
}

export const GET = withErrors(handleGET);
export const POST = withErrors(handlePOST);
