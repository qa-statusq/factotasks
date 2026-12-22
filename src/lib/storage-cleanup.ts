import { getSupabase, selectPaged } from "@/lib/supabase";
import { deleteFile, driveConfigured, driveRootId, findFolder, listFolder, unshareFile, type ListedFile } from "@/lib/google-drive";
import { ATTACHMENTS_FOLDER } from "@/lib/attachments";
import { CHAT_FILES_FOLDER } from "@/lib/chat/files";
import { MEETING_FILES_FOLDER } from "@/lib/meeting-files";
import { PREVIEWS_FOLDER } from "@/lib/doc-preview";
import { closeTopicsWithoutVideo } from "@/lib/transcript/run";
import { adminIds, notifyUsers } from "@/lib/notify";
import { logActivity } from "@/lib/activity";
import { fmtBytes } from "@/lib/format";
import { istDate } from "@/lib/time";
import { istToday } from "@/lib/ist";
import { taskRef } from "@/lib/domain";
import { recordingLabel } from "@/lib/recordings";
import { CLIPS_FOLDER, clipsMissing } from "./clips";

/**
 * Storage cleanup (065, Settings -> Storage). Nothing is removed while it is off. When on, the
 * store-check cron runs it once a night (01:00-07:00 IST):
 *  1. recording VIDEOS older than `video_months` (unless kept) — the recording, its action items,
 *     decisions and topics stay; only the file goes;
 *  2. task files of at least `large_mb` on tasks closed (done / cancelled) for over `file_months` —
 *     the task keeps a "removed" line with the name and size (task_removed_files);
 *  3. a notice NOTICE_DAYS before 1 and 2 (the recorder and admins / admins), and nothing goes
 *     without one: a removal needs a notice at least NOTICE_DAYS old (for a task file, one given
 *     during the task's current closed spell);
 *  4. failed recordings after FAILED_DAYS;
 *  5. once a month, files on the Drive that no row knows about: older than ORPHAN_MIN_AGE_DAYS,
 *     last written by the panel, in the panel's folders (or recordings at the drive's root);
 *     stopped as a whole if any read fails or the share looks wrong (a safety stop).
 * Every removal is claimed in the database first (two runs never remove one thing twice) and logged.
 */

export const NOTICE_DAYS = 7;
export const FAILED_DAYS = 7;
export const ORPHAN_MIN_AGE_DAYS = 7;
export const VIDEO_MONTHS = [0, 3, 6, 12, 24] as const; // 0 = never
export const FILE_MONTHS = [0, 6, 12, 24] as const;
export const LARGE_MB = [25, 50, 100, 200] as const;
/** Most removals of each kind in one run (the rest go the next night). */
const PER_RUN = 40;
/** Leftover files removed in one sweep at most; more than this is treated as a sign something is off. */
const ORPHAN_CAP = 300;

export interface CleanupSettings {
  enabled: boolean;
  video_months: (typeof VIDEO_MONTHS)[number];
  file_months: (typeof FILE_MONTHS)[number];
  large_mb: (typeof LARGE_MB)[number];
}
export const CLEANUP_DEFAULTS: CleanupSettings = { enabled: false, video_months: 6, file_months: 12, large_mb: 50 };

const pick = <T extends number>(list: readonly T[], v: unknown, d: T): T => (list.includes(Number(v) as T) ? (Number(v) as T) : d);

export function parseCleanupSettings(v: unknown): CleanupSettings {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  return {
    enabled: o.enabled === true,
    video_months: pick(VIDEO_MONTHS, o.video_months, CLEANUP_DEFAULTS.video_months),
    file_months: pick(FILE_MONTHS, o.file_months, CLEANUP_DEFAULTS.file_months),
    large_mb: pick(LARGE_MB, o.large_mb, CLEANUP_DEFAULTS.large_mb),
  };
}

