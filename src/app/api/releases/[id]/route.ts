import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser, meetingsOnlyBlocked } from "@/lib/guard";
import { rateLimited } from "@/lib/rate-limit";
import { getSupabase } from "@/lib/supabase";
import { ok, fail, serverError, readJsonObject, memberJson, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { cleanText, isUniqueViolation, isUuid } from "@/lib/validate";
import { releasePatch, canManageApp, parseTaskIds, setReleaseTasks, settleShippedTasks, applyReleased, AlreadyReleased, openReleaseTasks, resyncShipStatus, RELEASE_SELECT, shapeRelease } from "@/lib/releases";
import { getSettings, needsApproval } from "@/lib/settings";
import { fileEditRequest, requestsMissing } from "@/lib/release-requests";
import { canSeeApp } from "@/lib/visibility";
import { adminIds, notifyUsers } from "@/lib/notify";
import { displayName } from "@/lib/name";
import { LIMITS, PLATFORM_META, taskRef } from "@/lib/domain";

export const dynamic = "force-dynamic";

async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const blocked = meetingsOnlyBlocked(u);
  if (blocked) return blocked;
  const { id } = await params;
  if (!isUuid(id)) return fail("Release not found", 404);
  const { data, error } = await getSupabase().from("releases").select(RELEASE_SELECT).eq("id", id).maybeSingle();
  if (error) return serverError(error);
  if (!data) return fail("Release not found", 404);
  if (!(await canSeeApp(u, data.app_id as string))) return fail("Release not found", 404);
  return memberJson(u, { release: shapeRelease(data as unknown as Record<string, unknown>) });
}

/**
 * Edit (admin or app member). Body: release fields + task_ids? + note?.
 * Moving to "released" closes every linked open task (admins, or members
 * when no approval is needed); otherwise it parks a request for an admin.
 * Response: { release, mode: "applied" | "requested" | "saved", closed }.
 */
