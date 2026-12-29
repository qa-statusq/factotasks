/**
 * "Ask the panel", server half: the question → Gemini → a plan (lib/ask.ts cleans it) → the rows,
 * found with the SAME visibility rules as the screens they come from:
 *   tasks    — the Tasks list rule (members: tasks on their apps + general tasks they are on / made);
 *   meetings — admins every one; members their series' meetings and their one-time meetings (040);
 *   messages — only chats the asker is a member of (chat_search, or chat_members for a no-words search).
 * The AI never writes SQL and never sees a row: it only fills the search fields.
 */
import { getSupabase } from "@/lib/supabase";
import { quickJson } from "@/lib/gemini-quick";
import { displayName } from "@/lib/name";
import { istDayStartUtc, istToday, shiftYmd } from "@/lib/ist";
import { visibleAppIds, NONE_ID } from "@/lib/visibility";
import { memberMeetingIds, memberSeriesIds } from "@/lib/series-access";
import { chatGate } from "@/lib/chat/server";
import { ASK_SCHEMA, answerLine, clockLabel, nearLabel, rankByTopic, rankNear, topicTerms, type AskMoment, type AskTurn, askSystemPrompt, cleanPlan, effectiveStatuses, type AskContext, type AskMeeting, type AskMessage, type AskPlan, type AskResult } from "@/lib/ask";
import type { SessionUser } from "@/lib/auth";
import type { RecordingTopic, TaskCard } from "@/lib/types";
import { STATUS_META } from "@/lib/domain";
import { heardSpeaker } from "@/lib/transcript/owners";
import { zohoQuery } from "./zoho";

type Sb = ReturnType<typeof getSupabase>;

/** The team's own words: the most frequent words in the titles of tasks THIS person may see (cached; they change slowly). */
const vocabCache = new Map<string, { at: number; words: string[] }>();
const VOCAB_SKIP = new Set("the and for with from into that this will should have add make create new all are our use not app apps fix issue update task tasks screen check data user users list page option based when show change remove after before".split(" "));
async function teamVocab(u: SessionUser): Promise<string[]> {
  if (u.role !== "admin" && u.meetingsOnly) return [];
  const who = u.role === "admin" ? "admin" : u.uid;
  const hit = vocabCache.get(who);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.words;
  const apps = await visibleAppIds(u);
  let q = getSupabase().from("tasks").select("title").order("updated_at", { ascending: false }).limit(1000);
  if (apps !== null) q = q.or(memberTaskFilter(u.uid, apps));
  const { data } = await q;
  const count = new Map<string, number>();
  for (const r of (data ?? []) as { title: string }[]) {
    for (const w of new Set(r.title.split(/[^\p{L}\p{N}]+/u).filter((x) => x.length >= 3))) {
      const k = w.toLowerCase();
      if (VOCAB_SKIP.has(k) || /^\d+$/.test(k)) continue;
      count.set(w, (count.get(w) ?? 0) + 1);
    }
  }
  // Keep one spelling per word (the most used), words seen at least twice, the 120 most frequent.
  const best = new Map<string, [string, number]>();
  for (const [w, n] of count) {
    const k = w.toLowerCase();
    const cur = best.get(k);
    best.set(k, cur ? [cur[1] >= n ? cur[0] : w, cur[1] + n] : [w, n]);
  }
  const words = [...best.values()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 120).map(([w]) => w);
  if (vocabCache.size > 300) vocabCache.clear();
  vocabCache.set(who, { at: Date.now(), words });
  return words;
}

/** Who and what the question may name: active people, the apps and series the asker can see. */
/** A person's lists change rarely: kept a minute per instance so asking again starts at once. */
const ctxCache = new Map<string, { at: number; ctx: Promise<AskContext> }>();
export function loadAskContext(u: SessionUser, recordingId: string | null = null): Promise<AskContext> {
  const key = `${u.uid}:${u.role}:${u.meetingsOnly ? 1 : 0}`;
  const hit = ctxCache.get(key);
  const base = hit && Date.now() - hit.at < 60_000 ? hit.ctx : null;
  const ctx = base ?? buildAskContext(u);
  if (!base) {
    if (ctxCache.size > 300) ctxCache.clear();
    ctxCache.set(key, { at: Date.now(), ctx });
    ctx.catch(() => ctxCache.delete(key));
  }
  return ctx.then((c) => ({ ...c, today: istToday(), recordingId }));
}

