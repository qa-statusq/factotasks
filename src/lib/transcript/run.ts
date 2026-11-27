import { getSupabase } from "@/lib/supabase";
import { streamFile, DriveError } from "@/lib/google-drive";
import { readSeekIndex, buildSeekIndex } from "@/lib/recording-index";
import { generateJson, uploadFile, deleteFile, geminiModel, GeminiError, type GeminiPart } from "@/lib/gemini";
import type { RecordingTranscript, TranscriptActionItem } from "@/lib/types";
import { parseHead, extractOpus, rangeFor, type OpusTrack } from "./webm-opus";
import { muxOggOpus, makeOpusHead, isOpusHead } from "./ogg";

/**
 * A recording's ACTION ITEMS — not a word-for-word transcript: what someone was told to do, what
 * someone said will be done, new tasks and decisions, as short English points whatever language
 * (Gujarati / Hindi / English) was spoken.
 *
 * Made ONE unit of work per request: each unit is the next 20-minute piece of audio (a short
 * English gist, then its points — the gist makes the model understand before it picks), and the
 * last unit merges the pieces into one de-duplicated list (text only; skipped for a one-piece
 * meeting). A 2-hour meeting = 6 pieces + 1 merge. The meeting's apps, people and open tasks are
 * given as context, so names and products come out right. Units are driven by any open panel tab (components/transcript-runner) and,
 * with no tab open, by the 30-minute cron — nobody has to keep a page open.
 */
export const PIECE_SEC = 1200;
/** Audio up to this size goes inline with the request; larger goes through the Files API. */
const INLINE_MAX = 14 * 1024 * 1024;

