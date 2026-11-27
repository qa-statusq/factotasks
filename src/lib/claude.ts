import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";

/**
 * Claude (Anthropic API) — the JUDGEMENT step of a recording's action items: it reads the English
 * notes Gemini wrote while listening (Claude takes no audio) plus the meeting's people, apps and
 * open tasks, and returns the final tasks and decisions. Server-only.
 *
 *   ANTHROPIC_API_KEY   optional (secret FACTOTASKS_ANTHROPIC_API_KEY). Without it — or when Claude
 *                       fails — the Gemini merge is used, so action items never depend on it.
 *   CLAUDE_MODEL        optional, default "claude-opus-5-5".
 */
export function claudeConfigured(): boolean {
  return !!process.env.ANTHROPIC_API_KEY;
}

let client: Anthropic | null = null;
function anthropic(): Anthropic {
  // Retries (429 / 5xx / connection) are the SDK's; one request never outlives the caller's budget.
  client ??= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 90_000 });
  return client;
}

const PointSchema = z.object({
  kind: z.enum(["task", "decision"]),
  text: z.string(),
  app: z.string().nullable(),
  owner: z.string().nullable(),
  due: z.string().nullable(),
});
const ResultSchema = z.object({ items: z.array(PointSchema) });
export type ClaudePoint = z.infer<typeof PointSchema>;

const SYSTEM = `You turn meeting notes into the meeting's action items.

The notes were written in English, part by part, by an assistant that listened to a recorded meeting of a mobile app team in India (spoken mostly in Gujarati, with English technical words and some Hindi). They may repeat things across parts, and a few lines may be guesses.

Return every TASK (something someone was told to do, said they will do, a new task or follow-up) and every DECISION (something decided or agreed) — nothing else: no status updates, explanations or small talk.

Rules for each point:
- One point = one task or one decision. Merge points that are the same thing said in different parts, keeping the most specific wording.
- text: clear, simple English, short and specific. Start a task with a verb ("Add store listing translations for Indian languages"); state a decision plainly ("Rotational shift will not be added for now"). Keep exact numbers, prices, versions and dates. No filler ("discussed", "talked about", "it was mentioned"). Never start the text with an app name or a person's name.
- owner: ONLY when the notes clearly say who will do it, AND that person is in the meeting's people list; write the name exactly as in the list. If unclear or not in the list: null. Never guess.
- app: ONLY when the point is clearly about one specific app that was named for it, AND that app is in the meeting's app list; write it exactly as in the list. A point about several apps, the team, marketing in general, or anything unclear: null. Never put an app on every point.
- due: the deadline as said ("Friday", "18 Dec", "next meeting"), else null.
- Keep the order of the meeting.
- The "points picked so far" are hints from the listener: use them, fix them, or drop them; add what the notes clearly contain but they missed.
- If the meeting has no task or decision at all, return an empty list.`;

/**
 * The final action items from the meeting's notes. Throws on failure (the caller falls back to the
 * Gemini merge); returns null when Claude declined (refusal) so the caller falls back too.
 */
export async function claudeActionItems(input: { notes: string; hints: string; people: string[]; apps: string[]; openTasks: string[]; meetingTitle: string | null }): Promise<ClaudePoint[] | null> {
  const context = [
    input.meetingTitle ? `Meeting: ${input.meetingTitle}` : "",
    input.people.length ? `The meeting's people (the ONLY possible owners): ${input.people.join(", ")}` : "No people list: owner is always null.",
    input.apps.length ? `The meeting's apps (the ONLY possible apps): ${input.apps.join(", ")}` : "No app list: app is always null.",
    input.openTasks.length ? `Open tasks already on this meeting (use the same wording when a point is about one of them):\n- ${input.openTasks.join("\n- ")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const response = await anthropic().beta.messages.parse({
    model: (process.env.CLAUDE_MODEL || "claude-opus-5-5").trim(),
    max_tokens: 16000,
    // On a policy decline the API re-runs the request on a suitable model (server-side fallback).
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "high", format: betaZodOutputFormat(ResultSchema) },
    system: SYSTEM,
    messages: [
      {
        role: "user",
        content: `${context}\n\n--- Notes, part by part ---\n${input.notes || "(no notes)"}\n\n--- Points picked so far (hints) ---\n${input.hints || "(none)"}`,
      },
    ],
  });
  if (response.stop_reason === "refusal") return null;
  return response.parsed_output?.items ?? null;
}