async function buildAskContext(u: SessionUser): Promise<AskContext> {
  const sb = getSupabase();
  const [appIds, seriesIds, vocab] = await Promise.all([visibleAppIds(u), u.role === "admin" ? null : memberSeriesIds(u.uid), teamVocab(u).catch(() => [] as string[])]);
  const [people, apps, series] = await Promise.all([
    sb.from("users").select("id, first_name, last_name, email").eq("is_active", true).limit(500),
    appIds === null ? sb.from("apps").select("id, name").neq("status", "archived").limit(300) : appIds.length ? sb.from("apps").select("id, name").in("id", appIds).limit(300) : Promise.resolve({ data: [] }),
    seriesIds === null ? sb.from("meeting_series").select("id, name").limit(100) : seriesIds.length ? sb.from("meeting_series").select("id, name").in("id", seriesIds).limit(100) : Promise.resolve({ data: [] }),
  ]);
  type P = { id: string; first_name: string | null; last_name: string | null; email: string };
  return {
    today: istToday(),
    meId: u.uid,
    people: ((people.data ?? []) as P[]).map((p) => ({ id: p.id, name: displayName(p.first_name, p.last_name) || p.email.split("@")[0] })),
    apps: (apps.data ?? []) as { id: string; name: string }[],
    series: (series.data ?? []) as { id: string; name: string }[],
    meetingsOnly: u.role !== "admin" && !!u.meetingsOnly,
    vocab,
    recordingId: null,
  };
}

/** The question → a checked plan. A short wait: the person is looking at the search box. */
export async function planQuestion(question: string, ctx: AskContext, history: AskTurn[] = []): Promise<AskPlan> {
  const key = `${ctx.meId}:${ctx.today}:${ctx.recordingId ?? ""}:${JSON.stringify(history)}:${question.toLowerCase()}`;
  const cached = planCache.get(key);
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.plan;
  const opts = { system: askSystemPrompt(ctx), schema: ASK_SCHEMA, temperature: 0, maxOutputTokens: 1024, attemptMs: 6_000, minLeftMs: 2_000, deadline: Date.now() + 12_000 };
  const before = history.length ? `Earlier in this conversation:\n${history.map((t) => `Q: ${t.q}\nA: ${t.a}`).join("\n")}\n\n` : "";
  const parts = [{ text: `${before}Question:\n"""\n${question}\n"""` }];
  // Hedged: if the first model hasn't answered in 2.5 s a second one is asked too; the first good answer wins.
  const raw = await quickJson<unknown>(parts, opts, 2_500);
  const plan = cleanPlan(raw, ctx);
  if (planCache.size > 500) planCache.clear();
  planCache.set(key, { at: Date.now(), plan });
  return plan;
}
const planCache = new Map<string, { at: number; plan: AskPlan }>();

/** The plan → rows the asker may see + the one-line answer. */
export async function runPlan(u: SessionUser, plan: AskPlan, today = istToday()): Promise<AskResult> {
  // A name nobody here has: say so, never fall back to "everyone".
  if (plan.unknown.length) return { target: plan.target, answer: answerLine(plan, 0, today), [plan.target]: [] };
  if (plan.target === "tasks") {
    if (u.role !== "admin" && u.meetingsOnly) return { target: "tasks", answer: "You can ask about meetings here.", tasks: [] };
    return runTasks(getSupabase(), u, plan, today);
  }
  if (plan.target === "meetings") return runMeetings(getSupabase(), u, plan, today);
  if (plan.target === "discussions") return runDiscussions(getSupabase(), u, plan, today);
  if (plan.target !== "messages") return { target: plan.target, answer: "" }; // answered in words (lib/ask-answer)
  return runMessages(getSupabase(), u, plan, today);
}

/** Members' rows on the Tasks list (the same PostgREST filter as GET /api/tasks). */
export function memberTaskFilter(uid: string, apps: string[]): string {
  const general = `and(app_ids.eq.{},or(assignee_ids.cs.{${uid}},created_by.eq.${uid}))`;
  return apps.length ? `app_ids.ov.{${apps.join(",")}},${general}` : general;
}

