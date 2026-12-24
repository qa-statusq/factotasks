import { createHash } from "node:crypto";
import { getSupabase } from "./supabase";
import { generateJson } from "./gemini";
import { safeText } from "./safe-text";
import { NO_APPS_ID } from "./meeting-agenda";

/**
 * The minutes of a recorded meeting in the "points" format, written as ONE piece: the action items and the
 * decisions together, under the app each is about, related ones as sub-points of one point — the way a
 * person writes them. The AI gets what the recording really gave (who was named for it, the due day, what
 * was said around it); every item it leaves out is put back, so a point can't get lost.
 */

export interface MinutesItem {
  kind: "task" | "decision";
  text: string;
  description?: string | null;
  app: string | null;
  owner: string | null;
  /** "Friday (25 December 2026)" */
  due: string | null;
}
export interface MinutesTopic {
  topic: string;
  said: string;
}
export interface MinutesSub {
  topic: string;
  text: string;
}
export interface MinutesPoint {
  /** null = no app (General). */
  app: string | null;
  topic: string;
  text: string;
  subs: MinutesSub[];
}

const TEAM = "(?:the|our)\\s+(?:whole\\s+|entire\\s+)?team";
const WILL = "(?:will|shall|needs?\\s+to|has\\s+to|have\\s+to|should|must|is\\s+going\\s+to|is\\s+to)";
const TEAM_WILL = new RegExp(`(^|[.!?]\\s+)(?:${TEAM}|we)\\s+${WILL}\\s+(?!be\\b|not\\b)(?:now\\s+|also\\s+|then\\s+)?(\\p{L})`, "giu");

/** "The team will calculate the cost." → "Calculate the cost." — nobody learns anything from "the team". */
export function withoutTeam(text: string): string {
  return text.replace(TEAM_WILL, (_m, before: string, letter: string) => before + letter.toUpperCase());
}

/** The same rule for the AI, shared with the wording of tasks. */
export const NO_TEAM = `- NEVER write "The team will …", "The team discussed …", "We will …" or any sentence about "the team" in general. When a person is given as owner, write the sentence with their name ("<Name> will share the document."). When nobody is given, put the THING first ("An API is required to …", "The report names will be reviewed …", "The cost of … is to be estimated.") and vary how the sentences begin. A specific group that was named (the QA team, the Marketing team) may be written. Never guess who will do it.`;

/** The AI's word for "no app". */
const NONE = "General";

const SYSTEM = `You write the Minutes of Meeting of a mobile app team, as an experienced project lead would write them by hand for a mail. You get the points noted from the recording (numbered) and an index of what was discussed. Write the minutes from them.
How to write:
- One entry per subject: "topic" = 2-5 words in Title Case naming it ("Billing and Subscription", "Punch Performance Testing"), at most five words, no period; "text" = usually two or three clear sentences (20-55 words) that a reader who missed the meeting understands: what was discussed or decided, what will be done and by whom, and the condition, reason, dependency or date when given (a day once: "by Friday, 25 December").
${NO_TEAM}
- A decision is written as decided ("Deletion will be available to admins only."); a thing to do says what is pending and what happens next. Do not mark which is which.
- One entry = ONE subject. Merge noted points only when they say the same thing or are steps of the same piece of work. Never join two different subjects in one entry or one topic: documents, APIs, costs, a comparison, migration and testing are each their own entry.
- When several separate matters belong to one bigger subject (open business decisions waiting for the same meeting, several parts of one feature or one report), write ONE entry whose "text" is a single sentence introducing them ("The following decisions are pending and will be taken in Monday's meeting.") and put each matter in "subs" with its own topic and full text. The introduction must not repeat what the subs say. Only for two or more matters; the other entries have empty subs.
- "from": the numbers of ALL noted points an entry (its subs included) covers. Every noted point must be covered by exactly one entry. Do not just repeat the first line of a point: bring in what its Details say and, from the index, the reason or the current state. Never drop a detail: numbers, names of people, reports, screens, limits, days. Pad nothing: a small point may stay one sentence.
- Use the index of discussions only for context (the reason, the current state) of the point it belongs to.
- "app": decide it for every entry. An entry that concerns a listed app (its screens, reports, APIs, plans, prices, clients, data, billing, tests) goes under that app, even when the point has no "App:" line. People say a short name: a short name that is part of only one listed name means that app. "${NONE}" is only for an entry that concerns none of the listed apps, or several of them equally.
- Order the entries by importance: pending development and decisions first, small matters last.
- Plain, professional English with common words; complete sentences; keep the team's own names of screens, reports, features and products. No emojis, no markdown, no "ensure", "leverage", "comprehensive". Never invent anything: no name, date, number or reason that isn't given.`;

