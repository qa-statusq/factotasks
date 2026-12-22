/**
 * "Ask the panel" (Ctrl+K → Ask): a question in plain words → a STRUCTURED query (never SQL) → rows
 * the asker may already see. This file is the pure half — shared types, the AI's answer schema, the
 * check that turns the AI's answer into a safe plan (names → ids from the lists only, real dates,
 * known statuses), and the one-line answer built from the rows. Safe to import in the browser.
 * The server half (AI call, queries, visibility) is lib/ask-run.ts.
 */
import { PLATFORM_META, STATUS_META, TASK_STATUSES, TASK_TYPES, TYPE_META, type ReleaseStatus, type TaskStatus, type TaskType } from "@/lib/domain";
import { isYmd, shiftYmd } from "@/lib/ist";
import type { TaskCard } from "@/lib/types";

export const ASK_MAX_CHARS = 300;

/** Looks like a question (Everything offers "Ask the panel" for it). */
export function looksLikeQuestion(q: string): boolean {
  const t = q.trim().toLowerCase();
  if (t.length < 6) return false;
  if (t.endsWith("?")) return true;
  if (/^(what|which|who|whom|whose|when|where|why|how|show|list|find|give|tell|did|does|do|is|are|was|were|has|have|any|count|overdue|pending)\b/.test(t)) return true;
  // Gujarati / Hindi typed in English letters, or in their own scripts: "sir ee 5 star rating mate su kidhu hatu".
  return /\b(su|shu|shun|kem|kyare|kyre|kone|konu|kon|ketla|ketlu|kayu|kai|kidhu|kahyu|kevu|thayu|thayo|hatu|hati|hato|kya|kyu|kab|kaun|kitna|kaise|bataya|kaha|bolya|bolyu)\b/.test(t) || /[઀-૿ऀ-ॿ]/.test(t);
}

/* ---------------- Shapes ---------------- */

export type AskTarget = "tasks" | "meetings" | "messages" | "discussions" | "releases" | "apps" | "people" | "help" | "talk" | "search";
export const ASK_TARGETS: AskTarget[] = ["tasks", "meetings", "messages", "discussions", "releases", "apps", "people", "help", "talk", "search"];

/** An earlier question of the same conversation and what was answered (for "and on iOS?"). */
export interface AskTurn {
  q: string;
  a: string;
}

export interface AskContext {
  /** Today in India, YYYY-MM-DD. */
  today: string;
  meId: string;
  /** Active people (any may be named). */
  people: { id: string; name: string }[];
  /** Apps the asker may see. */
  apps: { id: string; name: string }[];
  /** Meeting series the asker may see. */
  series: { id: string; name: string }[];
  /** (037) Meetings-only members can ask about meetings (and their chats) only. */
  meetingsOnly?: boolean;
  /** The team's own words (frequent in task titles): helps the AI read spoken / misspelt terms. */
  vocab?: string[];
  /** Asked from one recording's player: the question is about that recording. */
  recordingId?: string | null;
}

export interface AskPlan {
  target: AskTarget;
  /** "list": the matching rows and their count are the answer; "explain": it takes an answer in words. */
  mode: "list" | "explain";
  personIds: string[];
  /** For the answer line ("you" for the asker). */
  personNames: string[];
  appIds: string[];
  appNames: string[];
  seriesIds: string[];
  seriesNames: string[];
  statuses: TaskStatus[];
  openOnly: boolean;
  overdue: boolean;
  doneFrom: string | null;
  doneTo: string | null;
  dueFrom: string | null;
  dueTo: string | null;
  /** Meetings: held between; messages: sent between. */
  dateFrom: string | null;
  dateTo: string | null;
  type: TaskType | null;
  platform: "android" | "ios" | null;
  text: string;
  /** Task topic search: the topic's words spelling-corrected plus close synonyms (the AI's); matched loosely. */
  keywords: string[];
  about: "list" | "decisions";
  sort: "recent" | "due" | "oldest";
  limit: number;
  /** Names the question used that match nobody here: nothing is searched then (never "everyone"). */
  unknown: string[];
  /** Discussions: who said it, as asked ("sir", "Kishanbhai") — matched against the time index's speaker. */
  speakers: string[];
  /** Discussions: only this recording. */
  recordingId?: string | null;
}

/** A moment of a meeting recording that fits the question. */
export interface AskMoment {
  recording_id: string;
  recording_name: string;
  meeting_id: string | null;
  meeting_title: string | null;
  held_at: string | null;
  /** Seconds from the recording's start. */
  at: number;
  topic: string;
  said: string;
  who: string | null;
}

