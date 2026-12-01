import { NextRequest, after } from "next/server";
import { requireAdmin } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { ok, fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { isUuid, oneOf, parseUuidList } from "@/lib/validate";
import { APP_ROLES } from "@/lib/domain";

export const dynamic = "force-dynamic";

/**
 * Replace the app's member set (admin only): body { members: [{ user_id, app_role }] }.
 * A full replace (delete + insert) keeps the API one call and the UI one save;
 * the set is tiny and the operation is idempotent.
 */
async function handlePUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireAdmin();
  if (denied) return denied;
  const { id } = await params;
  if (!isUuid(id)) return fail("App not found", 404);
  const b = await readJsonObject(req);
  const members = Array.isArray(b.members) ? (b.members as Record<string, unknown>[]) : null;
  if (!members) return fail("members must be a list");
  const ids = parseUuidList(members.map((m) => m.user_id), 60);
  if (!ids) return fail("Invalid member list");
  const rows = members
    .map((m) => ({ app_id: id, user_id: String(m.user_id).toLowerCase(), app_role: oneOf(m.app_role, APP_ROLES) ?? "developer" }))
    .filter((r, i, arr) => arr.findIndex((x) => x.user_id === r.user_id) === i);

  const sb = getSupabase();
  // A diff, never delete-all-then-insert: a failed insert can't leave the app
  // with nobody on it (which would hide it from every member). Both reads at once.
  const [{ data: app }, { data: before }] = await Promise.all([sb.from("apps").select("name").eq("id", id).maybeSingle(), sb.from("app_members").select("user_id").eq("app_id", id)]);
  if (!app) return fail("App not found", 404);
  const keepIds = new Set(rows.map((r) => r.user_id));
  const gone = (before || []).map((m) => m.user_id as string).filter((uid) => !keepIds.has(uid));
  if (rows.length) {
    const { error } = await sb.from("app_members").upsert(rows, { onConflict: "app_id,user_id" });
    if (error) return serverError(error);
  }
  if (gone.length) {
    const { error: delErr } = await sb.from("app_members").delete().eq("app_id", id).in("user_id", gone);
    if (delErr) return serverError(delErr);
  }
  // People taken off the app lose their assignments on its tasks, unless
  // the task also targets another app they still belong to. Otherwise they
  // would stay assigned to work they can no longer see.
  const keep = new Set(rows.map((r) => r.user_id));
  const removed = (before || []).map((m) => m.user_id as string).filter((uid) => !keep.has(uid));
  if (removed.length) {
    // Three reads for everyone removed at once (not three per person): their assignments
    // (a short list each), the apps those tasks are on, and the apps each person still belongs to.
    const { data: theirs } = await sb.from("task_assignees").select("user_id, task_id").in("user_id", removed);
    const assignedBy = new Map<string, string[]>();
    for (const r of theirs || []) assignedBy.set(r.user_id as string, [...(assignedBy.get(r.user_id as string) || []), r.task_id as string]);
    const allTasks = [...new Set((theirs || []).map((r) => r.task_id as string))];
    if (allTasks.length) {
      // tasks.app_ids = every app a task is on (its targets AND a general task's apps, 036) — the
      // same list visibility uses, so general tasks about this app are covered too.
      const [{ data: onApps }, { data: stillIn }] = await Promise.all([
        sb.from("tasks").select("id, app_ids").in("id", allTasks),
        sb.from("app_members").select("user_id, app_id").in("user_id", removed),
      ]);
      const appsOf = new Map(((onApps || []) as { id: string; app_ids: string[] | null }[]).map((t) => [t.id, t.app_ids ?? []]));
      const membership = new Map<string, Set<string>>();
      for (const m of stillIn || []) {
        const set = membership.get(m.user_id as string) ?? new Set<string>();
        set.add(m.app_id as string);
        membership.set(m.user_id as string, set);
      }
      await Promise.all(
        removed.map((uid) => {
          const mine = membership.get(uid) ?? new Set<string>();
          const drop = [...new Set(assignedBy.get(uid) || [])].filter((t) => {
            const apps = appsOf.get(t);
            return !!apps && apps.includes(id) && !apps.some((a) => mine.has(a));
          });
          return drop.length ? sb.from("task_assignees").delete().eq("user_id", uid).in("task_id", drop) : null;
        })
      );
    }
  }
  after(() => logActivity({ action: "app.members", entityType: "app", entityId: id, summary: `Updated members of “${app.name}” (${rows.length} people)` }));
  return ok();
}

export const PUT = withErrors(handlePUT);
