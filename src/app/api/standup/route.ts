import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, memberJson, readJsonObject, serverError, withErrors } from "@/lib/api";
import { rateLimitedLocal } from "@/lib/rate-limit";
import { istDayStartUtc, shiftYmd } from "@/lib/ist";
import { displayName } from "@/lib/name";
import { parseUuidList } from "@/lib/validate";
import { istClock, STANDUP_LIMITS, tellAdminsBlocked, type StandupRow } from "@/lib/standup";
import { getSettings } from "@/lib/settings";

export const dynamic = "force-dynamic";

type MyTask = { id: string; number: number; title: string; status: string; due_date: string | null };

/** The working day before `day` (Monday → Friday). */
function previousWorkday(day: string): string {
  let d = shiftYmd(day, -1);
  for (let dow = new Date(`${d}T00:00:00Z`).getUTCDay(); dow === 0 || dow === 6; dow = new Date(`${d}T00:00:00Z`).getUTCDay()) d = shiftYmd(d, -1);
  return d;
}

const cleanNote = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+\n/g, "\n").trim().slice(0, max) || null : null);

/**
 * The standup page: my answer for today, my open tasks to pick from, what I finished since the last
 * working day, and (admins) everyone's answers today.
 */
async function handleGET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const sb = getSupabase();
  const { day, weekday } = istClock();
  const since = istDayStartUtc(previousWorkday(day));
  const { data: mine, error: e1 } = await sb.from("task_assignees").select("task:tasks(id, number, title, status, due_date, status_since)").eq("user_id", u.uid).limit(500);
  if (e1) return serverError(e1);
  type Row = { task: (MyTask & { status_since: string }) | null };
  const all = ((mine ?? []) as unknown as Row[]).map((r) => r.task).filter((t): t is MyTask & { status_since: string } => !!t);
  const open = all.filter((t) => ["todo", "in_progress", "in_review", "partial", "on_hold"].includes(t.status)).sort((a, b) => Number(b.status === "in_progress") - Number(a.status === "in_progress") || (a.due_date ?? "9999").localeCompare(b.due_date ?? "9999"));
  const done = all.filter((t) => t.status === "done" && t.status_since >= since).sort((a, b) => b.status_since.localeCompare(a.status_since));
  const strip = ({ id, number, title, status, due_date }: MyTask) => ({ id, number, title, status, due_date });

  const { data: answer, error: e2 } = await sb.from("standups").select("today_task_ids, today_note, done_task_ids, done_note, blocker, updated_at").eq("user_id", u.uid).eq("day", day).maybeSingle();
  if (e2) return fail("The standup isn't set up yet — the database update (069) is missing", 503);

  let team: { id: string; name: string; color: string; answered: boolean; today: { number: number; title: string }[]; today_note: string | null; blocker: string | null; done: { number: number; title: string }[]; done_note: string | null }[] | null = null;
  if (u.role === "admin") {
    const [{ data: rows }, { data: people }] = await Promise.all([
      sb.from("standups").select("user_id, today_task_ids, today_note, done_task_ids, done_note, blocker").eq("day", day),
      sb.from("users").select("id, first_name, last_name, email, color").eq("is_active", true).eq("meetings_only", false).order("first_name"),
    ]);
    const byUser = new Map(((rows ?? []) as StandupRow[]).map((r) => [r.user_id, r]));
    const ids = [...new Set([...byUser.values()].flatMap((r) => [...r.today_task_ids, ...r.done_task_ids]))];
    const { data: tasks } = ids.length ? await sb.from("tasks").select("id, number, title").in("id", ids) : { data: [] };
    const tmap = new Map((tasks ?? []).map((t) => [t.id as string, { number: t.number as number, title: t.title as string }]));
    const pick = (xs: string[]) => xs.map((id) => tmap.get(id)).filter((t): t is { number: number; title: string } => !!t);
    team = (people ?? []).map((p) => {
      const r = byUser.get(p.id as string);
      return { id: p.id as string, name: displayName(p.first_name as string | null, p.last_name as string | null) || (p.email as string).split("@")[0], color: p.color as string, answered: !!r, today: pick(r?.today_task_ids ?? []), today_note: r?.today_note ?? null, blocker: r?.blocker ?? null, done: pick(r?.done_task_ids ?? []), done_note: r?.done_note ?? null };
    });
    team.sort((a, b) => Number(!!b.blocker) - Number(!!a.blocker) || Number(a.answered) - Number(b.answered) || a.name.localeCompare(b.name));
  }
  return memberJson(u, { day, weekday, on: (await getSettings()).standup_on, answer: answer ?? null, open: open.map(strip), done: done.map(strip), team });
}

/** Save my answer for today (again = replace). A new or changed blocker tells the admins. */
async function handlePOST(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const limited = rateLimitedLocal(u.uid, "standup", 20, 600);
  if (limited) return limited;
  const b = await readJsonObject(req);
  const today = parseUuidList(b.today_task_ids ?? [], STANDUP_LIMITS.tasks);
  const done = parseUuidList(b.done_task_ids ?? [], STANDUP_LIMITS.tasks);
  if (!Array.isArray(today) || !Array.isArray(done)) return fail("Pick up to 12 tasks");
  const row = {
    today_task_ids: today,
    today_note: cleanNote(b.today_note, STANDUP_LIMITS.note),
    done_task_ids: done,
    done_note: cleanNote(b.done_note, STANDUP_LIMITS.note),
    blocker: cleanNote(b.blocker, STANDUP_LIMITS.blocker),
  };
  if (!row.today_task_ids.length && !row.today_note && !row.done_task_ids.length && !row.done_note && !row.blocker) return fail("Pick a task or write a line first");
  const sb = getSupabase();
  // Only my own tasks can be named.
  const ids = [...new Set([...row.today_task_ids, ...row.done_task_ids])];
  if (ids.length) {
    const { data: mine, error } = await sb.from("task_assignees").select("task_id").eq("user_id", u.uid).in("task_id", ids);
    if (error) return serverError(error);
    const ok = new Set((mine ?? []).map((r) => r.task_id as string));
    row.today_task_ids = row.today_task_ids.filter((id) => ok.has(id));
    row.done_task_ids = row.done_task_ids.filter((id) => ok.has(id));
  }
  const { day } = istClock();
  const { data: before } = await sb.from("standups").select("blocker").eq("user_id", u.uid).eq("day", day).maybeSingle();
  const { error } = await sb.from("standups").upsert({ user_id: u.uid, day, ...row, updated_at: new Date().toISOString() }, { onConflict: "user_id,day" });
  if (error) return /standups/i.test(error.message ?? "") ? fail("The standup isn't set up yet — the database update (069) is missing", 503) : serverError(error);
  if (row.blocker && row.blocker !== (before?.blocker ?? null)) {
    const name = displayName(u.firstName ?? null, u.lastName ?? null) || u.email.split("@")[0];
    after(() => tellAdminsBlocked({ uid: u.uid, name }, row.blocker!));
  }
  return NextResponse.json({ ok: true, day });
}

export const GET = withErrors(handleGET);
export const POST = withErrors(handlePOST);