export interface AskMeeting {
  id: string;
  title: string;
  held_at: string;
  status: "open" | "finalized";
  series: { id: string; name: string; color: string } | null;
  notes: string | null;
  points: { kind: "decision" | "action"; body: string }[];
}

/** The fields of a chat message the search shows (a ChatMessage fits). */
export interface AskMessage {
  id: string;
  chat_id: string;
  seq: number;
  sender_id: string | null;
  body: string;
  created_at: string;
  parent_id: string | null;
  also_in_chat?: boolean | null;
}

/** An app's version, as an answer shows it. */
export interface AskRelease {
  id: string;
  app_id: string;
  app: string;
  platform: "android" | "ios";
  version: string;
  status: ReleaseStatus;
  planned_date: string | null;
  released_at: string | null;
}

export interface AskResult {
  target: AskTarget;
  answer: string;
  tasks?: TaskCard[];
  meetings?: AskMeeting[];
  messages?: AskMessage[];
  moments?: AskMoment[];
  releases?: AskRelease[];
}

/* ---------------- What the AI answers ---------------- */

export const ASK_SCHEMA = {
  type: "object",
  properties: {
    target: { type: "string", enum: ASK_TARGETS },
    mode: { type: "string", enum: ["list", "explain"] },
    people: { type: "array", items: { type: "string" } },
    apps: { type: "array", items: { type: "string" } },
    series: { type: "array", items: { type: "string" } },
    statuses: { type: "array", items: { type: "string", enum: [...TASK_STATUSES] } },
    open_only: { type: "boolean" },
    overdue: { type: "boolean" },
    done_from: { type: "string" },
    done_to: { type: "string" },
    due_from: { type: "string" },
    due_to: { type: "string" },
    date_from: { type: "string" },
    date_to: { type: "string" },
    type: { type: "string", enum: ["any", ...TASK_TYPES] },
    platform: { type: "string", enum: ["any", "android", "ios"] },
    text: { type: "string" },
    keywords: { type: "array", items: { type: "string" } },
    about: { type: "string", enum: ["list", "decisions"] },
    sort: { type: "string", enum: ["recent", "due", "oldest"] },
    limit: { type: "integer" },
  },
  required: ["target", "mode", "people", "apps", "series", "statuses", "open_only", "overdue", "done_from", "done_to", "due_from", "due_to", "date_from", "date_to", "type", "platform", "text", "keywords", "about", "sort", "limit"],
};

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const weekday = (ymd: string) => WEEKDAYS[new Date(`${ymd}T00:00:00Z`).getUTCDay()];

