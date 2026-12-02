import { getSupabase } from "./supabase";
import { USER_BRIEF_COLS, embeddedUser, embedded } from "./users";
import type { Meeting, MeetingSeries } from "./types";
import { istDate } from "./time";
import { SHARED_ORDER_ID, NO_APPS_ID } from "./meeting-agenda";

export const MEETING_SELECT = `id, title, held_at, notes, status, finalized_at, created_at, series_id, app_ids, auto_close, series:meeting_series(id, name, color, banner_at), creator:users!meetings_created_by_fkey(${USER_BRIEF_COLS}), meeting_notes(count)`;

export function shapeMeeting(r: Record<string, unknown>): Meeting {
  const counts = r.meeting_notes as { count: number }[] | undefined;
  return {
    id: r.id as string,
    title: r.title as string,
    held_at: r.held_at as string,
    notes: (r.notes as string | null) ?? null,
    status: r.status as Meeting["status"],
    finalized_at: (r.finalized_at as string | null) ?? null,
    created_at: r.created_at as string,
    created_by: embeddedUser(r.creator),
    note_count: counts?.[0]?.count ?? 0,
    auto_close: (r.auto_close as boolean | null) ?? null,
    series_id: (r.series_id as string | null) ?? null,
    series: embedded<{ id: string; name: string; color: string; banner_at?: string | null }>(r.series),
    app_ids: (r.app_ids as string[] | null) ?? [],
  };
}

export const SERIES_SELECT = "id, name, color, app_ids, app_order, auto_close, recur_weekday, recur_time, banner_at, created_at";
export const SERIES_NAME_MAX = 60;

export function shapeSeries(r: Record<string, unknown>): MeetingSeries {
  return { id: r.id as string, name: r.name as string, color: r.color as string, app_ids: (r.app_ids as string[] | null) ?? [], app_order: (r.app_order as string[] | null) ?? [], auto_close: (r.auto_close as boolean | null) ?? true, recur_weekday: (r.recur_weekday as number | null) ?? null, recur_time: (r.recur_time as string | null) ?? null, banner_at: (r.banner_at as string | null) ?? null, created_at: r.created_at as string };
}

/** (036) The weekly schedule in a create / edit body: both set, or both cleared. */
export function parseRecur(b: Record<string, unknown>): { recur_weekday: number | null; recur_time: string | null } | { error: string } | null {
  if (!("recur_weekday" in b) && !("recur_time" in b)) return null;
  if (b.recur_weekday == null || b.recur_weekday === "") return { recur_weekday: null, recur_time: null };
  const d = Number(b.recur_weekday);
  if (!Number.isInteger(d) || d < 1 || d > 7) return { error: "Pick a day of the week" };
  const t = typeof b.recur_time === "string" ? b.recur_time.trim() : "";
  if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(t)) return { error: "Pick the meeting time" };
  return { recur_weekday: d, recur_time: t };
}

/** "Weekly sync · 21 Oct 2026" — the default title for a new meeting. */
export function defaultTitle(heldAt: Date, seriesName = "Weekly sync"): string {
  return `${seriesName} · ${istDate(heldAt.toISOString())}`;
}

export async function loadMeeting(id: string) {
  const { data } = await getSupabase().from("meetings").select("id, title, held_at, status, created_by, series_id, app_ids").eq("id", id).maybeSingle();
  return data;
}

/** The series to use when a caller doesn't name one: the oldest, created on demand. */
export async function ensureDefaultSeries(createdBy: string | null): Promise<MeetingSeries> {
  const sb = getSupabase();
  const { data } = await sb.from("meeting_series").select(SERIES_SELECT).order("created_at").limit(1).maybeSingle();
  if (data) return shapeSeries(data as Record<string, unknown>);
  const { data: made, error } = await sb.from("meeting_series").insert({ name: "Weekly sync", created_by: createdBy }).select(SERIES_SELECT).single();
  if (error || !made) throw error ?? new Error("Couldn't create the default series");
  return shapeSeries(made as Record<string, unknown>);
}

/** A scope list as stored: "no apps" stands alone (never mixed with real apps). */
export function normalizeScope(ids: string[]): string[] {
  return ids.includes(NO_APPS_ID) ? [NO_APPS_ID] : ids;
}

/**
 * A member's copy of a meeting's or series' scope: only the apps they may see,
 * `scoped` saying whether it is limited at all (an empty list alone would read
 * as "every app"), and the presentation order without other apps (the
 * "Across apps" marker stays). Admins get rows unchanged.
 */
export function scopeForMember<T extends { app_ids: string[]; app_order?: string[] }>(row: T, allowed: string[] | null): T & { scoped?: boolean } {
  if (allowed === null) return row;
  const order = row.app_order?.filter((id) => allowed.includes(id) || id === SHARED_ORDER_ID);
  // The "no apps" marker is not an app: everyone keeps it, so the label reads "No apps".
  return { ...row, scoped: row.app_ids.length > 0, app_ids: row.app_ids.filter((id) => allowed.includes(id) || id === NO_APPS_ID), ...(order ? { app_order: order } : {}) };
}