const WITH_DISCUSSED = `- "discussed": then go through the index of discussions line by line. For each subject with a concrete result (a planned release or date, a state reached, a problem found, a next step) that no entry above tells and that is not in the tasks already in the mail, add an entry here, written the same way. Skip general talk and explanations of how something works. Empty when nothing is left.`;

const str = { type: "string" };
const schemaFor = (apps: string[], discussed: boolean) => {
  const app = { type: "string", enum: [...apps, NONE] };
  const entry = { app, topic: str, text: str };
  const points = {
    type: "array",
    items: {
      type: "object",
      properties: { from: { type: "array", items: { type: "integer" } }, ...entry, subs: { type: "array", items: { type: "object", properties: { topic: str, text: str }, required: ["topic", "text"] } } },
      required: ["from", "app", "topic", "text", "subs"],
      propertyOrdering: ["from", "app", "topic", "text", "subs"],
    },
  };
  const extra = { type: "array", items: { type: "object", properties: entry, required: ["app", "topic", "text"], propertyOrdering: ["app", "topic", "text"] } };
  return {
    type: "object",
    properties: { points, ...(discussed ? { discussed: extra } : {}) },
    required: ["points", ...(discussed ? ["discussed"] : [])],
    propertyOrdering: ["points", ...(discussed ? ["discussed"] : [])],
  };
};

export interface MinutesInput {
  items: MinutesItem[];
  topics: MinutesTopic[];
  apps: string[];
  /** Titles of the tasks written elsewhere in the same mail. */
  tasks: string[];
  /** Also write subjects that were only discussed (asked for together with the decisions). */
  discussed: boolean;
}

/** Bumped when the rules change, so saved minutes are written again. */
const VERSION = 1;
export const minutesHash = (input: MinutesInput) => createHash("sha1").update(`${VERSION}|${JSON.stringify(input)}`).digest("hex").slice(0, 16);

const line = (v: unknown, max: number) => (typeof v === "string" ? safeText(v).replace(/\s+/g, " ").trim().slice(0, max) : "");
const sentence = (v: unknown) => {
  const t = withoutTeam(line(v, 600));
  return !t || /[.!?:]$/.test(t) ? t : `${t}.`;
};
const topicOf = (v: unknown) => line(v, 80).replace(/[.:]+$/, "").trim();

/** A noted point as it stands, for when the AI can't be used or left it out. */
export function plainPoint(it: MinutesItem): MinutesPoint {
  return { app: it.app, topic: "", text: sentence(it.kind === "decision" ? it.text : it.description || it.text), subs: [] };
}

/** The AI's answer → clean points; whatever it left out is added as noted. */
export function cleanMinutes(raw: unknown, input: MinutesInput): MinutesPoint[] {
  const answer = (raw ?? {}) as { points?: unknown; discussed?: unknown };
  const rows = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]).slice(0, 150) : []);
  const appOf = (v: unknown) => {
    const asked = line(v, 120).toLowerCase();
    return input.apps.find((a) => a.toLowerCase() === asked) ?? null;
  };
  const out: MinutesPoint[] = [];
  const covered = new Set<number>();
  for (const p of rows(answer.points)) {
    const topic = topicOf(p?.topic);
    const text = sentence(p?.text);
    const from = (Array.isArray(p?.from) ? p.from : []).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= input.items.length);
    if (!topic || !text || !from.length) continue;
    // Said twice: the second entry adds nothing.
    if (from.every((n) => covered.has(n))) continue;
    from.forEach((n) => covered.add(n));
    const subs = (Array.isArray(p?.subs) ? (p.subs as Record<string, unknown>[]) : [])
      .slice(0, 20)
      .map((s) => ({ topic: topicOf(s?.topic), text: sentence(s?.text) }))
      .filter((s) => s.text);
    // The app the recording named for these points wins over the AI's choice.
    const named = [...new Set(from.map((n) => input.items[n - 1].app).filter((a): a is string => !!a))];
    const app = named.length === 1 ? named[0] : appOf(p?.app);
    out.push({ app, topic, text, subs });
  }
  input.items.forEach((it, i) => {
    if (!covered.has(i + 1)) out.push(plainPoint(it));
  });
  for (const p of input.discussed ? rows(answer.discussed) : []) {
    const topic = topicOf(p?.topic);
    const text = sentence(p?.text);
    if (topic && text && !out.some((x) => x.topic.toLowerCase() === topic.toLowerCase())) out.push({ app: appOf(p?.app), topic, text, subs: [] });
  }
  return out;
}