/** How many tasks a topic search scores (the newest first), read PAGE at a time. */
const TOPIC_POOL = 3000;
const PAGE = 1000;

/** "Best match: T-4 … — done on 28 Oct 2026." on top of the count line. */
function topicAnswer(p: AskPlan, n: number, top: TaskCard | undefined, today: string): string {
  const line = answerLine(p, n, today);
  if (!top) return line;
  const when = top.status === "done" && top.completed_at ? ` — done on ${fmtDay(top.completed_at)}` : top.status === "cancelled" ? " — cancelled" : ` — ${STATUS_META[top.status]?.label.toLowerCase() ?? top.status}`;
  return `${line} Best match: T-${top.number} “${top.title}”${when}.`;
}
const fmtDay = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
/** The first instant after the IST day `ymd`. */
const dayEnd = (ymd: string) => istDayStartUtc(shiftYmd(ymd, 1));

export async function runTasks(sb: Sb, u: SessionUser, p0: AskPlan, today: string, relaxed = false): Promise<AskResult> {
  // Relaxed (a topic search that found nothing with its filters): only who / which app / platform stay.
  const p: AskPlan = relaxed ? { ...p0, statuses: [], openOnly: false, overdue: false, doneFrom: null, doneTo: null, dueFrom: null, dueTo: null, type: null } : p0;
  const needTargets = !!p.platform;
  const select: string = ["task_card", p.personIds.length ? "task_assignees!inner(user_id)" : "", needTargets ? "task_targets!inner(app_id, platform)" : ""].filter(Boolean).join(", ");
  const memberApps = u.role !== "admin" ? ((await visibleAppIds(u)) ?? []) : null;
  const statuses = effectiveStatuses(p);
  const num = p.text ? /^#?T?-?(\d{1,9})$/i.exec(p.text) : null;
  // A Zoho task ID (FH-T245) is an exact lookup too.
  const zoho = p.text && !num ? zohoQuery(p.text) : null;
  // The same filters for every page / attempt (a query builder can only be run once).
  const build = (count: boolean) => {
  let q = sb.from("tasks").select(select, count ? { count: "exact" } : undefined);

  if (memberApps) {
    q = q.or(memberTaskFilter(u.uid, memberApps));
    // An app the member isn't on never reaches here (their list holds only their apps) — but be sure.
    if (p.appIds.some((id) => !memberApps.includes(id))) q = q.in("id", [NONE_ID]);
  }

  if (statuses) q = q.in("status", statuses);
  if (p.personIds.length) q = q.in("task_assignees.user_id", p.personIds);
  if (p.appIds.length) q = needTargets ? q.in("task_targets.app_id", p.appIds) : q.overlaps("app_ids", p.appIds);
  if (p.platform) q = q.eq("task_targets.platform", p.platform);
  if (p.type) q = q.eq("type", p.type);
  if (p.doneFrom) q = q.gte("completed_at", istDayStartUtc(p.doneFrom));
  if (p.doneTo) q = q.lt("completed_at", dayEnd(p.doneTo));
  if (p.dueFrom) q = q.gte("due_date", p.dueFrom);
  if (p.dueTo) q = q.lte("due_date", p.dueTo);
  if (p.overdue) q = q.lt("due_date", today);
  if (num) q = q.eq("number", Number(num[1]));
  if (zoho) q = q.contains("zoho_ids", [zoho]);
  return q;
  };
  // A topic: matched loosely in JS over every task the other filters leave (typos, other word forms,
  // synonyms) — a team tracker holds hundreds, not millions. A T-number is an exact lookup.
  const terms = p.text && !num && !zoho ? topicTerms(p.text, p.keywords) : null;
  if (terms && terms.main.length + terms.extra.length) {
    // In pages: the database hands out at most 1000 rows per request.
    const pool: TaskCard[] = [];
    for (let from = 0; from < TOPIC_POOL; from += PAGE) {
      const { data, error } = await build(false).order("updated_at", { ascending: false }).order("id").range(from, from + PAGE - 1);
      if (error) throw error;
      const rows = (data ?? []) as unknown as { task_card: TaskCard }[];
      pool.push(...rows.map((r) => r.task_card));
      if (rows.length < PAGE) break;
    }
    const ranked = rankByTopic(pool, terms);
    const narrowed = p.statuses.length || p.openOnly || p.overdue || p.doneFrom || p.doneTo || p.dueFrom || p.dueTo || p.type;
    if (!ranked.length && narrowed && !relaxed) {
      const wide = await runTasks(sb, u, p0, today, true);
      if (wide.tasks?.length) return { ...wide, answer: `None matched exactly — the closest tasks about “${p.text}”. ${wide.answer.replace(/^.*?(Best match:)/, "$1")}` };
    }
    if (!ranked.length) {
      // Nothing for the word as typed: tasks about a near word ("freshchat" -> Freshdesk), said as such.
      const n = rankNear(pool, terms);
      if (n.rows.length) {
        const tasks = n.rows.slice(0, p.limit);
        return { target: "tasks", answer: `Nothing about “${p.text}” itself — the closest is ${nearLabel(n.near)}. ${topicAnswer({ ...p, text: n.near[0] }, n.rows.length, tasks[0], today)}`, tasks };
      }
    }
    const tasks = ranked.slice(0, p.limit);
    const answer = topicAnswer(p, ranked.length, tasks[0], today);
    return { target: "tasks", answer, tasks };
  }

  const finished = p.doneFrom || p.doneTo || (statuses?.length === 1 && statuses[0] === "done");
  let q = build(true);
  if (p.sort === "due" || p.overdue || p.dueFrom || p.dueTo) q = q.order("due_date", { ascending: true, nullsFirst: false }).order("number", { ascending: false });
  else if (finished) q = q.order("completed_at", { ascending: p.sort === "oldest", nullsFirst: false });
  else q = q.order("updated_at", { ascending: p.sort === "oldest" });
  const { data, error, count } = await q.limit(p.limit);
  if (error) throw error;
  const tasks = ((data ?? []) as unknown as { task_card: TaskCard }[]).map((r) => r.task_card);
  const n = count ?? tasks.length;
  const answer = answerLine(p, n, today) + (n > tasks.length ? ` Showing the first ${tasks.length}.` : "");
  return { target: "tasks", answer, tasks };
}

