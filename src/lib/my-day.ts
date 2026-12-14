import { getSupabase, selectPaged } from "./supabase";
import { notifyUsers } from "./notify";
import { countReleaseRequests } from "./release-requests";
import { countTaskEdits } from "./task-edits";
import { notifyPrefKey } from "./notify-kinds";
import { istDayStartUtc, shiftYmd } from "./ist";
import { dateTimeParts } from "./time";
import { getSettings, chatOpenTo } from "./settings";
import { OPEN_STATUSES } from "./domain";

/**
 * "My day": one Inbox row + one push per person each weekday morning (daily cron), built from a
 * handful of batched reads — never one query per person:
 *  - tasks due today / overdue (assigned to them), approvals waiting (admins), today's meetings
 *    they can open, chats where they were @mentioned and haven't read since;
 *  - admins also get a team line: on hold, overdue, in progress with no update for N working days.
 * `meetings_only` people get only the meetings line. Nothing to report = nothing sent.
 * The person's "my.day" row for today is the marker: a second run the same day sends nothing twice.
 * Switching the "My day summary" category off skips it entirely (Inbox too — it is only a digest).
 */
export const MY_DAY_KIND = "my.day";

export interface MyDayUser {
  id: string;
  role: string;
  meetings_only: boolean;
}

export interface MyDayFacts {
  dueToday: number;
  overdue: number;
  approvals: number;
  meetings: { id: string; title: string; held_at: string }[];
  mentionChats: number;
}

export interface TeamFacts {
  onHold: number;
  overdue: number;
  stale: number;
  staleDays: number;
}

export interface MyDayMessage {
  userId: string;
  message: string;
  url: string;
}

const clock = (iso: string) => dateTimeParts(iso)?.time ?? "";
const short = (s: string) => (s.length > 60 ? `${s.slice(0, 59)}…` : s);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The summary line for one person, or null when there is nothing to say. Pure (tested). */
export function composeMyDay(u: MyDayUser, f: MyDayFacts, team: TeamFacts | null): MyDayMessage | null {
  const parts: string[] = [];
  if (!u.meetings_only) {
    if (f.dueToday) parts.push(`${plural(f.dueToday, "task")} due today`);
    if (f.overdue) parts.push(`${f.overdue} overdue`);
    if (u.role === "admin" && f.approvals) parts.push(`${plural(f.approvals, "approval")} waiting`);
  }
  if (f.meetings.length === 1) parts.push(`meeting “${short(f.meetings[0].title)}” at ${clock(f.meetings[0].held_at)}`);
  else if (f.meetings.length > 1) parts.push(`${f.meetings.length} meetings (first at ${clock(f.meetings[0].held_at)})`);
  if (!u.meetings_only && f.mentionChats) parts.push(`mentioned in ${plural(f.mentionChats, "chat")}`);

  let teamLine = "";
  if (u.role === "admin" && !u.meetings_only && team) {
    const t: string[] = [];
    if (team.onHold) t.push(`${team.onHold} on hold`);
    if (team.overdue) t.push(`${team.overdue} overdue`);
    if (team.stale) t.push(`${team.stale} in progress with no update for ${team.staleDays}+ working days`);
    if (t.length) teamLine = `Team: ${t.join(", ")}.`;
  }
  if (!parts.length && !teamLine) return null;

  const mine = parts.length ? `Today: ${parts.join(", ")}.` : "Nothing due for you today.";
  const message = teamLine ? `${mine} ${teamLine}` : mine;
  const onlyMeetings = u.meetings_only || (!f.dueToday && !f.overdue && !f.approvals && !f.mentionChats && !teamLine);
  const url =
    onlyMeetings && f.meetings.length === 1 ? `/meetings/${f.meetings[0].id}`
    : onlyMeetings ? "/meetings"
    : u.role === "admin" && f.approvals && !f.dueToday && !f.overdue ? "/approvals"
    : "/tasks?scope=mine";
  return { userId: u.id, message, url };
}

/**
 * Everyone's summary for `today` (YYYY-MM-DD, IST), skipping people already sent one today
 * and people who switched it off. `staleTeam` comes from the stale-task check (lib/stale-nudge).
 */
