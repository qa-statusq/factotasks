import { createHash } from "node:crypto";
import { getSupabase } from "./supabase";
import { generateJson, geminiConfigured, GeminiError } from "./gemini";
import { istDayKey } from "./ist";
import { safeText } from "./safe-text";
import type { TaskCard } from "./types";

/**
 * The MOM mail of a meeting, saved on the meeting (meetings.mom).
 *
 * Made from the tasks added to the meeting after it — the list the admin checked — and the tasks
 * carried into it from earlier meetings that are still pending; optionally with every other open task of the meeting. Each task is placed in a section by its REAL state
 * (status, due date against the "complete by" date, a planned release) — never by the AI — and
 * the AI only words it: title + description → one short, clear line. Lines are cached per task
 * (hash of its text), so making the mail again costs nothing for tasks that haven't changed.
 *
 * Life cycle: admin makes it (draft) → edits → finalizes (everyone on the meeting sees it) →
 * may unfinalize to change it again.
 */

export type MomSectionKey = "completed" | "due" | "progress" | "pending" | "hold" | "unknown" | "release";

export interface MomLine {
  task_id: string;
  number: number;
  text: string;
}
export interface MomSection {
  key: MomSectionKey;
  heading: string;
  lines: MomLine[];
}
export interface MomGroup {
  /** null when the whole mail is about one app (or none): no app headings. */
  app: string | null;
  sections: MomSection[];
}
export interface MomDraft {
  subject: string;
  greeting: string;
  intro: string;
  groups: MomGroup[];
  signature: string;
  recipients: { name: string; email: string }[];
  deadline: string;
  include_done: boolean;
  include_open: boolean;
  /** Set when the AI couldn't be used: the task titles are used as written. */
  warning: string | null;
  generated_at: string;
}

/** What meetings.mom holds: the saved mail (draft or final) and the per-task AI wording cache. */
interface MomState {
  lines?: Record<string, { h: string; t: string }>;
  deadline?: string;
  include_done?: boolean;
  include_open?: boolean;
  draft?: MomDraft | null;
  status?: "draft" | "final";
  finalized_at?: string | null;
  finalized_by?: string | null;
  updated_at?: string;
}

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
}

type Fail = { error: string; status: number };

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
  }
}

const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };
const hashOf = (t: TaskCard) => createHash("sha1").update(`${t.title}\n${t.description ?? ""}`).digest("hex").slice(0, 16);

const STYLE = `Rewrite each meeting task into ONE line for the Minutes of Meeting mail.
Rules:
- Use the title and the description together; keep every concrete detail that matters (names, app names, versions, prices, numbers, dates, platforms, who provides what).
- Clear and to the point. No filler ("Task to", "We need to", "Please"), no status words, no emojis, no markdown.
- Start with a verb or a noun phrase and end with a period, the way these example lines do:
  "Development & Release for the US-based app (BytX)."
  "Set up AdMob ads in the BytX app for the first release (flag-based implementation)."
  "Update the Birthday App plans with new pricing and create a new plan: Weekly – ₹99, Monthly – ₹159, Yearly – ₹299."
  "Add the casino game web link to the Birthday App (link will be provided by Bhavik sir)."
- English, correct spelling and grammar, at most about 30 words.
- Never invent anything that isn't in the title or description.
Return JSON {"lines":[{"i":<the number given>,"t":"<line>"}]} with one entry per task.`;

/** The AI wording for the given tasks. Returns task id → line. */
async function wordLines(tasks: TaskCard[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let s = 0; s < tasks.length; s += 60) {
    const batch = tasks.slice(s, s + 60);
    const input = batch.map((t, i) => `${i + 1}. Title: ${t.title}${t.description ? `\n   Description: ${t.description.replace(/\s+/g, " ").slice(0, 500)}` : ""}`).join("\n");
    const r = await generateJson<{ lines?: { i: number; t: string }[] }>([{ text: input }], {
      system: STYLE,
      temperature: 0.2,
      maxOutputTokens: 8192,
      attemptMs: 60_000,
      deadline: Date.now() + 150_000,
      schema: { type: "object", properties: { lines: { type: "array", items: { type: "object", properties: { i: { type: "integer" }, t: { type: "string" } }, required: ["i", "t"] } } }, required: ["lines"] },
    });
    for (const l of r.lines ?? []) {
      const t = batch[l.i - 1];
      const text = safeText(l.t ?? "").replace(/\s+/g, " ").trim();
      if (t && text) out.set(t.id, text.slice(0, 400));
    }
  }
  return out;
}

async function loadState(meetingId: string) {
  const { data: m, error } = await getSupabase().from("meetings").select("id, title, held_at, series_id, mom, series:meeting_series(name, recur_weekday)").eq("id", meetingId).maybeSingle();
  if (error || !m) return null;
  const series = (Array.isArray(m.series) ? m.series[0] : m.series) as { name: string; recur_weekday: number | null } | null;
  return { m, series, state: ((m.mom as MomState | null) ?? {}) as MomState, heldYmd: istDayKey(m.held_at as string) };
}

