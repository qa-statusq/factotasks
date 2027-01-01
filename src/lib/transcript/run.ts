import { getSupabase } from "@/lib/supabase";
import { streamFile, DriveError } from "@/lib/google-drive";
import { readSeekIndex, buildSeekIndex } from "@/lib/recording-index";
import { generateJson, uploadFile, deleteFile, geminiModel, nextQuotaReset, GeminiError, type GeminiPart } from "@/lib/gemini";
import type { RecordingTopic, RecordingTranscript, TranscriptActionItem } from "@/lib/types";
import { parseHead, extractOpus, rangeFor, type OpusTrack } from "./webm-opus";
import { muxOggOpus, makeOpusHead, isOpusHead } from "./ogg";
import { LANGUAGE } from "./language";
import { heardOwners, heardSpeaker, readItem, withoutOwner } from "./owners";
import { matchPeople, matchPerson } from "@/lib/person-match";
import { safeText } from "@/lib/safe-text";
import { LIMITS, TASK_TYPES, type TaskType } from "@/lib/domain";

/**
 * A recording's ACTION ITEMS — not a word-for-word transcript: what someone was told to do, what
 * someone said will be done, new tasks and decisions, as short English points whatever language
 * (Gujarati / Hindi / English) was spoken.
 *
 * The recording is cut into 4-minute pieces, listened to four at a time (one Gemini request each,
 * spread over the API keys). For each the model first writes down what was said, sentence by sentence
 * (never saved: it only makes it listen to everything), then the topics and the points. 18-minute
 * pieces without that step gave 5-8 points each and passed over the small remarks.
 * Then one small text request says which points are the same; the code puts those together, so no
 * point can get lost there (skipped for a one-piece meeting, or when it fails).
 * A 1-hour meeting = 15 requests in rounds of four + 1 (the free tier: 20 a day per model and key).
 * Only the full models listen; a "lite" one is used when they stayed busy for LITE_AFTER tries.
 *
 * Every request has a time budget; a busy or slow model hands over to the next model at once
 * (lib/gemini), and a request that still fails is retried by the next unit (counted, MAX_TRIES).
 * The meeting's apps, people and open tasks are given as context, so names and products come out
 * right. Units are driven by any open admin tab (components/transcript-runner) and, with no tab
 * open, by the 30-minute cron — nobody has to keep a page open.
 */
/** 4 minutes: short enough to be written down in full, long enough to keep the number of requests low. */
export const PIECE_SEC = 240;
/** A piece also hears this much of the next one, so a point said across the cut is heard whole. */
const OVERLAP_SEC = 12;
/** Pieces listened to at the same time in one request. */
const PARALLEL = 4;
/** Longest wait for one model's answer on one piece before the next model is asked. */
const ATTEMPT_MS = 100_000;
/** Tries per part before it stops with a clear message (a try = one request on that part). */
const MAX_TRIES = 12;
/** From this try on a "lite" model may answer too, so a job always ends. */
const LITE_AFTER = 10;
/**
 * When Google is crowded every ask costs a request of the day's allowance and brings nothing: after a
 * failed try fewer parts are asked at once, and the next try waits longer (45 s … 10 min).
 */
export const partsAtOnce = (tryNo: number) => (tryNo <= 1 ? PARALLEL : tryNo === 2 ? 2 : 1);
export const busyWaitSec = (tryNo: number) => Math.min(600, 45 * 2 ** Math.max(0, tryNo - 1));
/** Each request finishes (and saves) inside this — well within the hosting's request limit (300 s). */
const REQUEST_BUDGET_MS = 210_000;
/** Audio up to this size goes inline with the request; larger goes through the Files API. */
const INLINE_MAX = 14 * 1024 * 1024;

type Item = TranscriptActionItem;
interface Piece {
  i: number;
  items?: Item[];
  /** The model's short English gist of that part (context for the merge; never shown). */
  gist?: string;
  /** What was discussed when (seconds from the RECORDING's start). Missing on parts made before topics. */
  topics?: RecordingTopic[];
  /** Topic-only listens that failed (older recordings): after TOPIC_TRIES the part is given up (topics: []). */
  tt?: number;
  /** Format: 2 = owners and apps checked against the meeting. Older parts are done again. */
  v?: number;
  /** Rows made before action-items-only carried a transcript text: they are started over. */
  text?: string;
}
interface Row {
  recording_id: string;
  status: "running" | "done" | "failed";
  piece_sec: number;
  piece_count: number;
  pieces: Piece[];
  summary: string | null;
  action_items: Item[];
  error: string | null;
  model: string | null;
  created_by: string | null;
  updated_at: string;
}
const COLS = "recording_id, status, piece_sec, piece_count, pieces, summary, action_items, error, model, created_by, updated_at";

export interface TranscribableRecording {
  id: string;
  name: string;
  mime: string;
  drive_file_id: string;
  duration_sec: number;
  meetingTitle: string | null;
  meetingId: string | null;
}

export class TranscriptError extends Error {
  constructor(message: string, public status = 422) {
    super(message);
  }
}

/** A database write that didn't go through: passing (retried as a try), never the end of the job. */
class SaveError extends Error {}

const safeItem = (a: Item): Item => ({ ...a, text: safeText(a.text), ...(a.title !== undefined ? { title: safeText(a.title) } : {}), ...(a.description !== undefined ? { description: safeText(a.description) } : {}), owner: a.owner ? safeText(a.owner) : null, ...(a.owner_said ? { owner_said: safeText(a.owner_said) } : {}), due: a.due ? safeText(a.due) : null, app: a.app ? safeText(a.app) : null });

const PIECE_FORMAT = 2;
/** A part made under the current rules (older ones carried unchecked owners and app prefixes). */
const current = (p: Piece) => Array.isArray(p.items) && (p.v ?? 1) >= PIECE_FORMAT;

/** `error` while RUNNING holds the current try: "[try 2/part 1] message" (the UI shows it as a retry note). */
const TRY_RE = /^\[try (\d+)\/part (-?\d+)\]\s*(.*)$/s;
function tryInfo(error: string | null): { n: number; part: number; message: string } | null {
  const m = error ? TRY_RE.exec(error) : null;
  return m ? { n: Number(m[1]), part: Number(m[2]), message: m[3] } : null;
}
/** `error` while paused for the day: "[paused until 2026-11-28T08:05:00.000Z] message" — not a try, nothing is sent until then. */
const PAUSE_RE = /^\[paused until ([^\]]+)\]/;
function pausedUntil(error: string | null): number | null {
  const m = error ? PAUSE_RE.exec(error) : null;
  const t = m ? Date.parse(m[1]) : NaN;
  return Number.isFinite(t) ? t : null;
}
const istClock = (ms: number) => new Date(ms).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", day: "numeric", month: "short" });

/** Every part's topics in time order; null while any part still lacks them (not indexed yet). */
function allTopics(pieces: Piece[], count: number): RecordingTopic[] | null {
  if (pieces.filter((p) => Array.isArray(p.topics)).length < count) return null;
  return pieces.flatMap((p) => p.topics ?? []).sort((a, b) => a.at - b.at);
}