export async function buildMyDay(today: string, staleTeam: { count: number; days: number }): Promise<MyDayMessage[]> {
  const sb = getSupabase();
  const dayStart = istDayStartUtc(today);
  const dayEnd = istDayStartUtc(shiftYmd(today, 1));

  const [usersRes, sentRes] = await Promise.all([
    sb.from("users").select("id, role, meetings_only, prefs").eq("is_active", true).limit(1000),
    sb.from("notifications").select("user_id").eq("kind", MY_DAY_KIND).gte("created_at", dayStart).limit(2000),
  ]);
  if (usersRes.error) throw usersRes.error;
  const sent = new Set((sentRes.data || []).map((r) => r.user_id as string));
  const users: MyDayUser[] = (usersRes.data || [])
    .filter((r) => !sent.has(r.id as string) && (r.prefs as Record<string, unknown> | null)?.[notifyPrefKey("my_day")] !== false)
    .map((r) => ({ id: r.id as string, role: r.role as string, meetings_only: !!r.meetings_only }));
  if (!users.length) return [];
  const ids = new Set(users.map((u) => u.id));
  const anyAdmin = users.some((u) => u.role === "admin");

  const [tasksRes, holdRes, taskReqRes, relReqRes, newRelReqs, taskEdits, meetingsRes, settings] = await Promise.all([
    // Page by page: PostgREST cuts an answer at 1000 rows without an error (overdue counts would come up short).
    selectPaged(
      (from, to) =>
        sb
          .from("tasks")
          .select("due_date, assignee_ids, app:apps(status)")
          .in("status", OPEN_STATUSES as string[])
          .not("due_date", "is", null)
          .lte("due_date", today)
          .order("number")
          .range(from, to),
      10_000
    ),
    anyAdmin ? sb.from("tasks").select("id", { count: "exact", head: true }).eq("status", "on_hold") : Promise.resolve({ count: 0 }),
    anyAdmin ? sb.from("tasks").select("id", { count: "exact", head: true }).not("requested_status", "is", null) : Promise.resolve({ count: 0 }),
    anyAdmin ? sb.from("releases").select("id", { count: "exact", head: true }).not("requested_status", "is", null) : Promise.resolve({ count: 0 }),
    anyAdmin ? countReleaseRequests() : Promise.resolve(0),
    anyAdmin ? countTaskEdits() : Promise.resolve(0),
    sb.from("meetings").select("id, title, held_at, series_id").gte("held_at", dayStart).lt("held_at", dayEnd).order("held_at").limit(50),
    getSettings(),
  ]);
  if (tasksRes.error) throw tasksRes.error;

  // Tasks: per-person due today / overdue, and the team's overdue count.
  const due = new Map<string, { today: number; overdue: number }>();
  let teamOverdue = 0;
  for (const t of tasksRes.data || []) {
    const app = (Array.isArray(t.app) ? t.app[0] : t.app) as { status?: string } | null;
    if (app?.status === "archived") continue;
    const late = (t.due_date as string) < today;
    if (late) teamOverdue++;
    for (const id of (t.assignee_ids as string[] | null) || []) {
      if (!ids.has(id)) continue;
      const d = due.get(id) ?? { today: 0, overdue: 0 };
      if (late) d.overdue++;
      else d.today++;
      due.set(id, d);
    }
  }

  // Meetings today, and who may open each: admins all; a series' people; a one-time meeting's people.
  const meetings = (meetingsRes.data || []) as { id: string; title: string; held_at: string; series_id: string | null }[];
  const seriesIds = [...new Set(meetings.map((m) => m.series_id).filter((s): s is string => !!s))];
  const oneTime = meetings.filter((m) => !m.series_id).map((m) => m.id);
  const [seriesRes, oneRes] = await Promise.all([
    seriesIds.length ? sb.from("meeting_series_members").select("series_id, user_id").in("series_id", seriesIds) : Promise.resolve({ data: [] }),
    oneTime.length ? sb.from("meeting_members").select("meeting_id, user_id").in("meeting_id", oneTime) : Promise.resolve({ data: [] }),
  ]);
  const inSeries = new Set(((seriesRes.data || []) as { series_id: string; user_id: string }[]).map((r) => `${r.series_id}:${r.user_id}`));
  const inMeeting = new Set(((oneRes.data || []) as { meeting_id: string; user_id: string }[]).map((r) => `${r.meeting_id}:${r.user_id}`));
  const canOpen = (u: MyDayUser, m: (typeof meetings)[number]) =>
    u.role === "admin" || (m.series_id ? inSeries.has(`${m.series_id}:${u.id}`) : inMeeting.has(`${m.id}:${u.id}`));

  const mentions = await mentionChats(ids, settings.chat_access === "off" ? null : settings.chat_access);

  const team: TeamFacts = { onHold: holdRes.count ?? 0, overdue: teamOverdue, stale: staleTeam.count, staleDays: staleTeam.days };
  const approvals = (taskReqRes.count ?? 0) + (relReqRes.count ?? 0) + newRelReqs + taskEdits;
  const out: MyDayMessage[] = [];
  for (const u of users) {
    const d = due.get(u.id);
    const msg = composeMyDay(
      u,
      {
        dueToday: d?.today ?? 0,
        overdue: d?.overdue ?? 0,
        approvals: u.role === "admin" ? approvals : 0,
        meetings: meetings.filter((m) => canOpen(u, m)).map(({ id, title, held_at }) => ({ id, title, held_at })),
        mentionChats: settings.chat_access !== "off" && chatOpenTo(settings.chat_access, u.role) ? mentions.get(u.id) ?? 0 : 0,
      },
      u.role === "admin" ? team : null
    );
    if (msg) out.push(msg);
  }
  return out;
}

