import { createHash } from "node:crypto";
import { topicScore, topicTerms } from "@/lib/ask";
import { safeText } from "@/lib/safe-text";

/** One decision heard in a meeting recording (the recording's own words). */
export interface Decision {
  id: string;
  text: string;
  /** The app it is about, as the recording named it; null = general. */
  app: string | null;
  recording_id: string;
  /** Seconds from the recording's start where it was discussed (from the time index), when known. */
  at: number | null;
  meeting: { id: string; title: string; held_at: string; series: { name: string; color: string } | null } | null;
}

export interface TopicMark {
  at: number;
  topic: string;
  said?: string | null;
}

/**
 * Where in the recording a decision was talked about: the time-index entry sharing the most words with it.
 * Needs real overlap (at least two of its words, or half of them for a short one) — else null, never a guess.
 */
export function decisionMoment(text: string, topics: TopicMark[] | null | undefined): number | null {
  if (!topics?.length) return null;
  const terms = topicTerms(text, []);
  if (!terms.main.length) return null;
  const need = Math.max(2, Math.ceil(terms.main.length * 0.35)) * 1.5;
  let best: { at: number; s: number } | null = null;
  for (const t of topics) {
    if (!Number.isFinite(t.at)) continue;
    const s = topicScore(terms, t.topic ?? "", t.said ?? null);
    if (s >= need && (!best || s > best.s)) best = { at: t.at, s };
  }
  return best ? Math.max(0, Math.floor(best.at)) : null;
}

type ItemLike = { kind?: unknown; text?: unknown; app?: unknown };

/** The decisions of one recording's action items, once each (same words = same decision). */
export function decisionsOf(recordingId: string, items: unknown, topics: TopicMark[] | null, meeting: Decision["meeting"]): Decision[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: Decision[] = [];
  for (const raw of items as ItemLike[]) {
    if (raw?.kind !== "decision" || typeof raw.text !== "string") continue;
    const text = safeText(raw.text).replace(/\s+/g, " ").trim().slice(0, 500);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: `${recordingId.slice(0, 8)}-${createHash("sha1").update(key).digest("hex").slice(0, 12)}`,
      text: /[.!?]$/.test(text) ? text : `${text}.`,
      app: typeof raw.app === "string" && raw.app.trim() ? raw.app.trim().slice(0, 80) : null,
      recording_id: recordingId,
      at: decisionMoment(text, topics),
      meeting,
    });
  }
  return out;
}