/** null = migration 065 isn't in the database yet. */
export async function readCleanupSettings(): Promise<CleanupSettings | null> {
  const { data, error } = await getSupabase().from("app_settings").select("value").eq("key", "storage_cleanup").maybeSingle();
  if (error || !data) return null;
  return parseCleanupSettings(data.value);
}

const DAY = 86_400_000;
/** `n` calendar months before `now` (the 31st falls back to the month's last day). */
export function monthsBefore(now: Date, n: number): Date {
  const d = new Date(now);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/* ------------------------------------------------------------------ candidates */

interface VideoRow {
  id: string;
  name: string;
  size_bytes: number;
  created_at: string;
  recorded_by: string | null;
  drive_file_id: string;
  cleanup_warned_at: string | null;
  meeting: { id: string; title: string } | null;
}

const VIDEO_COLS = "id, name, size_bytes, created_at, recorded_by, drive_file_id, cleanup_warned_at, meeting:meetings(id, title)";

function shapeVideo(r: Record<string, unknown>): VideoRow {
  const m = (Array.isArray(r.meeting) ? r.meeting[0] : r.meeting) as { id: string; title: string } | null;
  return { id: r.id as string, name: r.name as string, size_bytes: Number(r.size_bytes ?? 0), created_at: r.created_at as string, recorded_by: (r.recorded_by as string | null) ?? null, drive_file_id: r.drive_file_id as string, cleanup_warned_at: (r.cleanup_warned_at as string | null) ?? null, meeting: m ?? null };
}

/** Recordings whose action items are still being made keep their video until that is over. */
async function withoutRunningTranscripts<T extends { id: string }>(rows: T[]): Promise<T[]> {
  if (!rows.length) return rows;
  const { data, error } = await getSupabase().from("recording_transcripts").select("recording_id").in("recording_id", rows.map((r) => r.id)).eq("status", "running");
  if (error) throw error;
  const busy = new Set((data ?? []).map((r) => r.recording_id as string));
  return rows.filter((r) => !busy.has(r.id));
}

/** Videos to warn about now: due within NOTICE_DAYS and not warned yet. */
async function videosToWarn(s: CleanupSettings, now: Date, limit = 200): Promise<VideoRow[]> {
  if (!s.video_months) return [];
  const due = new Date(monthsBefore(now, s.video_months).getTime() + NOTICE_DAYS * DAY).toISOString();
  const { data, error } = await getSupabase().from("meeting_recordings").select(VIDEO_COLS).eq("status", "ready").eq("keep", false).is("video_removed_at", null).not("drive_file_id", "is", null).is("cleanup_warned_at", null).lt("created_at", due).order("created_at").limit(limit);
  if (error) throw error;
  return withoutRunningTranscripts((data ?? []).map((r) => shapeVideo(r as Record<string, unknown>)));
}

/** Videos to remove now: old enough AND warned at least NOTICE_DAYS ago. */
async function videosToRemove(s: CleanupSettings, now: Date, limit = PER_RUN): Promise<VideoRow[]> {
  if (!s.video_months) return [];
  const old = monthsBefore(now, s.video_months).toISOString();
  const noticed = new Date(now.getTime() - NOTICE_DAYS * DAY).toISOString();
  const { data, error } = await getSupabase().from("meeting_recordings").select(VIDEO_COLS).eq("status", "ready").eq("keep", false).is("video_removed_at", null).not("drive_file_id", "is", null).lt("created_at", old).lte("cleanup_warned_at", noticed).order("created_at").limit(limit);
  if (error) throw error;
  return withoutRunningTranscripts((data ?? []).map((r) => shapeVideo(r as Record<string, unknown>)));
}

/** Warned, waiting for their day (for the preview): removal day = notice + NOTICE_DAYS (or the age limit, if later). */
async function videosWarned(s: CleanupSettings, limit = 200): Promise<VideoRow[]> {
  if (!s.video_months) return [];
  const { data, error } = await getSupabase().from("meeting_recordings").select(VIDEO_COLS).eq("status", "ready").eq("keep", false).is("video_removed_at", null).not("drive_file_id", "is", null).not("cleanup_warned_at", "is", null).order("created_at").limit(limit);
  if (error) throw error;
  return (data ?? []).map((r) => shapeVideo(r as Record<string, unknown>));
}

interface FileRow {
  id: string;
  task_id: string;
  file_name: string;
  size_bytes: number;
  created_at: string;
  drive_file_id: string;
  preview_file_id: string | null;
  cleanup_warned_at: string | null;
  task: { number: number; title: string; status: string; status_since: string };
}

const FILE_COLS = "id, task_id, file_name, size_bytes, created_at, drive_file_id, preview_file_id, cleanup_warned_at, task:tasks!inner(number, title, status, status_since)";

/** Large files of tasks closed before `closedBefore` (candidates; the notice rules are applied by the caller). */
async function closedTaskFiles(s: CleanupSettings, closedBefore: Date, limit = 500): Promise<FileRow[]> {
  if (!s.file_months) return [];
  const { data, error } = await getSupabase()
    .from("task_attachments")
    .select(FILE_COLS)
    .gte("size_bytes", s.large_mb * 1024 * 1024)
    .not("drive_file_id", "is", null)
    .in("tasks.status", ["done", "cancelled"])
    .lt("tasks.status_since", closedBefore.toISOString())
    .order("created_at")
    .limit(limit);
  if (error) throw error;
  return (data ?? []).map((raw) => {
    const r = raw as Record<string, unknown>;
    const t = (Array.isArray(r.task) ? r.task[0] : r.task) as FileRow["task"];
    return { id: r.id as string, task_id: r.task_id as string, file_name: r.file_name as string, size_bytes: Number(r.size_bytes ?? 0), created_at: r.created_at as string, drive_file_id: r.drive_file_id as string, preview_file_id: (r.preview_file_id as string | null) ?? null, cleanup_warned_at: (r.cleanup_warned_at as string | null) ?? null, task: t };
  });
}

/** A notice counts only when given during the task's current closed spell. */
const noticeHolds = (f: FileRow) => !!f.cleanup_warned_at && Date.parse(f.cleanup_warned_at) >= Date.parse(f.task.status_since);

async function filesToWarn(s: CleanupSettings, now: Date): Promise<FileRow[]> {
  if (!s.file_months) return [];
  const rows = await closedTaskFiles(s, new Date(monthsBefore(now, s.file_months).getTime() + NOTICE_DAYS * DAY));
  return rows.filter((f) => !noticeHolds(f));
}

async function filesToRemove(s: CleanupSettings, now: Date): Promise<FileRow[]> {
  if (!s.file_months) return [];
  const rows = await closedTaskFiles(s, monthsBefore(now, s.file_months));
  const noticed = now.getTime() - NOTICE_DAYS * DAY;
  return rows.filter((f) => noticeHolds(f) && Date.parse(f.cleanup_warned_at!) <= noticed).slice(0, PER_RUN);
}

async function filesWarned(s: CleanupSettings, now: Date): Promise<FileRow[]> {
  if (!s.file_months) return [];
  // Warned ones are within NOTICE_DAYS of their limit (or past it).
  const rows = await closedTaskFiles(s, new Date(monthsBefore(now, s.file_months).getTime() + NOTICE_DAYS * DAY));
  return rows.filter(noticeHolds);
}

async function failedRecordings(now: Date, limit = PER_RUN) {
  const { data, error } = await getSupabase().from("meeting_recordings").select("id, name, size_bytes, drive_file_id, updated_at, meeting:meetings(id, title)").eq("status", "failed").lt("updated_at", new Date(now.getTime() - FAILED_DAYS * DAY).toISOString()).order("updated_at").limit(limit);
  if (error) throw error;
  return (data ?? []) as unknown as { id: string; name: string; size_bytes: number; drive_file_id: string | null; updated_at: string; meeting: { id: string; title: string } | null }[];
}

/* ------------------------------------------------------------------ leftover files */

export interface Orphan {
  id: string;
  name: string;
  size: number;
  createdTime: string;
  where: string;
}

/**
 * Files on the Drive no row points at. Throws on any failed read (an incomplete list of the
 * panel's files would make real files look like leftovers). `stop` is set by the safety stop.
 */
export async function findOrphans(now: Date): Promise<{ orphans: Orphan[]; scanned: number; stop: string | null }> {
  if (!driveConfigured()) return { orphans: [], scanned: 0, stop: "File storage isn't set up" };
  const sb = getSupabase();
  const known = new Set<string>();
  const read = async (table: string, cols: string[]) => {
    const { data, error } = await selectPaged<Record<string, unknown>>((a, b) => sb.from(table).select(cols.join(", ")).order("id").range(a, b) as never, 5_000_000);
    if (error) throw new Error(`Reading ${table}: ${error.message}`);
    for (const r of data) for (const c of cols) if (typeof r[c] === "string" && r[c]) known.add(r[c] as string);
  };
  await read("task_attachments", ["drive_file_id", "preview_file_id"]);
  await read("meeting_attachments", ["drive_file_id", "preview_file_id"]);
  await read("chat_attachments", ["drive_file_id", "preview_file_id"]);
  await read("meeting_recordings", ["drive_file_id"]);
  // (071) Public clips. Before the migration there is no table and no folder: nothing to look at.
  const clips = await sb.from("recording_clips").select("id").limit(1);
  if (clips.error && !clipsMissing(clips.error)) throw new Error(`Reading recording_clips: ${clips.error.message}`);
  if (!clips.error) await read("recording_clips", ["drive_file_id"]);

  const root = driveRootId();
  const places: { id: string; where: string; only?: (f: ListedFile) => boolean }[] = [];
  // Recordings are written at the drive's root, where people may keep their own files too: only audio / video there.
  if (root) places.push({ id: root, where: "Recordings", only: (f) => /^(video|audio)\//.test(f.mimeType) });
  for (const name of [ATTACHMENTS_FOLDER, MEETING_FILES_FOLDER, CHAT_FILES_FOLDER, PREVIEWS_FOLDER, ...(clips.error ? [] : [CLIPS_FOLDER])]) {
    const id = await findFolder(name);
    if (id) places.push({ id, where: name });
  }
  const before = now.getTime() - ORPHAN_MIN_AGE_DAYS * DAY;
  const orphans: Orphan[] = [];
  let scanned = 0;
  for (const p of places) {
    const files = (await listFolder(p.id)).filter((f) => f.byPanel && (!p.only || p.only(f)));
    scanned += files.length;
    for (const f of files) if (!known.has(f.id) && Date.parse(f.createdTime) < before) orphans.push({ id: f.id, name: f.name, size: f.size, createdTime: f.createdTime, where: p.where });
  }
  // Safety stop: leftovers are rare; a large share means something is off (e.g. rows missing) — touch nothing.
  const stop = orphans.length > ORPHAN_CAP || (scanned >= 20 && orphans.length > scanned * 0.3) ? `${orphans.length} of ${scanned} files look unused — too many to be leftovers, so nothing is removed. Please report this.` : null;
  orphans.sort((a, b) => a.createdTime.localeCompare(b.createdTime));
  return { orphans, scanned, stop };
}

/* ------------------------------------------------------------------ removals */

const label = (v: VideoRow) => `${v.meeting?.title ?? "Meeting"} — ${recordingLabel({ name: v.name, meeting: v.meeting ? { ...v.meeting, held_at: "", status: "open", series: null } : null })}`;

/** Claim, delete the file, finish (or give the claim back when the file couldn't be deleted). */
async function removeVideo(v: VideoRow, noticed: string): Promise<boolean> {
  const sb = getSupabase();
  const at = new Date().toISOString();
  const { data: claimed, error } = await sb.from("meeting_recordings").update({ video_removed_at: at }).eq("id", v.id).eq("keep", false).is("video_removed_at", null).lte("cleanup_warned_at", noticed).select("id");
  if (error) throw error;
  if (!claimed?.length) return false; // kept, removed or changed meanwhile
  try {
    const { data: shares } = await sb.from("recording_shares").select("permission_id").eq("recording_id", v.id);
    await Promise.all((shares ?? []).filter((s) => s.permission_id).map((s) => unshareFile(v.drive_file_id, s.permission_id as string).catch(() => undefined)));
    await deleteFile(v.drive_file_id);
  } catch (e) {
    await sb.from("meeting_recordings").update({ video_removed_at: null }).eq("id", v.id).eq("video_removed_at", at);
    throw e;
  }
  await sb.from("meeting_recordings").update({ drive_file_id: null, seek_index: null }).eq("id", v.id);
  await sb.from("recording_shares").delete().eq("recording_id", v.id);
  await closeTopicsWithoutVideo(v.id).catch(() => undefined);
  return true;
}

/** A run cut off between the claim and the end: rows marked removed that still point at a file. */
async function finishHalfRemoved(): Promise<void> {
  const sb = getSupabase();
  const { data } = await sb.from("meeting_recordings").select("id, drive_file_id").not("video_removed_at", "is", null).not("drive_file_id", "is", null).lt("video_removed_at", new Date(Date.now() - 3_600_000).toISOString()).limit(PER_RUN);
  for (const r of data ?? []) {
    try {
      await deleteFile(r.drive_file_id as string);
      await sb.from("meeting_recordings").update({ drive_file_id: null, seek_index: null }).eq("id", r.id);
      await sb.from("recording_shares").delete().eq("recording_id", r.id);
    } catch (e) {
      console.error("[storage] finishing a removed video:", e);
    }
  }
}

async function removeTaskFile(f: FileRow): Promise<boolean> {
  const sb = getSupabase();
  // The task must still be in the same closed spell (not reopened since the list was read).
  const { data: t, error } = await sb.from("tasks").select("status, status_since").eq("id", f.task_id).maybeSingle();
  if (error) throw error;
  if (!t || !["done", "cancelled"].includes(t.status as string) || t.status_since !== f.task.status_since) return false;
  await deleteFile(f.drive_file_id);
  if (f.preview_file_id) await deleteFile(f.preview_file_id).catch(() => undefined);
  const { error: tErr } = await sb.from("task_removed_files").upsert({ attachment_id: f.id, task_id: f.task_id, file_name: f.file_name, size_bytes: f.size_bytes, uploaded_at: f.created_at, reason: "cleanup" }, { onConflict: "attachment_id", ignoreDuplicates: true });
  if (tErr) throw tErr;
  const { error: dErr } = await sb.from("task_attachments").delete().eq("id", f.id);
  if (dErr) throw dErr;
  return true;
}

/* ------------------------------------------------------------------ notices */

async function sendNotices(s: CleanupSettings, now: Date): Promise<{ videos: number; files: number }> {
  const sb = getSupabase();
  const at = now.toISOString();
  const day = istDate(new Date(now.getTime() + NOTICE_DAYS * DAY).toISOString());
  const videos: VideoRow[] = [];
  for (const v of await videosToWarn(s, now)) {
    const { data } = await sb.from("meeting_recordings").update({ cleanup_warned_at: at }).eq("id", v.id).is("cleanup_warned_at", null).eq("keep", false).select("id");
    if (data?.length) videos.push(v);
  }
  const files: FileRow[] = [];
  for (const f of await filesToWarn(s, now)) {
    let q = sb.from("task_attachments").update({ cleanup_warned_at: at }).eq("id", f.id);
    q = f.cleanup_warned_at ? q.eq("cleanup_warned_at", f.cleanup_warned_at) : q.is("cleanup_warned_at", null);
    const { data } = await q.select("id");
    if (data?.length) files.push(f);
  }
  const bytes = (n: { size_bytes: number }[]) => fmtBytes(n.reduce((a, b) => a + b.size_bytes, 0));
  // The person who recorded: their own videos.
  const byRecorder = new Map<string, VideoRow[]>();
  for (const v of videos) if (v.recorded_by) byRecorder.set(v.recorded_by, [...(byRecorder.get(v.recorded_by) ?? []), v]);
  for (const [uid, list] of byRecorder) {
    const what = list.length === 1 ? `The video of your recording “${label(list[0])}” (${bytes(list)})` : `The videos of ${list.length} of your recordings (${bytes(list)})`;
    await notifyUsers({ userIds: [uid], kind: "storage.cleanup", title: "Old recording videos", message: `${what} will be removed on ${day} to save space (older than ${s.video_months} months). Action items, decisions and topics stay. Download it before then, or ask an admin to keep it.`, url: "/recordings" });
  }
  // Admins: one line with everything.
  if (videos.length || files.length) {
    const parts = [videos.length ? `${videos.length} recording video${videos.length === 1 ? "" : "s"} (${bytes(videos)})` : "", files.length ? `${files.length} large file${files.length === 1 ? "" : "s"} of closed tasks (${bytes(files)})` : ""].filter(Boolean);
    await notifyUsers({ userIds: await adminIds(), kind: "storage.cleanup", title: "Storage cleanup next week", message: `On ${day} the storage cleanup removes ${parts.join(" and ")}. To keep a recording, press Keep on it; to change the rules, open Settings → Storage.`, url: "/settings#storage" });
  }
  return { videos: videos.length, files: files.length };
}

/* ------------------------------------------------------------------ the run */

export interface CleanupRunResult {
  ran: boolean;
  reason?: string;
  notices?: { videos: number; files: number };
  videos?: number;
  files?: number;
  failed?: number;
  orphans?: number;
  orphanStop?: string | null;
  freed?: number;
}

/** Always-on tidying that touches no file: check-in markers of closed tasks (#7). */
export async function tidyClosedTaskNudges(): Promise<void> {
  const sb = getSupabase();
  const { data, error } = await sb.from("task_nudges").select("task_id, task:tasks!inner(status)").in("task.status", ["done", "cancelled"]).limit(1000);
  if (error || !data?.length) return;
  await sb.from("task_nudges").delete().in("task_id", data.map((r) => r.task_id as string));
}

/**
 * The nightly run (from the store-check cron). Claims the night first, so a retried or doubled cron
 * call does nothing twice. `deadline`: stop starting new removals after this time (ms epoch).
 */
export async function runStorageCleanup(deadline: number, now = new Date()): Promise<CleanupRunResult> {
  const hour = Number(new Date(now.getTime() + 5.5 * 3_600_000).toISOString().slice(11, 13));
  if (hour < 1 || hour >= 7) return { ran: false, reason: "only at night" };
  await tidyClosedTaskNudges().catch((e) => console.error("[storage] nudges:", e));
  const s = await readCleanupSettings();
  if (!s) return { ran: false, reason: "065 not applied" };
  if (!s.enabled) return { ran: false, reason: "off" };
  if (!driveConfigured()) return { ran: false, reason: "no file storage" };
  const sb = getSupabase();
  const { data: mine, error: cErr } = await sb.rpc("storage_claim", { p_key: "storage_cleanup_day", p_value: istToday() });
  if (cErr || mine !== true) return { ran: false, reason: cErr ? cErr.message : "already ran tonight" };

  const out: CleanupRunResult = { ran: true, videos: 0, files: 0, failed: 0, orphans: 0, freed: 0 };
  const log = (summary: string, metadata: Record<string, unknown>) => logActivity({ action: "storage.cleanup", entityType: "settings", actor: { email: "system" }, summary, metadata });
  const time = () => Date.now() < deadline;

  await finishHalfRemoved();
  // Removals first (their notices went out a week ago), then this night's notices.
  const noticed = new Date(now.getTime() - NOTICE_DAYS * DAY).toISOString();
  for (const v of await videosToRemove(s, now)) {
    if (!time()) break;
    try {
      if (await removeVideo(v, noticed)) {
        out.videos!++;
        out.freed! += v.size_bytes;
        await log(`Storage cleanup: removed the video of “${label(v)}” (${fmtBytes(v.size_bytes)}) — older than ${s.video_months} months`, { recording_id: v.id, bytes: v.size_bytes });
      }
    } catch (e) {
      console.error("[storage] video:", v.id, e);
    }
  }
  for (const f of await filesToRemove(s, now)) {
    if (!time()) break;
    try {
      if (await removeTaskFile(f)) {
        out.files!++;
        out.freed! += f.size_bytes;
        await log(`Storage cleanup: removed ${f.file_name} (${fmtBytes(f.size_bytes)}) from ${taskRef(f.task.number)} — closed over ${s.file_months} months ago`, { task_id: f.task_id, bytes: f.size_bytes });
      }
    } catch (e) {
      console.error("[storage] task file:", f.id, e);
    }
  }
  for (const r of await failedRecordings(now)) {
    if (!time()) break;
    try {
      if (r.drive_file_id) await deleteFile(r.drive_file_id);
      const { data } = await sb.from("meeting_recordings").delete().eq("id", r.id).eq("status", "failed").select("id");
      if (data?.length) {
        out.failed!++;
        await log(`Storage cleanup: removed a failed recording of “${r.meeting?.title ?? "a meeting"}”`, { bytes: Number(r.size_bytes ?? 0) });
      }
    } catch (e) {
      console.error("[storage] failed recording:", r.id, e);
    }
  }
  if (time()) out.notices = await sendNotices(s, now).catch((e) => (console.error("[storage] notices:", e), { videos: 0, files: 0 }));

  // Once a month: leftover files.
  const month = istToday().slice(0, 7);
  if (time() && deadline - Date.now() > 60_000) {
    const { data: sweep } = await sb.rpc("storage_claim", { p_key: "storage_sweep_month", p_value: month });
    if (sweep === true) {
      try {
        const { orphans, stop } = await findOrphans(now);
        out.orphanStop = stop;
        if (stop) {
          console.error("[storage] leftover sweep stopped:", stop);
          await log(`Storage cleanup: leftover sweep stopped — ${stop}`, { stop });
        } else {
          let gone = 0, bytes = 0;
          for (const o of orphans) {
            if (!time()) break;
            try {
              await deleteFile(o.id);
              gone++;
              bytes += o.size;
            } catch (e) {
              console.error("[storage] leftover:", o.id, e);
            }
          }
          out.orphans = gone;
          out.freed! += bytes;
          if (gone) await log(`Storage cleanup: removed ${gone} leftover file${gone === 1 ? "" : "s"} nothing in the panel used (${fmtBytes(bytes)})`, { files: gone, bytes });
          // Cut short by time: let tomorrow night carry on.
          if (gone < orphans.length) await sb.rpc("storage_claim", { p_key: "storage_sweep_month", p_value: `${month}-again` });
        }
      } catch (e) {
        console.error("[storage] leftover sweep:", e);
        await sb.rpc("storage_claim", { p_key: "storage_sweep_month", p_value: `${month}-retry` });
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ Settings -> Storage */

export interface StorageUsage {
  recordings: { count: number; bytes: number };
  videosRemoved: { count: number; bytes: number };
  taskFiles: { count: number; bytes: number };
  removedTaskFiles: { count: number; bytes: number };
  meetingFiles: { count: number; bytes: number };
  chatFiles: { count: number; bytes: number };
}

export interface PreviewItem {
  id: string;
  kind: "video" | "file" | "failed";
  title: string;
  detail: string;
  bytes: number;
  /** When it goes (IST date); null = with tonight's run. */
  on: string | null;
  href: string;
}

async function sum(table: string): Promise<{ count: number; bytes: number }> {
  const sb = getSupabase();
  const { data, error } = await selectPaged<{ size_bytes: number }>((a, b) => sb.from(table).select("size_bytes").order("id").range(a, b) as never, 5_000_000);
  if (error) throw new Error(error.message);
  return { count: data.length, bytes: data.reduce((n, r) => n + Number(r.size_bytes ?? 0), 0) };
}

export async function storageUsage(): Promise<StorageUsage> {
  const sb = getSupabase();
  const recs = await selectPaged<{ size_bytes: number; status: string; drive_file_id: string | null; video_removed_at?: string | null }>((a, b) => sb.from("meeting_recordings").select("size_bytes, status, drive_file_id, video_removed_at").order("id").range(a, b) as never, 5_000_000);
  if (recs.error) throw new Error(recs.error.message);
  const live = recs.data.filter((r) => !r.video_removed_at);
  const gone = recs.data.filter((r) => !!r.video_removed_at);
  const removed = await selectPaged<{ size_bytes: number }>((a, b) => sb.from("task_removed_files").select("size_bytes").order("attachment_id").range(a, b) as never, 5_000_000);
  const [taskFiles, meetingFiles, chatFiles] = await Promise.all([sum("task_attachments"), sum("meeting_attachments"), sum("chat_attachments")]);
  const tally = (rows: { size_bytes: number }[]) => ({ count: rows.length, bytes: rows.reduce((n, r) => n + Number(r.size_bytes ?? 0), 0) });
  return { recordings: tally(live), videosRemoved: tally(gone), taskFiles, removedTaskFiles: removed.error ? { count: 0, bytes: 0 } : tally(removed.data), meetingFiles, chatFiles };
}

/**
 * What the rules would do, without doing anything: items already noticed (with their day), items
 * whose notice goes out with the next run, and failed recordings that go with it.
 */
export async function cleanupPreview(s: CleanupSettings, now = new Date()): Promise<{ upcoming: PreviewItem[]; next: PreviewItem[] }> {
  const vItem = (v: VideoRow, on: string | null): PreviewItem => ({ id: v.id, kind: "video", title: label(v), detail: `Recorded ${istDate(v.created_at)}`, bytes: v.size_bytes, on, href: v.meeting ? `/meetings/${v.meeting.id}` : "/recordings" });
  const fItem = (f: FileRow, on: string | null): PreviewItem => ({ id: f.id, kind: "file", title: f.file_name, detail: `${taskRef(f.task.number)} ${f.task.title} · closed ${istDate(f.task.status_since)}`, bytes: f.size_bytes, on, href: `/tasks/${f.task_id}` });
  const dayOf = (warned: string, limitAt: number) => istDate(new Date(Math.max(Date.parse(warned) + NOTICE_DAYS * DAY, limitAt)).toISOString());
  const upcoming: PreviewItem[] = [];
  if (s.video_months) for (const v of await videosWarned(s)) upcoming.push(vItem(v, dayOf(v.cleanup_warned_at!, monthsBeforeInverse(v.created_at, s.video_months))));
  if (s.file_months) for (const f of await filesWarned(s, now)) upcoming.push(fItem(f, dayOf(f.cleanup_warned_at!, monthsBeforeInverse(f.task.status_since, s.file_months))));
  const next: PreviewItem[] = [];
  const firstDay = istDate(new Date(now.getTime() + (NOTICE_DAYS + 1) * DAY).toISOString());
  for (const v of await videosToWarn(s, now)) next.push(vItem(v, firstDay));
  for (const f of await filesToWarn(s, now)) next.push(fItem(f, firstDay));
  for (const r of await failedRecordings(now, 200)) next.push({ id: r.id, kind: "failed", title: `${r.meeting?.title ?? "Meeting"} — failed recording`, detail: `Failed ${istDate(r.updated_at)}`, bytes: Number(r.size_bytes ?? 0), on: null, href: r.meeting ? `/meetings/${r.meeting.id}` : "/recordings" });
  return { upcoming, next };
}

/** The moment something dated `iso` becomes `months` old. */
function monthsBeforeInverse(iso: string, months: number): number {
  const d = new Date(iso);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.getTime();
}
