import { NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase, selectPaged } from "@/lib/supabase";
import { fail, serverError, withErrors } from "@/lib/api";
import { istToday, istDayStartUtc, shiftYmd } from "@/lib/ist";
import { workSeconds } from "@/lib/work-time";
import { displayName } from "@/lib/name";
import { computeLoad, typicalHours, workWeek, type LoadTask } from "@/lib/workload";

export const dynamic = "force-dynamic";

type TaskRow = { id: string; number: number; title: string; status: string; priority: string; due_date: string | null; estimate_hours: number | string | null; task_assignees: { user_id: string }[] };
type DoneRow = { started_at: string | null; status_since: string; task_assignees: { user_id: string }[] };

/**
 * Who is free and who is overloaded this week (admins): each active person's open work due this week,
 * in office hours, set against the working hours left in the week. Their usual task size (median of
 * what they finished in the last 4 months) stands in for a task without an estimate.
 */
async function handleGET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (u.role !== "admin") return fail("Only admins can see the team's workload", 403);
  const sb = getSupabase();
  const today = istToday();
  const [people, open, done] = await Promise.all([
    sb.from("users").select("id, first_name, last_name, email, color, title, meetings_only").eq("is_active", true).order("first_name"),
    selectPaged<TaskRow>((a, b) => sb.from("tasks").select("id, number, title, status, priority, due_date, estimate_hours, task_assignees(user_id)").in("status", ["todo", "in_progress", "in_review", "partial", "on_hold"]).order("id").range(a, b) as never),
    selectPaged<DoneRow>((a, b) => sb.from("tasks").select("started_at, status_since, task_assignees(user_id)").eq("status", "done").not("started_at", "is", null).gte("status_since", istDayStartUtc(shiftYmd(today, -120))).order("id").range(a, b) as never),
  ]);
  if (people.error) return serverError(people.error);
  if (open.error) return serverError(open.error);
  if (done.error) return serverError(done.error);

  const team = (people.data ?? []).filter((p) => !p.meetings_only);
  const spans = new Map<string, number[]>();
  for (const t of done.data) {
    const s = workSeconds(t.started_at, t.status_since);
    for (const a of t.task_assignees ?? []) spans.set(a.user_id, [...(spans.get(a.user_id) ?? []), s]);
  }
  const typical = new Map(team.map((p) => [p.id as string, typicalHours(spans.get(p.id as string) ?? [])]));
  const tasks: LoadTask[] = open.data.map((t) => ({
    id: t.id,
    number: t.number,
    title: t.title,
    status: t.status,
    priority: t.priority,
    due_date: t.due_date,
    estimate_hours: t.estimate_hours == null ? null : Number(t.estimate_hours),
    assignee_ids: (t.task_assignees ?? []).map((a) => a.user_id),
  }));
  const loads = computeLoad(team.map((p) => p.id as string), tasks, typical, today, Date.now());
  const byId = new Map(team.map((p) => [p.id as string, p]));
  return NextResponse.json({
    week: workWeek(today),
    people: loads.map((l) => {
      const p = byId.get(l.id)!;
      return { ...l, name: displayName(p.first_name as string | null, p.last_name as string | null) || (p.email as string).split("@")[0], color: p.color, title: p.title ?? null, typical: typical.get(l.id) ?? null };
    }),
  });
}

export const GET = withErrors(handleGET);
