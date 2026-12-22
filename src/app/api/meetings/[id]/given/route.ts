import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, serverError, readJsonObject, memberJson, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { isUuid } from "@/lib/validate";
import { loadMeeting } from "@/lib/meetings";
import { canAccessMeeting } from "@/lib/series-access";
import { momEditorIds } from "@/lib/mom";
import { NONE_ID } from "@/lib/visibility";
import { USER_BRIEF_COLS, brief, embeddedUser } from "@/lib/users";
import type { TaskCard, UserBrief } from "@/lib/types";
import { givenTaskIds } from "@/lib/given-tasks";
import { meetingActionState } from "@/lib/transcript/actions";
import { itemRef } from "@/lib/task-drafts";

export const dynamic = "force-dynamic";

export interface GivenActionItem {
  text: string;
  /** Task title / details the AI wrote (recordings finished before these existed have none). */
  title?: string | null;
  description?: string | null;
  owner: string | null;
  due: string | null;
  /** Names the item, so the task made from it (or linked to it) is noted on it. */
  ref?: string;
  app?: string | null;
  /** The task it already is. */
  task_number?: number | null;
}
export interface GivenPack {
  /** The admin's "every task is in" mark; null until then. */
  checked: { at: string; by: UserBrief | null } | null;
  /** Tasks given in this meeting — every one for admins, a member's own for a member. */
  tasks: TaskCard[];
  /** Admins: the meeting's people and how many of the given tasks are theirs (0 = maybe missing). */
  people: (UserBrief & { count: number })[];
  /** Admins: action items heard in the meeting's transcripts (empty until one is made). */
  action_items: GivenActionItem[];
  /** The decisions heard in those transcripts (for reading and the MOM; never matched to tasks). */
  decisions: GivenActionItem[];
  /** This person runs the check (an admin, or one of the meeting's MOM editors): sees every task, marks the list done or opens it again. */
  can_check: boolean;
}

async function guard(params: Promise<{ id: string }>) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return { res: u };
  const { id } = await params;
  if (!isUuid(id)) return { res: fail("Meeting not found", 404) };
  const m = await loadMeeting(id);
  if (!m) return { res: fail("Meeting not found", 404) };
  if (!(await canAccessMeeting(u, m))) return { res: NextResponse.json({ error: "Meetings are managed by admins" }, { status: 403 }) };
  // Admins, and the members picked to edit this meeting's MOM: they run the task check too.
  const manager = u.role === "admin" || (await momEditorIds(m as { id: string; series_id: string | null })).includes(u.uid);
  return { u, m, manager };
}