type Item = TranscriptActionItem;
interface Piece {
  i: number;
  items?: Item[];
  /** The model's short English gist of that part (context for the merge; never shown). */
  gist?: string;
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

/** Points so far (while running: the pieces' points in order; once done: the merged list). */
export function shapeTranscript(r: Row): RecordingTranscript {
  const pieces = [...(r.pieces ?? [])].sort((a, b) => a.i - b.i);
  const merge = r.piece_count > 1 ? 1 : 0;
  return {
    recording_id: r.recording_id,
    status: r.status,
    piece_sec: r.piece_sec,
    total: r.piece_count + merge,
    done: Math.min(r.piece_count, pieces.filter((p) => Array.isArray(p.items)).length) + (r.status === "done" ? merge : 0),
    action_items: r.status === "done" ? (Array.isArray(r.action_items) ? r.action_items : []) : pieces.flatMap((p) => (Array.isArray(p.items) ? p.items : [])),
    error: r.error,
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
async function pieceAudio(rec: TranscribableRecording, i: number, total: number, pieceSec: number): Promise<Uint8Array | null> {
  const info = await readHead(rec.drive_file_id);
  const t0 = i * pieceSec * 1000;
  const t1 = i === total - 1 ? Number.POSITIVE_INFINITY : (i + 1) * pieceSec * 1000;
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

let teamCache: { at: number; names: string[] } | null = null;
/** First + last names of the active team — helps the AI spell names and pick owners. Never e-mails. */
async function teamNames(): Promise<string[]> {
  if (teamCache && Date.now() - teamCache.at < 5 * 60_000) return teamCache.names;
  const { data } = await getSupabase().from("users").select("first_name, last_name").eq("is_active", true).limit(200);
  const names = (data ?? []).map((u) => [u.first_name, u.last_name].filter(Boolean).join(" ").trim()).filter(Boolean);
  teamCache = { at: Date.now(), names };
  return names;
}

/** The meeting's apps and open task titles (cached a few minutes): names to spell, tasks to recognise. */
const contextCache = new Map<string, { at: number; text: string }>();
async function meetingContext(meetingId: string | null): Promise<string> {
  if (!meetingId) return "";
  const hit = contextCache.get(meetingId);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.text;
  let text = "";
  try {
    const { data } = await getSupabase().rpc("meeting_pack", { p_meeting: meetingId, p_user: null });
    const pack = (data ?? {}) as { pending?: { title?: string; targets?: { app?: { name?: string } }[]; general_apps?: { name?: string }[] }[]; releases?: { app?: { name?: string } }[] };
    const apps = new Set<string>();
    for (const t of pack.pending ?? []) {
      for (const x of t.targets ?? []) if (x.app?.name) apps.add(x.app.name);
      for (const a of t.general_apps ?? []) if (a.name) apps.add(a.name);
    }
    for (const r of pack.releases ?? []) if (r.app?.name) apps.add(r.app.name);
    const titles = (pack.pending ?? []).map((t) => t.title).filter((x): x is string => !!x).slice(0, 80);
    text = [apps.size ? `Apps discussed in this meeting: ${[...apps].join(", ")}.` : "", titles.length ? `Open tasks already on this meeting (use the same names when a point is about one of them):\n- ${titles.join("\n- ")}` : ""].filter(Boolean).join("\n");
  } catch {
    text = "";
  }
  if (contextCache.size > 100) contextCache.clear();
  contextCache.set(meetingId, { at: Date.now(), text });
  return text;
}

const LANGUAGE = [
  "The meeting is MOSTLY GUJARATI (with many English technical words: app, release, store, ads, update, feature, design…), sometimes Hindi, sometimes English. Listen carefully and understand the Gujarati.",
  "Gujarati phrases that mark a task or a promise: \"karvanu chhe\", \"kari dejo\", \"kari nakhjo\", \"joi lejo\", \"check kari lejo\", \"mokli dejo\", \"banavi dejo\", \"update kari dejo\", \"add kari dejo\", \"thai jashe\", \"kari daish\" / \"kari dais\" (I will do it), \"tame joi lo\", \"aavta week sudhi\", \"kale sudhi\", \"Monday sudhi\" (deadline). Hindi: \"karna hai\", \"kar dena\", \"kar lena\", \"ho jayega\", \"kar dunga\", \"dekh lena\".",
  "Names are often said with \"bhai\" or \"sir\" (\"Kishanbhai\", \"Bhavik sir\"): map them to the team member's name in the list.",
];

const RULES = [
  "Write each point in clear, simple English, whatever language was spoken (Gujarati, Hindi, English or mixed). Translate the MEANING, not word by word.",
  'One point = one thing to do or one decision. Short and specific: start a task with a verb ("Add store listing translations for Indian languages"); state a decision plainly ("Rotational shift will not be added to InOut for now").',
  'Keep exact names, app names, versions, numbers, prices and dates. No filler: no "discussed", "talked about", "it was mentioned", no greetings, no explanations.',
  'owner: who must do it, when it is said (use the team member\'s name as spelled in the list), else null. due: the deadline as said ("Friday", "18 Dec", "next meeting"), else null.',
  'kind: "task" for something to do (an instruction, "X will do Y", a new task, a follow-up); "decision" for something decided or agreed.',
  'When the point is about one app, start with the app name and a colon ("BytX: Add a paid plan in the second release"). Never invent an owner, an app or a date that was not said.',
];

function pieceSystem(names: string[], context: string): string {
  return [
    "You listen to a recorded meeting of a mobile app team in India.",
    ...LANGUAGE,
    "First write `gist`: 5–15 short English lines on what was said in this part — who said what about which app. Then, from it, pick out ONLY:",
    '- tasks someone was told to do, or said they will do ("you need to…", "this will be done…", "karvanu che", "karna hai"),',
    "- new tasks or follow-ups that came up,",
    "- decisions that were taken.",
    "Ignore everything else: status updates with nothing to do, explanations, small talk, repetition.",
    ...RULES,
    "If nothing in this part qualifies, return an empty list of items.",
    names.length ? `Team members: ${names.join(", ")}.` : "",
    context,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Per piece: the gist first (understanding), then the points. */
const PIECE_SCHEMA = {
  type: "OBJECT",
  properties: {
    gist: { type: "STRING" },
    items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          kind: { type: "STRING", enum: ["task", "decision"] },
          text: { type: "STRING" },
          owner: { type: "STRING", nullable: true },
          due: { type: "STRING", nullable: true },
        },
        required: ["kind", "text"],
      },
    },
  },
  required: ["gist", "items"],
  propertyOrdering: ["gist", "items"],
};

const ITEMS_SCHEMA = {
  type: "OBJECT",
  properties: {
    items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          kind: { type: "STRING", enum: ["task", "decision"] },
          text: { type: "STRING" },
          owner: { type: "STRING", nullable: true },
          due: { type: "STRING", nullable: true },
        },
        required: ["kind", "text"],
      },
    },
  },
  required: ["items"],
};

