import { getSupabase, selectPaged } from "./supabase";
import { notifyUsers, adminIds } from "./notify";
import { announceInAppChat } from "./chat/announce";
import { getSettings } from "./settings";
import { IST_MS } from "./ist";
import { fmtYmd } from "./time";

/**
 * Standup without a meeting (Settings → Tasks, off until an admin turns it on). Weekdays:
 *  - from 10:00 IST the store-check cron asks everyone once (push + Inbox, kind `standup.ask`, opens /standup);
 *  - a person answers: today's tasks (picked from their own), anything blocking, what got done;
 *    a blocker goes to the admins at once (`standup.blocker`);
 *  - from 11:30 IST one standup post goes into each app's group with the answers of its people.
 * Each step runs once a day (job_claim, migration 069).
 */
export const STANDUP_ASK_MIN = 10 * 60;
export const STANDUP_POST_MIN = 11 * 60 + 30;
export const STANDUP_KIND = "standup.ask";
export const BLOCKER_KIND = "standup.blocker";
export const STANDUP_LIMITS = { tasks: 12, note: 500, blocker: 300 } as const;

export interface StandupRow {
  user_id: string;
  today_task_ids: string[];
  today_note: string | null;
  done_task_ids: string[];
  done_note: string | null;
  blocker: string | null;
}

/** IST day (YYYY-MM-DD), minute of the day, and whether it is a weekday. */
export function istClock(now = Date.now()): { day: string; minute: number; weekday: boolean } {
  const d = new Date(now + IST_MS);
  const dow = d.getUTCDay();
  return { day: d.toISOString().slice(0, 10), minute: d.getUTCHours() * 60 + d.getUTCMinutes(), weekday: dow >= 1 && dow <= 5 };
}

type TaskLite = { id: string; number: number; title: string; app_ids: string[] };
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * One app group's standup post: what each answered person is on today (their tasks of this app, or their
 * own words), then who is blocked, then who hasn't answered. null when none of the group's people answered.
 */
export function composeStandup(input: { app: { id: string; name: string }; day: string; people: { id: string; name: string }[]; rows: StandupRow[]; tasks: Map<string, TaskLite> }): { body: string; tasks: number[] } | null {
  const byUser = new Map(input.rows.map((r) => [r.user_id, r]));
  const answered = input.people.filter((p) => byUser.has(p.id));
  if (!answered.length) return null;
  const today: string[] = [];
  const done: string[] = [];
  const blocked: string[] = [];
  const nums: number[] = [];
  const line = (ids: string[], note: string | null) => {
    const own = ids.map((id) => input.tasks.get(id)).filter((t): t is TaskLite => !!t && (t.app_ids.includes(input.app.id) || !t.app_ids.length));
    own.forEach((t) => nums.push(t.number));
    const parts = own.slice(0, 4).map((t) => `T-${t.number} ${clip(t.title, 60)}`);
    if (own.length > 4) parts.push(`+${own.length - 4} more`);
    if (note?.trim()) parts.push(clip(note.trim().replace(/\s+/g, " "), 160));
    return parts.join(" · ");
  };
  for (const p of answered) {
    const r = byUser.get(p.id)!;
    const t = line(r.today_task_ids, r.today_note);
    if (t) today.push(`• ${p.name} — ${t}`);
    const d = line(r.done_task_ids, r.done_note);
    if (d) done.push(`• ${p.name} — ${d}`);
    if (r.blocker?.trim()) blocked.push(`• ${p.name} — ${clip(r.blocker.trim().replace(/\s+/g, " "), 200)}`);
  }
  if (!today.length && !done.length && !blocked.length) return null;
  const out = [`🌅 ${input.app.name} · Standup ${fmtYmd(input.day, { weekday: true })}`];
  if (today.length) out.push("", `Today · ${today.length}`, ...today);
  if (blocked.length) out.push("", `⛔ Blocked · ${blocked.length}`, ...blocked);
  if (done.length) out.push("", `✅ Done since last time · ${done.length}`, ...done);
  const missing = input.people.filter((p) => !byUser.has(p.id)).map((p) => p.name);
  if (missing.length) out.push("", `Not answered yet: ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? ` +${missing.length - 8}` : ""}`);
  return { body: out.join("\n"), tasks: [...new Set(nums)].slice(0, 20) };
}

