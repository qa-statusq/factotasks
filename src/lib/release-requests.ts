import { sawRequest, REQUEST_CHANGED } from "./validate";
import { after } from "next/server";
import { getSupabase } from "./supabase";
import type { SessionUser } from "./auth";
import { logActivity } from "./activity";
import { adminIds, notifyUsers } from "./notify";
import { displayName } from "./name";
import { PLATFORM_META, taskRef } from "./domain";
import { USER_BRIEF_COLS, embedded, embeddedUser } from "./users";
import { RELEASE_SELECT, shapeRelease, setReleaseTasks, settleShippedTasks, applyReleased, AlreadyReleased, type ReleasePatch } from "./releases";
import type { ReleaseRequest, ReleaseTaskLite, Release } from "./types";

/**
 * Release requests (067): a MEMBER's new version, or a change to a version's task list, waits for an
 * admin under any approval policy but "none". Nothing is created or relinked until an admin approves;
 * approving runs exactly what an admin's own save would (createRelease / setReleaseTasks).
 * Without migration 067 (table missing) the callers fall back to saving at once, as before.
 */

/** The table is missing (067 not run): PostgREST "relation not found" codes. */
export const requestsMissing = (e: unknown) => {
  const code = (e as { code?: string } | null)?.code;
  return code === "PGRST205" || code === "42P01";
};

export class Conflict extends Error {}

type AppRow = { name: string };

/** Label used in notices and the activity log: "InOut Android v1.2". */
export const releaseLabel = (app: string, platform: "android" | "ios", version: string) => `${app} ${PLATFORM_META[platform].label} v${version}`;

/**
 * Create a version right now (admins, a member when no approval is needed, or an approved request).
 * Created "released": saved as planned first, then applyReleased moves it (its update is guarded on
 * "not released yet"). Returns what happened; the caller tells people.
 */
export async function createRelease(
  actor: SessionUser,
  p: ReleasePatch,
  ids: string[] | null,
  app: AppRow,
  opts: { createdBy?: string; approve?: { completedAt: string | null; note: string | null } } = {}
): Promise<{ rel: Release; mode: "applied" | "saved"; closed: number }> {
  const sb = getSupabase();
  const wantsReleased = p.status === "released";
  const insert: Record<string, unknown> = { ...p, status: wantsReleased ? "planned" : (p.status ?? "planned"), created_by: opts.createdBy ?? actor.uid };
  delete insert.released_at; // applyReleased stamps it (with the date given, if any)
  const { data, error } = await sb.from("releases").insert(insert).select(RELEASE_SELECT).single();
  if (error) throw error;
  const created = shapeRelease(data as unknown as Record<string, unknown>);
  if (ids) await setReleaseTasks(created.id, created.app_id, created.platform, ids);
  let closed = 0;
  let mode: "applied" | "saved" = "saved";
  if (wantsReleased) {
    const r = await applyReleased(
      { id: created.id, app_id: created.app_id, platform: created.platform, version_name: created.version_name, planned_date: created.planned_date, released_at: typeof p.released_at === "string" ? p.released_at : null, app_name: app.name },
      actor,
      opts.approve ? { kind: "approve", note: opts.approve.note, completedAt: opts.approve.completedAt } : { kind: "change" }
    ).catch((e) => ({ error: e as unknown }));
    if ("error" in r) {
      // The store check released it in the same moment (and told everyone): released, as asked.
      if (!(r.error instanceof AlreadyReleased)) {
        const { data: now } = await sb.from("releases").select("status").eq("id", created.id).maybeSingle();
        // Never moved: the version exists as Planned — say so (a retry would only hit "already exists").
        if (now?.status !== "released") throw new Error(`v${created.version_name} was saved as Planned but couldn't be marked released — open it and mark it released`);
        throw r.error;
      }
    } else {
      closed = r.closed.length;
      mode = "applied";
    }
  }
  const { data: fresh } = await sb.from("releases").select(RELEASE_SELECT).eq("id", created.id).maybeSingle();
  return { rel: fresh ? shapeRelease(fresh as unknown as Record<string, unknown>) : created, mode, closed };
}

