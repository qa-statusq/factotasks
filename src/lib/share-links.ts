import { createHash, randomBytes } from "node:crypto";
import { getSupabase } from "./supabase";

/**
 * Client / stakeholder view (069 share_links): an admin makes a read-only link for ONE app
 * (/share/<token>), no sign-in. Only a hash of the token is stored, so the full link is shown once,
 * when it is made; it can be revoked at any time. The page shows versions, dates, what users were
 * told (store notes) and how far the next version is — never task titles, people or anything internal.
 */
export const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
export const newToken = () => randomBytes(24).toString("base64url");
export const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
export const MAX_LINKS_PER_APP = 20;

export interface ShareVersion {
  platform: "android" | "ios";
  version: string;
  released_at: string | null;
  notes: string | null;
}
export interface ShareNext {
  platform: "android" | "ios";
  version: string;
  status: string;
  planned_date: string | null;
  done: number;
  total: number;
}
export interface ShareView {
  app: { name: string; color: string | null; icon_url: string | null; has_android: boolean; has_ios: boolean; play_url: string | null; appstore_url: string | null };
  label: string | null;
  latest: ShareVersion[];
  next: ShareNext[];
  history: ShareVersion[];
}

/** The page's data for a token, or null (unknown, revoked, archived app). Counts the view. */
export async function shareView(token: string): Promise<ShareView | null> {
  if (!TOKEN_RE.test(token)) return null;
  const sb = getSupabase();
  const { data: link } = await sb.from("share_links").select("id, app_id, label, revoked_at, views").eq("token_hash", hashToken(token)).maybeSingle();
  if (!link || link.revoked_at) return null;
  const [{ data: app }, { data: rels }] = await Promise.all([
    sb.from("apps").select("name, color, icon_url, status, has_android, has_ios, android_package, appstore_url").eq("id", link.app_id).maybeSingle(),
    sb.from("releases").select("id, platform, version_name, status, released_at, planned_date, store_notes").eq("app_id", link.app_id).neq("status", "cancelled").order("released_at", { ascending: false, nullsFirst: false }).limit(60),
  ]);
  if (!app || app.status === "archived") return null;
  type R = { id: string; platform: "android" | "ios"; version_name: string; status: string; released_at: string | null; planned_date: string | null; store_notes: string | null };
  const all = (rels ?? []) as R[];
  const released = all.filter((r) => r.status === "released" && r.released_at);
  const v = (r: R): ShareVersion => ({ platform: r.platform, version: r.version_name, released_at: r.released_at, notes: r.store_notes?.trim() || null });
  const latest = (["android", "ios"] as const).map((p) => released.find((r) => r.platform === p)).filter((r): r is R => !!r).map(v);
  // The next version per platform: the earliest planned one still on its way.
  const upcoming = all.filter((r) => ["planned", "in_progress", "testing", "submitted"].includes(r.status)).sort((a, b) => (a.planned_date ?? "9999").localeCompare(b.planned_date ?? "9999"));
  const nextRows = (["android", "ios"] as const).map((p) => upcoming.find((r) => r.platform === p)).filter((r): r is R => !!r);
  const counts = new Map<string, { done: number; total: number }>();
  if (nextRows.length) {
    const { data: targets } = await sb.from("task_targets").select("release_id, task:tasks(status)").in("release_id", nextRows.map((r) => r.id));
    for (const t of (targets ?? []) as unknown as { release_id: string; task: { status: string } | null }[]) {
      if (!t.task || t.task.status === "cancelled") continue;
      const c = counts.get(t.release_id) ?? { done: 0, total: 0 };
      c.total++;
      if (t.task.status === "done") c.done++;
      counts.set(t.release_id, c);
    }
  }
  const next = nextRows.map((r) => ({ platform: r.platform, version: r.version_name, status: r.status, planned_date: r.planned_date, ...(counts.get(r.id) ?? { done: 0, total: 0 }) }));
  // Count the view (best effort; never blocks the page).
  void sb.from("share_links").update({ views: (link.views as number) + 1, last_viewed_at: new Date().toISOString() }).eq("id", link.id).then(() => undefined, () => undefined);
  return {
    app: { name: app.name as string, color: (app.color as string | null) ?? null, icon_url: (app.icon_url as string | null) ?? null, has_android: !!app.has_android, has_ios: !!app.has_ios, play_url: app.android_package ? `https://play.google.com/store/apps/details?id=${encodeURIComponent(app.android_package as string)}` : null, appstore_url: (app.appstore_url as string | null) ?? null },
    label: (link.label as string | null) ?? null,
    latest,
    next,
    history: released.slice(0, 15).map(v),
  };
}
