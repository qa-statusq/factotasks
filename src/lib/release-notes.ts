import { getSupabase } from "./supabase";
import { generateJson, geminiConfigured, GeminiError } from "./gemini";
import { embedded } from "./users";
import { PLATFORM_META } from "./domain";

/**
 * "What's new" notes for a store listing, written from the DONE tasks linked to a version
 * (releases.store_notes, migration 058). Gemini words them for users: short bullets, no internal
 * names or task numbers. Without Gemini (or when it fails) the notes are the task titles as a plain
 * bullet list. Generated once, then edited by hand; the "is live" chat line carries them.
 */

export const STORE_NOTES_MAX = 4000;
/** Google Play's "What's new" limit; App Store allows 4000. */
export const PLAY_NOTES_MAX = 500;
const MAX_BULLETS = 8;
const BULLET = "• ";

export interface NotesTask {
  number: number;
  title: string;
  description: string | null;
  type: string;
}

export interface StoreNotes {
  notes: string | null;
  updated_at: string | null;
  by: string | null;
}

/** 058 not applied yet: the column / function isn't there. Everything then stays quiet. */
export function isMissingSchema(e: unknown): boolean {
  const c = (e as { code?: string } | null)?.code;
  return c === "42703" || c === "PGRST204" || c === "PGRST202" || c === "42P01" || c === "42883";
}

/** One bullet line: no task numbers, no trailing full stop, first letter capitalised. */
function tidyLine(s: string): string {
  const t = s
    .replace(/^\s*(?:[-*•·]|\d+[.)])\s*/, "")
    .replace(/\(?\bT-\d+\b\)?:?/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .replace(/[.;,]+$/, "");
  return t ? t[0].toUpperCase() + t.slice(1) : "";
}

/** Bullets as stored text, cut to fit `max` characters (whole bullets only). */
export function joinBullets(lines: string[], max = STORE_NOTES_MAX): string {
  const out: string[] = [];
  let len = 0;
  for (const raw of lines) {
    const l = tidyLine(raw);
    if (!l || out.includes(BULLET + l)) continue;
    const add = (out.length ? 1 : 0) + BULLET.length + l.length;
    if (len + add > max) break;
    out.push(BULLET + l);
    len += add;
    if (out.length >= MAX_BULLETS) break;
  }
  return out.join("\n");
}

/** The no-AI notes: the task titles, as bullets (bug fixes first collapsed into one line when many). */
export function fallbackNotes(tasks: NotesTask[], max = STORE_NOTES_MAX): string {
  const bugs = tasks.filter((t) => t.type === "bug");
  const rest = tasks.filter((t) => t.type !== "bug");
  const titles = rest.map((t) => t.title);
  if (!bugs.length) return joinBullets(titles, max);
  if (bugs.length > 3 || titles.length + bugs.length > MAX_BULLETS) return joinBullets([...titles.slice(0, MAX_BULLETS - 1), "Bug fixes and small improvements"], max);
  return joinBullets([...titles, ...bugs.map((t) => t.title)], max);
}

const SYSTEM = [
  "You write the \"What's new\" text for a mobile app's store listing (Google Play / App Store), from the list of work finished in this version.",
  `Write at most ${MAX_BULLETS} short bullets, each one plain sentence of at most about 15 words, for the app's USERS: what they can now do, or what works better.`,
  "Group related items into one bullet. Put the most useful changes first. Many small fixes become one bullet like \"Bug fixes and performance improvements\".",
  "Leave out work users never see: internal testing, builds, store uploads, research, code clean-up, analytics, team names, people's names, ticket or task numbers (T-123), server or library names.",
  "Simple, friendly English. No marketing words (never \"seamless\", \"robust\", \"exciting\", \"leverage\"), no emojis, no markdown, no bullet symbols, no full stop at the end of a bullet.",
  "Never invent a feature or detail that the list does not say.",
].join("\n");