/** A member's new version goes to the admins instead of being created. Throws Conflict on a duplicate. */
export async function fileCreateRequest(u: SessionUser, p: ReleasePatch, ids: string[] | null, app: AppRow, note: string | null): Promise<string> {
  const sb = getSupabase();
  const { data: exists } = await sb.from("releases").select("id").eq("app_id", p.app_id!).eq("platform", p.platform!).eq("version_name", p.version_name!).maybeSingle();
  if (exists) throw new Conflict(`v${p.version_name} already exists for ${p.platform} on this app`);
  const payload: Record<string, unknown> = { ...p };
  delete payload.app_id;
  const { data, error } = await sb
    .from("release_requests")
    .insert({ kind: "create", app_id: p.app_id, platform: p.platform, version_name: p.version_name, payload, task_ids: ids ?? [], note, requested_by: u.uid })
    .select("id")
    .single();
  if (error) {
    if ((error as { code?: string }).code === "23505") throw new Conflict(`v${p.version_name} for ${p.platform} is already waiting for an admin's approval`);
    throw error;
  }
  const label = releaseLabel(app.name, p.platform!, p.version_name!);
  const actor = displayName(u.firstName, u.lastName) || u.email;
  const n = ids?.length ?? 0;
  after(async () => {
    await logActivity({ action: "release.request", entityType: "release", entityId: data.id as string, summary: `Asked to add ${label} (${n} task${n === 1 ? "" : "s"})`, metadata: { kind: "create", tasks: n } });
    await notifyUsers({ userIds: await adminIds(), kind: "release.requested", actorId: u.uid, url: "/approvals", message: `${actor} wants to add ${label}${p.status === "released" ? " as released" : ""} with ${n} task${n === 1 ? "" : "s"}. Needs your approval` });
  });
  return data.id as string;
}

/** A member's change to a version's task list goes to the admins (a newer one replaces a waiting one). */
export async function fileEditRequest(u: SessionUser, rel: { id: string; app_id: string; platform: "android" | "ios"; version_name: string }, ids: string[], app: AppRow, note: string | null, change: { added: number; removed: number }): Promise<void> {
  const sb = getSupabase();
  const row = { kind: "edit", app_id: rel.app_id, release_id: rel.id, platform: rel.platform, version_name: rel.version_name, payload: {}, task_ids: ids, note, requested_by: u.uid, requested_at: new Date().toISOString() };
  // No upsert: the one-per-version index is partial (release_id is null on new-version requests), and
  // ON CONFLICT can't target a partial index (42P10). Replace the waiting one, else add one; two members
  // asking at the same moment meet the unique index and the later one replaces the first.
  const write = async () => {
    const { data: upd, error: uErr } = await sb.from("release_requests").update(row).eq("release_id", rel.id).select("id");
    if (uErr) throw uErr;
    if (upd?.length) return null;
    return (await sb.from("release_requests").insert(row)).error;
  };
  let error = await write();
  if ((error as { code?: string } | null)?.code === "23505") error = await write();
  if (error) throw error;
  const label = releaseLabel(app.name, rel.platform, rel.version_name);
  const actor = displayName(u.firstName, u.lastName) || u.email;
  const what = [change.added ? `add ${change.added} task${change.added === 1 ? "" : "s"}` : "", change.removed ? `remove ${change.removed}` : ""].filter(Boolean).join(" and ") || "change the tasks";
  after(async () => {
    await logActivity({ action: "release.request", entityType: "release", entityId: rel.id, summary: `Asked to ${what} in ${label}`, metadata: { kind: "edit", ...change } });
    await notifyUsers({ userIds: await adminIds(), kind: "release.requested", actorId: u.uid, url: "/approvals", message: `${actor} wants to ${what} in ${label}. Needs your approval` });
  });
}

/** How many requests wait (admins' badge). 0 without 067. */
export async function countReleaseRequests(): Promise<number> {
  const { count, error } = await getSupabase().from("release_requests").select("id", { count: "exact", head: true });
  return error ? 0 : (count ?? 0);
}

const TASK_COLS = "id, number, title, status, description";

