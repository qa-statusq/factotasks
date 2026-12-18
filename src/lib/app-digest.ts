import { getSupabase, selectPaged } from "./supabase";
import { getSettings } from "./settings";
import { announceInAppChat } from "./chat/announce";
import { panelPostRecipients } from "./chat/server";
import { pushToUsers } from "./push";
import { generate, geminiConfigured } from "./gemini";
import { fmtYmd } from "./time";
import { OPEN_STATUSES, PLATFORM_META, taskRef } from "./domain";

/**
 * Weekly digest per app: every Friday evening (India time, from 17:30; Saturday and Sunday catch up
 * if no run made it) one line in each app's group chat with the app's week — done (count + top
 * titles), versions released, overdue tasks, on hold, due next week. Apps with no activity this
 * week (nothing done, released or created) are skipped. Posted once per ISO week: the claim is one
 * atomic upsert (app_digest_claim, migration 058) so two overlapping cron runs can't both post.
 * Chat switched off (app_settings.chat_access = off) posts nothing. Driven by the store-check cron.
 */

const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;

const ymdOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export interface DigestWindow {
  /** Friday from 17:30 IST, or the weekend after it. */
  due: boolean;
  /** ISO week of the India date, e.g. "2026-W50". */
  week: string;
  /** Monday 00:00 IST of this week, as an ISO instant. */
  weekStart: string;
  /** Monday of this week (YYYY-MM-DD). */
  monday: string;
  /** Today in India (YYYY-MM-DD). */
  today: string;
  /** Next Monday … next Sunday (YYYY-MM-DD). */
  nextFrom: string;
  nextTo: string;
}

export function digestWindow(now = new Date()): DigestWindow {
  const ist = now.getTime() + IST_MS;
  const d = new Date(ist);
  const dayMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const dow = (d.getUTCDay() + 6) % 7; // Monday 0 … Sunday 6
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
  const mondayMs = dayMs - dow * DAY_MS;
  const thursday = new Date(dayMs + (3 - dow) * DAY_MS);
  const isoYear = thursday.getUTCFullYear();
  const weekNo = 1 + Math.floor((thursday.getTime() - Date.UTC(isoYear, 0, 1)) / (7 * DAY_MS));
  return {
    due: (dow === 4 && minutes >= 17 * 60 + 30) || dow === 5 || dow === 6,
    week: `${isoYear}-W${String(weekNo).padStart(2, "0")}`,
    weekStart: new Date(mondayMs - IST_MS).toISOString(),
    monday: ymdOf(mondayMs),
    today: ymdOf(dayMs),
    nextFrom: ymdOf(mondayMs + 7 * DAY_MS),
    nextTo: ymdOf(mondayMs + 13 * DAY_MS),
  };
}

export interface DigestTask {
  number: number;
  title: string;
  due_date?: string | null;
}

export interface AppWeek {
  app: string;
  done: DigestTask[];
  released: { platform: "android" | "ios"; version: string }[];
  overdue: DigestTask[];
  onHold: DigestTask[];
  dueNext: DigestTask[];
  created: number;
}

const short = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
/** One task per line ("• T-125 Title · due 3 Dec"); past `n`, one "+k more" line. */
const bullets = (ts: DigestTask[], n: number, due = false) => {
  const shown = ts.slice(0, n).map((t) => `• ${taskRef(t.number)} ${short(t.title)}${due && t.due_date ? ` · due ${fmtYmd(t.due_date)}` : ""}`);
  return ts.length > n ? [...shown, `• +${ts.length - n} more`] : shown;
};

/** Anything happened to this app this week? (Overdue / on-hold alone don't make a digest.) */
export function hasActivity(w: AppWeek): boolean {
  // Something happened this week AND there is something worth saying (a new task alone isn't a post).
  const moved = w.done.length > 0 || w.released.length > 0 || w.created > 0;
  const toSay = w.done.length > 0 || w.released.length > 0 || w.overdue.length > 0 || w.onHold.length > 0 || w.dueNext.length > 0;
  return moved && toSay;
}

/**
 * The message, built to scan on a phone: a title, the one-line summary, then a section per part
 * ("✅ Done · 5") with one task per line. The chat shows panel posts like this as a card (a bold
 * title, headed sections, a list); T-numbers open the task.
 */
