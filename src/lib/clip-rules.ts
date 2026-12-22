/** Rules of a public clip, shared by the browser and the server (071 recording_clips). */
export const CLIP_MAX_SEC = 5 * 60;
export const CLIP_MIN_SEC = 3;
export const CLIP_DAYS = [7, 30, 90, 0] as const;
export const CLIP_TITLE_MAX = 200;

export interface ClipAsk {
  title: string;
  from: number;
  to: number;
  /** How long the link works; 0 = until it is turned off. */
  days: number;
  /** The whole recording (072), not a part. */
  whole: boolean;
}

/** What the browser asked for, cleaned; a string is what is wrong with it. */
export function cleanClipAsk(raw: unknown, durationSec: number | null): ClipAsk | string {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const title = typeof o.title === "string" ? o.title.replace(/\s+/g, " ").trim().slice(0, CLIP_TITLE_MAX) : "";
  if (!title) return "Write a title for the public page";
  const days = Number(o.days);
  if (!(CLIP_DAYS as readonly number[]).includes(days)) return "Pick how long the link works";
  if (o.whole === true) return { title, from: 0, to: Math.max(1, Math.floor(durationSec ?? 0)), days, whole: true };
  const from = Number(o.from);
  const to = Number(o.to);
  if (typeof o.from !== "number" || typeof o.to !== "number" || !Number.isFinite(from) || !Number.isFinite(to) || from < 0) return "Pick the part to share";
  if (to - from < CLIP_MIN_SEC) return `Pick at least ${CLIP_MIN_SEC} seconds`;
  if (to - from > CLIP_MAX_SEC + 0.5) return `A public clip can be up to ${CLIP_MAX_SEC / 60} minutes`;
  if (durationSec && to > durationSec + 2) return "That part is past the end of the recording";
  return { title, from, to, days, whole: false };
}

/** "45 seconds", "1 min 15 sec", "42 min", "1 hr 8 min". */
export function clipLength(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s >= 600) {
    const m = Math.round(s / 60);
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)} hr${m % 60 ? ` ${m % 60} min` : ""}`;
  }
  if (s < 60) return `${s} second${s === 1 ? "" : "s"}`;
  return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} sec` : ""}`;
}

/** Where a point ends: where the next one starts (a minute when none is known), never over the longest clip or the recording. */
export function pointEnd(points: readonly number[], at: number, total: number | null): number {
  let next = Infinity;
  for (const p of points) if (Number.isFinite(p) && p > at + 4 && p < next) next = p;
  const last = total && total > at ? total : at + 60;
  const end = Math.floor(Math.min(next === Infinity ? (points.length ? last : at + 60) : next, last, at + CLIP_MAX_SEC));
  return Math.max(end, at + CLIP_MIN_SEC);
}
