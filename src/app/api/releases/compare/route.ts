import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser, meetingsOnlyBlocked } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, memberJson, serverError, withErrors } from "@/lib/api";
import { isUuid, oneOf } from "@/lib/validate";
import { visibleAppIds } from "@/lib/visibility";
import { releaseDay } from "@/lib/release-day";
import { displayName } from "@/lib/name";

export const dynamic = "force-dynamic";

export interface CompareTask {
  id: string;
  number: number;
  title: string;
  type: string;
  status: string;
  people: string[];
}
export interface CompareVersion {
  id: string;
  version_name: string;
  build_number: string | null;
  status: string;
  /** The day it went live (or is planned / was created): YYYY-MM-DD, IST. */
  day: string;
  released: boolean;
  store_notes: string | null;
  tasks: CompareTask[];
}

type Row = {
  id: string;
  version_name: string;
  build_number: string | null;
  status: string;
  planned_date: string | null;
  released_at: string | null;
  created_at: string;
  store_notes?: string | null;
  task_targets: { task: { id: string; number: number; title: string; type: string; status: string; task_assignees: { user: { first_name: string | null; last_name: string | null } | null }[] } | null }[];
};

const TASKS = "task_targets(task:tasks(id, number, title, type, status, task_assignees(user:users!task_assignees_user_id_fkey(first_name, last_name))))";

/**
 * Version compare: every version of one app on one platform (oldest first), each with the tasks it
 * carries and its store notes. The page picks two and shows everything that shipped in between.
 *   ?app=<uuid>&platform=android|ios
 */
async function handleGET(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const blocked = meetingsOnlyBlocked(u);
  if (blocked) return blocked;
  const sp = new URL(req.url).searchParams;
  const app = sp.get("app");
  const platform = oneOf(sp.get("platform"), ["android", "ios"] as const);
  if (!isUuid(app) || !platform) return fail("Pick an app and a platform");
  const appId = app!.toLowerCase();
  const allowed = await visibleAppIds(u);
  if (allowed !== null && !allowed.includes(appId)) return fail("App not found", 404);

  const sb = getSupabase();
  const base = "id, version_name, build_number, status, planned_date, released_at, created_at";
  let res = (await sb.from("releases").select(`${base}, store_notes, ${TASKS}`).eq("app_id", appId).eq("platform", platform).neq("status", "cancelled").limit(400)) as unknown as { data: Row[] | null; error: unknown };
  // Before 058 there are no store notes.
  if (res.error) res = (await sb.from("releases").select(`${base}, ${TASKS}`).eq("app_id", appId).eq("platform", platform).neq("status", "cancelled").limit(400)) as unknown as { data: Row[] | null; error: unknown };
  if (res.error) return serverError(res.error);

  const versions: CompareVersion[] = (res.data ?? []).map((r) => ({
    id: r.id,
    version_name: r.version_name,
    build_number: r.build_number,
    status: r.status,
    day: releaseDay(r),
    released: r.status === "released",
    store_notes: r.store_notes?.trim() || null,
    tasks: (r.task_targets ?? [])
      .map((x) => x.task)
      .filter((t): t is NonNullable<typeof t> => !!t && t.status !== "cancelled")
      .map((t) => ({
        id: t.id,
        number: t.number,
        title: t.title,
        type: t.type,
        status: t.status,
        people: (t.task_assignees ?? []).map((a) => (a.user ? displayName(a.user.first_name, a.user.last_name) : null)).filter((n): n is string => !!n),
      }))
      .sort((a, b) => a.number - b.number),
  }));
  // Oldest first, by the day it went live (planned ones last, by their planned day).
  versions.sort((a, b) => Number(b.released) - Number(a.released) || a.day.localeCompare(b.day) || a.version_name.localeCompare(b.version_name, undefined, { numeric: true }));
  return memberJson(u, { versions });
}

export const GET = withErrors(handleGET);