/**
 * (061) The whole recording's topics in their own column, so a search reads a few KB instead of every
 * part's points. Written once every part has its topics; null = not indexed yet. Quietly skipped
 * before 061 (the search then reads the parts).
 */
async function syncTopicsColumn(id: string, pieces: Piece[], count: number): Promise<void> {
  const topics = allTopics(pieces, count);
  const { error } = await getSupabase().from("recording_transcripts").update({ topics }).eq("recording_id", id);
  if (error && !/topics/.test(error.message)) console.error("[transcript] saving the topic list failed:", error.message);
}

/**
 * The video is gone (storage cleanup): no part can be listened to again, so the topic list is closed
 * with whatever the parts already have — otherwise the old-topics pass would wait on it forever.
 * Only fills an empty column (061); quietly does nothing before 061 or when there is no list.
 */
export async function closeTopicsWithoutVideo(id: string): Promise<void> {
  const sb = getSupabase();
  const { data, error } = await sb.from("recording_transcripts").select("pieces, topics").eq("recording_id", id).maybeSingle();
  if (error || !data || data.topics != null) return;
  const topics = ((data.pieces ?? []) as Piece[]).flatMap((p) => p.topics ?? []).sort((a, b) => a.at - b.at);
  await sb.from("recording_transcripts").update({ topics }).eq("recording_id", id).is("topics", null);
}

/** Points so far (while running: the pieces' points in order; once done: the merged list). */
export function shapeTranscript(r: Row): RecordingTranscript {
  const t = r.status === "running" ? tryInfo(r.error) : null;
  const pause = r.status === "running" ? pausedUntil(r.error) : null;
  const pieces = [...(r.pieces ?? [])].sort((a, b) => a.i - b.i);
  const merge = r.piece_count > 1 ? 1 : 0; // the final list of a several-part meeting
  const retry = (m: string) => m.replace(/\s*—\s*it will try again\.?$/i, "");
  return {
    recording_id: r.recording_id,
    status: r.status,
    piece_sec: r.piece_sec,
    total: r.piece_count + merge,
    done: Math.min(r.piece_count, pieces.filter(current).length) + (r.status === "done" ? merge : 0),
    action_items: (r.status === "done" ? (Array.isArray(r.action_items) ? r.action_items : []) : pieces.filter(current).flatMap((p) => p.items ?? [])).map(readItem),
    topics: allTopics(pieces, r.piece_count)?.map((t) => ({ ...t, who: heardSpeaker(t.who) })) ?? null,
    error: r.status === "running" ? null : r.error,
    note:
      pause && pause > Date.now()
        ? `Google's free AI allowance for today is used up — it continues by itself after ${istClock(pause)} (India time). Nothing is lost.`
        : t && t.message
          ? `${retry(t.message)} — ${t.n > 1 ? `trying ${t.part < 0 ? "the final list" : `part ${t.part + 1}`} again (try ${t.n} of ${MAX_TRIES})` : "it will try again"}`
          : null,
    updated_at: r.updated_at,
  };
}

export async function loadTranscript(recordingId: string): Promise<Row | null> {
  const { data, error } = await getSupabase().from("recording_transcripts").select(COLS).eq("recording_id", recordingId).maybeSingle();
  if (error) throw new TranscriptError("Action items aren't set up in the database yet (run migration 041)", 503);
  return (data as Row | null) ?? null;
}

/** Create (or reset) the row: piece count from the recording's length. */
export async function startTranscript(rec: TranscribableRecording, uid: string): Promise<Row> {
  if (!/webm|matroska/i.test(rec.mime)) throw new TranscriptError("Action items work for recordings made in Chrome or Edge (this one was recorded in another browser's format)");
  const piece_count = Math.max(1, Math.ceil(rec.duration_sec / PIECE_SEC));
  const row = { recording_id: rec.id, status: "running", piece_sec: PIECE_SEC, piece_count, pieces: [], summary: null, action_items: [], error: null, model: geminiModel(), created_by: uid };
  const { data, error } = await getSupabase().from("recording_transcripts").upsert(row, { onConflict: "recording_id" }).select(COLS).single();
  if (error || !data) throw new TranscriptError("Couldn't start", 500);
  await syncTopicsColumn(rec.id, [], piece_count);
  return data as Row;
}

/* ---------------- audio ---------------- */

/** Parsed heads per stored file (a few bytes each), so a piece costs no extra head read. */
const heads = new Map<string, OpusTrack>();

async function readHead(fileId: string): Promise<OpusTrack> {
  const known = heads.get(fileId);
  if (known) return known;
  for (const size of [256 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024]) {
    const r = await streamFile(fileId, `bytes=0-${size - 1}`);
    const bytes = new Uint8Array(await r.arrayBuffer());
    const parsed = parseHead(bytes);
    if (!parsed) throw new TranscriptError("This recording has no sound track to listen to");
    if ("info" in parsed) {
      if (heads.size > 200) heads.clear();
      heads.set(fileId, parsed.info);
      return parsed.info;
    }
    if (bytes.length < size) break; // the whole file was read and still no cluster
  }
  throw new TranscriptError("This recording's file couldn't be read");
}

/** One piece of the recording as an Ogg Opus file (null when that stretch holds no sound). */
async function pieceAudio(rec: TranscribableRecording, i: number, total: number, pieceSec: number, overlapSec = 0): Promise<Uint8Array | null> {
  const info = await readHead(rec.drive_file_id);
  const t0 = i * pieceSec * 1000;
  const t1 = i === total - 1 ? Number.POSITIVE_INFINITY : ((i + 1) * pieceSec + overlapSec) * 1000;
  // Read only this piece's bytes, found through the recording's seek index (built once if missing).
  const seek = await readSeekIndex(rec.id);
  let index = seek.index;
  if (seek.available && !index) index = await buildSeekIndex({ id: rec.id, drive_file_id: rec.drive_file_id, mime: rec.mime });
  let start = info.firstCluster;
  let end: number | null = null;
  if (index && !("none" in index)) ({ start, end } = rangeFor(index.points, index.segmentData, index.firstCluster, info.timecodeScale, t0, t1));
  const r = await streamFile(rec.drive_file_id, `bytes=${start}-${end ?? ""}`);
  if (!r.body) throw new TranscriptError("This recording's file couldn't be read");
  const { packets } = await extractOpus(r.body, info, t0, t1);
  if (!packets.length) return null;
  const head = isOpusHead(info.codecPrivate) ? info.codecPrivate : makeOpusHead(info.channels);
  return muxOggOpus(head, packets);
}

/* ---------------- prompts ---------------- */

const NO_APPS = "00000000-0000-4000-8000-000000000002";

/** The meeting the recording belongs to: its people (who may own a point), its apps, its open tasks. */
interface MeetingInfo {
  /** Full names of the meeting's people: its series members (or a one-time meeting's people) + active admins. */
  people: string[];
  /** The apps this meeting covers (its scope). */
  apps: string[];
  /** Prompt text: open task titles already on the meeting. */
  tasksText: string;
}
const infoCache = new Map<string, { at: number; info: MeetingInfo }>();
const fullName = (u: { first_name?: string | null; last_name?: string | null }) => [u.first_name, u.last_name].filter(Boolean).join(" ").trim();

