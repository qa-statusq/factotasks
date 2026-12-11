import { getSupabase, selectPaged } from "./supabase";
import { notifyUsers } from "./notify";
import { taskRef } from "./domain";
import { workSeconds, WORK_DAY_SECONDS } from "./work-time";

/**
 * Stale task nudges (056): an "In progress" task with no change or comment for N working days
 * (app_settings.stale_nudge_days, default 3) asks its assignees "Still working on T-123 …?" with
 * quick answers in the Inbox: Still on it (POST /api/tasks/[id]/still-on-it — a touch, nothing in
 * the activity log), Blocked / Done (the normal status route, so the approval policy applies).
 * At most one nudge per task per N working days (task_nudges.nudged_at). Without 056 the nudges
 * are skipped quietly; the stale COUNT (admins' morning summary) still works.
 */
export const STALE_KIND = "task.stale";
export const DEFAULT_STALE_DAYS = 3;
/** Most nudges sent in one run (the rest wait for the next morning). */
const MAX_PER_RUN = 150;
/** The cron runs at about the same minute daily: a few minutes' slack keeps "3 days" from slipping to 4. */
const SLACK_SEC = 30 * 60;

/** Code for "that table / function / column does not exist yet" (a migration not applied). */
export function isMissingSchema(e: unknown): boolean {
  const code = (e as { code?: string } | null)?.code;
  return code === "PGRST202" || code === "PGRST205" || code === "42P01" || code === "42703" || code === "PGRST204";
}

/** Working days a task may stay quiet (1-30). */
export async function staleDays(): Promise<number> {
  const { data } = await getSupabase().from("app_settings").select("value").eq("key", "stale_nudge_days").maybeSingle();
  const n = Number((data?.value as unknown) ?? DEFAULT_STALE_DAYS);
  return Number.isInteger(n) && n >= 1 && n <= 30 ? n : DEFAULT_STALE_DAYS;
}

export interface StaleTask {
  id: string;
  number: number;
  title: string;
  assignee_ids: string[];
  /** A status request is waiting for an admin: not nudged (the person already answered). */
  requested: boolean;
  /** Last change, comment or "Still on it" (ms). */
  last: number;
  nudged_at: number | null;
  /** nudged_at exactly as stored: the compare-and-set key of the next claim. */
  nudgedRaw?: string | null;
}

/** Has `since` been quiet for at least `days` working days by `now`? */
export const quietFor = (since: number, now: number, days: number) => workSeconds(since, now) >= days * WORK_DAY_SECONDS - SLACK_SEC;

const chunks = <T>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/**
 * Every "In progress" task (on a live app or general) quiet for `days` working days — a few
 * batched reads, never one per task. `nudges` is false when 056 is not applied yet.
 */
export async function loadStaleTasks(days: number, now = Date.now()): Promise<{ stale: StaleTask[]; nudges: boolean }> {
  const sb = getSupabase();
  // Page by page: PostgREST cuts an answer at 1000 rows without an error.
  const { data, error } = await selectPaged(
    (from, to) =>
      sb
        .from("tasks")
        .select("id, number, title, assignee_ids, updated_at, status_since, requested_status, app:apps(status)")
        .eq("status", "in_progress")
        .order("number")
        .range(from, to),
    5000
  );
  if (error) throw error;
  // First cut on the task's own times: anything changed recently is not stale whatever its comments say.
  const cand = (data || [])
    .filter((t) => {
      const app = (Array.isArray(t.app) ? t.app[0] : t.app) as { status?: string } | null;
      return app?.status !== "archived";
    })
    .map((t) => ({
      id: t.id as string,
      number: t.number as number,
      title: t.title as string,
      assignee_ids: (t.assignee_ids as string[] | null) || [],
      requested: !!t.requested_status,
      last: Math.max(Date.parse(t.updated_at as string) || 0, Date.parse(t.status_since as string) || 0),
      nudged_at: null as number | null,
      nudgedRaw: null as string | null,
    }))
    .filter((t) => quietFor(t.last, now, days));
  if (!cand.length) return { stale: [], nudges: true };

  const byId = new Map(cand.map((t) => [t.id, t]));
  const ids = [...byId.keys()];
  // Newest comment and "Still on it" per candidate (only comments after the chunk's oldest `last` can matter).
  let nudges = true;
  await Promise.all(
    chunks(ids, 120).map(async (part) => {
      const since = new Date(Math.min(...part.map((id) => byId.get(id)!.last))).toISOString();
      const [c, n] = await Promise.all([
        // All pages (a busy task's comments could fill the first 1000 and hide another task's newest one).
        selectPaged((from, to) => sb.from("task_comments").select("task_id, created_at").in("task_id", part).gt("created_at", since).order("created_at", { ascending: false }).order("id").range(from, to), 10_000),
        sb.from("task_nudges").select("task_id, nudged_at, touched_at").in("task_id", part),
      ]);
      if (c.error) throw c.error;
      for (const r of c.data || []) {
        const t = byId.get(r.task_id as string);
        const at = Date.parse(r.created_at as string);
        if (t && at > t.last) t.last = at;
      }
      if (n.error) {
        if (isMissingSchema(n.error)) nudges = false;
        else throw n.error;
      }
      for (const r of n.data || []) {
        const t = byId.get(r.task_id as string);
        if (!t) continue;
        const touched = r.touched_at ? Date.parse(r.touched_at as string) : 0;
        if (touched > t.last) t.last = touched;
        t.nudged_at = r.nudged_at ? Date.parse(r.nudged_at as string) : null;
        t.nudgedRaw = (r.nudged_at as string | null) ?? null;
      }
    })
  );
  return { stale: cand.filter((t) => quietFor(t.last, now, days)), nudges };
}

/** The nudges due today: stale, nobody waiting on an approval, someone to ask, not asked within `days`. */
export function nudgesDue(stale: StaleTask[], days: number, active: Set<string>, now = Date.now()): StaleTask[] {
  return stale
    .filter((t) => !t.requested && t.assignee_ids.some((id) => active.has(id)) && (t.nudged_at == null || quietFor(t.nudged_at, now, days)))
    .sort((a, b) => a.last - b.last)
    .slice(0, MAX_PER_RUN);
}

/**
 * One nudge: claim it first, then notify. Returns whether it was sent. The claim is compare-and-set on
 * the nudged_at this run read (a first nudge = an insert that loses to an existing row), so two runs at
 * once — or one started from an older read — ask once.
 */
export async function sendNudge(t: StaleTask, days: number, active: Set<string>): Promise<boolean> {
  const sb = getSupabase();
  const now = new Date().toISOString();
  const { data: won, error } =
    t.nudged_at == null
      ? await sb.from("task_nudges").upsert({ task_id: t.id, nudged_at: now }, { onConflict: "task_id", ignoreDuplicates: true }).select("task_id")
      : await sb.from("task_nudges").update({ nudged_at: now }).eq("task_id", t.id).eq("nudged_at", t.nudgedRaw ?? "").select("task_id");
  if (!error && !won?.length) return false;
  if (error) {
    if (!isMissingSchema(error)) console.error("[nudge] claim:", error);
    return false;
  }
  await notifyUsers({
    userIds: t.assignee_ids.filter((id) => active.has(id)),
    kind: STALE_KIND,
    taskId: t.id,
    title: "Still working on this?",
    message: `Still working on ${taskRef(t.number)} “${t.title}”? No update for ${days} working day${days === 1 ? "" : "s"}.`,
  });
  return true;
}