/** Monday of the week holding `ymd`. */
export function weekStart(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`).getUTCDay();
  return shiftYmd(ymd, -((d + 6) % 7));
}

export function askSystemPrompt(ctx: AskContext): string {
  const list = (xs: { name: string }[], max: number) => xs.slice(0, max).map((x) => x.name).join("; ") || "(none)";
  return [
    "You turn a question about a mobile app team's task tracker into a search. You never answer the question yourself; you only fill in the search fields. Another step reads what the search finds and writes the answer.",
    "The question may be in English, Gujarati or Hindi, in Gujarati / Devanagari script or typed in English letters, with spelling mistakes ('sir ee 5 star rating mate su kidhu hatu' = what did sir say about the 5 star rating; 'member portal valo issue kyare solve thayo' = when was the member portal issue solved; su / shu = what, kyare = when, kone = who, kidhu = said, mate = about / for, thayu = happened / done). Understand the meaning, and always write text and keywords in correctly spelt ENGLISH (the data is in English).",
    ...(ctx.vocab?.length ? ["The team's own words (use these spellings when the question means them): " + ctx.vocab.join(", ")] : []),
    `Today is ${weekday(ctx.today)} ${ctx.today} (India time). Weeks start on Monday (this week started ${weekStart(ctx.today)}).`,
    "",
    `People: ${list(ctx.people, 300)}`,
    `Apps: ${list(ctx.apps, 200)}`,
    `Meeting series: ${list(ctx.series, 50)}`,
    `Task statuses: ${TASK_STATUSES.map((s) => `${s} (${STATUS_META[s].label}: ${STATUS_META[s].hint})`).join(", ")}`,
    `Task types: ${TASK_TYPES.join(", ")}`,
    "",
    "Rules:",
    "- target: tasks (work items, who did what, what is due or pending), discussions (what was SAID or discussed in a recorded meeting about a topic, at what time it came up, what someone said about something), meetings (a list of meetings, or what was decided / noted in a meeting), messages (what someone wrote in chat), releases (app versions: what is live, when a version went out, what is in it, what is planned next), apps (an app itself: who works on it, how it is doing, its store rating, reviews, complaints, crashes), people (who someone is, who works on what app, how busy someone is), help (how to do something in this panel, where a button or screen is, what a word or rule in it means, who is allowed to do what), talk (greetings, thanks, what you can do, help with wording or a general work question that needs none of the team's data), search (anything else, and anything that could be in more than one of these places).",
    "- Do NOT choose tasks just because nothing else fits: tasks is only for work items. When in doubt choose search, with the topic in text and keywords. A question about why something happened, about a client, a tool, a price, a plan or a problem is search.",
    "- mode: list when the person only wants the matching items or how many there are (\"my overdue tasks\", \"how many bugs did we fix this week\"); explain when they ask why, how, when, who, what about, the status or a summary of something, or anything that takes a sentence to answer.",
    "- Earlier questions may be given. When the new question continues them (\"and on iOS?\", \"who is doing it?\", \"ena vishe vadhare kaho\"), carry over the topic, app, person or dates it leaves out. When it is a new subject, ignore them.",
    "- For discussions: text and keywords = the topic; series / date_from / date_to only when the question names the meeting or when it was held. A speaker like sir / madam / a name goes into keywords, not people.",
    ...(ctx.meetingsOnly ? ["- This person can only search meetings, recordings and their own chat messages, so never choose tasks, releases, apps or people."] : []),
    "- people / apps / series: copy names EXACTLY from the lists above. A name that is not in the list: copy it as written (it will be reported as unknown). Use \"me\" when the person means themselves (I, me, my, mine). Empty list when not mentioned.",
    "- For tasks, people are the people the task is assigned to. For messages, the people who wrote them.",
    "- statuses: only when the question names a state. \"blocked\" or \"stuck\" = on_hold. \"finished\" / \"completed\" = done. \"pending\" / \"open\" = set open_only true instead.",
    "- done_from / done_to: when the question asks what was finished in a period (also set statuses to [\"done\"]). due_from / due_to: when it asks what is due in a period. date_from / date_to: when a meeting was held or a message was sent.",
    "- Dates are YYYY-MM-DD; \"this week\" = Monday of this week to today; \"last week\" = Monday to Sunday of the week before; \"these / last 2 weeks\" = Monday of the week before to today (N weeks = this week and the N-1 before); \"tomorrow\" = one day after today. Empty string when there is no date.",
    "- overdue: true for overdue / late / past due tasks (open tasks whose due date has passed).",
    "- type: a task type only when the question asks for that kind of task (\"open bugs\", \"features done this week\"); words like issue / problem / not working describe the topic, not the type, so leave type any for a topic search. platform: android or ios only when named; otherwise any.",
    "- text: words to look for in a task title, meeting title or message, only when the question asks about a topic that is not a person, app, status, date or type. Otherwise empty. \"How many tasks did I complete…\" has NO topic: text empty (never words like many / count / tasks). For messages it is the words the message must contain.",
    "- keywords (tasks and discussions, when text is set): the topic's important words with spelling mistakes corrected, plus other words a task about it may use instead (fixed → fix, resolve, resolved; not working → broken, issue, error, failing; login → sign in). Single words, at most 15. Empty when text is empty.",
    "- A question about one particular piece of work (\"when was the member portal issue fixed\", \"who is doing the payment gateway\") is a topic search: put the topic in text and keywords and do NOT add statuses, done dates or open_only for words like fixed / done / doing — the person wants to find that task whatever its state.",
    "- about: decisions when the question asks what was decided / agreed / the outcome of a meeting; otherwise list.",
    "- sort: due for due-date questions, recent otherwise; oldest only when asked. \"the last meeting\" = meetings, sort recent, limit 1, date_to today.",
    "- limit: how many results the question wants, 20 if not said (at most 50).",
  ].join("\n");
}

/* ---------------- The AI's answer → a safe plan ---------------- */

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
const SELF = new Set(["me", "i", "my", "mine", "myself", "you", "self"]);

/**
 * A name from the question → the matching entries (ids). Exact name first, then the whole first word
 * (a first name), then "starts with", then "contains": the first rule that finds anyone wins.
 * Several people with that first name are all taken (at most 5).
 */
export function matchNames<T extends { id: string; name: string }>(raw: string, list: T[]): T[] {
  const n = norm(raw);
  if (!n) return [];
  const rows = list.map((x) => ({ x, k: norm(x.name) }));
  const rules: ((k: string) => boolean)[] = [(k) => k === n, (k) => k.split(" ")[0] === n || k.split(" ").includes(n), (k) => k.startsWith(n), (k) => n.length >= 3 && k.includes(n)];
  for (const rule of rules) {
    const hit = rows.filter((r) => rule(r.k)).map((r) => r.x);
    if (hit.length) return hit.slice(0, 5);
  }
  return [];
}

const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const strList = (v: unknown, max = 8) => (Array.isArray(v) ? v.map((x) => str(x, 80)).filter(Boolean).slice(0, max) : []);
const ymd = (v: unknown): string | null => {
  const s = str(v, 10);
  return s && isYmd(s) ? s : null;
};
/** Add an id (and its name for the answer) once. */
const add = (ids: string[], names: string[], id: string, name: string) => {
  if (ids.includes(id)) return;
  ids.push(id);
  names.push(name);
};
/** A from/to pair in the right order. */
const pair = (a: string | null, b: string | null): [string | null, string | null] => (a && b && a > b ? [b, a] : [a, b]);

/** The AI's answer, checked: names only from the lists, real dates, known statuses — whatever it says. */
/**
 * Words that are the question itself, never a topic ("how many tasks did I complete in these 2 weeks"):
 * a topic made only of them is dropped, so "how many" is never searched for in task titles.
 */
const QUESTION_WORDS = new Set(
  "how many much count number total amount list show tell give me my mine i we our us you your the a an of in on at for to from by with this these that those last past previous next week weeks day days month months year today yesterday tomorrow so far till now until since task tasks item items work done finished finish completed complete completd complted compleated closed shipped did do does have has had is are was were be been what which who when all any some kitna kitne ketla ketli kab kyare su shu".split(" "),
);
export function topicOnly(text: string): string {
  const words = text.split(/\s+/).filter(Boolean);
  return words.every((w) => QUESTION_WORDS.has(w.toLowerCase()) || /^\d+$/.test(w)) ? "" : text;
}

export function cleanPlan(raw: unknown, ctx: AskContext): AskPlan {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  let target: AskTarget = ASK_TARGETS.includes(o.target as AskTarget) ? (o.target as AskTarget) : "tasks";
  if (ctx.meetingsOnly && target === "tasks") target = "meetings";
  if (ctx.meetingsOnly && (target === "releases" || target === "apps" || target === "people")) target = "search";
  // From a recording's own player every question is about what was said in it.
  if (ctx.recordingId) target = "discussions";
  // Discussions: a speaker is a word to look for (the time index notes who spoke when it was clear), never a filter.
  const speakers = target === "discussions" ? strList(o.people) : [];
  // Discussions: an app is a word in what was said, never a filter (the recording is visible either way).
  const appWords = target === "discussions" ? strList(o.apps) : [];
  if (target === "discussions") {
    o.people = [];
    o.apps = [];
    // From one recording's player the recording is the scope: a date the AI guessed must not hide it.
    if (ctx.recordingId) o.date_from = o.date_to = "";
  }
  const unknown: string[] = [];

  const personIds: string[] = [];
  const personNames: string[] = [];
  for (const name of strList(o.people)) {
    if (SELF.has(norm(name))) {
      add(personIds, personNames, ctx.meId, "you");
      continue;
    }
    const hit = matchNames(name, ctx.people);
    if (!hit.length) unknown.push(name);
    for (const p of hit) add(personIds, personNames, p.id, p.id === ctx.meId ? "you" : p.name);
  }
  const appIds: string[] = [];
  const appNames: string[] = [];
  for (const name of strList(o.apps)) {
    const hit = matchNames(name, ctx.apps);
    if (!hit.length) unknown.push(name);
    for (const a of hit) add(appIds, appNames, a.id, a.name);
  }
  const seriesIds: string[] = [];
  const seriesNames: string[] = [];
  for (const name of strList(o.series)) {
    // A series word the lists don't know ("weekly" when the series is "Weekly sync" is found; "the
    // meeting" isn't) only narrows nothing: series are a hint, not a person or an app.
    for (const s of matchNames(name, ctx.series)) add(seriesIds, seriesNames, s.id, s.name);
  }

  const statuses = (Array.isArray(o.statuses) ? o.statuses : []).filter((s): s is TaskStatus => typeof s === "string" && (TASK_STATUSES as readonly string[]).includes(s));
  const [doneFrom, doneTo] = pair(ymd(o.done_from), ymd(o.done_to));
  const [dueFrom, dueTo] = pair(ymd(o.due_from), ymd(o.due_to));
  const [dateFrom, dateTo] = pair(ymd(o.date_from), ymd(o.date_to));
  const type = typeof o.type === "string" && (TASK_TYPES as readonly string[]).includes(o.type) ? (o.type as TaskType) : null;
  const platform = o.platform === "android" || o.platform === "ios" ? o.platform : null;
  const lim = typeof o.limit === "number" && Number.isFinite(o.limit) ? Math.round(o.limit) : 20;
  return {
    target,
    mode: o.mode === "explain" ? "explain" : "list",
    personIds,
    personNames,
    appIds,
    appNames,
    seriesIds,
    seriesNames,
    statuses: [...new Set(statuses)],
    openOnly: o.open_only === true,
    overdue: o.overdue === true,
    doneFrom,
    doneTo,
    dueFrom,
    dueTo,
    dateFrom,
    dateTo,
    type,
    platform,
    text: topicOnly(str(o.text, 120).replace(/[(),]/g, " ").replace(/\s+/g, " ").trim()),
    keywords: [...strList(o.keywords, 15), ...appWords].map((k) => norm(k)).filter(Boolean),
    speakers: speakers.map((k) => norm(k)).filter(Boolean),
    about: o.about === "decisions" ? "decisions" : "list",
    sort: o.sort === "due" || o.sort === "oldest" ? o.sort : "recent",
    limit: Math.min(50, Math.max(1, lim)),
    unknown,
    recordingId: ctx.recordingId ?? null,
  };
}

/** The statuses a task search really uses (explicit > done period > overdue/open > any). */
export function effectiveStatuses(p: AskPlan): TaskStatus[] | null {
  if (p.statuses.length) return p.statuses;
  if (p.doneFrom || p.doneTo) return ["done"];
  if (p.overdue || p.openOnly) return ["todo", "in_progress", "in_review", "on_hold", "partial"];
  return null;
}

/* ---------------- The one-line answer ---------------- */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const shortDate = (ymd: string) => `${Number(ymd.slice(8, 10))} ${MONTHS[Number(ymd.slice(5, 7)) - 1]}`;

/** "today", "this week", "from 1 Dec to 7 Dec"… ("" when there is no range). */
export function rangeLabel(from: string | null, to: string | null, today: string): string {
  if (!from && !to) return "";
  if (from && to && from === to) {
    if (from === today) return "today";
    if (from === shiftYmd(today, 1)) return "tomorrow";
    if (from === shiftYmd(today, -1)) return "yesterday";
    return `on ${shortDate(from)}`;
  }
  const mon = weekStart(today);
  if (from === mon && (!to || to >= today) && (!to || to <= shiftYmd(mon, 6))) return "this week";
  if (from === shiftYmd(mon, -7) && to === shiftYmd(mon, -1)) return "last week";
  if (from === shiftYmd(mon, 7) && to === shiftYmd(mon, 13)) return "next week";
  if (from === `${today.slice(0, 8)}01` && (!to || to >= today)) return "this month";
  if (from && to) return `from ${shortDate(from)} to ${shortDate(to)}`;
  return from ? `since ${shortDate(from)}` : `until ${shortDate(to!)}`;
}

const joinNames = (xs: string[]) => (xs.length <= 1 ? xs[0] ?? "" : xs.length === 2 ? `${xs[0]} and ${xs[1]}` : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const plural = (n: number, one: string, many = `${one}s`) => (n === 1 ? one : many);
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const firstName = (s: string) => (s === "you" ? s : s.split(" ")[0]);

/** "Kavy finished 4 tasks this week", "3 overdue Android tasks", "No SwapMyFace tasks on hold". */
export function answerLine(p: AskPlan, count: number, today: string, extra: { decisions?: number; meetingTitle?: string } = {}): string {
  if (p.unknown.length) return `Couldn't find ${joinNames(p.unknown.map((x) => `“${x}”`))} here — check the spelling.`;
  const n = count;
  const who = joinNames(p.personNames.map(firstName));
  if (p.target === "meetings") {
    if (p.about === "decisions" && n === 1 && extra.meetingTitle) {
      const d = extra.decisions ?? 0;
      return d ? `${d} ${plural(d, "decision or action", "decisions and actions")} noted in “${extra.meetingTitle}”.` : `Nothing was noted as decided in “${extra.meetingTitle}” — see its notes.`;
    }
    const when = rangeLabel(p.dateFrom, p.dateTo, today);
    const what = `${joinNames(p.seriesNames)}${p.seriesNames.length ? " " : ""}${plural(n, "meeting")}`;
    return n ? `${n} ${what}${when ? ` ${when}` : ""}.` : `No ${what}${when ? ` ${when}` : ""} found.`;
  }
  if (p.target === "discussions") return n ? `${n} ${plural(n, "moment")} found in the recordings.` : "Nothing like that was found in the recordings.";
  if (p.target === "messages") {
    const when = rangeLabel(p.dateFrom, p.dateTo, today);
    const base = `${plural(n, "message")}${who ? ` from ${who}` : ""}${p.text ? ` mentioning “${p.text}”` : ""}${when ? ` ${when}` : ""}`;
    return n ? `${n}${n >= 50 ? "+" : ""} ${base}.` : `No ${base}.`;
  }
  const statuses = effectiveStatuses(p);
  const pre = [p.overdue ? "overdue" : "", p.platform ? PLATFORM_META[p.platform].label : "", joinNames(p.appNames), p.type ? TYPE_META[p.type].label.toLowerCase() : ""].filter(Boolean).join(" ");
  const thing = `${pre ? `${pre} ` : ""}${plural(n, "task")}${p.text ? ` about “${p.text}”` : ""}`;
  const finished = p.doneFrom || p.doneTo || (statuses?.length === 1 && statuses[0] === "done");
  if (finished) {
    const when = rangeLabel(p.doneFrom, p.doneTo, today);
    return `${who ? capital(who) : "The team"} finished ${n === 0 ? "no" : n} ${thing}${when ? ` ${when}` : ""}.`;
  }
  const state = statuses && !p.overdue && !(p.openOnly && !p.statuses.length) ? ` ${joinNames(statuses.map((s) => STATUS_META[s].label.toLowerCase()))}` : p.openOnly && !p.overdue ? " still open" : "";
  const due = rangeLabel(p.dueFrom, p.dueTo, today);
  const tail = `${state}${who ? ` for ${who}` : ""}${due ? ` due ${due}` : ""}`;
  return n ? `${n} ${thing}${tail}.` : `No ${thing}${tail}.`;
}

