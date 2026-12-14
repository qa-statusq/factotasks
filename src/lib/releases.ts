import { after } from "next/server";
import { getSupabase } from "./supabase";
import type { SessionUser } from "./auth";
import { cleanLine, cleanText, isUuid, oneOf, parseDate, parseUuidList } from "./validate";
import { LIMITS, PLATFORM_META, RELEASE_STATUSES, taskRef } from "./domain";
import { USER_BRIEF_COLS, embedded, embeddedUser } from "./users";
import { notifyUsers } from "./notify";
import { announceInAppChat } from "./chat/announce";
import { ensureStoreNotes, liveAnnouncement } from "./release-notes";
import { displayName } from "./name";
import { sendReleaseMail } from "./release-mail";
import { needsApproval } from "./settings";
import type { Release, ReleaseTaskLite } from "./types";

export interface ReleasePatch {
  app_id?: string;
  platform?: "android" | "ios";
  version_name?: string;
  build_number?: string | null;
  status?: string;
  planned_date?: string | null;
  released_at?: string | null;
  description?: string | null;
  notes?: string | null;
}

/** Validate release fields. `partial` = only keys present in `b`. */
export function releasePatch(b: Record<string, unknown>, partial: boolean): { patch: ReleasePatch } | { error: string } {
  const p: ReleasePatch = {};
  const has = (k: string) => !partial || k in b;
  if (has("app_id")) {
    if (!isUuid(b.app_id)) return { error: "Pick an app" };
    p.app_id = String(b.app_id).toLowerCase();
  }
  if (has("platform")) {
    const pl = oneOf(b.platform, ["android", "ios"] as const);
    if (!pl) return { error: "Pick Android or iOS" };
    p.platform = pl;
  }
  if (has("version_name")) {
    const v = cleanLine(b.version_name, LIMITS.versionName).replace(/^v/i, "");
    if (!v) return { error: "Enter the version (e.g. 2.4.0)" };
    p.version_name = v;
  }
  if (has("build_number")) p.build_number = cleanLine(b.build_number, LIMITS.buildNumber) || null;
  if (has("status") && (partial || b.status != null)) {
    const s = oneOf(b.status, RELEASE_STATUSES);
    if (!s) return { error: "Pick a valid status" };
    p.status = s;
  }
  if (has("planned_date")) {
    if (b.planned_date != null && b.planned_date !== "" && !parseDate(b.planned_date)) return { error: "Release date must be a valid date" };
    p.planned_date = parseDate(b.planned_date);
  }
  if (has("released_at")) {
    if (b.released_at == null || b.released_at === "") p.released_at = null;
    else {
      const t = Date.parse(String(b.released_at));
      if (Number.isNaN(t)) return { error: "Release time must be a valid date" };
      p.released_at = new Date(t).toISOString();
    }
  }
  if (has("description")) p.description = cleanText(b.description, LIMITS.releaseText) || null;
  if (has("notes")) p.notes = cleanText(b.notes, LIMITS.releaseText) || null;
  return { patch: p };
}

/** `task_ids` in a create/edit body: the full set of tasks in this version. */
export function parseTaskIds(b: Record<string, unknown>): string[] | null | { error: string } {
  if (!("task_ids" in b)) return null;
  const ids = parseUuidList(b.task_ids, 200);
  return ids === null ? { error: "Invalid task list" } : ids;
}

/** Who may add / edit a release (and ask for "released"): admins, and the
 * members of that app. Admin approval remains the gate for members. */
export async function canManageApp(u: SessionUser, appId: string): Promise<boolean> {
  if (u.role === "admin") return true;
  const { data } = await getSupabase().from("app_members").select("user_id").eq("app_id", appId).eq("user_id", u.uid).maybeSingle();
  return !!data;
}

