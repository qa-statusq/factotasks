import { NextRequest, NextResponse, after } from "next/server";
import { requireAdmin } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { ok, fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { driveConfigured } from "@/lib/google-drive";
import { CLEANUP_DEFAULTS, FILE_MONTHS, LARGE_MB, VIDEO_MONTHS, cleanupPreview, findOrphans, parseCleanupSettings, readCleanupSettings, storageUsage, type CleanupSettings } from "@/lib/storage-cleanup";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Settings -> Storage (admins): what is stored, the cleanup rules, and what the rules would remove
 * next (nothing is removed here). `?orphans=1` also scans the drive for leftover files.
 * `ready: false` = migration 065 isn't in the database yet.
 */
async function handleGET(req: NextRequest) {
  const denied = await requireAdmin();
  if (denied) return denied;
  const settings = await readCleanupSettings();
  if (!settings) return NextResponse.json({ ready: false, settings: CLEANUP_DEFAULTS });
  try {
    const [usage, preview] = await Promise.all([storageUsage(), cleanupPreview(settings)]);
    let orphans: { count: number; bytes: number; items: { name: string; size: number; createdTime: string; where: string }[]; stop: string | null } | null = null;
    if (new URL(req.url).searchParams.get("orphans") && driveConfigured()) {
      const r = await findOrphans(new Date());
      orphans = { count: r.orphans.length, bytes: r.orphans.reduce((n, o) => n + o.size, 0), items: r.orphans.slice(0, 50).map(({ name, size, createdTime, where }) => ({ name, size, createdTime, where })), stop: r.stop };
    }
    return NextResponse.json({ ready: true, settings, usage, preview, orphans, storage: driveConfigured() });
  } catch (e) {
    return serverError(e);
  }
}

async function handlePATCH(req: NextRequest) {
  const denied = await requireAdmin();
  if (denied) return denied;
  const cur = await readCleanupSettings();
  if (!cur) return fail("Run database migration 065 first", 409);
  const b = await readJsonObject(req);
  const next: CleanupSettings = { ...cur };
  if ("enabled" in b) {
    if (typeof b.enabled !== "boolean") return fail("Invalid switch");
    next.enabled = b.enabled;
  }
  const num = (k: "video_months" | "file_months" | "large_mb", list: readonly number[]) => {
    if (!(k in b)) return true;
    const n = Number(b[k]);
    if (!list.includes(n)) return false;
    (next as unknown as Record<string, number>)[k] = n;
    return true;
  };
  if (!num("video_months", VIDEO_MONTHS) || !num("file_months", FILE_MONTHS) || !num("large_mb", LARGE_MB)) return fail("Invalid period");
  const value = parseCleanupSettings(next);
  const sb = getSupabase();
  const { error } = await sb.from("app_settings").upsert({ key: "storage_cleanup", value, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) return serverError(error);
  // Notices sent under other rules (or before it was switched off) no longer say the right day:
  // they are withdrawn, and the next night sends new ones with a full NOTICE_DAYS-day notice.
  const rulesChanged = value.video_months !== cur.video_months || value.file_months !== cur.file_months || value.large_mb !== cur.large_mb || (value.enabled && !cur.enabled);
  if (rulesChanged) {
    const [a, b2] = await Promise.all([
      sb.from("meeting_recordings").update({ cleanup_warned_at: null }).not("cleanup_warned_at", "is", null).is("video_removed_at", null),
      sb.from("task_attachments").update({ cleanup_warned_at: null }).not("cleanup_warned_at", "is", null),
    ]);
    if (a.error || b2.error) return serverError(a.error ?? b2.error);
  }
  const say = (m: number) => (m ? `${m} months` : "never");
  after(() =>
    logActivity({
      action: "settings.update",
      entityType: "settings",
      summary: `Storage cleanup ${value.enabled ? "on" : "off"}: recording videos ${say(value.video_months)}, task files over ${value.large_mb} MB ${value.file_months ? `${value.file_months} months after the task closes` : "never"}`,
      metadata: { ...value },
    })
  );
  return ok({ settings: value });
}

export const GET = withErrors(handleGET);
export const PATCH = withErrors(handlePATCH);