/* ---------------- Topic search over tasks (loose: typos, other word forms, synonyms) ---------------- */

const TOPIC_STOP = new Set(
  "a an the and or but of to in on at by for with from into about is are was were be been being has have had do does did done not no yes it its this that these those there their them they we our you your i me my he she his her what when where which who whom why how any all some task tasks issue issues please tell show find get give list ever still also just like".split(" "),
);
/** Light stemming: fixed / fixes / fixing → fix, modules → module, working → work. */
export function stem(w: string): string {
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("ied")) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("es")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}
const wordsOf = (s: string) => norm(s).split(" ").filter((w) => w.length >= 2);

/** Edit distance, stopping early once it passes `max`. */
function within(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]);
    }
    if (best > max) return false;
    prev = cur;
  }
  return prev[b.length] <= max;
}

/** Does a search word match a word of the task? Same stem, a long-enough prefix, or a small typo. */
export function wordMatches(q: string, w: string): boolean {
  if (q === w) return true;
  const a = stem(q);
  const b = stem(w);
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return true;
  // A typo: judged on the words as typed and on their stems ("wrking" ~ "working", "membr" ~ "member").
  const tol = (x: string, y: string) => (Math.min(x.length, y.length) >= 8 ? 2 : Math.min(x.length, y.length) >= 4 ? 1 : 0);
  return (tol(q, w) > 0 && within(q, w, tol(q, w))) || (tol(a, b) > 0 && within(a, b, tol(a, b)));
}

