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
/** Work users never see: never offered to the AI, never in the no-AI notes. */
const INTERNAL_TYPES = new Set(["qa", "release", "research", "marketing"]);
/** The notes when nothing in the version is visible to users (or only fixes too small to name). */
export const GENERIC_NOTE = "Bug fixes and performance improvements";
const userFacing = (tasks: NotesTask[]) => tasks.filter((t) => !INTERNAL_TYPES.has(t.type));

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
  /** Written by the AI and not edited since (063 store_notes_ai; false without 063). */
  ai: boolean;
}

/** 063 not applied: releases.store_notes_ai is missing (everything else still works). */
const noAiColumn = (e: unknown) => isMissingSchema(e) && /store_notes_ai/.test((e as { message?: string }).message ?? "");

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
  const seen = userFacing(tasks);
  if (!seen.length) return joinBullets([GENERIC_NOTE], max);
  const bugs = seen.filter((t) => t.type === "bug");
  const rank = (t: NotesTask) => (t.type === "feature" ? 0 : t.type === "improvement" || t.type === "design" ? 1 : 2);
  const rest = seen.filter((t) => t.type !== "bug").sort((a, b) => rank(a) - rank(b));
  const titles = rest.map((t) => t.title);
  if (!bugs.length) return joinBullets(titles, max);
  if (bugs.length > 3 || titles.length + bugs.length > MAX_BULLETS) return joinBullets([...titles.slice(0, MAX_BULLETS - 1), GENERIC_NOTE], max);
  return joinBullets([...titles, ...bugs.map((t) => t.title)], max);
}

const SYSTEM = [
  "You write the \"What's new\" text of a mobile app's store listing (Google Play / App Store) from the work finished in this version. The same rules hold for every app, so all apps' notes read alike.",
  "Readers are the app's USERS (employees, managers, customers), not developers. Say what they can now do, or what now works better, in their words.",
  `At most ${MAX_BULLETS} bullets, each ONE plain sentence of 4 to 14 words.`,
  "Order: new features first, then improvements, then fixes. Merge related items into one bullet; never two bullets about the same thing.",
  "Features and improvements start with the thing or a verb: \"Apply for leave from the home screen\", \"Faster loading of attendance reports\".",
  "Lead with the benefit, then where, in natural word order. Never chain screen or field names: name the area in everyday words, or join at most two with \"and\" (\"Captcha now fills in automatically when you sign in to your passbook\", not \"Captcha auto fills on passbook profile service history UAN and password screens\"). Keep proper terms like UAN, PF, OTP as they are.",
  "Every bullet must read as a correct, complete English sentence: articles and small words included (\"an updated\", never \"a updated\"), nothing telegraphic.",
  "One task never becomes more than one bullet, however many screens it touches.",
  "Never open with \"Enjoy\", \"Experience\", \"Discover\" or \"Introducing\": state the change itself (\"The passbook has a new, simpler design\").",
  "A fix the user would notice is written as the result, never the bug's cause: \"Payslips now download correctly on Android 15\", not \"Fixed null pointer in payslip API\".",
  "Small or technical fixes are not listed one by one: they become ONE last bullet, exactly \"Bug fixes and performance improvements\".",
  "Leave out everything users never see: testing, builds, store uploads, research, refactoring, code clean-up, analytics, logging, crash reporting set-up, libraries, servers, APIs, team or people's names, task numbers (T-123), version numbers.",
  "Plain, friendly English, even when the work list mixes in Gujarati or Hindi. No marketing words (never seamless, robust, exciting, leverage, enhanced experience), no emojis, no markdown, no bullet symbols, no full stop at the end.",
  "Never invent a feature, screen, number or detail that the list does not say. When unsure what a task means for users, fold it into the bug-fix bullet instead of guessing.",
  "If nothing in the list is visible to users, return the single bullet \"Bug fixes and performance improvements\".",
].join("\n");