async function meetingInfo(meetingId: string | null): Promise<MeetingInfo> {
  const empty: MeetingInfo = { people: [], apps: [], tasksText: "" };
  if (!meetingId) return empty;
  const hit = infoCache.get(meetingId);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.info;
  const sb = getSupabase();
  let info = empty;
  try {
    const { data: m } = await sb.from("meetings").select("id, series_id, status, app_ids, series:meeting_series(app_ids)").eq("id", meetingId).maybeSingle();
    if (m) {
      const series = (Array.isArray(m.series) ? m.series[0] : m.series) as { app_ids?: string[] } | null;
      // The scope the meeting runs with (an open series meeting follows its series), as in meeting_pack.
      const scope = ((m.status === "finalized" || !series ? m.app_ids : series.app_ids) ?? []) as string[];
      const [members, admins, apps, pack] = await Promise.all([
        m.series_id
          ? sb.from("meeting_series_members").select("user:users(first_name, last_name, is_active)").eq("series_id", m.series_id as string)
          : sb.from("meeting_members").select("user:users(first_name, last_name, is_active)").eq("meeting_id", meetingId),
        sb.from("users").select("first_name, last_name").eq("role", "admin").eq("is_active", true),
        scope.includes(NO_APPS) ? Promise.resolve({ data: [] as { name: string }[] }) : scope.length ? sb.from("apps").select("name").in("id", scope) : sb.from("apps").select("name").neq("status", "archived"),
        sb.rpc("meeting_pack", { p_meeting: meetingId, p_user: null }),
      ]);
      const people = new Set<string>();
      for (const r of (members.data ?? []) as { user: unknown }[]) {
        const u = (Array.isArray(r.user) ? r.user[0] : r.user) as { first_name?: string; last_name?: string; is_active?: boolean } | null;
        if (u && u.is_active !== false && fullName(u)) people.add(fullName(u));
      }
      for (const u of admins.data ?? []) if (fullName(u)) people.add(fullName(u));
      const titles = (((pack.data ?? {}) as { pending?: { title?: string }[] }).pending ?? []).map((t) => t.title).filter((x): x is string => !!x).slice(0, 40).map((t) => t.replace(/\s+/g, " ").slice(0, 90));
      info = {
        people: [...people],
        apps: ((apps.data ?? []) as { name: string }[]).map((a) => a.name).filter(Boolean),
        tasksText: titles.length ? `Open tasks already on this meeting (use the same wording when a point is about one of them):\n- ${titles.join("\n- ")}` : "",
      };
    }
  } catch {
    info = empty;
  }
  if (infoCache.size > 100) infoCache.clear();
  infoCache.set(meetingId, { at: Date.now(), info });
  return info;
}


const RULES = [
  "Write each point in clear, professional, plain English — complete sentences, neutral tone, everyday words the whole team understands (no fancy or formal vocabulary, no slang). Translate the MEANING of what was said, not word by word, and keep the team's own English terms exactly as spoken (screen names, report names, feature names, product words).",
  "Give each point enough context to be understood in ONE read by someone who was not in the meeting: WHAT exactly, WHERE (which screen, report, module or app), and the condition, reason or expected result when it was said. Slightly detailed, never padded.",
  'One point = one thing to do or one decision. Specific and complete: start a task with a verb ("Add Gujarati and Hindi translations to the Play Store listing of InOut"); state a decision plainly with its reason when one was given ("Rotational shift will not be added for now, as no client has asked for it").',
  'Keep exact numbers, prices, versions and dates. No filler: no "discussed", "talked about", "it was mentioned", no greetings, no explanations. Do NOT start the text with an app name, and never write WHO will do it in text, title or description: "<name> will release the build" is wrong, "Release the build" is right (the person goes only in owner).',
  "owner_said, then owner: you hear voices but do NOT know whose they are. A person owns a task only when their NAME is spoken for it: called by name and given it (\"<name>bhai, tame joi lejo\"), or named as the one who will do it (\"<name> kari deshe\"). First write owner_said: those exact words, in Latin letters, with the spoken name in them. Then owner: that person, written exactly as in the people list below; several people named for it = all of them, comma-separated. When someone only says \"I will do it\" / \"kari daish\" / \"tame kari lejo\" and no name is spoken, or the person isn't in the list, BOTH are null. Never fill in the person who leads the meeting, talks most or presents. It is normal that most tasks have no owner.",
  "app: ONLY when the point is clearly about one specific app that was named for it, and that app is in the meeting's app list below; write it exactly as in the list. A point about several apps, the team, marketing in general, or anything unclear: null. Never put an app on every point.",
  'due: the deadline as said ("Friday", "18 Dec", "next meeting"), else null.',
  'kind: "task" for something to do (an instruction, "X will do Y", a new task, a follow-up); "decision" for something decided or agreed.',
  'A task also gets: title = the task\'s title: one clear line of about 8-14 words, starting with a verb and naming what AND where (the screen, report, module or feature), so it is understood without the description; no full stop, not starting with a person or app name; description = 2-4 short, professional sentences a teammate who missed the meeting understands in one read: what exactly has to be done or changed, where, the reason or condition, and the expected result or who provides what — only details that were said, nothing padded or guessed; "" only when nothing more was said; type = feature (new screen/option/function), bug (something broken), improvement (change something that works), design, qa (testing), release (build, store upload), research (compare, explore, decide), marketing, or other; scope = "app" only when the work changes that app itself so it ships in its next release, else "general" (research, testing, design, documents, server or panel work, follow-ups). A decision: title and description "", type "other", scope "general".',
];

/** The time index: written first, so the points are picked from an understood meeting. */
const TOPIC_RULES = [
  "First write `topics`: EVERY topic discussed in this part, in the order it came up (about one every minute or so; a new topic whenever the subject changes).",
  "- at: when that topic STARTS in this audio, as MM:SS counted from the start of THIS audio part. Be as exact as you can: it is used to jump the recording to that moment.",
  "- topic: 3-8 simple English words naming it, keeping the team's own terms (\"5 star rating prompt in InOut\", \"Play Store listing screenshots\").",
  "- said: 1-2 short English sentences with what was actually said, asked, agreed or decided, with numbers, apps, screens and names as spoken — someone searching later must find it by its words. Start with the subject itself, never with \"The team discussed\".",
  "- who: \"Sir\" or \"Madam\" when the person making the main point is addressed that way there; else null. Never a name: you cannot recognise voices.",
];

function topicsSystem(info: MeetingInfo): string {
  return ["You listen to a recorded meeting of a mobile app team in India and write its time index.", ...LANGUAGE, ...TOPIC_RULES, "Skip silence and small talk.", ...contextLines(info, false)].filter(Boolean).join("\n");
}

