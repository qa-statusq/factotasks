import { NextResponse } from "next/server";
import { requireAccessUser, meetingsOnlyBlocked } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { serverError, withErrors } from "@/lib/api";
import { visibleAppIds } from "@/lib/visibility";

export const dynamic = "force-dynamic";

/** Team directory with live workload per person (one RPC). Members see the
 * same roster; only admins see account-management facts (must-change flag). */
async function handleGET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const blocked = meetingsOnlyBlocked(u);
  if (blocked) return blocked;
  const [{ data, error }, allowed] = await Promise.all([getSupabase().rpc("team_overview"), visibleAppIds(u)]);
  if (error) return serverError(error);
  const rows = (data as Record<string, unknown>[]) || [];
  if (u.role === "admin") {
    // (037) Who has meetings-only access (team_overview predates the column).
    const { data: mo } = await getSupabase().from("users").select("id").eq("meetings_only", true).eq("role", "member");
    const only = new Set((mo ?? []).map((r) => r.id as string));
    return NextResponse.json({ members: rows.map((r) => ({ ...r, meetings_only: only.has(r.id as string) })) });
  }
  // Members get the roster: names, departments and the apps they share with
  // the caller. Workload, sign-in facts and account state stay with admins.
  const mine = new Set(allowed ?? []);
  const members = rows.map(({ must_change_password: _mc, last_login_at: _ll, open: _o, in_progress: _ip, overdue: _od, done_week: _dw, email: _e, apps, ...rest }) => ({
    ...rest,
    apps: ((apps as { id: string }[]) || []).filter((a) => mine.has(a.id)),
  }));
  return NextResponse.json({ members });
}

export const GET = withErrors(handleGET);