export async function writeMinutes(input: MinutesInput): Promise<MinutesPoint[]> {
  const noted = input.items.map((it, i) =>
    [
      `${i + 1}. [${it.kind === "decision" ? "decided" : "to do"}] ${it.text}`,
      it.description ? `   Details: ${it.description.replace(/\s+/g, " ").slice(0, 700)}` : "",
      it.app ? `   App: ${it.app}` : "",
      it.owner ? `   Owner: ${it.owner}` : "",
      it.due ? `   Due: ${it.due}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
  );
  const text = [
    `App list: ${input.apps.length ? input.apps.join("; ") : "none (app is always null)"}`,
    `Noted points:\n${noted.join("\n")}`,
    input.topics.length ? `Index of discussions, in order:\n${input.topics.map((t) => `- ${t.topic}: ${t.said}`).join("\n").slice(0, 40_000)}` : "",
    input.tasks.length ? `Tasks already in the mail (do not write them again):\n${input.tasks.slice(0, 150).map((t) => `- ${t}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const raw = await generateJson<unknown>([{ text }], {
    system: input.discussed ? `${SYSTEM}\n${WITH_DISCUSSED}` : SYSTEM,
    temperature: 0.2,
    maxOutputTokens: 16_384,
    attemptMs: 45_000,
    deadline: Date.now() + 90_000,
    schema: schemaFor(input.apps, input.discussed),
  });
  return cleanMinutes(raw, input);
}

/** What the meeting's recordings talked about, in order; empty when there is no index (or it can't be read). */
export async function minutesTopics(meetingId: string): Promise<MinutesTopic[]> {
  try {
    const sb = getSupabase();
    const { data: recs } = await sb.from("meeting_recordings").select("id, created_at").eq("meeting_id", meetingId).eq("status", "ready").order("created_at");
    const ids = ((recs ?? []) as { id: string }[]).map((r) => r.id);
    if (!ids.length) return [];
    const { data } = await sb.from("recording_transcripts").select("recording_id, topics").in("recording_id", ids);
    const by = new Map(((data ?? []) as { recording_id: string; topics: MinutesTopic[] | null }[]).map((r) => [r.recording_id, r.topics]));
    return ids.flatMap((id) => by.get(id) ?? []).map((t) => ({ topic: t.topic, said: t.said }));
  } catch {
    return [];
  }
}

/** The names of the apps the meeting covers (its series' scope; an empty scope = every app). */
export async function minutesApps(meetingId: string): Promise<string[]> {
  try {
    const sb = getSupabase();
    const { data: m } = await sb.from("meetings").select("app_ids, status, series:meeting_series(app_ids)").eq("id", meetingId).maybeSingle();
    if (!m) return [];
    const series = (Array.isArray(m.series) ? m.series[0] : m.series) as { app_ids?: string[] | null } | null;
    const scope = ((m.status === "finalized" || !series ? m.app_ids : series.app_ids) ?? []) as string[];
    if (scope.includes(NO_APPS_ID)) return [];
    const q = sb.from("apps").select("name");
    const { data } = await (scope.length ? q.in("id", scope) : q.neq("status", "archived"));
    return ((data ?? []) as { name: string }[]).map((a) => a.name).filter(Boolean);
  } catch {
    return [];
  }
}