const MEETING_COLS = "id, title, held_at, status, notes, series_id, series:meeting_series(id, name, color)";

export async function runMeetings(sb: Sb, u: SessionUser, p: AskPlan, today: string): Promise<AskResult> {
  // The same filters on whichever list the asker may see (the builders differ only in typing).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const filtered = (q: any): PromiseLike<{ data: unknown[] | null; error: unknown }> => {
    if (p.seriesIds.length) q = q.in("series_id", p.seriesIds);
    if (p.text) q = q.ilike("title", `%${likeEscape(p.text)}%`);
    if (p.dateFrom) q = q.gte("held_at", istDayStartUtc(p.dateFrom));
    // "The last meeting" means one that has happened (weekly meetings are made ahead of time).
    if (p.dateTo) q = q.lt("held_at", dayEnd(p.dateTo));
    else if (!p.dateFrom && p.sort !== "oldest") q = q.lt("held_at", new Date().toISOString());
    return q.order("held_at", { ascending: p.sort === "oldest" }).limit(Math.min(p.limit, 20));
  };
  let res: { data: unknown[] | null; error: unknown };
  if (u.role === "admin") res = await filtered(sb.from("meetings").select(MEETING_COLS));
  else {
    // Members: their series' meetings and their one-time meetings (member_meetings, 040), else the id lists.
    res = await filtered(sb.rpc("member_meetings", { p_user: u.uid }).select(MEETING_COLS));
    if (res.error) {
      const [mine, oneTime] = await Promise.all([memberSeriesIds(u.uid), memberMeetingIds(u.uid)]);
      const parts = [mine.length ? `series_id.in.(${mine.join(",")})` : "", oneTime.length ? `id.in.(${oneTime.join(",")})` : ""].filter(Boolean);
      if (!parts.length) return { target: "meetings", answer: answerLine(p, 0, today), meetings: [] };
      res = await filtered(sb.from("meetings").select(MEETING_COLS).or(parts.join(",")));
    }
  }
  if (res.error) throw res.error;
  const data = res.data;
  type Row = { id: string; title: string; held_at: string; status: "open" | "finalized"; notes: string | null; series: AskMeeting["series"] | AskMeeting["series"][] };
  const rows = (data ?? []) as Row[];
  const ids = rows.map((r) => r.id);
  const { data: notes } = ids.length ? await sb.from("meeting_notes").select("meeting_id, kind, body, created_at").in("meeting_id", ids).in("kind", ["decision", "action"]).order("created_at", { ascending: true }).limit(200) : { data: [] };
  const byMeeting = new Map<string, AskMeeting["points"]>();
  for (const n of (notes ?? []) as { meeting_id: string; kind: "decision" | "action"; body: string }[]) {
    const list = byMeeting.get(n.meeting_id) ?? [];
    if (list.length < 12) list.push({ kind: n.kind, body: n.body.slice(0, 400) });
    byMeeting.set(n.meeting_id, list);
  }
  const meetings: AskMeeting[] = rows.map((r) => ({
    id: r.id,
    title: r.title,
    held_at: r.held_at,
    status: r.status,
    series: (Array.isArray(r.series) ? r.series[0] : r.series) ?? null,
    notes: r.notes ? r.notes.slice(0, 800) : null,
    points: byMeeting.get(r.id) ?? [],
  }));
  const first = meetings[0];
  return { target: "meetings", answer: answerLine(p, meetings.length, today, { decisions: first?.points.length ?? 0, meetingTitle: first?.title }), meetings };
}

