import { NextResponse } from "next/server";
import { getSupabase } from "@/lib/supabase";
import { USER_BRIEF_COLS, embedded, embeddedUser } from "@/lib/users";
import type { Recording, RecordingShare } from "@/lib/types";

export const RECORDING_SELECT = `id, meeting_id, name, mime, size_bytes, duration_sec, status, drive_file_id, upload_uri, recorded_by, created_at, updated_at, recorder:users!meeting_recordings_recorded_by_fkey(${USER_BRIEF_COLS}), meeting:meetings(id, title, held_at, status, series:meeting_series(id, name, color)), transcript:recording_transcripts(status)`;
export const SHARE_SELECT = `id, recording_id, email, permission_id, message, created_at, sharer:users!recording_shares_shared_by_fkey(${USER_BRIEF_COLS})`;

export interface RecordingRow extends Recording {
  upload_uri: string | null;
  recorded_by: string | null;
}

export function shapeRecording(r: Record<string, unknown>): RecordingRow {
  return {
    id: r.id as string,
    meeting_id: r.meeting_id as string,
    name: r.name as string,
    mime: r.mime as string,
    size_bytes: Number(r.size_bytes ?? 0),
    duration_sec: (r.duration_sec as number | null) ?? null,
    status: r.status as Recording["status"],
    drive_file_id: (r.drive_file_id as string | null) ?? null,
    upload_uri: (r.upload_uri as string | null) ?? null,
    recorded_by: (r.recorded_by as string | null) ?? null,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
    recorder: embeddedUser(r.recorder),
    meeting: shapeMeetingRef(r.meeting),
    transcript_status: embedded<{ status: Recording["transcript_status"] }>(r.transcript)?.status ?? null,
    shares: [],
  };
}

function shapeMeetingRef(v: unknown): Recording["meeting"] {
  const m = embedded<{ id: string; title: string; held_at: string; status: "open" | "finalized"; series?: unknown }>(v);
  if (!m) return null;
  return { id: m.id, title: m.title, held_at: m.held_at, status: m.status, series: embedded<{ id: string; name: string; color: string }>(m.series) ?? null };
}

/** The Drive file is "<meeting title> — Recording 2.webm"; the panel shows "Recording 2". */
export function recordingLabel(r: Pick<Recording, "name" | "meeting">): string {
  let base = r.name.replace(/\.(webm|weba|mp4|m4a|mkv|ogg)$/i, "");
  const title = r.meeting?.title;
  if (title && base.startsWith(`${title} — `)) base = base.slice(title.length + 3);
  return base || "Recording";
}

/** The file name on Drive for a panel label. */
export function recordingFileName(title: string | null | undefined, label: string, ext: string): string {
  return `${title ? `${title} — ` : ""}${label}${ext}`;
}

export function shapeShare(r: Record<string, unknown>): RecordingShare {
  return {
    id: r.id as string,
    email: r.email as string,
    message: (r.message as string | null) ?? null,
    created_at: r.created_at as string,
    sharer: embeddedUser(r.sharer),
  };
}

/** What the panel shows: never the upload session. */
export function publicRecording(r: RecordingRow): Recording {
  const { upload_uri: _u, recorded_by: _b, ...rest } = r;
  void _u;
  void _b;
  return rest;
}

/**
 * (065) The storage-cleanup state of listed recordings: kept, the notice's day, the video removed.
 * Read on its own and allowed to fail, so the lists work before migration 065 is run.
 */
export async function withCleanupState<T extends Recording>(recs: T[]): Promise<T[]> {
  if (!recs.length) return recs;
  const { data, error } = await getSupabase().from("meeting_recordings").select("id, keep, cleanup_warned_at, video_removed_at").in("id", recs.map((r) => r.id));
  if (error || !data) return recs;
  const by = new Map(data.map((r) => [r.id as string, r]));
  return recs.map((r) => {
    const c = by.get(r.id);
    return c ? { ...r, keep: !!c.keep, cleanup_warned_at: (c.cleanup_warned_at as string | null) ?? null, video_removed_at: (c.video_removed_at as string | null) ?? null } : r;
  });
}

export async function loadRecording(id: string): Promise<RecordingRow | null> {
  const { data } = await getSupabase().from("meeting_recordings").select(RECORDING_SELECT).eq("id", id).maybeSingle();
  return data ? shapeRecording(data as unknown as Record<string, unknown>) : null;
}

export async function loadShares(recordingId: string): Promise<RecordingShare[]> {
  const { data } = await getSupabase().from("recording_shares").select(SHARE_SELECT).eq("recording_id", recordingId).order("created_at", { ascending: true });
  return ((data ?? []) as unknown as Record<string, unknown>[]).map(shapeShare);
}

/** Only admins manage a recording (rename, share, delete); the people of its series watch it. */
export function canManage(u: { role: string }): boolean {
  return u.role === "admin";
}

/** Who may push bytes into a recording's upload: an admin, or whoever started it. */
export function canUpload(u: { uid: string; role: string }, r: RecordingRow): boolean {
  return u.role === "admin" || r.recorded_by === u.uid;
}

export function notConfigured(): NextResponse {
  // Built here, not with lib/api's fail(): client components import this file's formatters,
  // and lib/api pulls in server-only modules (the error log, request context).
  return NextResponse.json({ error: "Recording isn't set up on this server yet" }, { status: 503 });
}

/** Seconds → "00:12:34" (always hours, for the live recording clock). */
export function fmtClock(s: number | null | undefined): string {
  const n = Math.max(0, Math.floor(s ?? 0));
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const sec = n % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

/** Seconds → "1:02:35" or "12:07". */
export function fmtDuration(s: number | null | undefined): string {
  if (s == null || !Number.isFinite(s)) return "—";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}