const EMPTY = /^(null|none|unknown|n\/a|-)$/i;
function cleanItems(raw: unknown): Item[] {
  const list = Array.isArray((raw as { items?: unknown } | null)?.items) ? ((raw as { items: unknown[] }).items as Record<string, unknown>[]) : [];
  const seen = new Set<string>();
  const out: Item[] = [];
  for (const a of list) {
    const text = String(a?.text ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^[-•*\d.)\s]+/, "")
      .slice(0, 300);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const owner = a?.owner ? String(a.owner).trim().slice(0, 80) : null;
    const due = a?.due ? String(a.due).trim().slice(0, 40) : null;
    out.push({ kind: a?.kind === "decision" ? "decision" : "task", text, owner: owner && !EMPTY.test(owner) ? owner : null, due: due && !EMPTY.test(due) ? due : null });
  }
  return out.slice(0, 150);
}

/* ---------------- one unit of work ---------------- */

const working = new Set<string>();

export type StepResult = { row: Row; busy?: boolean };

/** Save a finished piece (optimistic on updated_at, so two runners never lose each other's work). */
async function savePiece(id: string, piece: Piece): Promise<Row> {
  const sb = getSupabase();
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await loadTranscript(id);
    if (!cur) throw new TranscriptError("It was removed", 409);
    if (cur.pieces.some((p) => p.i === piece.i)) return cur;
    const { data } = await sb.from("recording_transcripts").update({ pieces: [...cur.pieces, piece], error: null }).eq("recording_id", id).eq("updated_at", cur.updated_at).select(COLS).maybeSingle();
    if (data) return data as Row;
  }
  throw new TranscriptError("Couldn't save — try again", 409);
}

async function finish(id: string, items: Item[]): Promise<Row> {
  const { data, error } = await getSupabase().from("recording_transcripts").update({ status: "done", summary: null, action_items: items, error: null }).eq("recording_id", id).select(COLS).single();
  if (error || !data) throw new TranscriptError("Couldn't save — try again", 500);
  return data as Row;
}

/**
 * Do the next unit: the first missing piece, or — once every piece is in — the merge. GeminiError
 * (a free-tier limit, a busy model) and storage hiccups are thrown for the caller to retry later;
 * anything else marks it failed.
 */
