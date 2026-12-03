import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, readJsonObject, withErrors } from "@/lib/api";
import { rateLimited } from "@/lib/rate-limit";
import { GeminiError, geminiConfigured } from "@/lib/gemini";
import { LIMITS, TITLE_INPUT_MAX } from "@/lib/domain";
import { polishTask } from "@/lib/task-drafts";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** "Fix wording" in the task form: the title and description in clear, simple English (nothing is saved here). */
async function handlePOST(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (!geminiConfigured()) return fail("Fix wording isn't set up on this server yet", 503);
  const limited = await rateLimited(u.uid, "task-polish", 30, 600);
  if (limited) return limited;
  const b = await readJsonObject(req);
  // The title may hold the whole task (typed in one go) — it is split into a title and details.
  const title = typeof b.title === "string" ? b.title.trim().slice(0, TITLE_INPUT_MAX) : "";
  const description = typeof b.description === "string" ? b.description.trim().slice(0, LIMITS.description) : "";
  if (!title && !description) return fail("Write the task first");
  try {
    return NextResponse.json(await polishTask(title, description));
  } catch (e) {
    if (e instanceof GeminiError) {
      console.error("[polish] AI service:", e.status, e.message);
      return fail(e.status === 429 ? "The AI is busy or today's allowance is used up — try again later" : "Couldn't fix the wording this time — try again", e.status === 429 ? 429 : 503);
    }
    throw e;
  }
}

export const POST = withErrors(handlePOST);
