import { createHash } from "node:crypto";
import { getSupabase } from "./supabase";
import { generateJson, geminiConfigured, GeminiError } from "./gemini";
import { istDayKey } from "./ist";
import { safeText } from "./safe-text";
import type { TaskCard } from "./types";
import { meetingActionState } from "./transcript/actions";
import { likelyTask } from "./action-match";
import { givenTaskIds } from "./given-tasks";
import { spokenDue } from "./task-drafts";
import { minutesApps, minutesHash, minutesTopics, NO_TEAM, plainPoint, withoutTeam, writeMinutes, type MinutesItem, type MinutesPoint } from "./mom-minutes";
import { splitMeetingPack, type SplittablePack } from "./meeting-split";

/**
 * What the recording's action items add to the MOM:
 *   none  — only the tasks (the default);
 *   extra — the tasks plus the action items not added as tasks yet;
 *   only  — just the action items (a quick MOM before anyone has added their tasks).
 */
export type MomActions = "none" | "extra" | "only";
/*
 * Decisions heard in the recording are a separate switch (decisions: true): each app group gets a
 * "Decisions:" section with them, written as the recording put them (no AI wording). With "only"
 * they come along with the action items; with decisions alone (actions "none"/"extra" off) they sit
 * next to the tasks. "only" with no action items but decisions on = a MOM of just the decisions.
 * The "points" format has no such section: action items and decisions are written together, as one set of
 * minutes (lib/mom-minutes).
 */

/**
 * The MOM mail of a meeting, saved on the meeting (meetings.mom).
 *
 * Made from the tasks added to the meeting after it — the list the admin checked — and nothing else
 * unless asked: includeOpen adds every other open task the meeting covers (carried ones too). Each task is placed in a section by its REAL state
 * (status, due date against the "complete by" date, a planned release) — never by the AI — and
 * the AI only words it: title + description → one short, clear line. Lines are cached per task
 * (hash of its text), so making the mail again costs nothing for tasks that haven't changed.
 *
 * Life cycle: admin makes it (draft) → edits → finalizes (everyone on the meeting sees it) →
 * may unfinalize to change it again.
 *
 * (048) Two formats, set per series: "timeline" (sections by completion date, in progress, on hold…)
 * and "points" (no dates: "Topic: what was decided / will be done"). Both are grouped app by app,
 * tasks on no app last under General. The signature is the person sending it (added when the mail
 * is shown or copied, from their own name and email).
 */

export type MomSectionKey = "completed" | "due" | "progress" | "pending" | "hold" | "unknown" | "release" | "points" | "decisions";
export type MomTemplate = "timeline" | "points";

export interface MomLine {
  task_id: string;
  number: number;
  text: string;
  /** (points format) The point's short topic, shown in bold before the text. */
  topic?: string;
  /** (points format) The parts of a bigger point, numbered under it. */
  subs?: { topic: string; text: string }[];
}
export interface MomSection {
  key: MomSectionKey;
  heading: string;
  lines: MomLine[];
}
export interface MomGroup {
  /** The app the tasks are on ("General Tasks" / "General Action Points" for tasks on no app); null only on old drafts. */
  app: string | null;
  sections: MomSection[];
}
export interface MomDraft {
  /** (048) Absent on drafts made before formats existed (= timeline). */
  template?: MomTemplate;
  subject: string;
  greeting: string;
  intro: string;
  groups: MomGroup[];
  signature: string;
  recipients: { name: string; email: string }[];
  deadline: string;
  include_done: boolean;
  include_open: boolean;
  /** Open tasks of the meeting's apps that belong to ANOTHER meeting (or none). Absent = no. */
  include_others?: boolean;
  /** Absent on drafts made before action items could be included (= none). */
  actions?: MomActions;
  /** The recording's decisions are in (a "Decisions:" section per app). Absent = no. */
  decisions?: boolean;
  /** Set when the AI couldn't be used: the task titles are used as written. */
  warning: string | null;
  generated_at: string;
}

/** What meetings.mom holds: the saved mail (draft or final) and the per-task AI wording cache. */
interface MomState {
  /** A one-time meeting's own format, as last made (a series meeting uses its series'). */
  template?: MomTemplate;
  /** Per task: hash of its text (and format) → the worded line (t) and, for points, its topic (k). */
  lines?: Record<string, { h: string; t: string; k?: string }>;
  /** (points format) The recording's points as last written, and the hash of what they were written from. */
  minutes?: { h: string; points: MinutesPoint[] };
  deadline?: string;
  include_done?: boolean;
  include_open?: boolean;
  include_others?: boolean;
  actions?: MomActions;
  decisions?: boolean;
  draft?: MomDraft | null;
  status?: "draft" | "final";
  finalized_at?: string | null;
  finalized_by?: string | null;
  updated_at?: string;
  /** How many times each MOM editor (not admins) has made it: they may twice per meeting. */
  makes?: Record<string, number>;
  /** Someone is making it right now (the AI wording takes a while): everyone else waits. */
  making?: { by: string; at: string } | null;
}

