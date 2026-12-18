import { IST_MS, shiftYmd } from "@/lib/ist";
import { workSeconds, WORK_DAY_SECONDS } from "@/lib/work-time";

/** Open = still to do this week; on hold waits and is shown apart. */
export const LOAD_STATUSES = ["todo", "in_progress", "in_review", "partial"] as const;
/** A task with no estimate and no history to go by. */
export const DEFAULT_TASK_HOURS = 4;
/** A single task never counts more than a working week (a forgotten epic must not swamp the picture). */
const MAX_TASK_HOURS = 45;

export interface LoadTask {
  id: string;
  number: number;
  title: string;
  status: string;
  priority: string;
  due_date: string | null;
  estimate_hours: number | null;
  assignee_ids: string[];
}

export interface PersonLoad {
  id: string;
  /** Hours of work due this week (overdue, due by Friday, or already in progress with no date), their share. */
  week_hours: number;
  /** Working hours left this week (from now to Friday 6:45 pm). */
  free_hours: number;
  /** week_hours / free_hours; > 1 = more than fits. */
  ratio: number;
  overdue: number;
  due_week: number;
  later: number;
  no_date: number;
  on_hold: number;
  /** The tasks that make up this week, heaviest first. */
  tasks: (LoadTask & { hours: number; guessed: boolean; bucket: "overdue" | "week" | "doing" })[];
}

/** Monday and Friday (YYYY-MM-DD, IST) of the week holding `today`; a weekend looks at the coming week. */
export function workWeek(today: string): { monday: string; friday: string } {
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0 Sun … 6 Sat
  const monday = dow === 0 ? shiftYmd(today, 1) : dow === 6 ? shiftYmd(today, 2) : shiftYmd(today, 1 - dow);
  return { monday, friday: shiftYmd(monday, 4) };
}

/** Working hours left from `now` until Friday 18:45 IST of this week. */
export function hoursLeftThisWeek(now: number, friday: string): number {
  const end = Date.parse(`${friday}T18:45:00Z`) - IST_MS;
  return workSeconds(now, end) / 3600;
}

/** A person's usual working hours per task, from what they finished: the median, or null with too little to go by. */
export function typicalHours(durationsSec: number[]): number | null {
  const xs = durationsSec.filter((s) => s > 0).sort((a, b) => a - b);
  if (xs.length < 3) return null;
  const mid = xs.length >> 1;
  const med = xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
  return Math.min(MAX_TASK_HOURS, Math.max(0.5, med / 3600));
}

/**
 * Everyone's load this week. A task counts for each of its people at its estimate (or the person's usual
 * task size, else DEFAULT_TASK_HOURS), split evenly between them.
 */
export function computeLoad(people: string[], tasks: LoadTask[], typical: Map<string, number | null>, today: string, now: number): PersonLoad[] {
  const { friday } = workWeek(today);
  const free = Math.max(0, hoursLeftThisWeek(now, friday));
  const out = new Map<string, PersonLoad>(people.map((id) => [id, { id, week_hours: 0, free_hours: free, ratio: 0, overdue: 0, due_week: 0, later: 0, no_date: 0, on_hold: 0, tasks: [] }]));
  for (const t of tasks) {
    const share = Math.max(1, t.assignee_ids.length);
    for (const pid of t.assignee_ids) {
      const p = out.get(pid);
      if (!p) continue;
      if (t.status === "on_hold") {
        p.on_hold++;
        continue;
      }
      if (!(LOAD_STATUSES as readonly string[]).includes(t.status)) continue;
      const bucket = t.due_date ? (t.due_date < today ? "overdue" : t.due_date <= friday ? "week" : null) : t.status === "in_progress" || t.status === "in_review" || t.status === "partial" ? "doing" : null;
      if (t.due_date && t.due_date < today) p.overdue++;
      else if (t.due_date && t.due_date <= friday) p.due_week++;
      else if (t.due_date) p.later++;
      else p.no_date++;
      if (!bucket) continue;
      const guessed = !(t.estimate_hours && t.estimate_hours > 0);
      const full = guessed ? (typical.get(pid) ?? DEFAULT_TASK_HOURS) : Math.min(MAX_TASK_HOURS, t.estimate_hours!);
      const hours = Math.round((full / share) * 10) / 10;
      p.week_hours += hours;
      p.tasks.push({ ...t, hours, guessed, bucket });
    }
  }
  for (const p of out.values()) {
    p.week_hours = Math.round(p.week_hours * 10) / 10;
    p.free_hours = Math.round(p.free_hours * 10) / 10;
    p.ratio = p.free_hours > 0 ? p.week_hours / p.free_hours : p.week_hours > 0 ? 9 : 0;
    p.tasks.sort((a, b) => (a.bucket === "overdue" ? 0 : 1) - (b.bucket === "overdue" ? 0 : 1) || b.hours - a.hours);
  }
  return [...out.values()];
}

/** A whole working week, for the bar's scale. */
export const WEEK_HOURS = (5 * WORK_DAY_SECONDS) / 3600;