export async function runMessages(sb: Sb, u: SessionUser, p: AskPlan, today: string): Promise<AskResult> {
  if (await chatGate(u)) return { target: "messages", answer: "Chat is switched off, so messages can't be searched.", messages: [] };
  const from = p.dateFrom ? istDayStartUtc(p.dateFrom) : null;
  const to = p.dateTo ? dayEnd(p.dateTo) : null;
  const limit = Math.min(p.limit, 50);
  let messages: AskMessage[];
  if (p.text.length >= 2) {
    // Every word must be in the message — the chat search, over the asker's own chats only.
    const { data, error } = await sb.rpc("chat_search", { p_user: u.uid, p_q: p.text, p_chat: null, p_limit: 50 });
    if (error) throw error;
    messages = ((data ?? []) as AskMessage[]).filter((m) => (!p.personIds.length || (m.sender_id && p.personIds.includes(m.sender_id))) && (!from || m.created_at >= from) && (!to || m.created_at < to));
  } else if (p.personIds.length || from || to) {
    const { data: mine, error: e1 } = await sb.from("chat_members").select("chat_id").eq("user_id", u.uid);
    if (e1) throw e1;
    const chats = ((mine ?? []) as { chat_id: string }[]).map((r) => r.chat_id);
    if (!chats.length) return { target: "messages", answer: answerLine(p, 0, today), messages: [] };
    let q = sb.from("chat_messages").select("id, chat_id, seq, sender_id, body, created_at, parent_id, also_in_chat").in("chat_id", chats).eq("kind", "text").is("deleted_at", null);
    if (p.personIds.length) q = q.in("sender_id", p.personIds);
    if (from) q = q.gte("created_at", from);
    if (to) q = q.lt("created_at", to);
    const { data, error } = await q.order("created_at", { ascending: false }).limit(limit);
    if (error) throw error;
    messages = (data ?? []) as AskMessage[];
  } else return { target: "messages", answer: "Say who wrote it, when, or a word it contains.", messages: [] };
  messages = messages.slice(0, limit);
  return { target: "messages", answer: answerLine(p, messages.length, today), messages };
}

export type RecRow = { id: string; name: string; meeting_id: string | null; created_at: string; meeting: { id: string; title: string; held_at: string; series_id: string | null } | { id: string; title: string; held_at: string; series_id: string | null }[] | null };
const REC_COLS = "id, name, meeting_id, created_at, meeting:meetings(id, title, held_at, series_id)";