/** A "making" mark older than this is from a request that died: it no longer blocks. */
export const MAKING_STALE_MS = 150_000;
const makingNow = (c: MomState) => (c.making && Date.now() - Date.parse(c.making.at) < MAKING_STALE_MS ? c.making : null);
const busyFail = (c: MomState): Fail | null => {
  const mk = makingNow(c);
  return mk ? { error: `${mk.by} is making the MOM right now — it will show here in a moment`, status: 409 } : null;
};
const STALE: Fail = { error: "Someone else just changed the MOM — showing the latest. Try again.", status: 409 };

/** What the meeting page gets. */
export interface MomView {
  draft: MomDraft | null;
  status: "draft" | "final" | null;
  finalized_at: string | null;
  finalized_by: string | null;
  updated_at: string | null;
  /** The settings to make it with (saved ones, or the defaults). */
  deadline: string;
  include_done: boolean;
  include_open: boolean;
  /** Open tasks of the meeting's apps not attached to this meeting (saved setting). */
  include_others: boolean;
  actions: MomActions;
  /** Include the recording's decisions (saved setting). */
  decisions: boolean;
  /** (048) The series' MOM format; a one-time meeting's own (timeline until another is picked). */
  template: MomTemplate;
  /** Server-side only (the route turns it into makes_left for the person asking). */
  makes?: Record<string, number>;
  /** For the person asking: makes left (null = no limit, admins). */
  makes_left?: number | null;
  /** Who is making it right now (others wait); null when nobody. */
  making: { by: string; at: string } | null;
}

type Fail = { error: string; status: number; code?: string };

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const parts = (ymd: string) => ymd.split("-").map(Number) as [number, number, number];
const weekdayOf = (ymd: string) => {
  const [y, m, d] = parts(ymd);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
};
const addDaysYmd = (ymd: string, n: number) => {
  const [y, m, d] = parts(ymd);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

/** "2025-12-10" → "10-December-2025" (the subject's style). */
export function longDate(ymd: string): string {
  const [y, m, d] = parts(ymd);
  return `${d}-${MONTHS[m - 1]}-${y}`;
}
/** "2025-12-18" → "18/12/2025 (Thursday)" (the section headings' style). */
export function slashDate(ymd: string): string {
  const [y, m, d] = parts(ymd);
  return `${String(d).padStart(2, "0")}/${String(m).padStart(2, "0")}/${y} (${weekdayOf(ymd)})`;
}

/** The series' next meeting day after this one (recur_weekday 1 = Monday … 7 = Sunday), else a week later. */
export function defaultDeadline(heldYmd: string, recurWeekday: number | null): string {
  if (recurWeekday) {
    for (let i = 1; i <= 7; i++) {
      const day = addDaysYmd(heldYmd, i);
      const js = new Date(`${day}T00:00:00Z`).getUTCDay(); // 0 = Sunday
      if ((js === 0 ? 7 : js) === recurWeekday) return day;
    }
  }
  return addDaysYmd(heldYmd, 7);
}

/** The meeting's name without the " · 10 Dec 2025" a default title carries. */
export function meetingBaseName(title: string, seriesName: string | null): string {
  return (seriesName || title.replace(/\s+·\s+[^·]*$/, "")).trim() || title;
}

const OPEN = new Set(["todo", "in_progress", "in_review", "on_hold", "partial"]);

/** Which section a task belongs in, on the "complete by" date. */
function sectionOf(t: TaskCard, deadline: string, doneSince: string, includeDone: boolean): MomSectionKey | null {
  if (t.status === "done") return includeDone && t.completed_at && t.completed_at > doneSince ? "completed" : null;
  if (!OPEN.has(t.status)) return null;
  if (t.status === "on_hold") return "hold";
  if (t.due_date && t.due_date <= deadline) return "due";
  if (t.status === "in_progress" || t.status === "in_review" || t.status === "partial") return "progress";
  if ((t.targets ?? []).some((x) => x.release && x.release.status !== "released" && x.release.status !== "cancelled" && !x.released_at)) return "release";
  return t.due_date ? "pending" : "unknown";
}

const ORDER: MomSectionKey[] = ["completed", "due", "progress", "pending", "hold", "unknown", "release"];
/** Every key a saved draft may hold. */
const ALL_KEYS: MomSectionKey[] = [...ORDER, "points", "decisions"];
function heading(k: MomSectionKey, deadline: string): string {
  const d = slashDate(deadline);
  switch (k) {
    case "completed":
      return "Tasks Completed:";
    case "due":
      return `Tasks for Completion by ${d}:`;
    case "progress":
      return `Tasks in Progress on ${d}:`;
    case "pending":
      return `Tasks Pending on ${d}:`;
    case "hold":
      return "Tasks set on Hold:";
    case "unknown":
      return "Timeline Unknown:";
    case "release":
      return "Consideration in the Upcoming Release:";
    case "points":
      return "";
    case "decisions":
      return "Decisions:";
  }
}

/** The heading for tasks on no app. */
const generalLabel = (tpl: MomTemplate) => (tpl === "points" ? "General Action Points" : "General Tasks");

const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };
/** Who the task is assigned to: a point names them. */
const ownersOf = (t: TaskCard) => (t.assignees ?? []).map((u) => u.name).filter(Boolean).join(", ");
const hashOf = (t: TaskCard, tpl: MomTemplate) => createHash("sha1").update(`${STYLE_VERSION}|${tpl}|${t.title}\n${t.description ?? ""}${tpl === "points" ? `\n${ownersOf(t)}` : ""}`).digest("hex").slice(0, 16);
/** Bumped when the wording rules change, so cached lines are written again. */
const STYLE_VERSION = 4;

