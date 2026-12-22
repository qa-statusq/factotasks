/**
 * A recording moment shared in a chat. It travels as ordinary text — "▶ <title>" and the recording's own
 * link on the last line — so it needs no column, still opens anywhere, and the chat draws it as a card.
 */
export interface SharedMoment {
  /** What was written above it. */
  note: string;
  title: string;
  recordingId: string;
  at: number;
  /** Where the point ends; null on moments shared before it was kept (the card then uses the next point). */
  to: number | null;
  /** The whole recording: its address carries no time. */
  whole?: boolean;
}
/** What the card shows, for people who may open the recording. */
export interface MomentCard {
  id: string;
  meeting: string;
  held_at: string;
  duration: number | null;
  audio: boolean;
  /** The storage cleanup removed the video. */
  gone: boolean;
  /** When each point starts, in seconds. */
  points: number[];
}

const RE = /(?:^|\n)(?:▶ ([^\n]+)\n)?https?:\/\/[^\s/]+\/recordings\?play=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:&t=(\d{1,6}))?(?:&to=(\d{1,6}))?\s*$/i;

export function momentIn(body: string): SharedMoment | null {
  const m = RE.exec(body);
  if (!m) return null;
  const at = Number(m[3] ?? 0);
  const to = Number(m[4] ?? 0);
  const part = { note: body.slice(0, m.index).trim(), title: m[1]?.trim() || "Recording", recordingId: m[2].toLowerCase() };
  return m[3] === undefined ? { ...part, at: 0, to: null, whole: true } : { ...part, at, to: to > at ? to : null };
}

export function momentBody(m: SharedMoment, origin: string): string {
  const title = m.title.replace(/\s+/g, " ").trim().slice(0, 300) || "Recording";
  return `${m.note.trim() ? `${m.note.trim()}\n` : ""}▶ ${title}\n${origin}/recordings?play=${m.recordingId}${m.whole ? "" : `&t=${Math.max(0, Math.floor(m.at))}${m.to && m.to > m.at ? `&to=${Math.floor(m.to)}` : ""}`}`;
}

/** One line for lists, quotes and notifications: the card's title without its long address (also when cut short). */
export function flatBody(body: string): string {
  return body.replace(/\s*https?:\/\/[^\s/]+\/recordings\?play=\S*/g, (_, at: number) => (at === 0 ? "▶ Recording" : "")).replace(/\s+/g, " ").trim();
}