export async function step(rec: TranscribableRecording): Promise<StepResult> {
  const sb = getSupabase();
  let row = await loadTranscript(rec.id);
  if (!row) throw new TranscriptError("Nothing has been started", 404);
  if (row.status !== "running") return { row };
  if (working.has(rec.id)) return { row, busy: true };
  working.add(rec.id);
  try {
    // Pieces from before action-items-only carried a transcript text: start those over.
    if (row.pieces.some((p) => !Array.isArray(p.items))) {
      const { data } = await sb.from("recording_transcripts").update({ pieces: [] }).eq("recording_id", rec.id).select(COLS).single();
      if (data) row = data as Row;
    }
    const have = new Set(row.pieces.map((p) => p.i));
    let next = -1;
    for (let i = 0; i < row.piece_count; i++)
      if (!have.has(i)) {
        next = i;
        break;
      }
    const [names, context] = await Promise.all([teamNames(), meetingContext(rec.meetingId)]);
    if (next >= 0) {
      const audio = await pieceAudio(rec, next, row.piece_count, row.piece_sec);
      let items: Item[] = [];
      let gist = "";
      if (audio) {
        let fileName: string | null = null;
        try {
          let part: GeminiPart;
          if (audio.length <= INLINE_MAX) part = { inline_data: { mime_type: "audio/ogg", data: Buffer.from(audio).toString("base64") } };
          else {
            const up = await uploadFile(audio, "audio/ogg", `${rec.name} part ${next + 1}`);
            fileName = up.name;
            part = { file_data: { mime_type: "audio/ogg", file_uri: up.uri } };
          }
          const intro = `Part ${next + 1} of ${row.piece_count} of the meeting${rec.meetingTitle ? ` “${rec.meetingTitle}”` : ""}.`;
          const out = await generateJson<unknown>([{ text: intro }, part], { system: pieceSystem(names, context), schema: PIECE_SCHEMA, temperature: 0.2, maxOutputTokens: 12_288, timeoutMs: 240_000 });
          items = cleanItems(out);
          gist = String((out as { gist?: unknown } | null)?.gist ?? "").trim().slice(0, 4000);
        } finally {
          if (fileName) void deleteFile(fileName);
        }
      }
      row = await savePiece(rec.id, { i: next, items, gist });
      // A one-piece meeting needs no merge: done at once.
      if (row.piece_count === 1 && row.pieces.length >= 1) row = await finish(rec.id, items);
      return { row };
    }
    // Every piece is in: merge into one clean list (text only — cheap).
    const ordered = [...row.pieces].sort((a, b) => a.i - b.i);
    const all = ordered.flatMap((p) => p.items ?? []);
    let merged = all;
    if (all.length > 1) {
      const gists = ordered.map((p) => (p.gist ? `Part ${p.i + 1}: ${p.gist}` : "")).filter(Boolean).join("\n\n");
      const points = all.map((a, i) => `${i + 1}. [${a.kind ?? "task"}] ${a.text}${a.owner ? ` | owner: ${a.owner}` : ""}${a.due ? ` | due: ${a.due}` : ""}`).join("\n");
      const out = await generateJson<unknown>([{ text: `${gists ? `What was said, part by part:\n${gists}\n\n` : ""}Points picked out:\n${points}` }], {
        system: ["These points were picked out of consecutive parts of ONE meeting (the gists say what was said). Make one final list:", "- combine points that are the same task or decision (keep the most specific wording, owner and due),", "- fix a point the gists show was misunderstood; add a task or decision the gists clearly contain but the points missed,", "- keep the meeting's order; drop anything that is not a task or a decision.", ...RULES, names.length ? `Team members: ${names.join(", ")}.` : "", context].filter(Boolean).join("\n"),
        schema: ITEMS_SCHEMA,
        temperature: 0.1,
        maxOutputTokens: 8192,
        timeoutMs: 120_000,
      });
      const cleaned = cleanItems(out);
      if (cleaned.length) merged = cleaned;
    }
    return { row: await finish(rec.id, merged) };
  } catch (e) {
    if (e instanceof GeminiError && (e.status === 429 || e.status >= 500)) throw e; // passing: retried later, it stays running
    if (e instanceof DriveError) throw e; // storage hiccup: passing too
    const message = e instanceof TranscriptError || e instanceof GeminiError ? e.message : "Something went wrong while finding the action items";
    if (!(e instanceof TranscriptError || e instanceof GeminiError)) console.error("[transcript] step failed:", e);
    await sb.from("recording_transcripts").update({ status: "failed", error: message.slice(0, 500) }).eq("recording_id", rec.id);
    throw e instanceof TranscriptError ? e : new TranscriptError(message, e instanceof GeminiError ? e.status : 500);
  } finally {
    working.delete(rec.id);
  }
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
      while (Date.now() < until) {
        const out = await step(rec);
        moved++;
        if (out.busy || out.row.status !== "running") break;
      }
    } catch (e) {
      if (!(e instanceof GeminiError) && !(e instanceof DriveError) && !(e instanceof TranscriptError)) console.error("[transcript] cron:", e);
    }
  }
  return moved;
}