/** Every waiting request, with what an admin needs to decide: the fields, and each task in full. */
export async function listReleaseRequests(): Promise<ReleaseRequest[]> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from("release_requests")
    .select(`id, kind, app_id, release_id, platform, version_name, payload, task_ids, note, requested_at, app:apps(id, name, color, icon_url), requester:users!release_requests_requested_by_fkey(${USER_BRIEF_COLS})`)
    .order("requested_at", { ascending: true })
    .limit(200);
  if (error) {
    if (requestsMissing(error)) return [];
    throw error;
  }
  const rows = (data ?? []) as unknown as Record<string, unknown>[];
  const relIds = rows.map((r) => r.release_id as string | null).filter((x): x is string => !!x);
  const taskIds = [...new Set(rows.flatMap((r) => (r.task_ids as string[]) ?? []))];
  const [{ data: rels }, { data: tasks }] = await Promise.all([
    relIds.length ? sb.from("releases").select(RELEASE_SELECT.replace("task:tasks(id, number, title, status)", `task:tasks(${TASK_COLS})`)).in("id", relIds) : Promise.resolve({ data: [] as unknown[] }),
    taskIds.length ? sb.from("tasks").select(TASK_COLS).in("id", taskIds) : Promise.resolve({ data: [] as unknown[] }),
  ]);
  const relById = new Map(((rels ?? []) as Record<string, unknown>[]).map((r) => [r.id as string, shapeRelease(r)]));
  const taskById = new Map(((tasks ?? []) as ReleaseTaskLite[]).map((t) => [t.id, t]));
  const byNumber = (a: ReleaseTaskLite, b: ReleaseTaskLite) => a.number - b.number;
  return rows.map((r) => {
    const wanted = ((r.task_ids as string[]) ?? []).map((id) => taskById.get(id)).filter((t): t is ReleaseTaskLite => !!t).sort(byNumber);
    const release = r.release_id ? (relById.get(r.release_id as string) ?? null) : null;
    const now = new Set((release?.tasks ?? []).map((t) => t.id));
    const want = new Set(wanted.map((t) => t.id));
    return {
      id: r.id as string,
      kind: r.kind as ReleaseRequest["kind"],
      app: embedded<ReleaseRequest["app"]>(r.app) ?? null,
      platform: r.platform as "android" | "ios",
      version_name: r.version_name as string,
      fields: (r.payload as ReleaseRequest["fields"]) ?? {},
      tasks: wanted,
      release,
      added: release ? wanted.filter((t) => !now.has(t.id)) : [],
      removed: release ? (release.tasks ?? []).filter((t) => !want.has(t.id)) : [],
      note: (r.note as string | null) ?? null,
      requested_by: embeddedUser(r.requester),
      requested_at: r.requested_at as string,
    };
  });
}

/**
 * Decide a request. approve (admin): the version is created / its task list set, as an admin's own
 * save would; reject (admin) / withdraw (the member who asked, or an admin): the request is dropped.
 * Each takes the row first (delete … returning), so two admins can't apply it twice.
 */