/** The AI's topics → clean ones with times from the RECORDING's start (inside this part). */
function cleanTopics(raw: unknown, offset: number, length: number): RecordingTopic[] {
  const list = (raw as { topics?: unknown } | null)?.topics;
  if (!Array.isArray(list)) return [];
  const out: RecordingTopic[] = [];
  for (const t of list.slice(0, 80)) {
    if (!t || typeof t !== "object") continue;
    const o = t as Record<string, unknown>;
    const topic = safeText(String(o.topic ?? "")).trim().slice(0, 120);
    const said = safeText(String(o.said ?? "")).trim().slice(0, 500);
    if (!topic && !said) continue;
    const sec = clockSeconds(o.at);
    // Heard in the overlap: it is the next part's topic.
    if (sec !== null && sec >= length + 1 && sec <= length + OVERLAP_SEC + 5 && length >= 60) continue;
    const who = heardSpeaker(typeof o.who === "string" ? safeText(o.who) : null);
    out.push({ at: offset + Math.max(0, Math.min(length, sec ?? 0)), topic: topic || said.slice(0, 60), said, who });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** "12:34", "1:02:03", "754" (seconds) → seconds; null when unreadable. */
export function clockSeconds(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.max(0, Math.round(v));
  const s = String(v ?? "").trim();
  if (/^\d+$/.test(s)) return Number(s);
  const m = /^(?:(\d+):)?(\d{1,3}):(\d{1,2})(?:\.\d+)?$/.exec(s);
  if (!m) return null;
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}
const topicsGist = (ts: RecordingTopic[]) => ts.map((t) => `- ${t.topic}: ${t.said}${t.who ? ` (${t.who})` : ""}`).join("\n").slice(0, 4000);

function contextLines(info: MeetingInfo, withTasks = true): string[] {
  return [
    info.people.length ? `The meeting's people (the ONLY possible owners): ${info.people.join(", ")}.` : "No people list: owner is always null.",
    info.apps.length ? `The meeting's apps (the ONLY possible apps): ${info.apps.join(", ")}.` : "No app list: app is always null.",
    withTasks ? info.tasksText : "",
  ].filter(Boolean);
}

function pieceSystem(info: MeetingInfo): string {
  return [
    "You listen to a recorded meeting of a mobile app team in India.",
    ...LANGUAGE,
    "First write `heard`: EVERYTHING that is said in this part, in order, sentence by sentence, as plain English. Skip nothing, however short: the small remarks are the ones that get lost. Write [unclear] where you can't hear; never guess.",
    ...TOPIC_RULES.map((l, i) => (i ? l : l.replace("First write", "Then write"))),
    "Last, go through `heard` line by line and pick out EVERY one of these, however small or passing (a button's place, a colour, a field to hide, a list to make, something to check or send):",
    '- tasks someone was told to do, or said they will do ("you need to…", "this will be done…", "karvanu che", "karna hai"),',
    "- new tasks or follow-ups that came up,",
    "- decisions that were taken.",
    "Ignore only what has nothing to act on: small talk, greetings, pure status reports, repetition.",
    "Every line where someone is asked, agrees, plans, promises or decides something becomes a point of its own; several small changes said together are several points. An idea that was turned down is a decision (\"… will not be done for now\"). How something works today, an opinion or a question nobody answered is not a point. Return an empty list ONLY when the part is silent or truly has nothing to act on.",
    ...RULES,
    "If nothing in this part qualifies, return an empty list of items.",
    ...contextLines(info),
  ]
    .filter(Boolean)
    .join("\n");
}

// (No length limits: Google refuses them as "too many states". A runaway answer is caught as cut off.)
const ITEM_PROPS = {
  kind: { type: "STRING", enum: ["task", "decision"] },
  text: { type: "STRING", description: "One simple English sentence with its context (what, where)." },
  app: { type: "STRING", nullable: true, description: "Exactly one app name from the list, or null." },
  owner: { type: "STRING", nullable: true, description: "The name(s) from the list, comma-separated when several people were given the task, or null." },
  owner_said: { type: "STRING", nullable: true, description: "The words spoken in the meeting that name the owner and give them the task, in Latin letters; null when no name was said." },
  due: { type: "STRING", nullable: true, description: 'The deadline as said, e.g. "Friday", or null.' },
  title: { type: "STRING", description: "Tasks: a short task title starting with a verb. Decisions: empty." },
  description: { type: "STRING", description: "Tasks: 1-3 sentences of details heard, or empty. Decisions: empty." },
  type: { type: "STRING", enum: [...TASK_TYPES] },
  scope: { type: "STRING", enum: ["app", "general"] },
};
const ITEM_LIST = {
  type: "ARRAY",
  items: {
    type: "OBJECT",
    properties: ITEM_PROPS,
    required: ["kind", "text", "title", "description", "type", "scope"],
    propertyOrdering: ["kind", "text", "title", "description", "type", "scope", "app", "owner_said", "owner", "due"],
  },
};

const TOPIC_LIST = {
  type: "ARRAY",
  items: {
    type: "OBJECT",
    properties: {
      at: { type: "STRING", description: "When the topic starts in THIS audio, MM:SS from its start." },
      topic: { type: "STRING", description: "3-8 English words naming the topic." },
      said: { type: "STRING", description: "1-2 short English sentences: what was said, asked or decided." },
      who: { type: "STRING", nullable: true, description: "Sir or Madam when the speaker is addressed so; else null. Never a name." },
    },
    required: ["at", "topic", "said"],
    propertyOrdering: ["at", "topic", "said", "who"],
  },
};

/** Per piece: what was said (so nothing is skipped; not saved), the topics (the time index), then the points. */
const PIECE_SCHEMA = {
  type: "OBJECT",
  properties: { heard: { type: "ARRAY", items: { type: "STRING" } }, topics: TOPIC_LIST, items: ITEM_LIST },
  required: ["heard", "topics", "items"],
  propertyOrdering: ["heard", "topics", "items"],
};
/** Older recordings: the topics alone (their action items stay as they are). */
const TOPICS_SCHEMA = { type: "OBJECT", properties: { topics: TOPIC_LIST }, required: ["topics"] };

/** The final pass: only WHICH points are the same (by number), never their text. */
const SAME_SCHEMA = {
  type: "OBJECT",
  properties: { groups: { type: "ARRAY", items: { type: "OBJECT", properties: { keep: { type: "INTEGER" }, same: { type: "ARRAY", items: { type: "INTEGER" } } }, required: ["keep", "same"], propertyOrdering: ["keep", "same"] } } },
  required: ["groups"],
};

const EMPTY = /^(null|none|unknown|n\/a|-|team|everyone|all)$/i;
function matchApp(raw: string, apps: string[]): string | null {
  const n = raw.trim().toLowerCase();
  return apps.find((a) => a.toLowerCase() === n) ?? null;
}

/** Points kept for one recording (a 2-hour meeting gives about 120). */
const MAX_ITEMS = 300;
const oneLine = (v: unknown, max: number) => safeText(String(v ?? "")).replace(/\s+/g, " ").trim().slice(0, max);

function cleanItems(raw: unknown, info: MeetingInfo): Item[] {
  const list = Array.isArray((raw as { items?: unknown } | null)?.items) ? ((raw as { items: unknown[] }).items as Record<string, unknown>[]) : [];
  const seen = new Set<string>();
  const out: Item[] = [];
  for (const a of list) {
    let text = safeText(String(a?.text ?? ""))
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^[-•*\d.)\s]+/, "");
    // An app or a person written in front of the point ("factoTime: …") comes off the text.
    let app = a?.app ? matchApp(String(a.app), info.apps) : null;
    const prefix = /^([^:]{2,40}):\s+(.+)$/.exec(text);
    if (prefix) {
      const asApp = matchApp(prefix[1], info.apps);
      if (asApp || matchPerson(prefix[1], info.people)) {
        text = prefix[2];
        app = app ?? asApp;
      }
    }
    text = text.slice(0, 300);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const ownerRaw = a?.owner ? String(a.owner).trim() : "";
    // One or several people: each must be one of the meeting's people AND named in the words that gave
    // them the task (the AI can't tell voices apart, so without those words it is a guess); kept as "A, B".
    const said = oneLine(a?.owner_said, 200);
    const claimed = ownerRaw && !EMPTY.test(ownerRaw) ? matchPeople(ownerRaw, info.people).join(", ") || null : null;
    const owner = heardOwners(claimed, said);
    text = withoutOwner(text, info.people.join(", "));
    const dueRaw = a?.due ? String(a.due).trim().slice(0, 40) : "";
    const kind = a?.kind === "decision" ? "decision" : "task";
    const item: Item = { kind, text, app, owner, ...(owner ? { owner_said: said } : {}), due: dueRaw && !EMPTY.test(dueRaw) ? dueRaw : null };
    // A task's title and details (older answers have none: readers fall back to the text).
    if (kind === "task") {
      const title = oneLine(a?.title, LIMITS.title)
        .replace(/^[-•*\d.)\s]+/, "")
        .replace(/[.。]+$/, "");
      const description = safeText(String(a?.description ?? ""))
        .replace(/[ \t]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
        .slice(0, 1000);
      if (title) item.title = title.charAt(0).toUpperCase() + title.slice(1);
      if (description) item.description = withoutOwner(description, info.people.join(", "));
      if ((TASK_TYPES as readonly string[]).includes(String(a?.type))) item.type = a.type as TaskType;
      if (a?.scope === "app" || a?.scope === "general") item.scope = app ? a.scope : "general";
    }
    out.push(item);
  }
  return out.slice(0, MAX_ITEMS);
}

