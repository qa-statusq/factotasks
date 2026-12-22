import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { loadMeeting } from "@/lib/meetings";
import { canAccessMeeting } from "@/lib/series-access";
import { momEditorIds } from "@/lib/mom";
import { isNoApps } from "@/lib/meeting-agenda";
import { istDayKey, istToday } from "@/lib/ist";
import { displayName } from "@/lib/name";
import { meetingActionState } from "@/lib/transcript/actions";
import { actionItemDrafts, type ActionDraft, type DraftContext } from "@/lib/task-drafts";

export const dynamic = "force-dynamic";

export interface ActionDraftsPack {
  /** Every ready recording of the meeting has its action items done (and there is at least one). */
  final: boolean;
  /** Task-kind action items in all (before leaving out the ones already made into tasks). */
  total: number;
  /** Drafts still to offer: the tasks heard, minus those whose title already is a task of the meeting. */
  drafts: ActionDraft[];
}

/**
 * (041) The recording's action items as task drafts for the voice-tasks review list — no AI call:
 * the items already carry a title and details (older ones fall back to their text). Owners, apps
 * and due dates are checked exactly like voice drafts. Admins and the meeting's MOM editors.
 */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Meeting not found", 404);
  const m = await loadMeeting(id);
  if (!m || !(await canAccessMeeting(u, m))) return fail("Meeting not found", 404);
  if (u.role !== "admin" && !(await momEditorIds(m as { id: string; series_id: string | null })).includes(u.uid))
    return fail("Only an admin or a meeting manager can create tasks from action items", 403);

  const state = await meetingActionState(m.id as string);
  const tasksHeard = state.items.filter((a) => a.kind !== "decision" && typeof a.text === "string" && a.text.trim());
  // Already made into a task, or linked to one that existed.
  const left = tasksHeard.filter((a) => !a.task_number);
  if (!state.final || !tasksHeard.length) return NextResponse.json({ final: state.final, total: tasksHeard.length, drafts: [] } satisfies ActionDraftsPack);

  // The same names the voice drafts may use: the team, and the meeting's apps (every app when it isn't limited).
  const sb = getSupabase();
  // An open meeting of a series follows the series' apps (as the recording's listening did); a closed one keeps its own.
  let appIds = (m.app_ids as string[] | null) ?? [];
  if (m.series_id && m.status !== "finalized") {
    const { data: ser } = await sb.from("meeting_series").select("app_ids").eq("id", m.series_id as string).maybeSingle();
    if (ser && Array.isArray((ser as { app_ids?: unknown }).app_ids)) appIds = (ser as { app_ids: string[] }).app_ids;
  }
  const [users, apps, given] = await Promise.all([
    sb.from("users").select("first_name, last_name, email").eq("is_active", true),
    isNoApps(appIds)
      ? Promise.resolve({ data: [] as { name: string }[], error: null })
      : appIds.length
        ? sb.from("apps").select("name").in("id", appIds).neq("status", "archived")
        : sb.from("apps").select("name").neq("status", "archived"),
    sb.from("tasks").select("title").eq("origin_meeting_id", m.id).limit(1000),
  ]);
  if (users.error || apps.error || given.error) return fail("Couldn't read the meeting's people and tasks", 500);
  const ctx: DraftContext = {
    people: [...new Set((users.data ?? []).map((x) => displayName(x.first_name, x.last_name) || x.email.split("@")[0]).filter(Boolean))],
    apps: (apps.data ?? []).map((a) => a.name),
    today: istToday(),
    meetingTitle: m.title as string,
  };
  const meetingDay = m.held_at ? istDayKey(m.held_at as string) : ctx.today;
  const drafts = actionItemDrafts(left, ctx, meetingDay, ((given.data ?? []) as { title: string }[]).map((t) => t.title));
  return NextResponse.json({ final: true, total: tasksHeard.length, drafts } satisfies ActionDraftsPack);
}

export const GET = withErrors(handleGET);