/** The recordings the asker may open (the Recordings screen's rule): admins all; members their meetings'. `ids` = only among these. */
export async function visibleRecordings(sb: Sb, u: SessionUser, ids?: string[]): Promise<RecRow[]> {
  if (ids) {
    const { data, error } = await sb.from("meeting_recordings").select(REC_COLS).eq("status", "ready").in("id", ids);
    if (error) throw error;
    const rows = (data ?? []) as unknown as RecRow[];
    if (u.role === "admin" || !rows.length) return rows;
    const [series, oneTime] = await Promise.all([memberSeriesIds(u.uid), memberMeetingIds(u.uid)]);
    return rows.filter((r) => {
      const m = Array.isArray(r.meeting) ? r.meeting[0] : r.meeting;
      return !!m && (m.series_id ? series.includes(m.series_id) : oneTime.includes(m.id));
    });
  }
  if (u.role === "admin") {
    const { data, error } = await sb.from("meeting_recordings").select(REC_COLS).eq("status", "ready").order("created_at", { ascending: false }).limit(300);
    if (error) throw error;
    return (data ?? []) as unknown as RecRow[];
  }
  const res = (await sb.rpc("member_recordings", { p_user: u.uid }).select(REC_COLS).eq("status", "ready").order("created_at", { ascending: false }).limit(300)) as unknown as { data: RecRow[] | null; error: unknown };
  if (!res.error) return res.data ?? [];
  const [mine, oneTime] = await Promise.all([memberSeriesIds(u.uid), memberMeetingIds(u.uid)]);
  const parts = [mine.length ? `series_id.in.(${mine.join(",")})` : "", oneTime.length ? `id.in.(${oneTime.join(",")})` : ""].filter(Boolean).join(",");
  if (!parts) return [];
  const { data, error } = await sb.from("meeting_recordings").select(REC_COLS.replace("meeting:meetings(", "meeting:meetings!inner(")).or(parts, { referencedTable: "meeting" }).eq("status", "ready").order("created_at", { ascending: false }).limit(300);
  if (error) throw error;
  return (data ?? []) as unknown as RecRow[];
}

/**
 * What was said, and when: the recordings' time index (topics written while their action items were
 * found), matched loosely like tasks. No words → the newest matching recording's topics in order.
 */