/** Shared by both formats: stay with what the task's creator wrote, in plain words. */
const PLAIN = `- Stay close to the creator's OWN words: keep their terms, screen / report / feature / module names, app names, people, numbers, prices, versions, dates and platforms exactly as written. Do NOT swap their words for fancier or more formal ones, and do NOT make the line more general or abstract than the task.
- The reader was not in the meeting and reads each line once: use the description to add the one or two details that make the line clear on its own — what exactly, where (screen, report, module), the condition or reason, the expected result, who provides what. Never drop a concrete detail of the title, and never pad.
- Professional, neutral tone; fix spelling and grammar, write out obvious short forms, write complete sentences.
- Plain, common words the whole team understands ("add", "show", "fix", "check", "remove", "change", "discuss", "finalise", "decide") — never "facilitate", "leverage", "streamline", "robust", "seamless", "ensure", "comprehensive", "utilise".
- No emojis, no markdown, no status words ("pending", "in progress"). Never invent anything that is not in the title or description.`;

const STYLE = `Turn each task of a meeting into ONE line for the Minutes of Meeting mail. The line says what the task's creator meant, in simple English.
Rules:
${PLAIN}
- Start with a verb (or a noun phrase for a feature) and end with a period; usually 15-35 words — one sentence, or two when the detail needs it.
Examples (task → line):
  "liveness check approach finalisation" + description "compare MiniFASNet and server side check, decide by Friday" → "Finalise the approach for the real-time liveness check by comparing MiniFASNet with the server-side check, and decide by Friday."
  "overtime col in monthly report" + description "show OT hours per employee after total hours" → "Add an overtime column to the Monthly Report that shows each employee's overtime hours after the total hours."
  "bday app icon - another variant + ab test" → "Design another variant of the Birthday App icon and start an A/B test against the current icon."
  "Black video after upload in statusq template" → "Fix the issue where videos appear black after they are uploaded to a StatusQ template."
Return JSON {"lines":[{"i":<the number given>,"t":"<line>"}]} with one entry per task.`;

const POINTS_STYLE = `Turn each task of a meeting into ONE point of the Minutes of Meeting mail, as a short topic and a plain sentence — the way a team member writes the minutes.
Rules:
- k (topic): 2–5 words in Title Case from the task's own words — the feature, screen, report or subject (e.g. "Support Ticket – First Login", "Overtime Configuration", "Real-Time Liveness Check"). No period.
- t (text): one or two clear sentences (usually 15-40 words): what was decided or what will be done — who (the owner, when one is given), what exactly, where, and the condition, reason or expected result when given. Plain present or future tense ("Employees will not be able to …", "An option will be added to …", "The plan and timeline will be shared in the next meeting."). End with a period. Do not start by repeating the topic.
${NO_TEAM}
${PLAIN}
Examples (task → point):
  "liveness check approach finalisation" → {"k":"Liveness Check Approach","t":"The approach for the real-time liveness check will be finalised."}
  "Support ticket not on first login - emp data not available" → {"k":"Support Ticket – First Login","t":"Employees will not be able to create support tickets on their first login, as their data is not available yet."}
Return JSON {"lines":[{"i":<the number given>,"k":"<topic>","t":"<text>"}]} with one entry per task.`;

/** The AI wording for the given tasks. Returns task id → line (and topic, for the points format). */
async function wordLines(tasks: TaskCard[], tpl: MomTemplate): Promise<Map<string, { t: string; k?: string }>> {
  const out = new Map<string, { t: string; k?: string }>();
  const item = tpl === "points" ? { type: "object", properties: { i: { type: "integer" }, k: { type: "string" }, t: { type: "string" } }, required: ["i", "k", "t"] } : { type: "object", properties: { i: { type: "integer" }, t: { type: "string" } }, required: ["i", "t"] };
  // Batches side by side under ONE deadline: the request (120 s) never dies mid-way with nothing saved —
  // a batch that misses it just leaves its titles as written.
  const deadline = Date.now() + 90_000;
  const batches: TaskCard[][] = [];
  for (let s = 0; s < tasks.length; s += 40) batches.push(tasks.slice(s, s + 40));
  const results = await Promise.allSettled(batches.map(async (batch) => {
    const input = batch.map((t, i) => `${i + 1}. Title: ${t.title}${t.description ? `\n   Description: ${t.description.replace(/\s+/g, " ").slice(0, 600)}` : ""}${tpl === "points" && ownersOf(t) ? `\n   Owner: ${ownersOf(t)}` : ""}`).join("\n");
    const r = await generateJson<{ lines?: { i: number; t: string; k?: string }[] }>([{ text: input }], {
      system: tpl === "points" ? POINTS_STYLE : STYLE,
      temperature: 0.2,
      maxOutputTokens: 8192,
      attemptMs: 45_000,
      deadline,
      schema: { type: "object", properties: { lines: { type: "array", items: item } }, required: ["lines"] },
    });
    for (const l of r.lines ?? []) {
      const t = batch[l.i - 1];
      const text = withoutTeam(safeText(l.t ?? "").replace(/\s+/g, " ").trim());
      const topic = safeText(l.k ?? "").replace(/\s+/g, " ").replace(/[.:]+$/, "").trim();
      if (t && text) out.set(t.id, { t: text.slice(0, 500), ...(tpl === "points" && topic ? { k: topic.slice(0, 80) } : {}) });
    }
  }));
  const failed = results.filter((x): x is PromiseRejectedResult => x.status === "rejected");
  if (failed.length === results.length && failed.length) throw failed[0].reason;
  return out;
}

