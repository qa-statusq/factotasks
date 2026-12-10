/**
 * "Ask the panel", server half: the question → Gemini → a plan (lib/ask.ts cleans it) → the rows,
 * found with the SAME visibility rules as the screens they come from:
 *   tasks    — the Tasks list rule (members: tasks on their apps + general tasks they are on / made);
 *   meetings — admins every one; members their series' meetings and their one-time meetings (040);
 *   messages — only chats the asker is a member of (chat_search, or chat_members for a no-words search).
 * The AI never writes SQL and never sees a row: it only fills the search fields.
 */
import { getSupabase } from "@/lib/supabase";
import { generateJson } from "@/lib/gemini";
import { displayName } from "@/lib/name";
import { istDayStartUtc, istToday, shiftYmd } from "@/lib/ist";
import { visibleAppIds, NONE_ID } from "@/lib/visibility";
import { memberMeetingIds, memberSeriesIds } from "@/lib/series-access";
import { chatGate } from "@/lib/chat/server";
import { ASK_SCHEMA, answerLine, rankByTopic, topicTerms, askSystemPrompt, cleanPlan, effectiveStatuses, type AskContext, type AskMeeting, type AskMessage, type AskPlan, type AskResult } from "@/lib/ask";
import type { SessionUser } from "@/lib/auth";
import type { TaskCard } from "@/lib/types";
import { STATUS_META } from "@/lib/domain";

type Sb = ReturnType<typeof getSupabase>;

/** Who and what the question may name: active people, the apps and series the asker can see. */
export async function loadAskContext(u: SessionUser): Promise<AskContext> {
  const sb = getSupabase();
  const appIds = await visibleAppIds(u);
  const seriesIds = u.role === "admin" ? null : await memberSeriesIds(u.uid);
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
  };
}

/** The question → a checked plan. A short wait: the person is looking at the search box. */
export async function planQuestion(question: string, ctx: AskContext): Promise<AskPlan> {
  const raw = await generateJson<unknown>([{ text: `Question:\n"""\n${question}\n"""` }], {
    system: askSystemPrompt(ctx),
    schema: ASK_SCHEMA,
    temperature: 0,
    maxOutputTokens: 1024,
    attemptMs: 8_000,
    deadline: Date.now() + 25_000,
  });
  return cleanPlan(raw, ctx);
}

/** The plan → rows the asker may see + the one-line answer. */
export async function runPlan(u: SessionUser, plan: AskPlan, today = istToday()): Promise<AskResult> {
  // A name nobody here has: say so, never fall back to "everyone".
  if (plan.unknown.length) return { target: plan.target, answer: answerLine(plan, 0, today), [plan.target]: [] };
  if (plan.target === "tasks") {
    if (u.role !== "admin" && u.meetingsOnly) return { target: "tasks", answer: "You can ask about meetings here.", tasks: [] };
    return runTasks(getSupabase(), u, plan, today);
  }
  if (plan.target === "meetings") return runMeetings(getSupabase(), u, plan, today);
  return runMessages(getSupabase(), u, plan, today);
}

/** Members' rows on the Tasks list (the same PostgREST filter as GET /api/tasks). */
export function memberTaskFilter(uid: string, apps: string[]): string {
  const general = `and(app_ids.eq.{},or(assignee_ids.cs.{${uid}},created_by.eq.${uid}))`;
  return apps.length ? `app_ids.ov.{${apps.join(",")}},${general}` : general;
}

/** How many tasks a topic search scores (the newest first). */
const TOPIC_POOL = 2000;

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
  let q = sb.from("tasks").select(select, { count: "exact" });

  if (u.role !== "admin") {
    const apps = (await visibleAppIds(u)) ?? [];
    q = q.or(memberTaskFilter(u.uid, apps));
    // An app the member isn't on never reaches here (their list holds only their apps) — but be sure.
    if (p.appIds.some((id) => !apps.includes(id))) q = q.in("id", [NONE_ID]);
  }

  const statuses = effectiveStatuses(p);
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
  // A topic: matched loosely in JS over every task the other filters leave (typos, other word forms,
  // synonyms) — a team tracker holds hundreds, not millions. A T-number is an exact lookup.
  const num = p.text ? /^#?T?-?(\d{1,9})$/i.exec(p.text) : null;
  if (num) q = q.eq("number", Number(num[1]));
  const terms = p.text && !num ? topicTerms(p.text, p.keywords) : null;
  if (terms && terms.main.length + terms.extra.length) {
    const { data, error } = await q.order("updated_at", { ascending: false }).limit(TOPIC_POOL);
    if (error) throw error;
    const ranked = rankByTopic(((data ?? []) as unknown as { task_card: TaskCard }[]).map((r) => r.task_card), terms);
    const narrowed = p.statuses.length || p.openOnly || p.overdue || p.doneFrom || p.doneTo || p.dueFrom || p.dueTo || p.type;
    if (!ranked.length && narrowed && !relaxed) {
      const wide = await runTasks(sb, u, p0, today, true);
      if (wide.tasks?.length) return { ...wide, answer: `None matched exactly — the closest tasks about “${p.text}”. ${wide.answer.replace(/^.*?(Best match:)/, "$1")}` };
    }
    const tasks = ranked.slice(0, p.limit);
    const answer = topicAnswer(p, ranked.length, tasks[0], today);
    return { target: "tasks", answer, tasks };
  }

  const finished = p.doneFrom || p.doneTo || (statuses?.length === 1 && statuses[0] === "done");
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