export async function runDiscussions(sb: Sb, u: SessionUser, p: AskPlan, today: string): Promise<AskResult> {
  let recs = await visibleRecordings(sb, u);
  const meetingOf = (r: RecRow) => (Array.isArray(r.meeting) ? r.meeting[0] : r.meeting) ?? null;
  if (p.recordingId) recs = recs.filter((r) => r.id === p.recordingId);
  if (p.seriesIds.length) recs = recs.filter((r) => p.seriesIds.includes(meetingOf(r)?.series_id ?? ""));
  const from = p.dateFrom ? istDayStartUtc(p.dateFrom) : null;
  const to = p.dateTo ? dayEnd(p.dateTo) : null;
  recs = recs.filter((r) => {
    const when = meetingOf(r)?.held_at ?? r.created_at;
    return (!from || when >= from) && (!to || when < to);
  });
  if (!recs.length) return { target: "discussions", answer: answerLine(p, 0, today), moments: [] };
  const byId = new Map(recs.map((r) => [r.id, r]));
  const ids = [...byId.keys()].slice(0, 300);
  // Finished recordings only (one still being worked on is the admins' business, as on its screen).
  // (061) Just the topic list; before 061, read from the parts.
  const lists = new Map<string, RecordingTopic[]>();
  const light = await sb.from("recording_transcripts").select("recording_id, topics").in("recording_id", ids).eq("status", "done");
  if (!light.error) {
    for (const row of (light.data ?? []) as { recording_id: string; topics: RecordingTopic[] | null }[]) if (Array.isArray(row.topics)) lists.set(row.recording_id, row.topics);
  }
  const missing = light.error ? ids : ids.filter((id) => !lists.has(id));
  if (missing.length) {
    // Not in the column yet (before 061, or a recording being indexed part by part): what its parts have so far.
    const { data, error } = await sb.from("recording_transcripts").select("recording_id, pieces").in("recording_id", missing).eq("status", "done");
    if (error) throw error;
    for (const row of (data ?? []) as { recording_id: string; pieces: { topics?: RecordingTopic[] }[] | null }[]) {
      const ts = (row.pieces ?? []).flatMap((x) => x.topics ?? []);
      if (ts.length) lists.set(row.recording_id, ts);
    }
  }
  const all: AskMoment[] = [];
  for (const [id, ts] of lists) {
    const r = byId.get(id)!;
    const m = meetingOf(r);
    for (const t of ts) all.push({ recording_id: r.id, recording_name: r.name, meeting_id: m?.id ?? r.meeting_id, meeting_title: m?.title ?? null, held_at: m?.held_at ?? null, at: t.at, topic: t.topic, said: t.said, who: heardSpeaker(t.who) });
  }
  const indexed = lists.size;
  // Who said it: only moments whose noted speaker fits (when any does) — "sir", "Kishanbhai", a first name.
  const bySpeaker = p.speakers.length ? all.filter((x) => speakerFits(x.who, p.speakers)) : all;
  const pool = bySpeaker.length ? bySpeaker : all;
  const speakerMissed = p.speakers.length > 0 && !bySpeaker.length;
  const newestFirst = (a: AskMoment, b: AskMoment) => (b.held_at ?? "").localeCompare(a.held_at ?? "") || a.at - b.at;
  const terms = p.text ? topicTerms(p.text, p.keywords) : null;
  let moments: AskMoment[];
  let closest = "";
  if (terms && terms.main.length + terms.extra.length) {
    // Title = the topic's name, description = what was said + who said it.
    const rows = pool.map((x) => ({ x, title: x.topic, description: `${x.said} ${x.who ?? ""}`, updated_at: x.held_at ?? "" }));
    moments = rankByTopic(rows, terms).map((r) => r.x).slice(0, Math.min(p.limit, 20));
    // Nothing for the word as typed: the moments about a near word ("freshchat" -> Freshdesk), said as such.
    if (!moments.length) {
      const n = rankNear(rows, terms);
      moments = n.rows.map((r) => r.x).slice(0, Math.min(p.limit, 20));
      if (moments.length) closest = nearLabel(n.near);
    }
  } else if (p.speakers.length && bySpeaker.length) {
    // Only who: what that person said, newest meeting first.
    moments = [...bySpeaker].sort(newestFirst).slice(0, Math.min(p.limit, 30));
  } else {
    const newest = [...recs].sort((a, b) => (meetingOf(b)?.held_at ?? b.created_at).localeCompare(meetingOf(a)?.held_at ?? a.created_at)).find((r) => lists.has(r.id));
    moments = newest ? all.filter((x) => x.recording_id === newest.id).sort((a, b) => a.at - b.at).slice(0, 50) : [];
  }
  const top = moments[0];
  const who = p.speakers.length ? p.speakers.join(", ") : "";
  let answer: string;
  if (!indexed) answer = "These recordings aren't indexed by time yet — older ones are filled in automatically within a day or so.";
  else if (!top) answer = `Nothing about “${p.text || who}” was found in the recordings${indexed < recs.length ? " indexed so far" : ""}.`;
  else if (terms || p.speakers.length) answer = `${closest ? `Nothing about “${p.text}” itself — the closest is ${closest}. ` : ""}${speakerMissed ? `No moment is marked as said by ${who}; closest: ` : ""}At ${clockLabel(top.at)} in “${top.meeting_title ?? top.recording_name}”${top.who ? ` — ${top.who}` : ""}: ${top.said}${moments.length > 1 ? ` (+${moments.length - 1} more)` : ""}`;
  else answer = `${moments.length} topics discussed in “${top.meeting_title ?? top.recording_name}”.`;
  return { target: "discussions", answer, moments };
}

/** Does the time index's speaker fit who was asked about? Loose: "sir" ~ "Sir", "kishan" ~ "Kishanbhai". */
export function speakerFits(who: string | null, asked: string[]): boolean {
  if (!who) return false;
  const w = who.toLowerCase().replace(/[^\p{L}\s]/gu, " ").split(/\s+/).filter(Boolean);
  return asked.some((a) => a.split(" ").some((q) => q.length >= 2 && w.some((x) => x === q || (q.length >= 3 && (x.startsWith(q) || q.startsWith(x))))));
}