async function loadState(meetingId: string) {
  const { data: m, error } = await getSupabase().from("meetings").select("id, title, held_at, series_id, mom, series:meeting_series(name, recur_weekday)").eq("id", meetingId).maybeSingle();
  if (error || !m) return null;
  const series = (Array.isArray(m.series) ? m.series[0] : m.series) as { name: string; recur_weekday: number | null } | null;
  // (048) Read on its own and allowed to fail, so the MOM keeps working before the migration runs.
  const state = ((m.mom as MomState | null) ?? {}) as MomState;
  let template: MomTemplate = !m.series_id && state.template === "points" ? "points" : "timeline";
  if (m.series_id) {
    const { data: t } = await getSupabase().from("meeting_series").select("mom_template").eq("id", m.series_id as string).maybeSingle();
    if ((t as { mom_template?: string } | null)?.mom_template === "points") template = "points";
  }
  return { m, series, template, state, heldYmd: istDayKey(m.held_at as string) };
}

function viewOf(c: MomState, defaultDue: string, template: MomTemplate): MomView {
  return {
    draft: c.draft ?? null,
    status: c.draft ? (c.status ?? "draft") : null,
    finalized_at: c.finalized_at ?? null,
    finalized_by: c.finalized_by ?? null,
    updated_at: c.updated_at ?? null,
    deadline: c.deadline ?? defaultDue,
    include_done: !!c.include_done,
    include_open: !!c.include_open,
    include_others: !!c.include_others,
    actions: c.actions === "extra" || c.actions === "only" ? c.actions : "none",
    decisions: !!c.decisions,
    template,
    makes: c.makes ?? {},
    making: makingNow(c),
  };
}

/**
 * Write the MOM only if nobody changed it since it was read (compare-and-set on its updated_at
 * stamp): two people clicking at the same moment can't overwrite each other — the second is told.
 */
async function save(meetingId: string, next: MomState | null, was: MomState): Promise<Fail | null> {
  let q = getSupabase().from("meetings").update({ mom: next }).eq("id", meetingId);
  q = was.updated_at ? q.filter("mom->>updated_at", "eq", was.updated_at) : q.or("mom.is.null,mom->>updated_at.is.null");
  const { data, error } = await q.select("id");
  if (error) {
    console.error("[mom] save failed:", error);
    return { error: "Couldn't save the MOM", status: 500 };
  }
  return Array.isArray(data) && data.length ? null : STALE;
}
/** The caller saw an older copy than the saved one (its base stamp): refuse instead of overwriting. */
const staleBase = (c: MomState, base: string | null | undefined) => base !== undefined && (base ?? null) !== (c.updated_at ?? null);

/** The saved mail and the settings to make it with. */
export async function readMom(meetingId: string): Promise<MomView | null> {
  const s = await loadState(meetingId);
  return s ? viewOf(s.state, defaultDeadline(s.heldYmd, s.series?.recur_weekday ?? null), s.template) : null;
}