/* ---------------- one unit of work ---------------- */

const working = new Set<string>();

/**
 * Across instances (maxInstances 2): one runner per recording, through the shared short lease
 * (023 cron_lease, a row `lease:transcript:<id>` in app_settings). Held for a step's longest run;
 * without the RPC (or on a blip) only the per-instance `working` set guards, as before.
 */
const LEASE_TTL_SEC = Math.ceil(REQUEST_BUDGET_MS / 1000) + 30;
const leaseName = (id: string) => `transcript:${id}`;
async function takeLease(id: string): Promise<"held" | "taken" | "none"> {
  const { data, error } = await getSupabase().rpc("cron_lease", { p_name: leaseName(id), p_ttl_sec: LEASE_TTL_SEC });
  if (error) return "none";
  return data === false ? "taken" : "held";
}
/** Let the next step start at once — only while the lease is surely still ours (not yet expired and retaken). */
async function dropLease(id: string, takenAt: number): Promise<void> {
  if (Date.now() - takenAt > LEASE_TTL_SEC * 1000 - 10_000) return;
  await getSupabase().from("app_settings").delete().eq("key", `lease:${leaseName(id)}`).then(() => undefined, () => undefined);
}

export type StepResult = { row: Row; busy?: boolean };

/** Save a finished piece (optimistic on updated_at, so two runners never lose each other's work). */
async function savePiece(id: string, piece: Piece): Promise<Row> {
  const sb = getSupabase();
  let current = { ...piece, items: (piece.items ?? []).map(safeItem), gist: piece.gist ? safeText(piece.gist) : undefined };
  // Parts saved at the same moment (in parallel) retry on the fresh row.
  for (let attempt = 0; attempt < 10; attempt++) {
    const cur = await loadTranscript(id);
    if (!cur) throw new TranscriptError("It was removed", 409);
    if (cur.pieces.some((p) => p.i === current.i)) return cur;
    // Only if nobody changed the row since it was read (two runners never lose each other's part).
    // A saved part also ends its try count (error: null).
    const { data, error } = await sb
      .from("recording_transcripts")
      .update({ pieces: [...cur.pieces, current], error: null })
      .eq("recording_id", id)
      .eq("updated_at", cur.updated_at)
      .select(COLS)
      .maybeSingle();
    if (data) return data as Row;
    if (error) {
      console.error("[transcript] saving a part failed:", error.message);
      // The gist is only context for the merge: never let it stop the points from being saved.
      if (current.gist) current = { ...current, gist: undefined };
    }
  }
  throw new SaveError("Couldn't save this part — it will try again");
}

async function finish(id: string, items: Item[]): Promise<Row> {
  // Restarted or cancelled while the final list was being made: that run is gone — never write its
  // list over the new one (a restart empties the parts; compare-and-set catches anything in between).
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await loadTranscript(id);
    if (!cur) throw new TranscriptError("It was removed", 409);
    if (cur.status !== "running" || cur.pieces.length < cur.piece_count) return cur;
    const { data, error } = await getSupabase().from("recording_transcripts").update({ status: "done", summary: null, action_items: items.map(safeItem), error: null }).eq("recording_id", id).eq("updated_at", cur.updated_at).select(COLS).maybeSingle();
    if (error) {
      console.error("[transcript] saving the list failed:", error.message);
      throw new SaveError("Couldn't save the list — it will try again");
    }
    if (data) {
      await syncTopicsColumn(id, (data as Row).pieces, (data as Row).piece_count);
      return data as Row;
    }
  }
  throw new SaveError("Couldn't save the list — it will try again");
}