function viewOf(c: MomState, defaultDue: string): MomView {
  return {
    draft: c.draft ?? null,
    status: c.draft ? (c.status ?? "draft") : null,
    finalized_at: c.finalized_at ?? null,
    finalized_by: c.finalized_by ?? null,
    updated_at: c.updated_at ?? null,
    deadline: c.deadline ?? defaultDue,
    include_done: !!c.include_done,
    include_open: !!c.include_open,
  };
}

async function save(meetingId: string, next: MomState | null): Promise<Fail | null> {
  const { error } = await getSupabase().from("meetings").update({ mom: next }).eq("id", meetingId);
  if (error) {
    console.error("[mom] save failed:", error);
    return { error: "Couldn't save the MOM", status: 500 };
  }
  return null;
}

/** The saved mail and the settings to make it with. */
export async function readMom(meetingId: string): Promise<MomView | null> {
  const s = await loadState(meetingId);
  return s ? viewOf(s.state, defaultDeadline(s.heldYmd, s.series?.recur_weekday ?? null)) : null;
}

/** Make (or make again) the draft. Refused while it is finalized. */
export async function buildMom(meetingId: string, opts: { deadline?: string | null; includeDone?: boolean; includeOpen?: boolean; signer: string }): Promise<MomView | Fail> {
  const sb = getSupabase();
  const s = await loadState(meetingId);
  if (!s) return { error: "Meeting not found", status: 404 };
  const { m, series, state, heldYmd } = s;
  if (state.status === "final") return { error: "The MOM is finalized — unfinalize it first to make it again", status: 409 };
  const deadline = opts.deadline && /^\d{4}-\d{2}-\d{2}$/.test(opts.deadline) ? opts.deadline : defaultDeadline(heldYmd, series?.recur_weekday ?? null);
  const includeDone = !!opts.includeDone;
  const includeOpen = !!opts.includeOpen;

  // The tasks added to this meeting (the checked list), plus the tasks carried into it from earlier
  // meetings that are still pending (always: they are still owed); with includeOpen every other open task it covers.
  const [pack, given] = await Promise.all([
    sb.rpc("meeting_pack", { p_meeting: meetingId, p_user: null }),
    sb.from("tasks").select("id").eq("origin_meeting_id", meetingId).limit(500),
  ]);
  if (pack.error || given.error) return { error: "Couldn't read the meeting's tasks", status: 500 };
  const p = (pack.data ?? {}) as { pending?: { id: string }[]; carried?: string[]; window?: { from: string } };
  const ids = [...new Set<string>([...((given.data ?? []) as { id: string }[]).map((t) => t.id), ...(p.carried ?? []), ...(includeOpen ? (p.pending ?? []).map((t) => t.id) : [])])];
  // Their state NOW (the mail goes out after the meeting).
  const cards: TaskCard[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await sb.from("tasks").select("task_card").in("id", ids.slice(i, i + 200));
    if (error) return { error: "Couldn't read the tasks", status: 500 };
    for (const r of data ?? []) cards.push(r.task_card as TaskCard);
  }
  // "Completed": done since the previous meeting (any time, for a first meeting).
  const doneSince = p.window?.from ?? "1970-01-01T00:00:00Z";

  const placed = cards.map((t) => ({ t, k: sectionOf(t, deadline, doneSince, includeDone) })).filter((x): x is { t: TaskCard; k: MomSectionKey } => !!x.k);
  const appsOf = (t: TaskCard) => {
    const names = new Set<string>([...(t.targets ?? []).map((x) => x.app.name), ...(t.general_apps ?? []).map((a) => a.name)]);
    return names.size ? [...names] : ["General"];
  };
  const appNames = new Set(placed.flatMap((x) => appsOf(x.t)));

  // Words: cached lines for unchanged tasks, the AI for the rest, the title when the AI can't be used.
  const lines = { ...(state.lines ?? {}) };
  const need = placed.map((x) => x.t).filter((t) => lines[t.id]?.h !== hashOf(t));
  let warning: string | null = null;
  if (need.length) {
    if (!geminiConfigured()) warning = "AI isn't set up on the server, so task titles are used as written.";
    else {
      try {
        const worded = await wordLines(need);
        for (const t of need) {
          const w = worded.get(t.id);
          if (w) lines[t.id] = { h: hashOf(t), t: w };
        }
        if (need.some((t) => !worded.has(t.id))) warning = "A few lines couldn't be shortened, so their titles are used as written.";
      } catch (e) {
        warning = `${e instanceof GeminiError ? e.message : "The AI couldn't be reached"} — task titles are used as written for now.`;
        if (!(e instanceof GeminiError)) console.error("[mom] wording failed:", e);
      }
    }
  }
  const textOf = (t: TaskCard) => (lines[t.id]?.h === hashOf(t) ? lines[t.id].t : t.title);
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
  const groups: MomGroup[] =
    appNames.size > 1
      ? [...appNames]
          .sort((a, b) => (a === "General" ? 1 : b === "General" ? -1 : a.localeCompare(b)))
          .map((app) => ({ app, sections: sectionsFor(placed.filter((x) => appsOf(x.t).includes(app))) }))
          .filter((g) => g.sections.length > 0)
      : [{ app: null, sections: sectionsFor(placed) }];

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
  const draft: MomDraft = {
    subject: `MOM - ${base} - ${longDate(heldYmd)}`,
    greeting: state.draft?.greeting || "Dear Sir,",
    intro: `Please check the MOM - ${base} for ${longDate(heldYmd)} ${weekdayOf(heldYmd)}.`,
    groups,
    signature: state.draft?.signature || opts.signer,
    recipients,
    deadline,
    include_done: includeDone,
    include_open: includeOpen,
    warning,
    generated_at: now,
  };
  // Keep only lines of tasks still in the mail, so the cache never grows without bound.
  const keep: Record<string, { h: string; t: string }> = {};
  for (const t of cards) if (lines[t.id]) keep[t.id] = lines[t.id];
  const next: MomState = { lines: keep, deadline, include_done: includeDone, include_open: includeOpen, draft, status: "draft", finalized_at: null, finalized_by: null, updated_at: now };
  const err = await save(meetingId, next);
  return err ?? viewOf(next, deadline);
}