/** Make (or make again) the draft. Refused while it is finalized. */
export async function buildMom(meetingId: string, opts: { /** A one-time meeting's format (a series meeting keeps its series'). */ template?: MomTemplate; deadline?: string | null; includeDone?: boolean; includeOpen?: boolean; includeOthers?: boolean; actions?: MomActions; decisions?: boolean; signer: string; countFor?: string; makeLimit?: number; keepSettings?: boolean; onlyIfNoDraft?: boolean }): Promise<MomView | Fail> {
  const sb = getSupabase();
  const s = await loadState(meetingId);
  if (!s) return { error: "Meeting not found", status: 404 };
  const { m, series, state, heldYmd } = s;
  const tpl = m.series_id ? s.template : (opts.template ?? s.template);
  if (state.status === "final") return { error: "The MOM is finalized — unfinalize it first to make it again", status: 409 };
  const busy = busyFail(state);
  if (busy) return busy;
  // Asked from a screen that may not show the latest MOM: a draft made meanwhile is never replaced unasked.
  if (opts.onlyIfNoDraft && state.draft) return { error: "A MOM draft already exists", status: 409, code: "draft_exists" };
  // Made from somewhere without the MOM's own options (the action-items card): keep the ones chosen before.
  if (opts.keepSettings) {
    if (opts.deadline == null && state.deadline) opts = { ...opts, deadline: state.deadline };
    if (opts.includeDone == null) opts = { ...opts, includeDone: !!state.include_done };
    if (opts.includeOpen == null) opts = { ...opts, includeOpen: !!state.include_open };
    if (opts.includeOthers == null) opts = { ...opts, includeOthers: !!state.include_others };
    if (opts.decisions == null) opts = { ...opts, decisions: !!state.decisions };
  }
  if (opts.countFor && (state.makes?.[opts.countFor] ?? 0) >= (opts.makeLimit ?? Infinity))
    return { error: `You can make this meeting's MOM ${opts.makeLimit} times — edit the lines instead, or ask an admin`, status: 429 };
  // Claim it: the mark goes in only if nobody changed the MOM since it was read, so of two
  // people clicking "Make" together exactly one goes ahead; the other is told who is making it.
  const claimAt = new Date().toISOString();
  const claimed: MomState = { ...state, making: { by: opts.signer, at: claimAt }, updated_at: claimAt };
  const claimErr = await save(meetingId, claimed, state);
  if (claimErr) {
    if (claimErr !== STALE) return claimErr;
    const again = await loadState(meetingId);
    return (again && busyFail(again.state)) || STALE;
  }
  // Any failure below hands the claim back (the saved MOM stays as it was).
  const release = async <T,>(r: T): Promise<T> => {
    await save(meetingId, { ...state, making: null, updated_at: new Date().toISOString() }, claimed);
    return r;
  };
  try {
    return await makeClaimed();
  } catch (e) {
    await release(null);
    throw e;
  }

  async function makeClaimed(): Promise<MomView | Fail> {
  const deadline = opts.deadline && /^\d{4}-\d{2}-\d{2}$/.test(opts.deadline) ? opts.deadline : defaultDeadline(heldYmd, series?.recur_weekday ?? null);
  const includeDone = !!opts.includeDone;
  const includeOpen = !!opts.includeOpen;
  const includeOthers = !!opts.includeOthers;
  const actions: MomActions = opts.actions === "extra" || opts.actions === "only" ? opts.actions : "none";
  const onlyActions = actions === "only";
  const withDecisions = !!opts.decisions;

  // The tasks added to this meeting (the checked list) only. includeOpen adds every other open task the
  // meeting covers, the ones carried from earlier meetings included — switched off, none of them get in.
  const [pack, given] = await Promise.all([
    sb.rpc("meeting_pack", { p_meeting: meetingId, p_user: null }),
    givenTaskIds(meetingId),
  ]);
  if (pack.error || given.error) return release({ error: "Couldn't read the meeting's tasks", status: 500 } as Fail);
  // includeOpen = the meeting's OWN other open tasks (attached to its series / pinned); includeOthers = the
  // open tasks of its apps that belong to another meeting or none (lib/meeting-split).
  const p = (await splitMeetingPack((pack.data ?? { meeting: { id: meetingId } }) as SplittablePack)) as SplittablePack & { window?: { from: string } };
  const ids = onlyActions ? [] : [...new Set<string>([...given.ids, ...(includeOpen ? (p.pending ?? []).map((t) => t.id) : []), ...(includeOthers ? (p.others?.pending ?? []).map((t) => t.id) : [])])];
  // Their state NOW (the mail goes out after the meeting).
  const cards: TaskCard[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await sb.from("tasks").select("task_card").in("id", ids.slice(i, i + 200));
    if (error) return release({ error: "Couldn't read the tasks", status: 500 } as Fail);
    for (const r of data ?? []) cards.push(r.task_card as TaskCard);
  }
  // The meeting's own tasks only (not the other open ones include_open adds): what "Looks added" on the
  // meeting page matches against, so the MOM's extra action items are exactly the ones the page shows as left.
  const givenIds = new Set(given.ids);
  const givenCards = cards.filter((t) => givenIds.has(t.id));
  // "Completed": done since the previous meeting (any time, for a first meeting).
  const doneSince = p.window?.from ?? "1970-01-01T00:00:00Z";

  const placed = cards.map((t) => ({ t, k: sectionOf(t, deadline, doneSince, includeDone) })).filter((x): x is { t: TaskCard; k: MomSectionKey } => !!x.k);
  const printed = placed.map((x) => x.t);

  // The recording's action items (things to do; decisions stay in the recording's list), as lines of their own.
  const actionCards: TaskCard[] = [];
  // The recording's decisions: per app (General when none), the recording's own words.
  const decisionsByApp = new Map<string, MomLine[]>();
  let decisionCount = 0;
  // The points format: action items and decisions, written together as one set of minutes.
  const noted: MinutesItem[] = [];
  if (actions !== "none" || withDecisions) {
    const { items } = await meetingActionState(meetingId);
    const seen = new Set<string>();
    if (withDecisions) {
      for (const it of items) {
        if (it.kind !== "decision" || !it.text?.trim()) continue;
        const text = safeText(it.text).replace(/\s+/g, " ").trim().slice(0, 500);
        const id = `dc-${createHash("sha1").update(text.toLowerCase()).digest("hex").slice(0, 16)}`;
        if (seen.has(id)) continue;
        seen.add(id);
        if (tpl === "points") {
          noted.push({ kind: "decision", text, app: it.app?.trim() || null, owner: null, due: dueWords(it.due ?? null, heldYmd) });
          decisionCount++;
          continue;
        }
        const app = it.app?.trim() || generalLabel(tpl);
        decisionsByApp.set(app, [...(decisionsByApp.get(app) ?? []), { task_id: id, number: 0, text: /[.!?]$/.test(text) ? text : `${text}.` }]);
        decisionCount++;
      }
    }
    for (const it of actions === "none" ? [] : items) {
      if (it.kind === "decision" || !it.text?.trim()) continue;
      // "extra": only what nobody added as a task (the same check the meeting page shows as "Looks added").
      // Also skipped: an item that matches a task already printed in this MOM (a carried open task), so nothing shows twice.
      if (actions === "extra" && (it.task_number || likelyTask(it, givenCards) || likelyTask(it, printed))) continue;
      const title = (it.title?.trim() || it.text.trim()).slice(0, 300);
      const id = `ai-${createHash("sha1").update(it.text.trim().toLowerCase()).digest("hex").slice(0, 16)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      if (tpl === "points") {
        noted.push({ kind: "task", text: safeText(it.text).trim(), description: it.description?.trim() || null, app: it.app?.trim() || null, owner: it.owner ?? null, due: dueWords(it.due ?? null, heldYmd) });
        continue;
      }
      const due = spokenDue(it.due ?? null, heldYmd);
      const card = { id, number: 0, title, description: it.description?.trim() || null, status: "todo", priority: "medium", due_date: due, targets: [], general_apps: it.app ? [{ name: it.app }] : [] } as unknown as TaskCard;
      actionCards.push(card);
      placed.push({ t: card, k: due ? (due <= deadline ? "due" : "pending") : "unknown" });
    }
  }
  if (onlyActions && !actionCards.length && !noted.length && !decisionCount)
    return release({ error: withDecisions ? "The recording has no action items or decisions to write the MOM from" : "The recording has no action items to write the MOM from", status: 409 } as Fail);
  const GENERAL = generalLabel(tpl);
  const appsOf = (t: TaskCard) => {
    const names = new Set<string>([...(t.targets ?? []).map((x) => x.app.name), ...(t.general_apps ?? []).map((a) => a.name)]);
    return names.size ? [...names] : [GENERAL];
  };
  // Words: cached lines for unchanged tasks, the AI for the rest, the title when the AI can't be used.
  const lines = { ...(state.lines ?? {}) };
  const need = placed.map((x) => x.t).filter((t) => lines[t.id]?.h !== hashOf(t, tpl));
  let warning: string | null = null;
  let minutes: MomState["minutes"];
  const writeNoted = async () => {
    if (!noted.length) return;
    const [topics, scope] = await Promise.all([minutesTopics(meetingId), minutesApps(meetingId)]);
    const input = { items: noted, topics, apps: [...new Set([...scope, ...noted.map((n) => n.app).filter((a): a is string => !!a)])], tasks: printed.map((t) => t.title), discussed: withDecisions };
    const h = minutesHash(input);
    if (state.minutes?.h === h) return void (minutes = state.minutes);
    // Not saved under its hash when the AI couldn't be used: the next make tries again.
    const asNoted = () => void (minutes = { h: "", points: noted.map(plainPoint) });
    if (!geminiConfigured()) {
      warning = "AI isn't set up on the server, so the recording's points are used as noted.";
      return asNoted();
    }
    try {
      minutes = { h, points: await writeMinutes(input) };
    } catch (e) {
      warning = `${e instanceof GeminiError ? e.message : "The AI couldn't be reached"} — the recording's points are used as noted for now.`;
      if (!(e instanceof GeminiError)) console.error("[mom] minutes failed:", e);
      asNoted();
    }
  };
  // Beside the tasks' wording, inside the same time limit.
  const writing = writeNoted();
  if (need.length) {
    if (!geminiConfigured()) warning = "AI isn't set up on the server, so task titles are used as written.";
    else {
      try {
        const worded = await wordLines(need, tpl);
        for (const t of need) {
          const w = worded.get(t.id);
          if (w) lines[t.id] = { h: hashOf(t, tpl), t: w.t, ...(w.k ? { k: w.k } : {}) };
        }
        if (need.some((t) => !worded.has(t.id))) warning = "A few lines couldn't be shortened, so their titles are used as written.";
      } catch (e) {
        warning = `${e instanceof GeminiError ? e.message : "The AI couldn't be reached"} — task titles are used as written for now.`;
        if (!(e instanceof GeminiError)) console.error("[mom] wording failed:", e);
      }
    }
  }
  await writing;
  const notedByApp = new Map<string, MomLine[]>();
  for (const p of minutes?.points ?? []) {
    const app = p.app ?? GENERAL;
    const id = `pt-${createHash("sha1").update(`${p.topic}|${p.text}`.toLowerCase()).digest("hex").slice(0, 16)}`;
    const have = notedByApp.get(app) ?? [];
    if (!have.some((l) => l.task_id === id)) notedByApp.set(app, [...have, { task_id: id, number: 0, text: p.text, topic: p.topic, ...(p.subs.length ? { subs: p.subs } : {}) }]);
  }
  const appNames = new Set([...placed.flatMap((x) => appsOf(x.t)), ...decisionsByApp.keys(), ...notedByApp.keys()]);
  const fresh = (t: TaskCard) => lines[t.id]?.h === hashOf(t, tpl);
  const textOf = (t: TaskCard) => (fresh(t) ? lines[t.id].t : t.title);
  // Without the AI a point is the title as written, under a topic made of its first words.
  const topicOf = (t: TaskCard) => (fresh(t) && lines[t.id].k ? lines[t.id].k! : t.title.split(/\s+/).slice(0, 4).join(" "));
  const sortTasks = (a: TaskCard, b: TaskCard) => (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) || (a.due_date ?? "9999").localeCompare(b.due_date ?? "9999") || a.number - b.number;
  const sectionsFor = (items: { t: TaskCard; k: MomSectionKey }[]): MomSection[] =>
    ORDER.map((k) => ({
      key: k,
      heading: heading(k, deadline),
      lines: items
        .filter((x) => x.k === k)
        .map((x) => x.t)
        .sort(sortTasks)
        .map((t) => ({ task_id: t.id, number: t.number, text: textOf(t) })),
    })).filter((x) => x.lines.length > 0);
  // The points format: one list per app, open work first (in the timeline's order), no headings.
  const pointsFor = (items: { t: TaskCard; k: MomSectionKey }[], app: string): MomSection[] => {
    const lines: MomLine[] = [...items]
      .sort((a, b) => ORDER.indexOf(a.k) - ORDER.indexOf(b.k) || sortTasks(a.t, b.t))
      .map((x) => ({ task_id: x.t.id, number: x.t.number, text: textOf(x.t), topic: topicOf(x.t) }));
    lines.push(...(notedByApp.get(app) ?? []));
    return lines.length ? [{ key: "points", heading: "", lines }] : [];
  };
  // Always app by app (every app its own heading), tasks on no app last.
  const groups: MomGroup[] = [...appNames]
    .sort((a, b) => (a === GENERAL ? 1 : b === GENERAL ? -1 : a.localeCompare(b)))
    .map((app) => {
      const items = placed.filter((x) => appsOf(x.t).includes(app));
      const dec = decisionsByApp.get(app);
      const decSection: MomSection[] = dec?.length ? [{ key: "decisions", heading: heading("decisions", deadline), lines: dec }] : [];
      return { app, sections: [...(tpl === "points" ? pointsFor(items, app) : sectionsFor(items)), ...decSection] };
    })
    .filter((g) => g.sections.length > 0);

  // Who it goes to: the meeting's people (series members, or a one-time meeting's own people).
  const { data: people } = m.series_id
    ? await sb.from("meeting_series_members").select("user:users(first_name, last_name, email, is_active)").eq("series_id", m.series_id as string)
    : await sb.from("meeting_members").select("user:users(first_name, last_name, email, is_active)").eq("meeting_id", meetingId);
  const recipients = ((people ?? []) as { user: unknown }[])
    .map((r) => (Array.isArray(r.user) ? r.user[0] : r.user) as { first_name: string; last_name: string | null; email: string; is_active: boolean } | null)
    .filter((u): u is NonNullable<typeof u> => !!u && u.is_active && !!u.email)
    .map((u) => ({ name: [u.first_name, u.last_name].filter(Boolean).join(" "), email: u.email }));

  const base = meetingBaseName(m.title as string, series?.name ?? null);
  const now = new Date().toISOString();
  // A greeting edited by hand is kept when the mail is made again in the same format.
  const sameFormat = (state.draft?.template ?? "timeline") === tpl;
  const [y, mo, d] = parts(heldYmd);
  const draft: MomDraft = {
    template: tpl,
    subject: `MOM - ${base} - ${longDate(heldYmd)}`,
    greeting: (sameFormat && state.draft?.greeting !== "Hi Team," && state.draft?.greeting) || (tpl === "points" ? "Dear Team," : "Dear Sir,"),
    intro: tpl === "points" ? `Please find below the Minutes of Meeting (MoM) for the ${base} - ${d} ${MONTHS[mo - 1].slice(0, 3)} ${y}.` : `Please check the MOM - ${base} for ${longDate(heldYmd)} ${weekdayOf(heldYmd)}.`,
    groups,
    signature: state.draft?.signature || opts.signer,
    recipients,
    deadline,
    include_done: includeDone,
    include_open: includeOpen,
    include_others: includeOthers,
    actions,
    decisions: withDecisions,
    warning,
    generated_at: now,
  };
  // Keep only lines of tasks still in the mail, so the cache never grows without bound.
  const keep: Record<string, { h: string; t: string; k?: string }> = {};
  for (const t of [...cards, ...actionCards]) if (lines[t.id]) keep[t.id] = lines[t.id];
  const makes = { ...(state.makes ?? {}) };
  if (opts.countFor) makes[opts.countFor] = (makes[opts.countFor] ?? 0) + 1;
  const next: MomState = { ...(m.series_id ? {} : { template: tpl }), lines: keep, ...(minutes?.h ? { minutes } : {}), deadline, include_done: includeDone, include_open: includeOpen, include_others: includeOthers, actions, decisions: withDecisions, draft, status: "draft", finalized_at: null, finalized_by: null, updated_at: now, makes, making: null };
  const err = await save(meetingId, next, claimed);
  return err ?? viewOf(next, deadline, tpl);
  }
}