/** Columns + embeds the release lists use: the app as a tile, linked tasks without their descriptions. */
export const RELEASE_SELECT = `id, app_id, platform, version_name, build_number, status, planned_date, released_at, description, notes, created_at, updated_at, requested_status, requested_at, request_note, app:apps(id, name, color, icon_url, icon_android_url, icon_ios_url, has_android, has_ios), creator:users!releases_created_by_fkey(${USER_BRIEF_COLS}), requester:users!releases_requested_by_fkey(${USER_BRIEF_COLS}), task_targets(released_at, task:tasks(id, number, title, status))`;
/** The same with each linked task's description — the history screen prints it. */
export const RELEASE_SELECT_FULL = RELEASE_SELECT.replace("task:tasks(id, number, title, status)", "task:tasks(id, number, title, status, description)");

export function shapeRelease(r: Record<string, unknown>): Release {
  const tasks = (((r.task_targets as { released_at: string | null; task: unknown }[] | null) || [])
    .map((x) => {
      const t = embedded<ReleaseTaskLite>(x.task);
      return t ? { ...t, released_at: x.released_at } : null;
    })
    .filter((t) => !!t) as ReleaseTaskLite[]).sort((a, b) => a.number - b.number);
  return {
    id: r.id as string,
    app_id: r.app_id as string,
    platform: r.platform as Release["platform"],
    version_name: r.version_name as string,
    build_number: (r.build_number as string | null) ?? null,
    status: r.status as Release["status"],
    planned_date: (r.planned_date as string | null) ?? null,
    released_at: (r.released_at as string | null) ?? null,
    description: (r.description as string | null) ?? null,
    notes: (r.notes as string | null) ?? null,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
    created_by: embeddedUser(r.creator),
    app: embedded<Release["app"]>(r.app) ?? undefined,
    tasks,
    task_count: tasks.length,
    done_count: tasks.filter((t) => t.status === "done").length,
    requested_status: (r.requested_status as "released" | null) ?? null,
    requested_by: embeddedUser(r.requester),
    requested_at: (r.requested_at as string | null) ?? null,
    request_note: (r.request_note as string | null) ?? null,
  };
}

/**
 * Make `ids` exactly the set of tasks whose (app, platform) target ships in
 * this release: link the new ones, unlink the ones no longer chosen (never a
 * target that has already shipped).
 */
/**
 * Link exactly `ids` to this version; returns the tasks newly linked (for settling when it is
 * already out). An unticked task leaves the version. One that had already SHIPPED in it leaves
 * only with `unship` (admins): its target goes back to pending and the task's status is
 * re-derived (see resyncShipStatus). Without `unship` a shipped task stays and is listed in `kept`.
 */
export async function setReleaseTasks(releaseId: string, appId: string, platform: "android" | "ios", ids: string[], opts: { unship?: boolean; actor?: SessionUser | null; label?: string } = {}): Promise<{ added: { id: string; number: number; title: string }[]; kept: number[] }> {
  const sb = getSupabase();
  const { data: cur, error: cErr } = await sb.from("task_targets").select("task_id, released_at, task:tasks(number)").eq("release_id", releaseId);
  if (cErr) throw cErr;
  const current = new Set((cur || []).map((t) => t.task_id as string));
  const wanted = new Set(ids);
  const leaving = (cur || []).filter((t) => !wanted.has(t.task_id as string));
  const pendingOut = leaving.filter((t) => !t.released_at).map((t) => t.task_id as string);
  const shippedOut = leaving.filter((t) => !!t.released_at);
  const kept: number[] = [];
  if (pendingOut.length) {
    const { error } = await sb.from("task_targets").update({ release_id: null }).eq("release_id", releaseId).in("task_id", pendingOut).is("released_at", null);
    if (error) throw error;
    // An unshipped task in a RELEASED version is a member's addition still waiting for approval
    // (settlePendingShip). Taken out, its request goes too — approving it later would mark the
    // task shipped in a version it is no longer in.
    const { data: waiting } = await sb.from("tasks").select("id").in("id", pendingOut).in("requested_status", ["partial", "done"]).like("request_note", "Added to %(already released)");
    for (const w of waiting || []) {
      await sb.rpc("task_clear_request", { p_task: w.id as string, p_actor: opts.actor?.uid ?? null, p_kind: "withdraw", p_note: `Removed from ${opts.label ?? "the version"}` });
    }
  }
  if (shippedOut.length) {
    if (opts.unship) {
      const out = shippedOut.map((t) => t.task_id as string);
      const { error } = await sb.from("task_targets").update({ release_id: null, released_at: null }).eq("release_id", releaseId).in("task_id", out);
      if (error) throw error;
      await resyncShipStatus(out, opts.actor ?? null, `Removed from ${opts.label ?? "the version"}`);
    } else for (const t of shippedOut) kept.push(embedded<{ number: number }>(t.task)?.number ?? 0);
  }
  let toSet = ids.filter((id) => !current.has(id));
  if (!toSet.length) return { added: [], kept };
  // A cancelled task is never newly put into a version (one already in it stays until unticked).
  const { data: live } = await sb.from("tasks").select("id").in("id", toSet).neq("status", "cancelled");
  toSet = (live || []).map((t) => t.id as string);
  if (!toSet.length) return { added: [], kept };
  const { data: linked } = await sb.from("task_targets").update({ release_id: releaseId }).in("task_id", toSet).eq("app_id", appId).eq("platform", platform).is("released_at", null).select("task:tasks(id, number, title)");
  return { added: (linked || []).map((r) => embedded<{ id: string; number: number; title: string }>(r.task)).filter((t): t is { id: string; number: number; title: string } => !!t), kept };
}