export interface TopicTerms {
  /** Words the person typed (corrected by the AI when it could). */
  main: string[];
  /** The AI's other words for the same thing: count less. */
  extra: string[];
}
export function topicTerms(text: string, keywords: string[]): TopicTerms {
  const keep = (w: string) => w.length >= 2 && !TOPIC_STOP.has(w);
  const main = [...new Set(wordsOf(text).filter(keep))];
  const extra = [...new Set(keywords.flatMap(wordsOf).filter(keep))].filter((k) => !main.some((m) => wordMatches(m, k)));
  return { main, extra };
}

/**
 * How well a task fits the topic: each typed word found in the title counts 2, in the description 1;
 * the AI's extra words count half that. 0 = nothing in common.
 */
export function topicScore(t: TopicTerms, title: string, description: string | null): number {
  const tw = wordsOf(title);
  const dw = wordsOf(description ?? "");
  const one = (q: string) => (tw.some((w) => wordMatches(q, w)) ? 2 : dw.some((w) => wordMatches(q, w)) ? 1 : 0);
  return t.main.reduce((n, q) => n + one(q), 0) + t.extra.reduce((n, q) => n + one(q) * 0.5, 0);
}

/** The tasks that fit, best first: at least a typed word's worth, and not far behind the best one. */
export function rankByTopic<T extends { title: string; description?: string | null; updated_at?: string }>(rows: T[], t: TopicTerms): T[] {
  const scored = rows.map((r) => ({ r, s: topicScore(t, r.title, r.description ?? null) })).filter((x) => x.s >= 1);
  if (!scored.length) return [];
  const best = Math.max(...scored.map((x) => x.s));
  return scored
    .filter((x) => x.s >= Math.max(1, best * 0.45))
    .sort((a, b) => b.s - a.s || (b.r.updated_at ?? "").localeCompare(a.r.updated_at ?? ""))
    .map((x) => x.r);
}