/** The Gemini notes (throws GeminiError when it can't). */
async function aiNotes(appName: string, platform: "android" | "ios", tasks: NotesTask[]): Promise<string> {
  const max = platform === "android" ? PLAY_NOTES_MAX : STORE_NOTES_MAX;
  const seen = userFacing(tasks);
  if (!seen.length) return joinBullets([GENERIC_NOTE], max);
  const list = seen
    .slice(0, 80)
    .map((t) => `- [${t.type}] ${t.title}${t.description?.trim() ? ` — ${t.description.trim().replace(/\s+/g, " ").slice(0, 300)}` : ""}`)
    .join("\n");
  const out = await generateJson<{ bullets?: unknown }>(
    [{ text: `App: ${appName} (${PLATFORM_META[platform].label}).${platform === "android" ? ` Keep the whole text under ${PLAY_NOTES_MAX} characters.` : ""}\nFinished in this version:\n${list}` }],
    {
      system: SYSTEM,
      schema: { type: "object", properties: { bullets: { type: "array", items: { type: "string" } } }, required: ["bullets"] },
      temperature: 0.2,
      maxOutputTokens: 1024,
      attemptMs: 20_000,
      deadline: Date.now() + 40_000,
    }
  );
  const bullets = Array.isArray(out.bullets) ? out.bullets.filter((b): b is string => typeof b === "string") : [];
  return joinBullets(bullets.length ? bullets : [GENERIC_NOTE], max);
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
const AI_NOTES_CAP_MS = 45_000;

export async function writeNotes(appName: string, platform: "android" | "ios", tasks: NotesTask[]): Promise<{ notes: string; ai: boolean }> {
  const max = platform === "android" ? PLAY_NOTES_MAX : STORE_NOTES_MAX;
  if (geminiConfigured()) {
    try {
      // Hard cap on top of the AI's own deadline: past it the titles are used, so the email never waits on the AI.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const capped = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("AI notes took too long")), AI_NOTES_CAP_MS); });
      try {
        return { notes: await Promise.race([aiNotes(appName, platform, tasks), capped]), ai: true };
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      console.error("[release-notes] AI:", e instanceof GeminiError ? `${e.status} ${e.message}` : e);
    }
  }
  return { notes: fallbackNotes(tasks, max), ai: false };
}

/** The saved notes of a release; null when none (or 058 isn't applied). */
export async function readStoreNotes(releaseId: string): Promise<StoreNotes | null> {
  const sb = getSupabase();
  let res = await sb.from("releases").select("store_notes, store_notes_at, store_notes_by, store_notes_ai").eq("id", releaseId).maybeSingle();
  if (res.error && noAiColumn(res.error)) res = await sb.from("releases").select("store_notes, store_notes_at, store_notes_by").eq("id", releaseId).maybeSingle();
  const { data, error } = res;
  if (error) {
    if (isMissingSchema(error)) return null;
    throw error;
  }
  if (!data) return null;
  const d = data as Record<string, unknown>;
  return { notes: (d.store_notes as string | null) ?? null, updated_at: (d.store_notes_at as string | null) ?? null, by: (d.store_notes_by as string | null) ?? null, ai: d.store_notes_ai === true && !!d.store_notes };
}

/** Save (or clear, with null); `ai` = written by the AI (a hand edit saves false). Returns false when 058 isn't applied. */
export async function saveStoreNotes(releaseId: string, notes: string | null, by: string | null, ai = false): Promise<{ saved: boolean; updated_at: string | null }> {
  const updated_at = notes ? new Date().toISOString() : null;
  const row = { store_notes: notes, store_notes_at: updated_at, store_notes_by: notes ? by : null };
  let { error } = await getSupabase().from("releases").update({ ...row, store_notes_ai: !!notes && ai }).eq("id", releaseId);
  if (error && noAiColumn(error)) ({ error } = await getSupabase().from("releases").update(row).eq("id", releaseId));
  if (error) {
    if (isMissingSchema(error)) return { saved: false, updated_at: null };
    throw error;
  }
  return { saved: true, updated_at };
}

/**
 * The version's notes, written now when it has none (on release, before the chat post and the email).
 * Never overwrites notes someone saved meanwhile; null when 058 is missing or nothing could be written.
 */
export async function ensureStoreNotes(releaseId: string): Promise<string | null> {
  const sb = getSupabase();
  const { data: r, error } = await sb.from("releases").select("platform, store_notes, app:apps(name)").eq("id", releaseId).maybeSingle();
  if (error) {
    if (isMissingSchema(error)) return null;
    throw error;
  }
  if (!r) return null;
  if ((r.store_notes as string | null)?.trim()) return r.store_notes as string;
  const tasks = await doneTasksOf(releaseId);
  if (!tasks.length) return null;
  const platform = r.platform as "android" | "ios";
  const { notes, ai } = await writeNotes(embedded<{ name: string }>(r.app)?.name ?? "", platform, tasks);
  if (!notes) return null;
  const row = { store_notes: notes, store_notes_at: new Date().toISOString(), store_notes_by: null };
  const put1 = await sb.from("releases").update({ ...row, store_notes_ai: ai }).eq("id", releaseId).is("store_notes", null).select("store_notes");
  const { data: put } = put1.error && noAiColumn(put1.error) ? await sb.from("releases").update(row).eq("id", releaseId).is("store_notes", null).select("store_notes") : put1;
  if (put?.length) return notes;
  // Someone saved notes while these were being written: theirs win.
  const { data: now } = await sb.from("releases").select("store_notes").eq("id", releaseId).maybeSingle();
  return (now?.store_notes as string | null) ?? notes;
}

/** "AI summary" (AI-written, untouched) or the name of the person who saved them by hand; null = neither. */
export async function notesLabel(n: Pick<StoreNotes, "notes" | "ai" | "by"> | null): Promise<{ ai: boolean; reviewedBy: string | null }> {
  if (!n?.notes) return { ai: false, reviewedBy: null };
  if (n.ai) return { ai: true, reviewedBy: null };
  if (!n.by) return { ai: false, reviewedBy: null };
  const { data } = await getSupabase().from("users").select("first_name, last_name, email").eq("id", n.by).maybeSingle();
  const name = data ? [data.first_name, data.last_name].filter(Boolean).join(" ").trim() || (data.email as string).split("@")[0] : null;
  return { ai: false, reviewedBy: name };
}

/** The "is live" chat line, with the notes under it when there are any. */
export function liveAnnouncement(appName: string, version: string, platform: "android" | "ios", notes: string | null | undefined): string {
  const head = `🚀 ${appName} ${version} is live on ${PLATFORM_META[platform].label}`;
  const body = notes?.trim();
  return body ? `${head}\nWhat's new:\n${body}` : head;
}
