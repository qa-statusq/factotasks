import { createHash } from "node:crypto";
import { getSupabase } from "./supabase";
import { generateJson, modelOrder } from "./gemini";
import { safeText } from "./safe-text";
import { NO_APPS_ID } from "./meeting-agenda";

/**
 * The minutes of a recorded meeting, for both MOM formats, written as ONE piece: the action items and the
 * decisions under the product each is about (a listed app, or another one the meeting names, e.g. the website),
 * each a short label and one or two sentences — the way a person writes them. The AI gets what the recording really gave (who was named for it, the due day, what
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
export interface MinutesPoint {
  /** Something to do, or something decided: each has its own heading in the mail. */
  kind: "task" | "decision";
  /** The days said for the noted points it covers, as noted. */
  due: string[];
  /** null = no app (General). */
  app: string | null;
  topic: string;
  text: string;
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

const SYSTEM = `You write the Minutes of Meeting of a software product team, as an experienced project lead would write them by hand for a mail. You get the points noted from the recording (numbered) and an index of what was discussed. Write the minutes from them.
How to write:
- One entry per subject: "topic" = 1-4 words naming it, like a label ("Check-in button", "Free plan", "Support ticket types"), no period; "text" = one or two short, clear sentences (usually 10-30 words) that a reader who missed the meeting understands on their own, even without the topic: what exactly, where (screen, report, module), and the condition, reason or day when given (a day once: "by Friday, 25 December").
- A thing to do starts with its verb ("List the support ticket types that need changes from the backend team.", "Change the colour of the Draft status on the Goal screen."). A decision is written as decided ("Plans will start from 5 employees.", "No separate mobile screens will be built."). Never mix the two: an entry covers only things to do or only decisions.
${NO_TEAM}
- One entry = ONE subject; most noted points become an entry of their own. Merge only points that say the same thing or are steps of the same piece of work (two or three at most). Never write an entry that sums up several subjects ("Various tasks", "Decisions").
- "from": the numbers of ALL noted points an entry covers. Every noted point must be covered by exactly one entry. Never drop a detail: numbers, names of people, reports, screens, limits, days. Pad nothing.
- Two noted points that contradict each other: the later one (the higher number) is what was finally said.
- Use the index of discussions only for context of the point it belongs to.
- First "groups": the products or areas these points are about, at most six: the mail is grouped by them, so a mobile app and a website must never be mixed. Then "app" of each entry: the one of them it is about, judged by the screen, page or plan it changes, not by who asked. A listed app (its screens, reports, plans, prices, clients, data, billing, tests) = its exact name from the list; people say a short name: one that is part of only one listed name means that app. Work on another product, a website or web panel that is not listed = a short name for it, as the points say it ("factoHR Web"), written the same way every time. An entry that concerns two of them equally = "Common for <first> and <second>", written the same way every time. "${NONE}" = none of these (people, process, several products).
- Order the entries of a group by importance, related ones next to each other.
- Plain, professional English with common words; complete sentences; keep the team's own names of screens, reports, features and products. No emojis, no markdown, no "ensure", "leverage", "comprehensive". Never invent anything: no name, date, number or reason that isn't given, and no purpose added at the end ("to improve visibility") unless a point says it.`;

const WITH_DISCUSSED = `- "discussed": then go through the index of discussions line by line. For each subject with a concrete result (a planned release or date, a state reached, a problem found, a next step) that no entry above tells and that is not in the tasks already in the mail, add an entry here, written the same way ("kind": "task" for a next step, else "decision"). Skip general talk and explanations of how something works. Empty when nothing is left.`;