async function handlePATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const blocked = meetingsOnlyBlocked(u) ?? (await rateLimited(u.uid, "release", 40, 60));
  if (blocked) return blocked;
  const { id } = await params;
  if (!isUuid(id)) return fail("Release not found", 404);
  const sb = getSupabase();
  const { data: cur } = await sb.from("releases").select("app_id, platform, version_name, build_number, status, planned_date, released_at, description, notes, requested_status, app:apps(name, has_android, has_ios)").eq("id", id).maybeSingle();
  if (!cur) return fail("Release not found", 404);
  if (!(await canManageApp(u, cur.app_id as string))) return fail("Only members of this app can edit its releases", 403);

  const b = await readJsonObject(req);
  delete b.app_id; // a release never moves between apps
  const v = releasePatch(b, true);
  if ("error" in v) return fail(v.error);
  const p = v.patch;
  const parsed = parseTaskIds(b);
  if (parsed && "error" in parsed) return fail(parsed.error);
  let ids = parsed;
  const note = cleanText(b.note, LIMITS.note) || null;
  if (Object.keys(p).length === 0 && !ids) return fail("Nothing to update");
  const app = (Array.isArray(cur.app) ? cur.app[0] : cur.app) as { name: string; has_android: boolean; has_ios: boolean } | null;
  if (p.platform === "android" && app && !app.has_android) return fail("This app doesn't ship on Android");
  if (p.platform === "ios" && app && !app.has_ios) return fail("This app doesn't ship on iOS");

  if (u.role !== "admin") {
    if (cur.status === "released" && p.status && p.status !== "released") return fail("Only an admin can move a released version back", 403);
    if ("released_at" in p) return fail("Only an admin can change the release date of a shipped version", 403);
    // Another platform unlinks every task of the version (and reopens shipped ones): never a member's own step.
    if (p.platform && p.platform !== cur.platform) {
      const { count, error: cErr } = await sb.from("task_targets").select("task_id", { count: "exact", head: true }).eq("release_id", id);
      if (cErr) return serverError(cErr);
      if (cur.status === "released" || count) return fail("Only an admin can move a version with tasks to another platform", 403);
    }
  }
  // A status equal to the current one is not a change (a stale form resending it must not "un-release").
  if (p.status && p.status === cur.status) delete p.status;
  const wantsReleased = p.status === "released" && cur.status !== "released";
  // Any other status move settles a pending "released" request: nobody should
  // be able to approve a version that was cancelled meanwhile.
  if (p.status && !wantsReleased && cur.requested_status) Object.assign(p, { requested_status: null, requested_by: null, requested_at: null, request_note: null });
  const settings = await getSettings(true);
  // A MEMBER's change to the task list waits for an admin (067); everything else (version name, version
  // code, dates, notes) saves now. Without 067 it applies at once, as before.
  let tasksRequested = false;
  if (ids && u.role !== "admin" && settings.approval_policy.mode !== "none") {
    const { data: linked, error: lErr } = await sb.from("task_targets").select("task_id").eq("release_id", id);
    if (lErr) return serverError(lErr);
    const have = new Set((linked ?? []).map((r) => r.task_id as string));
    const want = new Set(ids);
    const change = { added: ids.filter((t) => !have.has(t)).length, removed: [...have].filter((t) => !want.has(t)).length };
    if (!change.added && !change.removed) ids = null;
    else {
      try {
        await fileEditRequest(u, { id, app_id: cur.app_id as string, platform: cur.platform as "android" | "ios", version_name: (p.version_name as string | undefined) ?? (cur.version_name as string) }, ids, { name: app?.name ?? "App" }, note, change);
        tasksRequested = true;
        ids = null;
      } catch (e) {
        if (!requestsMissing(e)) return serverError(e);
      }
    }
  }
  const mustAsk = wantsReleased && u.role !== "admin" && needsApproval(settings.approval_policy, "done");
  // A member adding tasks to a version that is ALREADY out: where the resulting status needs approval
  // they go to an admin (see below). A task already waiting on a request can't carry a second one —
  // it is left out of this save and named in the answer.
  const memberShip = !!ids && cur.status === "released" && u.role !== "admin" && settings.approval_policy.mode !== "none";
  let skipped: { id: string; number: number }[] = [];
  if (memberShip && ids) {
    const { data: linked, error: lErr } = await sb.from("task_targets").select("task_id").eq("release_id", id);
    if (lErr) return serverError(lErr);
    const have = new Set((linked ?? []).map((r) => r.task_id as string));
    const fresh = ids.filter((t) => !have.has(t));
    if (fresh.length) {
      const { data: busy, error: bErr } = await sb.from("tasks").select("id, number").in("id", fresh).not("requested_status", "is", null);
      if (bErr) return serverError(bErr);
      skipped = (busy ?? []).map((r) => ({ id: r.id as string, number: r.number as number }));
      const out = new Set(skipped.map((s) => s.id));
      if (out.size) ids.splice(0, ids.length, ...ids.filter((t) => !out.has(t)));
    }
  }
  if (mustAsk) {
    // Keep the current status; record the request instead.
    delete p.status;
    delete p.released_at;
    Object.assign(p, { requested_status: "released", requested_by: u.uid, requested_at: new Date().toISOString(), request_note: note });
  } else if (wantsReleased) {
    delete p.status; // applyReleased sets status + released_at together
    delete p.released_at;
  } else if (p.status && p.status !== "released" && p.status !== "rolled_back" && !("released_at" in p)) p.released_at = null;
  // Pulling a version back from Released un-ships its targets: they become
  // pending again (and show in the picker), tasks keep whatever status they have.
  const unreleasing = cur.status === "released" && !!p.status && p.status !== "released";

  // What actually changed, field by field — the history view reads this.
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const k of ["version_name", "build_number", "platform", "status", "planned_date", "released_at", "description", "notes"] as const) {
    if (k in p && (p as Record<string, unknown>)[k] !== (cur as Record<string, unknown>)[k]) changes[k] = { from: (cur as Record<string, unknown>)[k] ?? null, to: (p as Record<string, unknown>)[k] ?? null };
  }
  if (ids) changes.tasks = { from: null, to: ids.length };
  if (wantsReleased && !mustAsk) changes.status = { from: cur.status, to: "released" };
  if (Object.keys(p).length) {
    // A status move is decided against the status the form saw: if an approval or another admin moved
    // the version meanwhile, this write must not land on top of it.
    let w = sb.from("releases").update(p).eq("id", id);
    if (p.status) w = w.eq("status", cur.status as string);
    const { data: hit, error } = await w.select("id");
    if (error) {
      if (isUniqueViolation(error)) return NextResponse.json({ error: "That version already exists for this platform" }, { status: 409 });
      return serverError(error);
    }
    if (p.status && !hit?.length) return fail("This version changed a moment ago — refresh and try again", 409);
  }
  // Links and un-shipping only AFTER the guarded write succeeded: a refused edit (409) must not
  // leave a released version whose tasks look unreleased, or half-relinked tasks.
  const curLabel = `${app?.name ?? "App"} ${PLATFORM_META[cur.platform as "android" | "ios"].label} v${cur.version_name as string}`;
  // Tasks whose shipped state this save takes back: their status is re-derived (resyncShipStatus).
  const unshipped: string[] = [];
  if (unreleasing) {
    const { data: un, error: unErr } = await sb.from("task_targets").update({ released_at: null }).eq("release_id", id).not("released_at", "is", null).select("task_id");
    if (unErr) return serverError(unErr);
    unshipped.push(...(un ?? []).map((x) => x.task_id as string));
  }
  // A version moved to the other platform no longer ships the old platform's targets: unlink them,
  // or releasing it later would stamp (and close) work it never contained.
  if (p.platform && p.platform !== cur.platform && !ids) {
    const { data: un, error: uErr } = await sb.from("task_targets").update({ release_id: null, released_at: null }).eq("release_id", id).neq("platform", p.platform).select("task_id, released_at");
    if (uErr) return serverError(uErr);
    unshipped.push(...(un ?? []).map((x) => x.task_id as string));
  }
  if (unshipped.length) await resyncShipStatus(unshipped, u, unreleasing ? `${curLabel} moved back from Released` : `${curLabel} moved to another platform`);
  // Only an admin takes an already-shipped task back out of a version.
  const { added, kept } = ids ? await setReleaseTasks(id, cur.app_id as string, (p.platform ?? (cur.platform as "android" | "ios")), ids, { unship: u.role === "admin", actor: u, label: curLabel }) : { added: [], kept: [] as number[] };
  // A shipped version's release date was corrected: everything shipped in it follows the new date.
  if (cur.status === "released" && !unreleasing && p.released_at && p.released_at !== cur.released_at) {
    await sb.from("task_targets").update({ released_at: p.released_at }).eq("release_id", id).not("released_at", "is", null);
  }

  let closed: { id: string; number: number; title: string }[] = [];
  let mode: "applied" | "requested" | "saved" = "saved";
  // Tasks added to a version that is ALREADY out ship with it now, exactly as they would have
  // at release time: their targets were stamped on link (033), and each task moves to Done
  // (or Partly released) with its history line and notifications.
  // A MEMBER's addition whose resulting status needs approval waits instead: the link stays, the
  // shipped-stamp is taken back, and the task asks an admin (approve = it ships; reject = it leaves
  // the version — see settlePendingShip).
  const asked: { id: string; number: number; title: string; to: "done" | "partial" }[] = [];
  if (added.length && cur.status === "released" && !wantsReleased) {
    const already = `${app?.name ?? "App"} ${PLATFORM_META[(p.platform ?? cur.platform) as "android" | "ios"].label} v${(p.version_name as string | undefined) ?? (cur.version_name as string)}`;
    let direct = added;
    if (memberShip) {
      const ids2 = added.map((t) => t.id);
      const [{ data: tg, error: tErr }, { data: st, error: sErr }] = await Promise.all([
        sb.from("task_targets").select("task_id, released_at").in("task_id", ids2),
        sb.from("tasks").select("id, status").in("id", ids2),
      ]);
      if (tErr || sErr) return serverError((tErr ?? sErr)!);
      const statusOf = new Map((st ?? []).map((r) => [r.id as string, r.status as string]));
      direct = [];
      for (const t of added) {
        const mine = (tg ?? []).filter((x) => x.task_id === t.id);
        const to = mine.length > 0 && mine.every((x) => !!x.released_at) ? "done" : "partial";
        const status = statusOf.get(t.id);
        if (status === "done" || status === "cancelled" || status === to || !needsApproval(settings.approval_policy, to)) {
          direct.push(t);
          continue;
        }
        // Not shipped until an admin says so.
        const { error: uErr } = await sb.from("task_targets").update({ released_at: null }).eq("task_id", t.id).eq("release_id", id);
        if (uErr) return serverError(uErr);
        const { error: rErr } = await sb.rpc("task_request_status", { p_task: t.id, p_to: to, p_actor: u.uid, p_note: `Added to ${already} (already released)` });
        if (rErr) {
          // Could not file the request: take the task back out of the version rather than leave it half-shipped.
          await sb.from("task_targets").update({ release_id: null }).eq("task_id", t.id).eq("release_id", id);
          skipped.push({ id: t.id, number: t.number });
          continue;
        }
        asked.push({ ...t, to });
      }
    }
    if (direct.length) closed = (await settleShippedTasks(direct, u, already)).closed;
  }
  const version = (p.version_name as string | undefined) ?? (cur.version_name as string);
  const platform = (p.platform ?? cur.platform) as "android" | "ios";
  if (wantsReleased && !mustAsk) {
    const r = await applyReleased({ id, app_id: cur.app_id as string, platform, version_name: version, planned_date: (p.planned_date !== undefined ? p.planned_date : (cur.planned_date as string | null)) ?? null, released_at: null, app_name: app?.name ?? "App" }, u, { kind: "change", note }).catch((e) => ({ error: e as unknown }));
    if ("error" in r) return r.error instanceof AlreadyReleased ? fail(r.error.message, 409) : serverError(r.error);
    closed = r.closed;
    mode = "applied";
  } else if (mustAsk) mode = "requested";

  const { data, error } = await sb.from("releases").select(RELEASE_SELECT).eq("id", id).single();
  if (error) return serverError(error);
  const rel = shapeRelease(data as unknown as Record<string, unknown>);
  const label = `${app?.name ?? "App"} ${PLATFORM_META[rel.platform].label} v${rel.version_name}`;
  const actor = displayName(u.firstName, u.lastName) || u.email;
  const pendingCount = mode === "requested" ? (await openReleaseTasks(id)).length : 0;
  const nothingElse = !Object.keys(p).length && !ids && mode === "saved";
  after(async () => {
    if (nothingElse) return; // only the task change, which logged its own request
    const what = [...Object.keys(p).filter((k) => !k.startsWith("requested") && k !== "request_note"), ...(ids ? ["tasks"] : [])];
    await logActivity({
      action: mode === "requested" ? "release.request" : "release.update",
      entityType: "release",
      entityId: id,
      summary: mode === "requested" ? `Requested ${label} → released (${pendingCount} task${pendingCount === 1 ? "" : "s"} to close)` : `Updated ${label} (${[...what, ...(mode === "applied" ? ["released"] : [])].join(", ")})${closed.length ? ` — ${closed.map((t) => taskRef(t.number)).join(", ")} marked done` : ""}`,
      metadata: { changes, closed: closed.length, pending: pendingCount },
    });
    if (mode === "requested") {
      await notifyUsers({ userIds: await adminIds(), kind: "release.requested", actorId: u.uid, message: `${actor} wants ${label} marked released — ${pendingCount} task${pendingCount === 1 ? "" : "s"} would be closed. Needs your approval` });
    } else if (mode === "applied") {
      // The whole app team hears when a version actually ships.
      const { data: members } = await sb.from("app_members").select("user_id").eq("app_id", cur.app_id as string);
      await notifyUsers({ userIds: (members || []).map((m) => m.user_id as string), kind: "release.released", actorId: u.uid, tag: `release:${id}`, message: `${actor} marked ${label} as released${closed.length ? ` — ${closed.map((t) => taskRef(t.number)).join(", ")} marked done` : ""}` });
    }
    // Tasks a member added to this already-released version: each waits in Approvals.
    if (asked.length) {
      const admins = await adminIds();
      for (const t of asked) {
        await logActivity({ action: "task.request", entityType: "task", entityId: t.id, summary: `Requested ${taskRef(t.number)} → ${t.to === "done" ? "Done" : "Partly released"} (added to ${label}, already released)`, metadata: { number: t.number, to: t.to } });
        await notifyUsers({ userIds: admins, kind: "task.requested", taskId: t.id, actorId: u.uid, message: `${actor} added ${taskRef(t.number)} “${t.title}” to ${label} (already released) — marking it ${t.to === "done" ? "Done" : "Partly released"} needs your approval` });
      }
    }
  });
  return memberJson(u, { release: rel, mode, closed: closed.length, tasks_requested: tasksRequested, asked: asked.length, skipped: skipped.map((s) => taskRef(s.number)), kept: kept.map((n) => taskRef(n)) });
}