/** One piece: its audio → the AI → its points, saved (a part with no sound is saved with none). */
async function listenTo(rec: TranscribableRecording, row: Row, i: number, info: MeetingInfo, deadline: number, slot: number, noLite: boolean): Promise<void> {
  const audio = await pieceAudio(rec, i, row.piece_count, row.piece_sec, OVERLAP_SEC);
  let items: Item[] = [];
  let gist = "";
  let topics: RecordingTopic[] = [];
  const offset = i * row.piece_sec;
  const length = Math.max(0, Math.min(row.piece_sec, rec.duration_sec - offset));
  if (audio) {
    let fileName: string | null = null;
    let fileKey: number | undefined;
    try {
      let part: GeminiPart;
      if (audio.length <= INLINE_MAX) part = { inline_data: { mime_type: "audio/ogg", data: Buffer.from(audio).toString("base64") } };
      else {
        const up = await uploadFile(audio, "audio/ogg", `${rec.name} part ${i + 1}`, slot);
        fileName = up.name;
        fileKey = up.keyIndex; // the file lives in that key's project: ask with the same key
        part = { file_data: { mime_type: "audio/ogg", file_uri: up.uri } };
      }
      const intro = `Part ${i + 1} of ${row.piece_count} of the meeting${rec.meetingTitle ? ` “${rec.meetingTitle}”` : ""}.`;
      // Parallel parts start on different keys (each key is its own free allowance).
      let used = "";
      const ask = (avoid: string[]) => generateJson<unknown>([{ text: intro }, part], { system: pieceSystem(info), schema: PIECE_SCHEMA, temperature: 0.2, maxOutputTokens: 16_384, attemptMs: ATTEMPT_MS, deadline, keyIndex: fileKey, startKey: slot, avoidModels: avoid, noLite, onModel: (m) => (used = m) });
      const out = await ask([]);
      items = cleanItems(out, info);
      topics = cleanTopics(out, offset, length);
      gist = topicsGist(topics);
      // Written down far too thinly for its length, or plenty of talk and not one point: the model skipped
      // through it. Listen once more with another model and keep the fuller answer; a failure keeps the first.
      if (skippedThrough(out, items.length, pieceMinutes(rec, i, row)) && deadline - Date.now() > ATTEMPT_MS / 2) {
        try {
          const again = await ask(used ? [used] : []);
          const more = cleanItems(again, info);
          if (more.length > items.length || (more.length === items.length && heardWords(again) > heardWords(out))) {
            items = more;
            const t2 = cleanTopics(again, offset, length);
            if (t2.length >= topics.length) {
              topics = t2;
              gist = topicsGist(t2);
            }
          }
        } catch (e) {
          console.error("[transcript] second listen failed, keeping the first answer:", e instanceof Error ? e.message : e);
        }
      }
    } finally {
      if (fileName) void deleteFile(fileName, fileKey);
    }
  }
  await savePiece(rec.id, { i, items, gist, topics, v: PIECE_FORMAT });
}

/** Words the model wrote down for a piece. */
function heardWords(raw: unknown): number {
  const h = (raw as { heard?: unknown } | null)?.heard;
  return Array.isArray(h) ? h.reduce<number>((n, x) => n + (typeof x === "string" ? x.split(/\s+/).filter(Boolean).length : 0), 0) : 0;
}
/** Did the model skip through the piece? (Talk runs at 100+ words a minute; a quiet piece has few words AND no points.) */
export function skippedThrough(raw: unknown, points: number, minutes: number): boolean {
  if (minutes < 2) return false;
  const perMinute = heardWords(raw) / minutes;
  return points === 0 ? perMinute >= 15 : perMinute < 35;
}

/** How long piece i of the recording is, in minutes. */
function pieceMinutes(rec: TranscribableRecording, i: number, row: Row): number {
  const start = i * row.piece_sec;
  return Math.max(0, Math.min(row.piece_sec, rec.duration_sec - start)) / 60;
}

/** Of several parts' errors, the one that decides what happens next (a day's limit > a broken file > the rest). */
function weightiest(errors: unknown[]): unknown {
  return (
    errors.find((e) => e instanceof GeminiError && e.status === 429 && e.daily) ??
    errors.find((e) => e instanceof TranscriptError) ??
    errors.find((e) => e instanceof GeminiError && e.status === 429) ??
    errors[0]
  );
}

/**
 * Puts points the AI called the same together: the kept one's wording, with the owner, due day, app or
 * details another one had. Only points of one kind, each used once; everything else stays as it is.
 */
export function mergeSame(items: Item[], raw: unknown): Item[] {
  const groups = (raw as { groups?: unknown } | null)?.groups;
  if (!Array.isArray(groups)) return items;
  const out: (Item | null)[] = [...items];
  const used = new Set<number>();
  for (const g of groups as { keep?: unknown; same?: unknown }[]) {
    const keep = Number(g?.keep) - 1;
    const base = items[keep];
    if (!base || used.has(keep)) continue;
    const rest = [...new Set((Array.isArray(g.same) ? g.same : []).map((n) => Number(n) - 1))].filter((i) => i !== keep && items[i] && !used.has(i) && (items[i].kind ?? "task") === (base.kind ?? "task"));
    // A handful at most are ever one point: a longer list means the AI grouped by subject.
    if (!rest.length || rest.length > 5) continue;
    const merged: Item = { ...base };
    for (const i of rest) {
      const o = items[i];
      if (!merged.owner && o.owner) Object.assign(merged, { owner: o.owner, ...(o.owner_said ? { owner_said: o.owner_said } : {}) });
      merged.due = merged.due ?? o.due;
      merged.app = merged.app ?? o.app;
      if ((o.description?.length ?? 0) > (merged.description?.length ?? 0)) merged.description = o.description;
      out[i] = null;
      used.add(i);
    }
    used.add(keep);
    out[keep] = merged;
  }
  return out.filter((x): x is Item => !!x);
}

/** The final list: the parts' points, with the repeated ones put together (one short text request; without it, all of them). */
async function finalList(row: Row, info: MeetingInfo, deadline: number): Promise<Item[]> {
  const ordered = [...row.pieces].sort((a, b) => a.i - b.i);
  // Every point re-checked against this meeting's people and apps.
  const all = cleanItems({ items: ordered.flatMap((p) => p.items ?? []) }, info);
  if (row.piece_count <= 1 || all.length <= 1) return all;
  const points = all.map((a, i) => `${i + 1}. [${a.kind ?? "task"}] ${a.text}${a.due ? ` (due: ${a.due})` : ""}`).join("\n");
  try {
    const out = await generateJson<unknown>([{ text: points }], {
      system: [
        "These numbered points were picked out of consecutive parts of ONE meeting, in order. Find the points that say the SAME thing again: the same work on the same item, or the same decision repeated.",
        "- keep: the number of the one to keep: the most complete wording; when a later one changes an earlier one (a number, a date, the final choice), the later one.",
        "- same: the numbers of the others that say that same thing.",
        "- Points on the same subject that ask for different things are NOT the same (collecting prices and writing a comparison are two). A task and a decision are never the same. When unsure, leave them apart.",
        "- List only real repeats; no repeats = an empty list.",
      ].join("\n"),
      schema: SAME_SCHEMA,
      temperature: 0,
      maxOutputTokens: 4096,
      attemptMs: 30_000,
      deadline: Math.min(deadline, Date.now() + 75_000),
    });
    return mergeSame(all, out);
  } catch (e) {
    console.error("[transcript] finding repeats failed, keeping every point:", e instanceof Error ? e.message : e);
    return all;
  }
}

/**
 * Do the next unit of work: every missing piece AT ONCE (up to PARALLEL, each on its own key), then —
 * once all are in — the final list (in the same request when time allows). GeminiError (a free-tier
 * limit, a busy model) and storage hiccups are thrown for the caller to retry later; anything else
 * marks it failed.
 */