const SHIP_STATUSES = new Set(["partial", "done"]);

/**
 * Re-derive the status of tasks whose SHIPPED targets just changed (a target taken out of a
 * released version, a version pulled back from Released or deleted, the task's apps edited).
 * Only statuses that shipping itself sets are touched:
 *  - Partly released: every remaining target shipped → Done; none shipped → back to the status
 *    it had before shipping moved it (from the status log; To do if unknown).
 *  - Done that came from a release (its log line starts "Shipped"): not every target shipped
 *    any more → Partly released, or the earlier status when none are.
 * A Done set by hand, Cancelled, and a task waiting on an approval request are left alone.
 * Each change goes through task_apply_status (status-log line, working-time timers).
 * With `policy` and a MEMBER actor, a move the approval policy guards is filed as a request
 * instead (task_request_status, like /status does) — a member's edit must not stand in for
 * an admin's approval. Such entries come back with `requested: true`.
 */
export async function resyncShipStatus(taskIds: string[], actor: SessionUser | null, reason: string, opts: { policy?: Parameters<typeof needsApproval>[0] } = {}): Promise<{ id: string; from: string; to: string; requested?: boolean }[]> {
  const ids = [...new Set(taskIds)];
  if (!ids.length) return [];
  const sb = getSupabase();
  const [{ data: rows, error: rErr }, { data: tg, error: tErr }] = await Promise.all([
    sb.from("tasks").select("id, status, requested_status").in("id", ids),
    sb.from("task_targets").select("task_id, released_at").in("task_id", ids),
  ]);
  if (rErr) throw rErr;
  if (tErr) throw tErr;
  const cands = (rows || []).filter((r) => SHIP_STATUSES.has(r.status as string) && !r.requested_status);
  if (!cands.length) return [];
  const { data: logs, error: lErr } = await sb.from("task_status_log").select("task_id, from_status, to_status, note, created_at").in("task_id", cands.map((r) => r.id as string)).in("kind", ["change", "approve"]).order("created_at", { ascending: false }).limit(500);
  if (lErr) throw lErr;
  const changed: { id: string; from: string; to: string; requested?: boolean }[] = [];
  const asMember = !!opts.policy && !!actor && actor.role !== "admin";
  for (const r of cands) {
    const id = r.id as string;
    const status = r.status as string;
    const mine = (tg || []).filter((x) => x.task_id === id);
    const total = mine.length;
    const shipped = mine.filter((x) => !!x.released_at);
    const history = (logs || []).filter((l) => l.task_id === id); // newest first
    if (status === "done") {
      const lastDone = history.find((l) => l.to_status === "done");
      if (!lastDone || !String(lastDone.note ?? "").startsWith("Shipped")) continue; // Done by hand stays Done
    }
    // Its status before shipping moved it: the from-status of the newest step into partial/done from elsewhere.
    const entry = history.find((l) => SHIP_STATUSES.has(l.to_status as string) && !SHIP_STATUSES.has((l.from_status as string | null) ?? ""));
    const before = entry?.from_status && entry.from_status !== "cancelled" ? (entry.from_status as string) : "todo";
    const to = total > 0 && shipped.length === total ? "done" : shipped.length > 0 ? "partial" : before;
    if (to === status) continue;
    const last = shipped.map((x) => x.released_at as string).sort().pop() ?? null;
    const note = to === "done" ? `Shipped on every target — ${reason}` : to === "partial" ? `Shipped on ${shipped.length} of ${total} targets — ${reason}` : `No longer shipped — ${reason}`;
    if (asMember && needsApproval(opts.policy!, to)) {
      // No version link waits on this task (it had no request), so settlePendingShip has nothing to settle later.
      const { error } = await sb.rpc("task_request_status", { p_task: id, p_to: to, p_actor: actor!.uid, p_note: note });
      if (!error) changed.push({ id, from: status, to, requested: true });
      continue;
    }
    const { error } = await sb.rpc("task_apply_status", {
      p_task: id,
      p_to: to,
      p_actor: actor?.uid ?? null,
      p_kind: "change",
      p_note: note,
      p_completed_at: to === "done" ? last : null,
    });
    if (!error) changed.push({ id, from: status, to });
  }
  return changed;
}