/** The due day of a noted point as it was said, with its date when it is clear ("Friday (25 December 2026)"). */
function dueWords(said: string | null, heldYmd: string): string | null {
  if (!said?.trim()) return null;
  const ymd = spokenDue(said, heldYmd);
  if (!ymd) return said.trim();
  const [y, m, d] = parts(ymd);
  return `${said.trim()} (${d} ${MONTHS[m - 1]} ${y})`;
}

/** An edited mail from the browser: same shape, bounded sizes, nothing else kept. */
function cleanDraft(raw: unknown, base: MomDraft): MomDraft | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Partial<MomDraft>;
  if (!Array.isArray(d.groups)) return null;
  const str = (v: unknown, max: number) => (typeof v === "string" ? safeText(v).replace(/\s+/g, " ").trim().slice(0, max) : "");
  const cleanSubs = (raw: unknown) => {
    const subs = (Array.isArray(raw) ? raw : []).slice(0, 20).map((x) => ({ topic: str(x?.topic, 120), text: str(x?.text, 600) })).filter((x) => x.text);
    return subs.length ? { subs } : {};
  };
  const keys = new Set<string>(ALL_KEYS);
  const groups: MomGroup[] = d.groups
    .slice(0, 60)
    .map((g) => ({
      app: g && typeof g.app === "string" ? str(g.app, 120) || null : null,
      sections: (Array.isArray(g?.sections) ? g.sections : [])
        .slice(0, 10)
        .filter((x) => x && keys.has(x.key))
        .map((x) => ({
          key: x.key,
          heading: x.key === "points" ? "" : str(x.heading, 160) || heading(x.key, base.deadline),
          lines: (Array.isArray(x.lines) ? x.lines : [])
            .slice(0, 300)
            .map((l) => ({ task_id: str(l?.task_id, 64), number: Number(l?.number) || 0, text: str(l?.text, 600), ...(x.key === "points" ? { topic: str(l?.topic, 120), ...cleanSubs(l?.subs) } : {}) }))
            .filter((l) => l.text),
        }))
        .filter((x) => x.lines.length),
    }))
    .filter((g) => g.sections.length);
  return {
    ...base,
    subject: str(d.subject, 300) || base.subject,
    greeting: str(d.greeting, 120) || base.greeting,
    intro: str(d.intro, 1000) || base.intro,
    signature: str(d.signature, 120) || base.signature,
    groups,
  };
}