/** A near word, not the same one: a long shared beginning ("freshchat" ~ "freshdesk", "playstore" ~ "playconsole"). */
export function nearWord(q: string, w: string): boolean {
  if (q.length < 5 || w.length < 5) return false;
  let i = 0;
  while (i < q.length && i < w.length && q[i] === w[i]) i++;
  return i >= 5 && i * 2 >= Math.min(q.length, w.length);
}

/**
 * When nothing fits: the rows that fit a NEAR word of each typed word nothing matched, with those
 * words (most common first) so the answer can say "nothing about X — the closest is Y".
 */
export function rankNear<T extends { title: string; description?: string | null; updated_at?: string }>(rows: T[], t: TopicTerms): { rows: T[]; near: string[] } {
  const texts = rows.map((r) => wordsOf(`${r.title} ${r.description ?? ""}`));
  const missing = t.main.filter((q) => !texts.some((ws) => ws.some((w) => wordMatches(q, w))));
  if (!missing.length) return { rows: [], near: [] };
  const seen = new Map<string, number>();
  for (const ws of texts) for (const w of new Set(ws)) if (missing.some((q) => nearWord(q, w))) seen.set(w, (seen.get(w) ?? 0) + 1);
  if (!seen.size) return { rows: [], near: [] };
  const near = [...seen].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([w]) => w);
  const kept = t.main.filter((q) => !missing.includes(q));
  // Any one near word is enough (they are alternatives), so they count as the typed word did.
  const scored = rows
    .map((r, i) => {
      const tw = wordsOf(r.title);
      const hit = near.some((n) => tw.includes(n)) ? 2 : near.some((n) => texts[i].includes(n)) ? 1 : 0;
      return { r, s: hit ? hit + topicScore({ main: kept, extra: t.extra }, r.title, r.description ?? null) : 0 };
    })
    .filter((x) => x.s > 0);
  const best = Math.max(0, ...scored.map((x) => x.s));
  return {
    rows: scored.filter((x) => x.s >= best * 0.45).sort((a, b) => b.s - a.s || (b.r.updated_at ?? "").localeCompare(a.r.updated_at ?? "")).map((x) => x.r),
    near,
  };
}
/** "freshdesk" → "Freshdesk" for the answer line. */
export const nearLabel = (near: string[]) => near.slice(0, 2).map((w) => `“${w[0].toUpperCase()}${w.slice(1)}”`).join(" or ");