/** Targets in this release that have not shipped yet — what a "released" closes. */
export async function openReleaseTasks(releaseId: string): Promise<{ id: string; number: number; title: string }[]> {
  const { data } = await getSupabase().from("task_targets").select("task:tasks(id, number, title)").eq("release_id", releaseId).is("released_at", null);
  return ((data || []).map((r) => embedded<{ id: string; number: number; title: string }>(r.task)).filter((t): t is { id: string; number: number; title: string } => !!t)).sort((a, b) => a.number - b.number);
}

/** When "released" happens: the planned date at noon IST if it has passed, else right now. */
function releasedAtFor(plannedDate: string | null | undefined, now = new Date()): string {
  if (plannedDate) {
    const noonIst = new Date(`${plannedDate}T06:30:00.000Z`);
    if (noonIst.getTime() <= now.getTime()) return noonIst.toISOString();
  }
  return now.toISOString();
}

interface ReleaseCore {
  id: string;
  app_id: string;
  platform: "android" | "ios";
  version_name: string;
  planned_date: string | null;
  released_at: string | null;
  app_name: string;
}

/**
 * Apply "released": stamp the release, clear any pending request, and mark
 * every linked open task done (each gets a status-log line naming the
 * version). Returns what was closed so the caller can report it.
 */
export class AlreadyReleased extends Error {
  constructor(message = "This version is already released") {
    super(message);
  }
}