/** Save the admin's edits (drafts only). */
export async function saveDraft(meetingId: string, raw: unknown, base?: string | null): Promise<MomView | Fail> {
  const s = await loadState(meetingId);
  if (!s) return { error: "Meeting not found", status: 404 };
  const c = s.state;
  const busy = busyFail(c);
  if (busy) return busy;
  if (staleBase(c, base)) return STALE;
  if (!c.draft) return { error: "Make the MOM first", status: 409 };
  if (c.status === "final") return { error: "The MOM is finalized — unfinalize it to edit", status: 409 };
  const draft = cleanDraft(raw, c.draft);
  if (!draft) return { error: "That MOM couldn't be read", status: 400 };
  const next: MomState = { ...c, draft: { ...draft, warning: null }, updated_at: new Date().toISOString() };
  const err = await save(meetingId, next, c);
  return err ?? viewOf(next, c.deadline ?? draft.deadline, s.template);
}

/** Finalize (everyone on the meeting sees it) or take it back to a draft. */
export async function setFinal(meetingId: string, final: boolean, by: string, base?: string | null): Promise<MomView | Fail> {
  const s = await loadState(meetingId);
  if (!s) return { error: "Meeting not found", status: 404 };
  const c = s.state;
  const busy = busyFail(c);
  if (busy) return busy;
  if (!c.draft) return { error: "Make the MOM first", status: 409 };
  // Already where it was asked to go (another person got there first): nothing to do.
  if ((c.status === "final") === final) return viewOf(c, c.deadline ?? c.draft.deadline, s.template);
  if (staleBase(c, base)) return STALE;
  const now = new Date().toISOString();
  const next: MomState = final ? { ...c, status: "final", finalized_at: now, finalized_by: by, updated_at: now } : { ...c, status: "draft", finalized_at: null, finalized_by: null, updated_at: now };
  const err = await save(meetingId, next, c);
  return err ?? viewOf(next, c.deadline ?? c.draft.deadline, s.template);
}