/** (041) The tasks given in a meeting, for the "did everyone add their tasks?" check. */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const g = await guard(params);
  if ("res" in g) return g.res;
  const { u, m, manager } = g;
  const sb = getSupabase();
  const admin = manager;
  const given = await givenTaskIds(m.id as string);
  if (given.error) return serverError(given.error);
  const [tasks, meta, people, heard] = await Promise.all([
    sb.from("tasks").select("task_card, created_by").in("id", given.ids.length ? given.ids : [NONE_ID]).order("created_at", { ascending: true }).limit(500),
    sb.from("meetings").select(`tasks_checked_at, checker:users!meetings_tasks_checked_by_fkey(${USER_BRIEF_COLS})`).eq("id", m.id).maybeSingle(),
    admin
      ? m.series_id
        ? sb.from("meeting_series_members").select(`user:users(${USER_BRIEF_COLS})`).eq("series_id", m.series_id)
        : sb.from("meeting_members").select(`user:users(${USER_BRIEF_COLS})`).eq("meeting_id", m.id)
      : Promise.resolve({ data: [] as { user: unknown }[], error: null }),
    admin ? meetingActionState(m.id as string).then((s) => s.items) : [],
  ]);
  if (tasks.error) return serverError(tasks.error);
  const cards = ((tasks.data ?? []) as { task_card: TaskCard; created_by: string | null }[]).map((r) => ({ card: r.task_card, by: r.created_by }));
  // A member sees the tasks they added or were given; the full list (and who's missing) is the admins' check.
  const mine = admin ? cards : cards.filter((c) => c.by === u.uid || c.card.assignees.some((a) => a.id === u.uid));

  const owners = (c: { card: TaskCard; by: string | null }) => (c.card.assignees.length ? c.card.assignees.map((a) => a.id) : c.by ? [c.by] : []);
  const roster = new Map<string, UserBrief>();
  for (const r of (people.data ?? []) as { user: unknown }[]) {
    const p = embeddedUser(r.user);
    if (p && p.is_active) roster.set(p.id, p);
  }
  // Anyone who got a task here is on the list too (an admin, or someone outside the series).
  if (admin) for (const c of cards) for (const a of c.card.assignees) if (!roster.has(a.id)) roster.set(a.id, a);
  const counts = new Map<string, number>();
  for (const c of cards) for (const o of owners(c)) counts.set(o, (counts.get(o) ?? 0) + 1);
  const peopleOut = [...roster.values()].map((p) => ({ ...p, count: counts.get(p.id) ?? 0 })).sort((a, b) => a.count - b.count || a.name.localeCompare(b.name));

  const items: GivenActionItem[] = [];
  const decisions: GivenActionItem[] = [];
  for (const x of heard) {
    const text = typeof x.text === "string" ? x.text.trim() : "";
    if (!text) continue;
    // Decisions are for reading; only things to DO are matched against the added tasks.
    if (x.kind === "decision") decisions.push({ text, title: null, description: null, owner: x.owner, due: x.due });
    else items.push({ text, title: x.title?.trim() || null, description: x.description?.trim() || null, owner: x.owner, due: x.due, ref: itemRef({ ...x, text }), app: x.app ?? null, task_number: x.task_number ?? null });
  }
  const checkedAt = meta.error ? null : ((meta.data as { tasks_checked_at?: string | null } | null)?.tasks_checked_at ?? null);
  const out: GivenPack = {
    checked: checkedAt ? { at: checkedAt, by: embeddedUser((meta.data as { checker?: unknown }).checker) } : null,
    tasks: mine.map((c) => c.card),
    people: admin ? peopleOut : [],
    action_items: items,
    decisions,
    can_check: manager,
  };
  return memberJson(u, out);
}

/** Admins and MOM editors: mark the list checked (every task is in) or open it again. Body: { checked: boolean }. */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const g = await guard(params);
  if ("res" in g) return g.res;
  const { u, m, manager } = g;
  if (!manager) return NextResponse.json({ error: "Only an admin or a MOM editor can mark the tasks checked" }, { status: 403 });
  const b = await readJsonObject(req);
  if (typeof b.checked !== "boolean") return fail("Say whether the tasks are checked");
  if (!b.checked) {
    // The finalized MOM was made from this list: take the MOM back to a draft first.
    const { data: cur } = await getSupabase().from("meetings").select("mom").eq("id", m.id).maybeSingle();
    if ((cur?.mom as { status?: string } | null)?.status === "final") return fail("Unfinalize the MOM first", 409);
  }
  const { error } = await getSupabase()
    .from("meetings")
    .update(b.checked ? { tasks_checked_at: new Date().toISOString(), tasks_checked_by: u.uid } : { tasks_checked_at: null, tasks_checked_by: null })
    .eq("id", m.id);
  if (error) return serverError(error);
  after(() => logActivity({ action: b.checked ? "meeting.tasks_checked" : "meeting.tasks_unchecked", entityType: "meeting", entityId: m.id, summary: `${b.checked ? "Checked" : "Re-opened"} the tasks given in “${m.title}”` }));
  return NextResponse.json({ ok: true, checked: b.checked ? { at: new Date().toISOString(), by: brief({ id: u.uid, email: u.email, first_name: u.firstName, last_name: u.lastName }) } : null });
}

export const GET = withErrors(handleGET);
export const POST = withErrors(handlePOST);