export async function applyReleased(rel: ReleaseCore, actor: SessionUser | null, opts: { kind: "change" | "approve"; note?: string | null; completedAt?: string | null }): Promise<{ released_at: string; closed: { id: string; number: number; title: string }[]; partial: { id: string; number: number; title: string }[] }> {
  const sb = getSupabase();
  const released_at = rel.released_at ?? releasedAtFor(rel.planned_date);
  // Conditional: two admins approving at once release it ONCE. The loser
  // sees "already released" instead of a second fan-out to the whole team.
  let q = sb
    .from("releases")
    .update({ status: "released", released_at, requested_status: null, requested_by: null, requested_at: null, request_note: null })
    .eq("id", rel.id)
    .neq("status", "released");
  // An approval needs the request to still stand: one withdrawn (or settled by a status move)
  // a moment ago must not release the version and close every task anyway.
  if (opts.kind === "approve") q = q.eq("requested_status", "released");
  const { data: hit, error } = await q.select("id");
  if (error) throw error;
  if (!hit?.length) throw new AlreadyReleased(opts.kind === "approve" ? "This request was withdrawn or already handled — refresh to see the version as it is now" : undefined);
  const label = `${rel.app_name} ${PLATFORM_META[rel.platform].label} v${rel.version_name}`;
  const open = await openReleaseTasks(rel.id);
  await sb.from("task_targets").update({ released_at }).eq("release_id", rel.id).is("released_at", null);
  const { closed, partial } = await settleShippedTasks(open, actor, label, { note: opts.note, completedAt: opts.completedAt ?? released_at });
  // After the response: the version's "What's new" notes are written first when nobody wrote them
  // (AI from the done tasks), then the app's group hears about it and the release list gets the
  // email (once; a failed email is retried by the store-check cron), both carrying those notes.
  after(async () => {
    const notes = await ensureStoreNotes(rel.id).catch((e) => {
      console.error("[release] notes:", e);
      return null;
    });
    await Promise.all([
      (async () => {
        // A message holds 4000 characters: long notes (iOS allows 4000 alone) lose whole bullets from the end, never half of one.
        const lines = (notes ?? "").split("\n");
        let body = liveAnnouncement(rel.app_name, rel.version_name, rel.platform, notes);
        while (body.length > 4000 && lines.length > 1) {
          lines.pop();
          body = liveAnnouncement(rel.app_name, rel.version_name, rel.platform, [...lines, "…"].join("\n"));
        }
        // The group's people get it on their devices too; same tag as the "Released" notice, so a phone shows one.
        const news = (notes ?? "").split("\n").map((l) => l.replace(/^[•\-*]\s*/, "").trim()).filter(Boolean);
        await announceInAppChat(rel.app_id, body, {
          max: 4000,
          push: { title: `🚀 ${rel.app_name} ${rel.version_name} is live on ${PLATFORM_META[rel.platform].label}`, body: news.length ? `What's new: ${news.slice(0, 3).join(" · ")}` : "Open the app's group for the details", tag: `release:${rel.id}` },
          except: actor ? [actor.uid] : [],
        });
      })().catch((e) => console.error("[release] chat:", e)),
      sendReleaseMail(rel.id).catch((e) => console.error("[release] email:", e)),
    ]);
  });
  return { released_at, closed, partial };
}

/**
 * Tasks whose targets just shipped (a version was released, or a task was added
 * to a version that is already out): each moves to Done when every one of its
 * targets has shipped, otherwise to Partly released — with a status-log line
 * naming the version — and the people on it are told after the response.
 * Tasks already Done or Cancelled are left alone. One rule for both paths.
 */