const str = { type: "string" };
const schemaFor = (discussed: boolean) => {
  const entry = { app: str, topic: str, text: str };
  const points = {
    type: "array",
    items: {
      type: "object",
      properties: { from: { type: "array", items: { type: "integer" } }, ...entry },
      required: ["from", "app", "topic", "text"],
      propertyOrdering: ["from", "app", "topic", "text"],
    },
  };
  const extra = { type: "array", items: { type: "object", properties: { kind: { type: "string", enum: ["task", "decision"] }, ...entry }, required: ["kind", "app", "topic", "text"], propertyOrdering: ["kind", "app", "topic", "text"] } };
  return {
    type: "object",
    properties: { groups: { type: "array", items: str }, points, ...(discussed ? { discussed: extra } : {}) },
    required: ["groups", "points", ...(discussed ? ["discussed"] : [])],
    propertyOrdering: ["groups", "points", ...(discussed ? ["discussed"] : [])],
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
const VERSION = 2;
export const minutesHash = (input: MinutesInput) => createHash("sha1").update(`${VERSION}|${JSON.stringify(input)}`).digest("hex").slice(0, 16);

const line = (v: unknown, max: number) => (typeof v === "string" ? safeText(v).replace(/\s+/g, " ").trim().slice(0, max) : "");
const sentence = (v: unknown) => {
  const t = withoutTeam(line(v, 600));
  return !t || /[.!?:]$/.test(t) ? t : `${t}.`;
};
const topicOf = (v: unknown) => line(v, 80).replace(/[.:]+$/, "").trim();

/** A noted point as it stands, for when the AI can't be used or left it out. */
export function plainPoint(it: MinutesItem): MinutesPoint {
  return { kind: it.kind, due: it.due ? [it.due] : [], app: it.app, topic: "", text: sentence(it.text) };
}

/** Noted points one entry may put together. */
const MAX_MERGED = 4;

/** The AI's answer → clean points; whatever it left out is added as noted. */
export function cleanMinutes(raw: unknown, input: MinutesInput): MinutesPoint[] {
  const answer = (raw ?? {}) as { points?: unknown; discussed?: unknown };
  const rows = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]).slice(0, 150) : []);
  const groups = new Map<string, string>();
  const appOf = (v: unknown) => {
    const asked = line(v, 120).toLowerCase();
    if (!asked || asked === NONE.toLowerCase()) return null;
    // Another product or area the meeting named, written one way throughout.
    const said = line(v, 60);
    const known = input.apps.find((a) => a.toLowerCase() === asked) ?? groups.get(asked);
    if (known) return known;
    groups.set(asked, said);
    return said;
  };
  const out: MinutesPoint[] = [];
  const covered = new Set<number>();
  for (const p of rows(answer.points)) {
    const topic = topicOf(p?.topic);
    const text = sentence(p?.text);
    const from = (Array.isArray(p?.from) ? p.from : []).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= input.items.length);
    if (!topic || !text || !from.length) continue;
    // An entry made of many points is a summary, not minutes: its points come back one by one.
    if (from.length > MAX_MERGED) continue;
    // Said twice: the second entry adds nothing.
    if (from.every((n) => covered.has(n))) continue;
    from.forEach((n) => covered.add(n));
    const noted = from.map((n) => input.items[n - 1]);
    // The app the recording named for ALL of these points wins over the AI's choice.
    const named = [...new Set(noted.map((n) => n.app))];
    const app = named.length === 1 && named[0] ? named[0] : appOf(p?.app);
    out.push({ kind: noted.some((n) => n.kind === "task") ? "task" : "decision", due: [...new Set(noted.map((n) => n.due).filter((d): d is string => !!d))], app, topic, text });
  }
  input.items.forEach((it, i) => {
    if (!covered.has(i + 1)) out.push(plainPoint(it));
  });
  for (const p of input.discussed ? rows(answer.discussed) : []) {
    const topic = topicOf(p?.topic);
    const text = sentence(p?.text);
    if (topic && text && !out.some((x) => x.topic.toLowerCase() === topic.toLowerCase())) out.push({ kind: p?.kind === "task" ? "task" : "decision", due: [], app: appOf(p?.app), topic, text });
  }
  return withoutStrays(out, input.apps);
}

/** A group the AI named for a single entry is no group: it goes to General (listed apps always keep theirs). */
function withoutStrays(points: MinutesPoint[], apps: string[]): MinutesPoint[] {
  const count = new Map<string, number>();
  for (const p of points) if (p.app) count.set(p.app, (count.get(p.app) ?? 0) + 1);
  return points.map((p) => (p.app && !apps.includes(p.app) && (count.get(p.app) ?? 0) < 2 ? { ...p, app: null } : p));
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
    `App list: ${input.apps.length ? input.apps.join("; ") : "none"}`,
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
    attemptMs: 32_000,
    // The full models write it; a "lite" one only when none of them answers.
    avoidModels: modelOrder().filter((m) => /lite/i.test(m)),
    deadline: Date.now() + 95_000,
    schema: schemaFor(input.discussed),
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