/**
 * Per person: chats with an @mention of them (last 7 days, not deleted, not their own) past their
 * read mark. Two reads; any failure (chat tables missing) just leaves the line out.
 */
async function mentionChats(ids: Set<string>, access: string | null): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!access) return out;
  try {
    const sb = getSupabase();
    // Page by page (PostgREST stops at 1000 rows silently); the newest first, so a cap drops the oldest.
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const { data: msgs, error } = await selectPaged(
      (from, to) =>
        sb
          .from("chat_messages")
          .select("chat_id, seq, sender_id, mentions")
          .gte("created_at", since)
          .neq("mentions", "{}")
          .is("deleted_at", null)
          .order("created_at", { ascending: false })
          .order("id")
          .range(from, to),
      3000
    );
    if (error || !msgs?.length) return out;
    const chatIds = [...new Set(msgs.map((m) => m.chat_id as string))].slice(0, 300);
    // Up to 300 chats' members: past 1000 rows too, so paged as well.
    const { data: members, error: mErr } = await selectPaged(
      (from, to) => sb.from("chat_members").select("chat_id, user_id, last_read_seq").in("chat_id", chatIds).order("chat_id").order("user_id").range(from, to),
      20_000
    );
    if (mErr) return out;
    const readMark = new Map((members || []).map((r) => [`${r.chat_id}:${r.user_id}`, Number(r.last_read_seq) || 0]));
    const hit = new Set<string>();
    for (const m of msgs) {
      for (const uid of (m.mentions as string[] | null) || []) {
        if (!ids.has(uid) || uid === m.sender_id) continue;
        const key = `${m.chat_id}:${uid}`;
        const mark = readMark.get(key);
        if (mark === undefined || Number(m.seq) <= mark) continue; // not a member any more, or already read
        hit.add(key);
      }
    }
    for (const key of hit) {
      const uid = key.slice(key.indexOf(":") + 1);
      out.set(uid, (out.get(uid) ?? 0) + 1);
    }
  } catch (e) {
    console.error("[my-day] mentions:", e);
  }
  return out;
}

/** Send one summary (Inbox row + push; push filtered by the category switch). */
export function sendMyDay(m: MyDayMessage): Promise<void> {
  return notifyUsers({ userIds: [m.userId], kind: MY_DAY_KIND, title: "Your day", message: m.message, url: m.url });
}
