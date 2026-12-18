import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, memberJson, readCappedBody, withErrors } from "@/lib/api";
import { rateLimitedLocal } from "@/lib/rate-limit";
import { GeminiError, generate, geminiConfigured } from "@/lib/gemini";
import { ASK_MAX_CHARS } from "@/lib/ask";
import { loadAskContext, planQuestion, runPlan } from "@/lib/ask-run";
import { audioPart } from "@/lib/task-drafts";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** About a minute of speech is far more than a question needs; WebM/Opus is ~4 KB a second. */
const MAX_VOICE_BYTES = 1.5 * 1024 * 1024;

/**
 * "Ask" by voice: the spoken question (Content-Type audio/…, up to 2 minutes) → { heard, …the Ask answer }.
 * English, Gujarati or Hindi (or a mix): the AI writes down what was asked, then it runs like a typed question.
 */
async function handlePOST(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (!geminiConfigured()) return fail("Ask isn't set up on this server yet", 503);
  const limited = rateLimitedLocal(u.uid, "ask", 10, 60) ?? rateLimitedLocal(u.uid, "ask-hour", 80, 3600);
  if (limited) return limited;
  const type = (req.headers.get("content-type") || "").toLowerCase();
  if (!type.startsWith("audio/")) return fail("Send the recording as audio");
  const buf = await readCappedBody(req, MAX_VOICE_BYTES);
  if (!buf) return fail("That was too long — keep the question short", 413);
  const part = await audioPart(new Uint8Array(buf), type);
  if (!part) return fail("No sound was recorded — check the microphone and try again");

  const ctx = await loadAskContext(u, null);
  let heard = "";
  let plan;
  try {
    heard = (
      await generate([part], {
        system: [
          "You hear one short spoken question to a team's task tracker. Write down ONLY the question, nothing else.",
          "The person may speak English, Gujarati or Hindi, or mix them. Keep their own words: English as English;",
          "Gujarati or Hindi written in English letters the way people type in chat (e.g. \"SwapMyFace nu last release kyare thayu?\").",
          "Spell these names exactly as given when you hear them.",
          `People: ${ctx.people.map((p) => p.name).join(", ") || "—"}.`,
          `Apps: ${ctx.apps.map((a) => a.name).join(", ") || "—"}.`,
          "If nothing understandable was said, answer with an empty line.",
        ].join("\n"),
        temperature: 0,
        maxOutputTokens: 256,
        attemptMs: 12_000,
        deadline: Date.now() + 25_000,
      })
    )
      .replace(/\s+/g, " ")
      .replace(/^["“]|["”]$/g, "")
      .trim()
      .slice(0, ASK_MAX_CHARS);
    if (heard.length < 3) return fail("Couldn't make out a question — try again, a little closer to the microphone");
    plan = await planQuestion(heard, ctx);
  } catch (e) {
    if (e instanceof GeminiError) {
      console.error("[ask/voice] AI service:", e.status, e.message);
      return fail(e.status === 429 ? "The AI is busy or today's allowance is used up — try again later" : "Couldn't understand that just now — try again", e.status === 429 ? 429 : 503);
    }
    throw e;
  }
  return memberJson(u, { heard, ...(await runPlan(u, plan, ctx.today)) });
}

export const POST = withErrors(handlePOST);