export async function step(rec: TranscribableRecording, budgetMs = REQUEST_BUDGET_MS): Promise<StepResult> {
  const sb = getSupabase();
  let row = await loadTranscript(rec.id);
  if (!row) throw new TranscriptError("Nothing has been started", 404);
  if (row.status !== "running") return { row };
  if (working.has(rec.id)) return { row, busy: true };
  working.add(rec.id);
  const leaseAt = Date.now();
  const lease = await takeLease(rec.id).catch(() => "none" as const);
  // Another instance is on this recording: busy, nothing sent and no try counted.
  if (lease === "taken") {
    working.delete(rec.id);
    return { row, busy: true };
  }
  const deadline = Date.now() + Math.min(budgetMs, REQUEST_BUDGET_MS);
  let unit = -2; // the first part being worked on (-1 = the final list), for the try count
  let beforeTry: string | null | undefined; // the error line before this try was noted (to take it back)
  try {
    // Pieces from before action-items-only carried a transcript text: start those over.
    if (row.pieces.some((p) => !current(p))) {
      const { data } = await sb.from("recording_transcripts").update({ pieces: [] }).eq("recording_id", rec.id).select(COLS).single();
      if (data) row = data as Row;
    }
    const have = new Set(row.pieces.map((p) => p.i));
    const todo = Array.from({ length: row.piece_count }, (_, i) => i).filter((i) => !have.has(i));
    // Paused for the day (the free allowance is used up): nothing is sent until it resets, and no try is counted.
    const pause = pausedUntil(row.error);
    if (pause && pause > Date.now()) throw new GeminiError("Today's free AI allowance is used up", 429, Math.ceil((pause - Date.now()) / 1000), true);
    // Count this try BEFORE working (it also moves updated_at): a request the hosting cuts off still counts,
    // so a part that never gets through stops after MAX_TRIES instead of restarting forever.
    unit = todo[0] ?? -1;
    const prev = tryInfo(row.error);
    const n = prev && prev.part === unit ? prev.n + 1 : 1;
    if (n > MAX_TRIES) {
      const what = unit < 0 ? "The final list" : `Part ${unit + 1}`;
      await sb.from("recording_transcripts").update({ status: "failed", error: `${what} couldn't be done after ${MAX_TRIES} tries — Google's AI kept failing. Try again later.` }).eq("recording_id", rec.id);
      throw new TranscriptError(`${what} couldn't be done after ${MAX_TRIES} tries — try again later`, 503);
    }
    beforeTry = row.error;
    await sb.from("recording_transcripts").update({ error: `[try ${n}/part ${unit}] ${prev && prev.part === unit ? prev.message : ""}`.trim() }).eq("recording_id", rec.id);
    const info = await meetingInfo(rec.meetingId);
    if (todo.length) {
      const batch = todo.slice(0, partsAtOnce(n));
      const results = await Promise.allSettled(batch.map((i, slot) => listenTo(rec, row!, i, info, deadline, slot, n < LITE_AFTER)));
      const errors = results.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => r.reason);
      if (errors.length === batch.length) {
        // Parts refused before anything was sent don't make this a failed try; a real failure among them does.
        const real = errors.filter((x) => !(x instanceof GeminiError && x.skipped));
        throw real.length ? weightiest(real) : errors[0];
      }
      row = (await loadTranscript(rec.id)) ?? row;
      if (row.status !== "running") return { row };
      // Parts still missing (some failed, or more than PARALLEL): the next request goes on with them.
      if (row.pieces.length < row.piece_count || Date.now() > deadline - 60_000) return { row };
    }
    // Every piece is in: the final list (a failure there keeps the parts' points — never a stall).
    return { row: await finish(rec.id, await finalList(row, info, deadline)) };
  } catch (e) {
    // Passing problems (Google busy / slow / over the minute's allowance, a storage hiccup, a dropped
    // connection): the job stays running, the try is noted for the UI, and it is retried later.
    const transient = (e instanceof GeminiError && (e.status === 429 || e.status >= 500)) || e instanceof DriveError || e instanceof SaveError || (!(e instanceof TranscriptError) && !(e instanceof GeminiError) && isNetworkError(e));
    if (transient) {
      // The day's allowance is gone on every model: pause until it resets — a wait, not a failed try.
      if (e instanceof GeminiError && e.status === 429 && e.daily) {
        const cur = (await loadTranscript(rec.id).catch(() => null))?.error ?? null;
        if (!pausedUntil(cur) || (pausedUntil(cur) ?? 0) <= Date.now()) await sb.from("recording_transcripts").update({ error: `[paused until ${nextQuotaReset().toISOString()}] ${e.message}` }).eq("recording_id", rec.id).eq("status", "running");
        throw e;
      }
      // Every model is waiting out its minute: take this try back — a wait, not a failure.
      if (e instanceof GeminiError && (e.skipped || e.status === 429) && beforeTry !== undefined) {
        await sb.from("recording_transcripts").update({ error: beforeTry }).eq("recording_id", rec.id).eq("status", "running");
        throw e;
      }
      const prev = tryInfo((await loadTranscript(rec.id).catch(() => null))?.error ?? null);
      if (prev && prev.part === unit) await sb.from("recording_transcripts").update({ error: `[try ${prev.n}/part ${unit}] ${e instanceof GeminiError || e instanceof SaveError ? e.message : "Couldn't read the recording"}` }).eq("recording_id", rec.id).eq("status", "running");
      if (e instanceof GeminiError && e.status !== 429) e.retryAfterSec = busyWaitSec(prev?.n ?? 1);
      throw e instanceof GeminiError || e instanceof DriveError ? e : new GeminiError(e instanceof SaveError ? e.message : "A connection dropped — it will try again", 503);
    }
    if (e instanceof TranscriptError && e.status === 503) throw e; // already marked failed above (too many tries)
    const message = e instanceof TranscriptError || e instanceof GeminiError ? e.message : "Something went wrong while finding the action items";
    if (!(e instanceof TranscriptError || e instanceof GeminiError)) console.error("[transcript] step failed:", e);
    await sb.from("recording_transcripts").update({ status: "failed", error: message.slice(0, 500) }).eq("recording_id", rec.id);
    throw e instanceof TranscriptError ? e : new TranscriptError(message, e instanceof GeminiError ? e.status : 500);
  } finally {
    working.delete(rec.id);
    if (lease === "held") await dropLease(rec.id, leaseAt);
  }
}

/** A part whose topic-only listen failed this many times is given up (saved with no topics). */
const TOPIC_TRIES = 3;

/**
 * Recordings made before the time index: each part is listened to ONCE more for its topics only (the
 * action items people already used stay exactly as they are). The cron's spare time: a few parts per
 * run, oldest first; any free-allowance limit stops it until the next run, and a part that keeps
 * failing is given up after TOPIC_TRIES — so it can never eat the allowance real meetings need.
 */