export function composeDigest(w: AppWeek, win: Pick<DigestWindow, "monday">, summary?: string | null): string {
  const out = [`📊 ${w.app} · Week of ${fmtYmd(win.monday)}`];
  if (summary?.trim()) out.push(summary.trim().replace(/\s+/g, " ").slice(0, 200).replace(/([^.!?])$/, "$1."));
  const section = (head: string, lines: string[]) => out.push("", head, ...lines);
  if (w.done.length) section(`✅ Done · ${w.done.length}`, bullets(w.done, 6));
  if (w.released.length) section(`🚀 Released · ${w.released.length}`, w.released.map((r) => `• ${PLATFORM_META[r.platform].label} ${r.version}`));
  if (w.overdue.length) section(`⏰ Overdue · ${w.overdue.length}`, bullets(w.overdue, 5, true));
  if (w.onHold.length) section(`⏸️ On hold · ${w.onHold.length}`, bullets(w.onHold, 4));
  if (w.dueNext.length) section(`📅 Due next week · ${w.dueNext.length}`, bullets(w.dueNext, 5, true));
  return out.join("\n");
}

/** The push for a digest: the summary, or the counts when there is none. */
export function digestPush(w: AppWeek, summary?: string | null): { title: string; body: string } {
  const counts = [w.done.length ? `${w.done.length} done` : "", w.released.length ? `${w.released.length} released` : "", w.overdue.length ? `${w.overdue.length} overdue` : "", w.onHold.length ? `${w.onHold.length} on hold` : "", w.dueNext.length ? `${w.dueNext.length} due next week` : ""].filter(Boolean).join(" · ");
  return { title: `📊 ${w.app} · weekly digest`, body: summary?.trim() ? `${summary.trim()} (${counts})` : counts };
}

/** The T-numbers the message names (for task cards), most useful first, at most 20. */
export function digestTaskNumbers(w: AppWeek): number[] {
  const nums = [...w.overdue.slice(0, 3), ...w.onHold.slice(0, 3), ...w.done.slice(0, 5), ...w.dueNext.slice(0, 4)].map((t) => t.number);
  return [...new Set(nums)].slice(0, 20);
}