/** Delete (admin only). Linked tasks keep existing — their release link is cleared. */
async function handleDELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (u.role !== "admin") return fail("Admin access required", 403);
  const { id } = await params;
  if (!isUuid(id)) return fail("Release not found", 404);
  const sb = getSupabase();
  const { data: cur } = await sb.from("releases").select("platform, version_name, app:apps(name)").eq("id", id).maybeSingle();
  if (!cur) return fail("Release not found", 404);
  const app = (Array.isArray(cur.app) ? cur.app[0] : cur.app) as { name: string } | null;
  // Its tasks leave it un-shipped: the FK alone would null release_id and leave them "shipped"
  // in a version that no longer exists. Statuses this version caused are re-derived after.
  const { data: un, error: unErr } = await sb.from("task_targets").update({ release_id: null, released_at: null }).eq("release_id", id).not("released_at", "is", null).select("task_id");
  if (unErr) return serverError(unErr);
  const { error } = await sb.from("releases").delete().eq("id", id);
  if (error) return serverError(error);
  if (un?.length) await resyncShipStatus(un.map((x) => x.task_id as string), u, `${app?.name ?? "App"} v${cur.version_name as string} was deleted`);
  after(() => logActivity({ action: "release.delete", entityType: "release", entityId: id, summary: `Deleted ${app?.name ?? "App"} ${cur.platform} v${cur.version_name}` }));
  return ok();
}

export const GET = withErrors(handleGET);
export const PATCH = withErrors(handlePATCH);
export const DELETE = withErrors(handleDELETE);