/** An edited mail from the browser: same shape, bounded sizes, nothing else kept. */
function cleanDraft(raw: unknown, base: MomDraft): MomDraft | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Partial<MomDraft>;
  if (!Array.isArray(d.groups)) return null;
  const str = (v: unknown, max: number) => (typeof v === "string" ? safeText(v).replace(/\s+/g, " ").trim().slice(0, max) : "");
  const keys = new Set<string>(ORDER);
  const groups: MomGroup[] = d.groups
    .slice(0, 60)
    .map((g) => ({
      app: g && typeof g.app === "string" ? str(g.app, 120) || null : null,
      sections: (Array.isArray(g?.sections) ? g.sections : [])
        .slice(0, 10)
        .filter((x) => x && keys.has(x.key))
        .map((x) => ({
          key: x.key,
          heading: str(x.heading, 160) || heading(x.key, base.deadline),
          lines: (Array.isArray(x.lines) ? x.lines : [])
            .slice(0, 300)
            .map((l) => ({ task_id: str(l?.task_id, 64), number: Number(l?.number) || 0, text: str(l?.text, 600) }))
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
export async function saveDraft(meetingId: string, raw: unknown): Promise<MomView | Fail> {
  const s = await loadState(meetingId);
  if (!s) return { error: "Meeting not found", status: 404 };
  const c = s.state;
  if (!c.draft) return { error: "Make the MOM first", status: 409 };
  if (c.status === "final") return { error: "The MOM is finalized — unfinalize it to edit", status: 409 };
  const draft = cleanDraft(raw, c.draft);
  if (!draft) return { error: "That MOM couldn't be read", status: 400 };
  const next: MomState = { ...c, draft: { ...draft, warning: null }, updated_at: new Date().toISOString() };
  const err = await save(meetingId, next);
  return err ?? viewOf(next, c.deadline ?? draft.deadline);
}

/** Finalize (everyone on the meeting sees it) or take it back to a draft. */
export async function setFinal(meetingId: string, final: boolean, by: string): Promise<MomView | Fail> {
  const s = await loadState(meetingId);
  if (!s) return { error: "Meeting not found", status: 404 };
  const c = s.state;
  if (!c.draft) return { error: "Make the MOM first", status: 409 };
  const now = new Date().toISOString();
  const next: MomState = final ? { ...c, status: "final", finalized_at: now, finalized_by: by, updated_at: now } : { ...c, status: "draft", finalized_at: null, finalized_by: null, updated_at: now };
  const err = await save(meetingId, next);
  return err ?? viewOf(next, c.deadline ?? c.draft.deadline);
}

/** Throw the draft away (the meeting goes back to "no MOM yet"). Refused while it is finalized. */
export async function discardDraft(meetingId: string): Promise<MomView | Fail> {
  const s = await loadState(meetingId);
  if (!s) return { error: "Meeting not found", status: 404 };
  if (s.state.status === "final") return { error: "The MOM is finalized — unfinalize it first", status: 409 };
  const err = await save(meetingId, null);
  return err ?? viewOf({}, defaultDeadline(s.heldYmd, s.series?.recur_weekday ?? null));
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