/** The Gemini notes (throws GeminiError when it can't). */
async function aiNotes(appName: string, platform: "android" | "ios", tasks: NotesTask[]): Promise<string> {
  const max = platform === "android" ? PLAY_NOTES_MAX : STORE_NOTES_MAX;
  const list = tasks
    .slice(0, 80)
    .map((t) => `- [${t.type}] ${t.title}${t.description?.trim() ? ` — ${t.description.trim().replace(/\s+/g, " ").slice(0, 300)}` : ""}`)
    .join("\n");
  const out = await generateJson<{ bullets?: unknown }>(
    [{ text: `App: ${appName} (${PLATFORM_META[platform].label}).${platform === "android" ? ` Keep the whole text under ${PLAY_NOTES_MAX} characters.` : ""}\nFinished in this version:\n${list}` }],
    {
      system: SYSTEM,
      schema: { type: "object", properties: { bullets: { type: "array", items: { type: "string" } } }, required: ["bullets"] },
      temperature: 0.3,
      maxOutputTokens: 1024,
      attemptMs: 20_000,
      deadline: Date.now() + 40_000,
    }
  );
  const bullets = Array.isArray(out.bullets) ? out.bullets.filter((b): b is string => typeof b === "string") : [];
  const text = joinBullets(bullets, max);
  if (!text) throw new GeminiError("The AI gave no notes", 502);
  return text;
}

/** The DONE tasks of a version (shipped in it, or marked done), cancelled ones never. */
export async function doneTasksOf(releaseId: string): Promise<NotesTask[]> {
  const { data, error } = await getSupabase().from("task_targets").select("released_at, task:tasks(number, title, description, type, status)").eq("release_id", releaseId);
  if (error) throw error;
  const seen = new Set<number>();
  const out: NotesTask[] = [];
  for (const r of data || []) {
    const t = embedded<NotesTask & { status: string }>(r.task);
    if (!t || t.status === "cancelled" || seen.has(t.number)) continue;
    if (t.status !== "done" && !r.released_at) continue;
    seen.add(t.number);
    out.push({ number: t.number, title: t.title, description: t.description, type: t.type });
  }
  return out.sort((a, b) => a.number - b.number);
}

/** Write notes from the tasks: Gemini when set up, else (or on failure) the titles. */
export async function writeNotes(appName: string, platform: "android" | "ios", tasks: NotesTask[]): Promise<{ notes: string; ai: boolean }> {
  const max = platform === "android" ? PLAY_NOTES_MAX : STORE_NOTES_MAX;
  if (geminiConfigured()) {
    try {
      return { notes: await aiNotes(appName, platform, tasks), ai: true };
    } catch (e) {
      console.error("[release-notes] AI:", e instanceof GeminiError ? `${e.status} ${e.message}` : e);
    }
  }
  return { notes: fallbackNotes(tasks, max), ai: false };
}

/** The saved notes of a release; null when none (or 058 isn't applied). */
export async function readStoreNotes(releaseId: string): Promise<StoreNotes | null> {
  const { data, error } = await getSupabase().from("releases").select("store_notes, store_notes_at, store_notes_by").eq("id", releaseId).maybeSingle();
  if (error) {
    if (isMissingSchema(error)) return null;
    throw error;
  }
  if (!data) return null;
  return { notes: (data.store_notes as string | null) ?? null, updated_at: (data.store_notes_at as string | null) ?? null, by: (data.store_notes_by as string | null) ?? null };
}

/** Save (or clear, with null). Returns false when 058 isn't applied. */
export async function saveStoreNotes(releaseId: string, notes: string | null, by: string | null): Promise<{ saved: boolean; updated_at: string | null }> {
  const updated_at = notes ? new Date().toISOString() : null;
  const { error } = await getSupabase().from("releases").update({ store_notes: notes, store_notes_at: updated_at, store_notes_by: notes ? by : null }).eq("id", releaseId);
  if (error) {
    if (isMissingSchema(error)) return { saved: false, updated_at: null };
    throw error;
  }
  return { saved: true, updated_at };
}

/** The "is live" chat line, with the notes under it when there are any. */
export function liveAnnouncement(appName: string, version: string, platform: "android" | "ios", notes: string | null | undefined): string {
  const head = `🚀 ${appName} ${version} is live on ${PLATFORM_META[platform].label}`;
  const body = notes?.trim();
  return body ? `${head}\nWhat's new:\n${body}` : head;
}