async function claim(key: string, day: string): Promise<boolean> {
  const { data, error } = await getSupabase().rpc("job_claim", { p_key: key, p_value: day });
  if (error) return false; // before 069: never runs
  return data === true;
}

export interface StandupRunResult {
  asked: number;
  posted: string[];
  reason?: string;
}

/** The cron's part: ask in the morning, post before noon. Cheap when it is not time (no reads). */
export async function runStandup(opts: { dryRun?: boolean; now?: number } = {}): Promise<StandupRunResult> {
  const res: StandupRunResult = { asked: 0, posted: [] };
  const { day, minute, weekday } = istClock(opts.now);
  if (!weekday || minute < STANDUP_ASK_MIN) return { ...res, reason: "not standup time" };
  if (!(await getSettings(true)).standup_on) return { ...res, reason: "standup is off" };
  if (opts.dryRun) return { ...res, reason: "dry run" };
  const sb = getSupabase();

  if (await claim("standup_ask_day", day)) {
    const [{ data: people }, { data: done }] = await Promise.all([
      sb.from("users").select("id").eq("is_active", true).eq("meetings_only", false),
      sb.from("standups").select("user_id").eq("day", day),
    ]);
    const answered = new Set((done ?? []).map((r) => r.user_id as string));
    const ids = (people ?? []).map((p) => p.id as string).filter((id) => !answered.has(id));
    await notifyUsers({ userIds: ids, kind: STANDUP_KIND, title: "🌅 Standup", message: "What are you on today? Pick your tasks — it takes 20 seconds.", url: "/standup", tag: `standup:${day}` });
    res.asked = ids.length;
  }

  if (minute >= STANDUP_POST_MIN && (await claim("standup_post_day", day))) res.posted = await postStandups(day);
  return res;
}

/** One post per active app group with the answers of the app's people. */
export async function postStandups(day: string): Promise<string[]> {
  const sb = getSupabase();
  const { data: rows } = await sb.from("standups").select("user_id, today_task_ids, today_note, done_task_ids, done_note, blocker").eq("day", day);
  if (!rows?.length) return [];
  const [{ data: apps }, members, { data: users }] = await Promise.all([
    sb.from("apps").select("id, name").neq("status", "archived"),
    selectPaged<{ app_id: string; user_id: string }>((a, b) => sb.from("app_members").select("app_id, user_id").order("app_id").range(a, b) as never),
    sb.from("users").select("id, first_name, last_name, email, is_active, meetings_only"),
  ]);
  const taskIds = [...new Set((rows as StandupRow[]).flatMap((r) => [...r.today_task_ids, ...r.done_task_ids]))];
  const { data: tasks } = taskIds.length ? await sb.from("tasks").select("id, number, title, app_ids").in("id", taskIds) : { data: [] };
  const taskMap = new Map(((tasks ?? []) as TaskLite[]).map((t) => [t.id, { ...t, app_ids: t.app_ids ?? [] }]));
  const nameOf = new Map((users ?? []).filter((u) => u.is_active && !u.meetings_only).map((u) => [u.id as string, ((u.first_name as string | null) || (u.email as string).split("@")[0]).trim()]));
  const posted: string[] = [];
  for (const app of apps ?? []) {
    const people = members.data.filter((m) => m.app_id === app.id && nameOf.has(m.user_id)).map((m) => ({ id: m.user_id, name: nameOf.get(m.user_id)! }));
    const post = composeStandup({ app: app as { id: string; name: string }, day, people, rows: rows as StandupRow[], tasks: taskMap });
    if (!post) continue;
    if (await announceInAppChat(app.id as string, post.body, { max: 4000, tasks: post.tasks })) posted.push(app.name as string);
  }
  return posted;
}

/** A blocker reaches the admins at once (not the person themself). */
export async function tellAdminsBlocked(user: { uid: string; name: string }, blocker: string): Promise<void> {
  const ids = (await adminIds()).filter((id) => id !== user.uid);
  await notifyUsers({ userIds: ids, kind: BLOCKER_KIND, actorId: user.uid, title: `⛔ ${user.name} is blocked`, message: clip(blocker.trim(), 200), url: "/standup?view=team" });
}