/** Seconds → "42:10" / "1:02:03". */
export function clockLabel(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/* ---------------- Without the AI ---------------- */

const LOCAL_STOP = new Set(
  "a an the of for to in on at by with about from and or is are was were be been do does did done what which who whom when where why how show list find tell give get all any some my me i mine our we us you your please can could would will shall should has have had there that this these those it its than then so tasks task item items su shu kya kyare kab kon kaun che chhe hai he ne ma mein na ni nu no karo kar".split(" "),
);

/**
 * A plan from the question's own words, used when the AI can't answer in time — so Ask always
 * gives the closest results instead of an error. Goes through cleanPlan like the AI's plan.
 */
export function localPlan(question: string, ctx: AskContext): AskPlan {
  const q = question.toLowerCase();
  const has = (re: RegExp) => re.test(q);
  const target = !ctx.recordingId && has(/\bhow (do|can|should) (i|we|you|one)\b|^how to\b|\bwhere (is|can|do)\b.*\b(button|screen|page|setting|settings|option|find)\b|\bkevi rite\b|\bkaise\b/) ? "help"
    : has(/\b(chat|message|messages|msg|said in chat)\b/) ? "messages"
    : has(/\b(discuss\w*|talk\w*|said|says|mention\w*|recording|kidhu|kahyu|bola|charcha|baat)\b/) ? "discussions"
    : has(/\b(meeting|meetings|decid\w*|decision\w*|mom|minutes)\b/) ? "meetings"
    : has(/^(hi|hii+|hello|hey|namaste|kem cho|thanks|thank you|ok|okay|good (morning|evening|afternoon)|who are you|what can you do)\b/) ? "talk"
    : has(/\b(version|versions|release|releases|released|live|play ?store|app ?store)\b/) ? "releases"
    : has(/\b(rating|ratings|review|reviews|crash rate|anr|complain\w*)\b/) && !has(/in review/) ? "apps"
    : has(/\b(tasks?|due|overdue|pending|open|done|finish\w*|complet\w*|hold|blocked|progress|bugs?)\b/) ? "tasks" : "search";
  const used = new Set<string>();
  const people: string[] = [];
  if (has(/\b(me|my|mine|i|maru|mara|mera|mere|mujhe)\b/)) people.push("me");
  const words = q.replace(/[^\p{L}\p{N}\s-]/gu, " ").split(/\s+/).filter(Boolean);
  for (const p of ctx.people) {
    const first = p.name.toLowerCase().split(/\s+/)[0];
    if (first.length >= 3 && words.includes(first)) {
      people.push(p.name);
      used.add(first);
    }
  }
  const apps = ctx.apps.filter((a) => a.name.length >= 2 && q.includes(a.name.toLowerCase())).map((a) => a.name);
  for (const a of apps) a.toLowerCase().split(/\s+/).forEach((w) => used.add(w));
  const statuses: string[] = [];
  if (has(/\bon ?hold|\bhold\b|blocked/)) statuses.push("on_hold");
  if (has(/in ?progress|working on/)) statuses.push("in_progress");
  if (has(/\breview\b/)) statuses.push("in_review");
  if (has(/\b(to ?do|not started)\b/)) statuses.push("todo");
  const doneAsk = has(/\b(done|finish\w*|finsh\w*|compl\w*|closed|shipped|kar(i|yu|yo|e) (lidh|didh)\w*)\b/);
  const today = ctx.today;
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay() || 7;
  const weekStart = shiftYmd(today, 1 - dow);
  const o: Record<string, unknown> = { target, people, apps, statuses, mode: has(/\b(why|how|when|who|explain|summar\w*|status|about|kem|kyare|kone)\b/) && !has(/how many/) ? "explain" : "list" };
  if (doneAsk) {
    o.statuses = ["done"];
    const n = Number(/\b(?:last|past|these|this|previous)?\s*(\d{1,2}|two|three|four)\s+weeks?\b/.exec(q)?.[1]?.replace("two", "2").replace("three", "3").replace("four", "4"));
    const nd = Number(/\b(?:last|past|these)?\s*(\d{1,3})\s+days?\b/.exec(q)?.[1]);
    if (n >= 1) o.done_from = shiftYmd(weekStart, -7 * (n - 1)); // "these 2 weeks" = this week and the one before
    else if (nd >= 1) o.done_from = shiftYmd(today, 1 - nd);
    else if (has(/last week|previous week/)) [o.done_from, o.done_to] = [shiftYmd(weekStart, -7), shiftYmd(weekStart, -1)];
    else if (has(/this month/)) o.done_from = `${today.slice(0, 8)}01`;
    else if (has(/this week/)) o.done_from = weekStart;
    else if (has(/today/)) o.done_from = today;
    else if (has(/yesterday/)) o.done_from = o.done_to = shiftYmd(today, -1);
  } else if (has(/\b(due|deadline)\b/)) {
    o.open_only = true;
    if (has(/tomorrow/)) o.due_from = o.due_to = shiftYmd(today, 1);
    else if (has(/today/)) o.due_from = o.due_to = today;
    else if (has(/this week/)) [o.due_from, o.due_to] = [today, shiftYmd(weekStart, 6)];
  }
  if (has(/overdue|\blate\b/)) {
    o.overdue = true;
    o.open_only = true;
  }
  if (has(/\b(open|pending|left|remaining)\b/)) o.open_only = true;
  if (target !== "tasks" && has(/\blast\b|latest|recent/)) o.sort = "recent";
  const filler = /^(due|today|tomorrow|yesterday|week|this|last|latest|recent|open|pending|left|remaining|overdue|late|hold|on|progress|review|done|finished|completed|complete|meeting|meetings|decided|decisions?|discussed|discuss|chat|messages?|recording|team|everyone)$/;
  const text = words.filter((w) => !LOCAL_STOP.has(w) && !used.has(w) && !filler.test(w) && !ctx.people.some((p) => p.name.toLowerCase().split(/\s+/)[0] === w)).join(" ");
  o.text = text;
  o.keywords = text ? text.split(" ") : [];
  return cleanPlan(o, ctx);
}