/** Throw the draft away (the meeting goes back to "no MOM yet"). Refused while it is finalized. */
export async function discardDraft(meetingId: string, base?: string | null): Promise<MomView | Fail> {
  const s = await loadState(meetingId);
  if (!s) return { error: "Meeting not found", status: 404 };
  const busy = busyFail(s.state);
  if (busy) return busy;
  if (staleBase(s.state, base)) return STALE;
  if (s.state.status === "final") return { error: "The MOM is finalized — unfinalize it first", status: 409 };
  // The editors' make counts stay with the meeting (a discard never hands out new tries).
  const kept: MomState = { ...(s.state.template ? { template: s.state.template } : {}), makes: s.state.makes ?? {}, updated_at: new Date().toISOString() };
  const err = await save(meetingId, kept, s.state);
  return err ?? viewOf(kept, defaultDeadline(s.heldYmd, s.series?.recur_weekday ?? null), s.template);
}

/**
 * (041) The members who may edit and finalize this meeting's MOM draft: the series' list, or a
 * one-time meeting's own. Empty when none (or before migration 041 runs).
 */
export async function momEditorIds(m: { id: string; series_id?: string | null }): Promise<string[]> {
  const sb = getSupabase();
  const { data, error } = m.series_id
    ? await sb.from("meeting_series").select("mom_editor_ids").eq("id", m.series_id).maybeSingle()
    : await sb.from("meetings").select("mom_editor_ids").eq("id", m.id).maybeSingle();
  if (error || !data) return [];
  return ((data as { mom_editor_ids?: string[] | null }).mom_editor_ids ?? []).filter(Boolean);
}
