import { NextRequest, NextResponse } from "next/server";
import { getSupabase } from "@/lib/supabase";
import { safeEqual } from "@/lib/password";
import { purgeOldActivity, logActivity } from "@/lib/activity";
import { notifyUsers, purgeOldNotifications } from "@/lib/notify";
import { istDayStartUtc, istToday } from "@/lib/ist";
import { taskRef } from "@/lib/domain";
import { closeOverdueMeetings } from "@/lib/series-access";
import { createScheduledMeetings } from "@/lib/meeting-schedule";
import { logError } from "@/lib/error-log";
import { withErrors } from "@/lib/api";
import { trimChat } from "@/lib/chat/trim";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Daily housekeeping, called by cron-job.org at 09:00 IST with `Authorization: Bearer
 * <CRON_SECRET>` (see DEPLOY.md). Idempotent for a given day:
 *  - "due tomorrow" / "overdue" reminders to assignees (one per task per day)
 *  - trims the activity log, notifications, old sign-ins and the error log (30 d)
 * Every step stands alone: one failing never stops the rest. Reminders stop at a time
 * budget so the run always answers before the platform cuts it off.
 * Rejects any request without the secret — safe to expose publicly.
 */
async function handleGET(req: NextRequest) {
  const auth = req.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!process.env.CRON_SECRET || !safeEqual(token, process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const sb = getSupabase();
  // One run at a time: a scheduler retry or a second instance must not send every reminder twice.
  const { data: lease } = await sb.rpc("cron_lease", { p_name: "daily", p_ttl_sec: 3600 });
  if (lease === false) return NextResponse.json({ ok: true, skipped: "another run is in progress" });
  const started = Date.now();
  const today = istToday();
  await closeOverdueMeetings(true).catch((e) => {
    console.error("[cron] close overdue meetings:", e);
    void logError("server", { route: "cron daily", message: `close overdue meetings: ${e instanceof Error ? e.message : String(e)}`, stack: e instanceof Error ? e.stack : undefined });
    return 0;
  });
  // Repeating meetings due tomorrow are created now (the store check, every 30 minutes, does it too).
  const scheduled = await createScheduledMeetings().catch((e) => {
    console.error("[cron] scheduled meetings:", e);
    return { created: [], skipped: [] };
  });
  const tomorrow = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10);

  // Open tasks due tomorrow or already overdue, with their assignees.
  const { data: tasks, error } = await sb
    .from("tasks")
    .select("id, number, title, due_date, app_id, task_assignees(user_id), app:apps(status)")
    .in("status", ["todo", "in_progress", "in_review", "on_hold", "partial"])
    .not("due_date", "is", null)
    .lte("due_date", tomorrow)
    .limit(500);
  if (error) {
    console.error("[cron] read tasks:", error);
    await logError("server", { route: "cron daily", message: `read tasks: ${error.message}` });
    await trim();
    return NextResponse.json({ error: "Could not read tasks" }, { status: 500 });
  }

  // Skip tasks already reminded today (kind task.due, created today IST).
  const dayStart = istDayStartUtc(today);
  const { data: already } = await sb.from("notifications").select("task_id").eq("kind", "task.due").gte("created_at", dayStart).limit(5000);
  const done = new Set((already || []).map((r) => r.task_id as string));

  // Overdue nags taper: days 1, 2, 3, 7, 14, then every 7 days — not every morning forever.
  const daysLate = (due: string) => Math.round((Date.parse(today) - Date.parse(due)) / 86_400_000);
  const nagToday = (late: number) => late <= 3 || late === 7 || late === 14 || (late > 14 && late % 7 === 0);
  const jobs: (() => Promise<void>)[] = [];
  for (const t of tasks || []) {
    if (done.has(t.id as string)) continue;
    const app = (Array.isArray(t.app) ? t.app[0] : t.app) as { status?: string } | null;
    if (app?.status === "archived") continue;
    const assignees = ((t.task_assignees as { user_id: string }[] | null) || []).map((a) => a.user_id);
    if (!assignees.length) continue;
    const due = t.due_date as string;
    if (due < today && !nagToday(daysLate(due))) continue;
    const msg = due < today ? `${taskRef(t.number as number)} “${t.title}” is overdue (was due ${due})` : due === today ? `${taskRef(t.number as number)} “${t.title}” is due today` : `${taskRef(t.number as number)} “${t.title}” is due tomorrow`;
    jobs.push(() => notifyUsers({ userIds: assignees, kind: "task.due", taskId: t.id as string, message: msg }));
  }
  let reminders = jobs.length;
  const worker = async () => {
    for (let j = jobs.shift(); j; j = jobs.shift()) {
      // Out of time: the rest are left for tomorrow's run (their nag day is computed again then).
      if (Date.now() - started > REMINDER_BUDGET_MS) {
        reminders -= 1 + jobs.length;
        jobs.length = 0;
        break;
      }
      try {
        await j();
      } catch {
        reminders--;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(5, jobs.length) }, worker));

  await trim();
  // Chat health for the last day: send / live-delivery failures and reconnect storms logged by server and browsers.
  const { count: chatErrors } = await getSupabase().from("app_errors").select("id", { count: "exact", head: true }).gte("at", new Date(Date.now() - 86_400_000).toISOString()).ilike("route", "%chat%");
  await logActivity({ action: "cron.daily", actor: { email: "system" }, summary: `Daily job: ${reminders} due-date reminder(s), old activity/notifications trimmed; chat problems in the last 24 h: ${chatErrors ?? "?"}`, metadata: { chat_errors_24h: chatErrors ?? null } });
  return NextResponse.json({ ok: true, reminders, meetings_created: scheduled.created.length, chat_errors_24h: chatErrors ?? null });
}

/** Reminders stop after this much of the run, leaving room for the trims (maxDuration 60). */
const REMINDER_BUDGET_MS = 40_000;

/** Housekeeping deletes, each on its own: one failing (or a table not created yet) never stops the others. */
async function trim() {
  const sb = getSupabase();
  const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
  const results = await Promise.allSettled([
    purgeOldActivity(90),
    purgeOldNotifications(60),
    // Sign-ins renew while used (rolling 7 days): a record goes a few weeks after its LAST use.
    sb.from("user_sessions").delete().lt("last_seen", daysAgo(30)),
    // The error log keeps 30 days (043).
    sb.from("app_errors").delete().lt("at", daysAgo(30)),
    // Chat keeps 3 months (049): old messages and their files, and files never sent.
    trimChat(),
  ]);
  for (const r of results) {
    const err = r.status === "rejected" ? r.reason : (r.value as { error?: { message?: string } | null } | undefined)?.error;
    if (err) console.error("[cron] trim:", err);
  }
}

export const GET = withErrors(handleGET);