export async function indexOldTopics(maxParts = 4, deadlineMs = 150_000): Promise<number> {
  const until = Date.now() + deadlineMs;
  const sb = getSupabase();
  // (061) Only rows still missing their topic list; before 061, the done rows (light enough at this team's size).
  let res = await sb.from("recording_transcripts").select("recording_id, piece_count, pieces").eq("status", "done").is("topics", null).order("updated_at", { ascending: true }).limit(20);
  if (res.error) res = await sb.from("recording_transcripts").select("recording_id, piece_count, pieces").eq("status", "done").order("updated_at", { ascending: true }).limit(200);
  if (res.error) throw res.error;
  const jobs: { id: string; i: number }[] = [];
  for (const r of (res.data ?? []) as { recording_id: string; piece_count: number; pieces: Piece[] }[]) {
    const missing = Array.from({ length: r.piece_count }, (_, i) => i).filter((i) => !Array.isArray((r.pieces ?? []).find((x) => x.i === i)?.topics));
    // Indexed before 061 (or the column write was missed): just fill the column in.
    if (!missing.length) await syncTopicsColumn(r.recording_id, r.pieces ?? [], r.piece_count);
    for (const i of missing) jobs.push({ id: r.recording_id, i });
  }
  let done = 0;
  for (let k = 0; k < jobs.length && done < maxParts && Date.now() < until - 90_000; ) {
    const batch = jobs.slice(k, k + Math.min(PARALLEL, maxParts - done));
    k += batch.length;
    const results = await Promise.allSettled(batch.map((j, slot) => topicsFor(j.id, j.i, until, slot)));
    done += batch.length;
    for (const x of results) if (x.status === "rejected" && !(x.reason instanceof GeminiError) && !(x.reason instanceof DriveError)) console.error("[transcript] topics:", x.reason);
    // Google says slow down (minute or day): stop here, the next run goes on.
    if (results.some((x) => x.status === "rejected" && x.reason instanceof GeminiError && x.reason.status === 429)) break;
  }
  return done;
}

/** One old part → its topics, saved into that part (a failure is counted on the part, then rethrown). */
async function topicsFor(id: string, i: number, deadline: number, slot: number): Promise<boolean> {
  if (working.has(id)) return false;
  const rec = await transcribableById(id);
  if (!rec) return false;
  const row = await loadTranscript(id);
  if (!row || row.status !== "done") return false;
  let topics: RecordingTopic[] | null = null;
  let failure: unknown = null;
  try {
    topics = await listenForTopics(rec, i, row.piece_count, row.piece_sec, deadline, slot);
  } catch (e) {
    failure = e;
  }
  // A day's limit is no fault of the part: nothing is counted.
  if (failure instanceof GeminiError && failure.status === 429 && failure.daily) throw failure;
  // Into that part only, and only if nobody changed the row meanwhile (a redo or another runner).
  for (let attempt = 0; attempt < 5; attempt++) {
    const cur = await loadTranscript(id);
    if (!cur || cur.status !== "done") return false;
    const has = cur.pieces.find((p) => p.i === i);
    if (has && Array.isArray(has.topics)) return false;
    const tries = (has?.tt ?? 0) + (failure ? 1 : 0);
    const patch: Partial<Piece> = failure ? (tries >= TOPIC_TRIES ? { topics: [], tt: tries } : { tt: tries }) : { topics: topics ?? [] };
    const pieces = has ? cur.pieces.map((p) => (p.i === i ? { ...p, ...patch } : p)) : [...cur.pieces, { i, items: [], v: PIECE_FORMAT, ...patch }];
    const { data } = await getSupabase().from("recording_transcripts").update({ pieces }).eq("recording_id", id).eq("updated_at", cur.updated_at).select("recording_id").maybeSingle();
    if (data) {
      await syncTopicsColumn(id, pieces, cur.piece_count);
      if (failure) throw failure;
      return true;
    }
  }
  if (failure) throw failure;
  return false;
}

/** One part's audio → the AI → its topics (nothing saved). */
export async function listenForTopics(rec: TranscribableRecording, i: number, pieceCount: number, pieceSec: number, deadline: number, slot = 0): Promise<RecordingTopic[]> {
  const offset = i * pieceSec;
  const length = Math.max(0, Math.min(pieceSec, rec.duration_sec - offset));
  const audio = await pieceAudio(rec, i, pieceCount, pieceSec);
  let topics: RecordingTopic[] = [];
  if (audio) {
    let fileName: string | null = null;
    let fileKey: number | undefined;
    try {
      let part: GeminiPart;
      if (audio.length <= INLINE_MAX) part = { inline_data: { mime_type: "audio/ogg", data: Buffer.from(audio).toString("base64") } };
      else {
        const up = await uploadFile(audio, "audio/ogg", `${rec.name} part ${i + 1}`, slot);
        fileName = up.name;
        fileKey = up.keyIndex;
        part = { file_data: { mime_type: "audio/ogg", file_uri: up.uri } };
      }
      const info = await meetingInfo(rec.meetingId);
      const out = await generateJson<unknown>([{ text: `Part ${i + 1} of ${pieceCount} of the meeting${rec.meetingTitle ? ` “${rec.meetingTitle}”` : ""}.` }, part], { system: topicsSystem(info), schema: TOPICS_SCHEMA, temperature: 0.2, maxOutputTokens: 6144, attemptMs: ATTEMPT_MS, deadline, keyIndex: fileKey, startKey: slot });
      topics = cleanTopics(out, offset, length);
    } finally {
      if (fileName) void deleteFile(fileName, fileKey);
    }
  }
  return topics;
}

/** A timeout or dropped connection anywhere (Drive, the AI upload): passing, never a failure. */
function isNetworkError(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name ?? "";
  const msg = String((e as { message?: string } | null)?.message ?? "");
  return name === "TimeoutError" || name === "AbortError" || /fetch failed|ECONNRESET|ETIMEDOUT|socket|network|terminated/i.test(msg);
}

/** A recording in the shape step() needs (null when it can't be worked on). */
export async function transcribableById(id: string): Promise<TranscribableRecording | null> {
  const { data } = await getSupabase().from("meeting_recordings").select("id, meeting_id, name, mime, status, drive_file_id, duration_sec, meeting:meetings(title)").eq("id", id).maybeSingle();
  if (!data || data.status !== "ready" || !data.drive_file_id || !data.duration_sec) return null;
  const mt = (Array.isArray(data.meeting) ? data.meeting[0] : data.meeting) as { title?: string } | null;
  return { id: data.id as string, name: data.name as string, mime: data.mime as string, drive_file_id: data.drive_file_id as string, duration_sec: data.duration_sec as number, meetingTitle: mt?.title ?? null, meetingId: (data.meeting_id as string | null) ?? null };
}

/**
 * The cron's share (no panel tab open): move each job nobody advanced for a while, a few units
 * each. Errors only leave it for the next run.
 */
export async function advanceIdle(maxJobs = 2, idleMs = 8 * 60_000, deadlineMs = 200_000): Promise<number> {
  const until = Date.now() + deadlineMs;
  const { data } = await getSupabase().from("recording_transcripts").select("recording_id").eq("status", "running").lt("updated_at", new Date(Date.now() - idleMs).toISOString()).order("updated_at").limit(maxJobs);
  let moved = 0;
  for (const r of data ?? []) {
    const rec = await transcribableById(r.recording_id as string);
    if (!rec) continue;
    try {
      // A unit gets only the time that is left, and none starts with too little to listen to a part.
      while (until - Date.now() > 90_000) {
        const out = await step(rec, until - Date.now());
        moved++;
        if (out.busy || out.row.status !== "running") break;
      }
    } catch (e) {
      if (!(e instanceof GeminiError) && !(e instanceof DriveError) && !(e instanceof TranscriptError)) console.error("[transcript] cron:", e);
    }
  }
  return moved;
}