export async function settleShippedTasks(
  tasks: { id: string; number: number; title: string }[],
  /** null: the store check found the version live — no person did it. */
  actor: SessionUser | null,
  label: string,
  opts: { note?: string | null; completedAt?: string | null } = {}
): Promise<{ closed: { id: string; number: number; title: string }[]; partial: { id: string; number: number; title: string }[] }> {
  const sb = getSupabase();
  const closed: { id: string; number: number; title: string }[] = [];
  const partial: { id: string; number: number; title: string }[] = [];
  if (!tasks.length) return { closed, partial };
  const ids = tasks.map((t) => t.id);
  const [{ data: allTargets }, { data: rows }] = await Promise.all([
    sb.from("task_targets").select("task_id, released_at").in("task_id", ids),
    sb.from("tasks").select("id, status").in("id", ids),
  ]);
  const statusOf = new Map((rows || []).map((r) => [r.id as string, r.status as string]));
  const tally = new Map<string, { total: number; shipped: number; last: string | null }>();
  for (const x of allTargets || []) {
    const c = tally.get(x.task_id as string) ?? { total: 0, shipped: 0, last: null };
    c.total += 1;
    if (x.released_at) {
      c.shipped += 1;
      if (!c.last || (x.released_at as string) > c.last) c.last = x.released_at as string;
    }
    tally.set(x.task_id as string, c);
  }
  const jobs: (() => Promise<void>)[] = [];
  for (const t of tasks) {
    const status = statusOf.get(t.id) ?? "todo";
    if (status === "done" || status === "cancelled") continue;
    const { total, shipped, last } = tally.get(t.id) ?? { total: 0, shipped: 0, last: null };
    if (!shipped) continue;
    const allDone = total > 0 && shipped >= total;
    if (!allDone && status === "partial") continue;
    jobs.push(async () => {
      // Always a plain "change" on the task: the task carries no request of
      // its own here, and the "approve" kind would trip task_apply_status's
      // request guard.
      const { error: e } = await sb.rpc("task_apply_status", {
        p_task: t.id,
        p_to: allDone ? "done" : "partial",
        p_actor: actor?.uid ?? null,
        p_kind: "change",
        p_note: `${allDone ? "Shipped" : `Shipped on ${shipped} of ${total} targets`} — ${label}${opts.note ? ` — ${opts.note}` : ""}`,
        p_completed_at: allDone ? (opts.completedAt ?? last) : null,
      });
      if (!e) (allDone ? closed : partial).push(t);
    });
  }
  // A few at a time keeps a 40-task release at well under a second.
  const worker = async () => {
    for (let j = jobs.shift(); j; j = jobs.shift()) await j();
  };
  await Promise.all(Array.from({ length: Math.min(6, jobs.length) }, worker));
  closed.sort((a, b) => a.number - b.number);
  partial.sort((a, b) => a.number - b.number);
  const touched = [...closed, ...partial];
  if (touched.length) {
    const actorName = actor ? displayName(actor.firstName, actor.lastName) || actor.email : null;
    // After the response, a few at a time: never waits for (or bursts) one inbox row + push per task.
    after(async () => {
      const { data: who } = await sb.from("task_assignees").select("task_id, user_id").in("task_id", touched.map((t) => t.id));
      const byTask = new Map<string, string[]>();
      for (const w of who || []) byTask.set(w.task_id as string, [...(byTask.get(w.task_id as string) || []), w.user_id as string]);
      const queue = [...touched];
      const notify = async () => {
        for (let t = queue.shift(); t; t = queue.shift()) {
          await notifyUsers({
            userIds: byTask.get(t.id) || [],
            kind: "task.status",
            taskId: t.id,
            actorId: actor?.uid ?? null,
            message: closed.includes(t) ? (actorName ? `${actorName} marked ${taskRef(t.number)} “${t.title}” done — shipped in ${label}` : `${taskRef(t.number)} “${t.title}” is done — ${label} is live on the store`) : `${taskRef(t.number)} “${t.title}” shipped in ${label} — other targets still pending`,
          });
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, queue.length) }, notify));
    });
  }
  return { closed, partial };
}

/**
 * A task added by a MEMBER to a version that is already out, where Done needs approval, waits:
 * its target is linked to the released version but NOT stamped shipped (released_at null —
 * a state nothing else leaves behind, since releasing stamps every linked target), and the task
 * carries a request. The admin's decision settles it here:
 *  - shipped = true (approved, or an admin marked it Done): the target ships with that version.
 *  - shipped = false (rejected, withdrawn, or superseded by another status): it leaves the version.
 * No-op when the task has no such target.
 */
export async function settlePendingShip(taskId: string, shipped: boolean): Promise<void> {
  const sb = getSupabase();
  const { data, error } = await sb.from("task_targets").select("app_id, platform, release_id, release:releases!inner(status, released_at)").eq("task_id", taskId).is("released_at", null).not("release_id", "is", null).eq("release.status", "released");
  if (error) throw error;
  for (const t of data || []) {
    const rel = embedded<{ status: string; released_at: string | null }>(t.release);
    const w = sb.from("task_targets").update(shipped ? { released_at: rel?.released_at ?? new Date().toISOString() } : { release_id: null }).eq("task_id", taskId).eq("app_id", t.app_id as string).eq("platform", t.platform as string);
    const { error: e } = await w;
    if (e) throw e;
  }
}
