import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, memberJson, readJsonObject, withErrors } from "@/lib/api";
import { rateLimitedLocal } from "@/lib/rate-limit";
import { GeminiError, geminiConfigured } from "@/lib/gemini";
import { ASK_MAX_CHARS, localPlan } from "@/lib/ask";
import { isUuid } from "@/lib/validate";
import { loadAskContext, planQuestion } from "@/lib/ask-run";
import { answerQuestion, cleanHistory } from "@/lib/ask-answer";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Whether "Ask" is offered (the search shows the scope only when the AI is set up). */
async function handleGET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  return NextResponse.json({ enabled: geminiConfigured() });
}

/**
 * "Ask the panel": { q, history? } → { target, answer, tasks?, meetings?, messages?, moments?, releases? }. The AI
 * turns the question into search fields, the rows come from the asker's own view (lib/ask-run.ts), and the AI
 * writes the answer from those rows only (lib/ask-answer.ts). `history`: the last turns, for follow-up questions.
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
  // The AI only reads the question; if it can't (busy, slow, allowance used up) the question's own
  // words make the plan instead — the person always gets results, never an error.
  const history = recordingId ? [] : cleanHistory(b.history);
  let plan;
  try {
    plan = await planQuestion(q, ctx, history);
  } catch (e) {
    if (!(e instanceof GeminiError)) throw e;
    console.warn("[ask] AI unavailable, keyword plan:", e.status, e.message);
    plan = localPlan(q, ctx);
  }
  return memberJson(u, await answerQuestion(u, q, plan, ctx, history));
}

export const GET = withErrors(handleGET);
export const POST = withErrors(handlePOST);