export async function decideReleaseRequest(u: SessionUser, id: string, action: "approve" | "reject" | "withdraw", note: string | null, seen?: unknown): Promise<{ mode: string; closed: number; release: Release | null }> {
  const sb = getSupabase();
  const { data: req } = await sb.from("release_requests").select("id, kind, app_id, release_id, platform, version_name, payload, task_ids, note, requested_by, requested_at, app:apps(name)").eq("id", id).maybeSingle();
  if (!req) throw new Conflict("This request was already decided — refresh to see the release");
  const isAdmin = u.role === "admin";
  if (action === "withdraw" ? req.requested_by !== u.uid && !isAdmin : !isAdmin) throw Object.assign(new Error(action === "withdraw" ? "Only the person who asked can withdraw this request" : "Admin access required"), { status: 403 });
  const appName = (embedded<{ name: string }>(req.app)?.name ?? "App") as string;
  const label = releaseLabel(appName, req.platform as "android" | "ios", req.version_name as string);
  const actor = displayName(u.firstName, u.lastName) || u.email;
  const ids = (req.task_ids as string[]) ?? [];

  if (action !== "withdraw" && !sawRequest(seen, req.requested_at as string)) throw new Conflict(REQUEST_CHANGED);
  // Claim it: whoever deletes the row decides it (and only the request read above: a newer one keeps waiting).
  const { data: took, error: tErr } = await sb.from("release_requests").delete().eq("id", id).eq("requested_at", req.requested_at as string).select("id");
  if (tErr) throw tErr;
  if (!took?.length) throw new Conflict("This request was already decided — refresh to see the release");
  const putBack = async () => {
    const { app: _a, ...row } = req as Record<string, unknown>;
    void _a;
    await sb.from("release_requests").insert(row);
  };

  if (action !== "approve") {
    after(async () => {
      await logActivity({ action: action === "withdraw" ? "release.withdraw" : "release.reject", entityType: "release", entityId: (req.release_id as string | null) ?? id, summary: `${action === "withdraw" ? "Withdrew" : "Sent back"} the request to ${req.kind === "create" ? "add" : "change the tasks of"} ${label}${note ? ` — ${note}` : ""}` });
      if (action === "reject") await notifyUsers({ userIds: [req.requested_by as string], kind: "release.rejected", actorId: u.uid, message: `${actor} sent back your request to ${req.kind === "create" ? "add" : "change the tasks of"} ${label}${note ? ` — ${note}` : ""}` });
    });
    return { mode: action === "withdraw" ? "withdrawn" : "rejected", closed: 0, release: null };
  }

  const { data: members } = await sb.from("app_members").select("user_id").eq("app_id", req.app_id as string);
  const team = (members ?? []).map((m) => m.user_id as string);

  if (req.kind === "create") {
    const p = { ...(req.payload as ReleasePatch), app_id: req.app_id as string, platform: req.platform as "android" | "ios", version_name: req.version_name as string };
    let out: Awaited<ReturnType<typeof createRelease>>;
    try {
      out = await createRelease(u, p, ids, { name: appName }, { createdBy: req.requested_by as string, approve: { completedAt: (req.requested_at as string | null) ?? null, note } });
    } catch (e) {
      // Nothing was created (say the same version was added meanwhile): the request waits again.
      const { data: made } = await sb.from("releases").select("id").eq("app_id", p.app_id).eq("platform", p.platform).eq("version_name", p.version_name).maybeSingle();
      if (!made) await putBack();
      if ((e as { code?: string }).code === "23505") throw new Conflict(`v${req.version_name} already exists for ${req.platform} on this app — send this request back`);
      throw e;
    }
    after(async () => {
      await logActivity({ action: "release.approve", entityType: "release", entityId: out.rel.id, summary: `Approved adding ${label} (${out.rel.status})${out.closed ? ` — ${out.closed} task${out.closed === 1 ? "" : "s"} marked done` : ""}`, metadata: { changes: { status: { from: null, to: out.rel.status }, tasks: { from: null, to: ids.length } }, closed: out.closed } });
      await notifyUsers({ userIds: [req.requested_by as string], kind: "release.approved", actorId: u.uid, message: `${actor} approved ${label}${out.mode === "applied" ? " as released" : ""}` });
      if (out.mode === "applied") await notifyUsers({ userIds: team.filter((x) => x !== req.requested_by), kind: "release.released", actorId: u.uid, tag: `release:${out.rel.id}`, message: `${actor} marked ${label} as released` });
    });
    return { mode: out.mode === "applied" ? "approved_released" : "approved", closed: out.closed, release: out.rel };
  }

  // edit: the version's task list becomes the one asked for (an admin's save — shipped tasks may leave).
  const { data: cur } = await sb.from("releases").select("id, app_id, platform, version_name, status").eq("id", req.release_id as string).maybeSingle();
  if (!cur) throw new Conflict("That version no longer exists");
  const curLabel = releaseLabel(appName, cur.platform as "android" | "ios", cur.version_name as string);
  let added: { id: string; number: number; title: string }[];
  try {
    ({ added } = await setReleaseTasks(cur.id as string, cur.app_id as string, cur.platform as "android" | "ios", ids, { unship: true, actor: u, label: curLabel }));
  } catch (e) {
    await putBack();
    throw e;
  }
  // Added to a version that is already out: they ship now, as at release time.
  const closed = added.length && cur.status === "released" ? (await settleShippedTasks(added, u, curLabel)).closed : [];
  after(async () => {
    await logActivity({ action: "release.approve", entityType: "release", entityId: cur.id as string, summary: `Approved the task changes of ${curLabel}${closed.length ? ` — ${closed.map((t) => taskRef(t.number)).join(", ")} marked done` : ""}`, metadata: { changes: { tasks: { from: null, to: ids.length } }, closed: closed.length } });
    await notifyUsers({ userIds: [req.requested_by as string], kind: "release.approved", actorId: u.uid, message: `${actor} approved the task changes of ${curLabel}` });
  });
  const { data: fresh } = await sb.from("releases").select(RELEASE_SELECT).eq("id", cur.id as string).maybeSingle();
  return { mode: "approved", closed: closed.length, release: fresh ? shapeRelease(fresh as unknown as Record<string, unknown>) : null };
}