/** Optional one-line summary on top (never blocks the digest: any failure → none). */
async function aiSummary(w: AppWeek, deadline: number): Promise<string | null> {
  if (!geminiConfigured() || deadline - Date.now() < 15_000) return null;
  try {
    const facts = composeDigest(w, { monday: "" }).split("\n").slice(1).filter(Boolean).join("\n");
    const text = await generate([{ text: `App: ${w.app}\n${facts}` }], {
      system: "Write ONE short sentence (at most 20 words) summing up this app team's week for the team chat: plain, friendly English, no emojis, no task numbers, no names, nothing that the facts don't say.",
      temperature: 0.4,
      maxOutputTokens: 120,
      attemptMs: 12_000,
      deadline,
    });
    const line = text.trim().split("\n")[0]?.replace(/^["'“]|["'”]$/g, "").trim();
    return line && line.length <= 240 ? line : null;
  } catch (e) {
    console.error("[digest] AI summary:", e);
    return null;
  }
}

/** Every app's week (only apps with a live group chat). */
export async function collectWeeks(win: DigestWindow): Promise<Map<string, AppWeek>> {
  const sb = getSupabase();
  const [apps, chats] = await Promise.all([sb.from("apps").select("id, name, status").neq("status", "archived"), sb.from("chats").select("app_id").not("app_id", "is", null).is("archived_at", null)]);
  if (apps.error) throw apps.error;
  if (chats.error) throw chats.error;
  const withChat = new Set((chats.data || []).map((c) => c.app_id as string));
  const out = new Map<string, AppWeek>();
  for (const a of apps.data || []) {
    if (withChat.has(a.id as string)) out.set(a.id as string, { app: a.name as string, done: [], released: [], overdue: [], onHold: [], dueNext: [], created: 0 });
  }
  const ids = [...out.keys()];
  if (!ids.length) return out;
  // Task lists are read page by page: PostgREST cuts any answer at 1000 rows without saying so, which would
  // quietly drop the latest-due open tasks (and done / created ones) on a busy week.
  const [done, rels, open, created] = await Promise.all([
    selectPaged((from, to) => sb.from("tasks").select("number, title, app_ids, completed_at").eq("status", "done").gte("completed_at", win.weekStart).overlaps("app_ids", ids).order("completed_at", { ascending: false }).order("number").range(from, to), 3000),
    sb.from("releases").select("app_id, platform, version_name, released_at").eq("status", "released").in("app_id", ids).or(`released_at.gte.${win.weekStart},marked_released_at.gte.${win.weekStart}`).order("released_at", { ascending: true }).limit(500),
    selectPaged((from, to) => sb.from("tasks").select("number, title, status, due_date, priority, app_ids").in("status", [...OPEN_STATUSES]).overlaps("app_ids", ids).or(`due_date.lte.${win.nextTo},status.eq.on_hold`).order("due_date", { ascending: true, nullsFirst: false }).order("number").range(from, to), 5000),
    selectPaged((from, to) => sb.from("tasks").select("app_ids").gte("created_at", win.weekStart).overlaps("app_ids", ids).order("number").range(from, to), 5000),
  ]);
  for (const r of [done, rels, open, created]) if (r.error) throw r.error;
  const each = (ids: unknown, fn: (w: AppWeek) => void) => {
    for (const id of (ids as string[] | null) || []) {
      const w = out.get(id);
      if (w) fn(w);
    }
  };
  for (const t of done.data || []) each(t.app_ids, (w) => w.done.push({ number: t.number as number, title: t.title as string }));
  for (const r of rels.data || []) out.get(r.app_id as string)?.released.push({ platform: r.platform as "android" | "ios", version: r.version_name as string });
  const prio: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };
  const openRows = [...(open.data || [])].sort((a, b) => (prio[a.priority as string] ?? 2) - (prio[b.priority as string] ?? 2));
  for (const t of openRows) {
    const task = { number: t.number as number, title: t.title as string, due_date: (t.due_date as string | null) ?? null };
    const due = task.due_date;
    each(t.app_ids, (w) => {
      if (t.status === "on_hold") w.onHold.push(task);
      else if (due && due < win.today) w.overdue.push(task);
      else if (due && due >= win.nextFrom && due <= win.nextTo) w.dueNext.push(task);
    });
  }
  // Overdue: the longest-late first; due next week: soonest first.
  for (const w of out.values()) {
    w.overdue.sort((a, b) => (a.due_date ?? "").localeCompare(b.due_date ?? ""));
    w.dueNext.sort((a, b) => (a.due_date ?? "").localeCompare(b.due_date ?? ""));
  }
  for (const t of created.data || []) each(t.app_ids, (w) => (w.created += 1));
  return out;
}

/** The week already claimed (null: none or unreadable — the claim itself still decides). */
async function claimedWeek(): Promise<string | null> {
  const { data } = await getSupabase().from("app_settings").select("value").eq("key", "app_digest_week").maybeSingle();
  return typeof data?.value === "string" ? data.value : null;
}

/** Claim this week's digest. true = this run posts it. Without 058: never (no double posts). */
async function claimWeek(week: string): Promise<boolean> {
  const { data, error } = await getSupabase().rpc("app_digest_claim", { p_week: week });
  if (error) {
    if ((error as { code?: string }).code !== "PGRST202") console.error("[digest] claim:", error);
    return false;
  }
  return data === true;
}

export interface DigestResult {
  week: string;
  ran: boolean;
  reason?: string;
  posted: string[];
  skipped: string[];
  /** Dry run: the messages it would post. */
  preview?: { app: string; body: string }[];
}

/**
 * The cron's step: posts when due and not yet posted this week. `dryRun` claims and posts nothing
 * and returns the messages (`force` previews on any day).
 */
export async function runWeeklyDigest(opts: { dryRun?: boolean; force?: boolean; now?: Date } = {}): Promise<DigestResult> {
  const win = digestWindow(opts.now);
  const res: DigestResult = { week: win.week, ran: false, posted: [], skipped: [] };
  if (!win.due && !(opts.dryRun && opts.force)) return { ...res, reason: "not Friday evening" };
  if ((await getSettings(true)).chat_access === "off") return { ...res, reason: "chat is off" };
  // Collect first, claim after: a failed read (it throws) leaves the week unclaimed, so the next cron run
  // tries again instead of the week passing with no digest. A plain look first spares the reads once posted.
  if (!opts.dryRun && (await claimedWeek()) === win.week) return { ...res, reason: "already posted this week" };
  const weeks = await collectWeeks(win);
  if (!opts.dryRun && !(await claimWeek(win.week))) return { ...res, reason: "already posted this week" };
  res.ran = true;
  const active = [...weeks.entries()].filter(([, w]) => {
    if (hasActivity(w)) return true;
    res.skipped.push(w.app);
    return false;
  });
  const deadline = Date.now() + 45_000;
  const queue = [...active];
  const preview: { app: string; body: string }[] = [];
  const sent: { chatId: string; w: AppWeek; summary: string | null }[] = [];
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const [appId, w] = item;
      const summary = opts.dryRun ? null : await aiSummary(w, deadline);
      const body = composeDigest(w, win, summary);
      if (opts.dryRun) preview.push({ app: w.app, body });
      // Posted in the group with NO push of its own: everyone gets ONE push for all their apps below.
      else if (await announceInAppChat(appId, body, { max: 4000, tasks: digestTaskNumbers(w), onChat: (chatId) => sent.push({ chatId, w, summary }) })) res.posted.push(w.app);
      else res.skipped.push(w.app);
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
  if (opts.dryRun) res.preview = preview;
  else await pushDigests(sent, win.week);
  return res;
}

/**
 * One push per person for the whole week: only the apps whose group they hear (muted / mentions-only /
 * viewing skipped as before). One app → that app's line and its chat; several → "InOut: 5 done ·
 * 2 overdue; NEW PF: 3 done…" opening the chat list. Same tag all week, so a device shows one.
 */
export async function pushDigests(sent: { chatId: string; w: AppWeek; summary: string | null }[], week: string): Promise<void> {
  if (!sent.length) return;
  try {
    const byUser = new Map<string, typeof sent>();
    const lists = await Promise.all(sent.map((x) => panelPostRecipients(x.chatId).catch(() => [] as string[])));
    sent.forEach((x, i) => lists[i].forEach((uid) => byUser.set(uid, [...(byUser.get(uid) ?? []), x])));
    // People with the same set of apps get the same push: send once per set.
    const groups = new Map<string, { users: string[]; apps: typeof sent }>();
    for (const [uid, apps] of byUser) {
      const key = apps.map((a) => a.chatId).sort().join(",");
      const g = groups.get(key) ?? { users: [], apps };
      g.users.push(uid);
      groups.set(key, g);
    }
    for (const { users, apps } of groups.values()) {
      await pushToUsers(users, { ...digestPushFor(apps), tag: `digest:${week}`, kind: "chat.message" }).catch((e) => console.error("[digest] push:", e));
    }
  } catch (e) {
    console.error("[digest] pushes:", e);
  }
}

/** The one push for a person's apps (pure; tested). */
export function digestPushFor(apps: { chatId: string; w: AppWeek; summary: string | null }[]): { title: string; body: string; url: string } {
  if (apps.length === 1) {
    const p = digestPush(apps[0].w, apps[0].summary);
    return { title: p.title, body: clip180(p.body), url: `/chat/${apps[0].chatId}` };
  }
  // Busiest apps first; each as "App: 5 done · 2 overdue".
  const score = (w: AppWeek) => w.overdue.length * 3 + w.onHold.length * 2 + w.released.length * 2 + w.done.length;
  const sorted = [...apps].sort((a, b) => score(b.w) - score(a.w));
  const short = (w: AppWeek) => [w.released.length ? `${w.released.length} released` : "", w.done.length ? `${w.done.length} done` : "", w.overdue.length ? `${w.overdue.length} overdue` : "", w.onHold.length ? `${w.onHold.length} on hold` : ""].filter(Boolean).join(" · ") || "quiet week";
  const total = (k: "done" | "overdue") => apps.reduce((n, a) => n + a.w[k].length, 0);
  const head = [`${total("done")} done`, total("overdue") ? `${total("overdue")} overdue` : ""].filter(Boolean).join(", ");
  return {
    title: `📊 Weekly digest · ${apps.length} apps · ${head}`,
    body: clip180(sorted.map((a) => `${a.w.app}: ${short(a.w)}`).join("; ")),
    url: "/chat",
  };
}
const clip180 = (s: string) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > 180 ? `${t.slice(0, 179)}…` : t;
};
