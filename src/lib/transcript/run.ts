import { getSupabase } from "@/lib/supabase";
import { streamFile, DriveError } from "@/lib/google-drive";
import { readSeekIndex, buildSeekIndex } from "@/lib/recording-index";
import { generate, generateJson, uploadFile, deleteFile, geminiModel, GeminiError, type GeminiPart } from "@/lib/gemini";
import type { RecordingTranscript, TranscriptActionItem } from "@/lib/types";
import { parseHead, extractOpus, rangeFor, type OpusTrack } from "./webm-opus";
import { muxOggOpus, makeOpusHead, isOpusHead } from "./ogg";

/**
 * A recording's transcript, made ONE unit of work per request (the browser drives the loop, so
 * no request runs long and a closed tab just pauses it): each unit is the next 20-minute piece of
 * audio, and the last one is the summary + action items. A 2-hour meeting = 6 pieces + 1 summary
 * — few requests, because the free tier's daily request allowance is the tight limit.
 */
export const PIECE_SEC = 1200;
/** Audio up to this size goes inline with the request; larger goes through the Files API. */
const INLINE_MAX = 14 * 1024 * 1024;

interface Piece {
  i: number;
  text: string;
}
interface Row {
  recording_id: string;
  status: "running" | "done" | "failed";
  piece_sec: number;
  piece_count: number;
  pieces: Piece[];
  summary: string | null;
  action_items: TranscriptActionItem[];
  error: string | null;
  model: string | null;
  updated_at: string;
}
const COLS = "recording_id, status, piece_sec, piece_count, pieces, summary, action_items, error, model, updated_at";

export interface TranscribableRecording {
  id: string;
  name: string;
  mime: string;
  drive_file_id: string;
  duration_sec: number;
  meetingTitle: string | null;
}

export class TranscriptError extends Error {
  constructor(message: string, public status = 422) {
    super(message);
  }
}

export function shapeTranscript(r: Row): RecordingTranscript {
  const pieces = [...(r.pieces ?? [])].sort((a, b) => a.i - b.i);
  return {
    recording_id: r.recording_id,
    status: r.status,
    piece_sec: r.piece_sec,
    total: r.piece_count,
    done: pieces.length,
    text: pieces.map((p) => p.text.trim()).filter(Boolean).join("\n"),
    summary: r.summary,
    action_items: Array.isArray(r.action_items) ? r.action_items : [],
    error: r.error,
    updated_at: r.updated_at,
  };
}

export async function loadTranscript(recordingId: string): Promise<Row | null> {
  const { data, error } = await getSupabase().from("recording_transcripts").select(COLS).eq("recording_id", recordingId).maybeSingle();
  if (error) throw new TranscriptError("Transcripts aren't set up in the database yet (run migration 041)", 503);
  return (data as Row | null) ?? null;
}

/** Create (or reset) the transcript row: piece count from the recording's length. */
export async function startTranscript(rec: TranscribableRecording, uid: string): Promise<Row> {
  if (!/webm|matroska/i.test(rec.mime)) throw new TranscriptError("Transcripts work for recordings made in Chrome or Edge (this one was recorded in another browser's format)");
  const piece_count = Math.max(1, Math.ceil(rec.duration_sec / PIECE_SEC));
  const row = { recording_id: rec.id, status: "running", piece_sec: PIECE_SEC, piece_count, pieces: [], summary: null, action_items: [], error: null, model: geminiModel(), created_by: uid };
  const { data, error } = await getSupabase().from("recording_transcripts").upsert(row, { onConflict: "recording_id" }).select(COLS).single();
  if (error || !data) throw new TranscriptError("Couldn't start the transcript", 500);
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
    if (!parsed) throw new TranscriptError("This recording has no sound track that can be transcribed");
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

const clock = (sec: number) => {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${String(m).padStart(2, "0")}:${ss}`;
};

/** The model writes times from the start of ITS clip; move them to the meeting's clock. */
export function shiftTimes(text: string, offsetSec: number): string {
  return text.replace(/^\s*\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\]/gm, (_m, h: string | undefined, m: string, s: string) => `[${clock(offsetSec + Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s))}]`);
}

function pieceSystem(names: string[]): string {
  return [
    "You transcribe recorded business meetings of a mobile app team in India. People speak Gujarati, Hindi and English, often mixed in one sentence.",
    "Write a VERBATIM transcript of the audio: every sentence that is said, in order. Never summarize, shorten, translate or skip anything.",
    "Keep each language as spoken: Gujarati in Gujarati script, Hindi in Devanagari, English in English. Keep English technical words (app names, features, store, release, ads…) in English.",
    "Format: one line per turn — `[mm:ss] Speaker: text` — where mm:ss is the time from the start of THIS audio clip.",
    "Name a speaker when the conversation makes their name clear (someone addresses them, or they introduce themselves); otherwise use Speaker 1, Speaker 2… and keep the same label for the same voice.",
    "Mark unclear words as [inaudible]. Leave out silence, music and noise. Output only the transcript lines, nothing else.",
    names.length ? `Team members (for spelling names): ${names.join(", ")}.` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

const ACTION_SCHEMA = {
  type: "OBJECT",
  properties: {
    summary: { type: "STRING" },
    action_items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: { text: { type: "STRING" }, owner: { type: "STRING", nullable: true }, due: { type: "STRING", nullable: true } },
        required: ["text"],
      },
    },
  },
  required: ["summary", "action_items"],
};

/* ---------------- one unit of work ---------------- */

const working = new Set<string>();

export type StepResult = { row: Row; busy?: boolean };

/** Save a finished piece (optimistic on updated_at, so two tabs never lose each other's work). */
async function savePiece(id: string, piece: Piece): Promise<Row> {
  const sb = getSupabase();
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await loadTranscript(id);
    if (!cur) throw new TranscriptError("The transcript was removed", 409);
    if (cur.pieces.some((p) => p.i === piece.i)) return cur;
    const { data } = await sb
      .from("recording_transcripts")
      .update({ pieces: [...cur.pieces, piece], error: null })
      .eq("recording_id", id)
      .eq("updated_at", cur.updated_at)
      .select(COLS)
      .maybeSingle();
    if (data) return data as Row;
  }
  throw new TranscriptError("Couldn't save the transcript — try again", 409);
}

/**
 * Do the next unit: the first missing piece, or — once every piece is in — the summary. Returns the
 * row as it stands after. GeminiError (e.g. a 429) is thrown for the route to report; anything
 * else marks the transcript failed.
 */
export async function step(rec: TranscribableRecording): Promise<StepResult> {
  const sb = getSupabase();
  let row = await loadTranscript(rec.id);
  if (!row) throw new TranscriptError("No transcript has been started", 404);
  if (row.status !== "running") return { row };
  if (working.has(rec.id)) return { row, busy: true };
  working.add(rec.id);
  try {
    const have = new Set(row.pieces.map((p) => p.i));
    let next = -1;
    for (let i = 0; i < row.piece_count; i++)
      if (!have.has(i)) {
        next = i;
        break;
      }
    const names = await teamNames();
    if (next >= 0) {
      const audio = await pieceAudio(rec, next, row.piece_count, row.piece_sec);
      let text = "";
      if (audio) {
        let fileName: string | null = null;
        try {
          let part: GeminiPart;
          if (audio.length <= INLINE_MAX) part = { inline_data: { mime_type: "audio/ogg", data: Buffer.from(audio).toString("base64") } };
          else {
            const f = await uploadFile(audio, "audio/ogg", `${rec.name} part ${next + 1}`);
            fileName = f.name;
            part = { file_data: { mime_type: "audio/ogg", file_uri: f.uri } };
          }
          const prev = row.pieces.find((p) => p.i === next - 1)?.text ?? "";
          const context = prev ? `This is part ${next + 1} of ${row.piece_count} of the meeting. The previous part ended with:\n---\n${prev.slice(-800)}\n---\nKeep the same speaker names. Transcribe only THIS clip.` : `This is part ${next + 1} of ${row.piece_count} of the meeting${rec.meetingTitle ? ` “${rec.meetingTitle}”` : ""}.`;
          const raw = await generate([{ text: context }, part], { system: pieceSystem(names), temperature: 0.1, maxOutputTokens: 60_000, timeoutMs: 270_000 });
          text = shiftTimes(raw.trim(), next * row.piece_sec);
        } finally {
          if (fileName) void deleteFile(fileName);
        }
      }
      row = await savePiece(rec.id, { i: next, text: text || `[${clock(next * row.piece_sec)}] [no speech in this part]` });
      return { row };
    }
    // Every piece is in: the summary and the action items.
    const full = shapeTranscript(row).text;
    const out = await generateJson<{ summary?: string; action_items?: { text?: string; owner?: string | null; due?: string | null }[] }>(
      [{ text: `Meeting${rec.meetingTitle ? ` “${rec.meetingTitle}”` : ""} transcript:\n\n${full}` }],
      {
        system: [
          "You read the transcript of a mobile app team's meeting (Gujarati, Hindi and English mixed) and write, in clear English:",
          "1. summary: 5–10 short lines starting with \"- \", the decisions and main points only.",
          "2. action_items: EVERY task, assignment, follow-up or decision that someone has to act on — miss none. One item per distinct task, merged when the same task is said twice.",
          "Each item's text is a short, specific task title in the imperative (e.g. \"Add store listing translations in Indian languages\"), keeping product names, numbers and prices exactly; no filler words.",
          "owner: the person responsible when the meeting says so (use the team member's name as spelled below), else null. due: the deadline as said (\"Friday\", \"18 Dec\") when one is said, else null.",
          names.length ? `Team members: ${names.join(", ")}.` : "",
        ]
          .filter(Boolean)
          .join("\n"),
        schema: ACTION_SCHEMA,
        temperature: 0.2,
        maxOutputTokens: 16_000,
      }
    );
    const items: TranscriptActionItem[] = (out.action_items ?? [])
      .map((a) => ({ text: String(a.text ?? "").trim().slice(0, 300), owner: a.owner ? String(a.owner).trim().slice(0, 80) : null, due: a.due ? String(a.due).trim().slice(0, 40) : null }))
      .filter((a) => a.text)
      .slice(0, 200);
    const { data } = await sb
      .from("recording_transcripts")
      .update({ status: "done", summary: String(out.summary ?? "").trim().slice(0, 8000) || null, action_items: items, error: null })
      .eq("recording_id", rec.id)
      .select(COLS)
      .single();
    return { row: (data as Row) ?? row };
  } catch (e) {
    if (e instanceof GeminiError && (e.status === 429 || e.status === 503 || e.status >= 500)) throw e; // passing: the route reports it, the transcript stays running
    if (e instanceof DriveError) throw e; // storage hiccup: passing too
    const message = e instanceof TranscriptError || e instanceof GeminiError ? e.message : "Something went wrong while transcribing";
    if (!(e instanceof TranscriptError || e instanceof GeminiError)) console.error("[transcript] step failed:", e);
    await sb.from("recording_transcripts").update({ status: "failed", error: message.slice(0, 500) }).eq("recording_id", rec.id);
    throw e instanceof TranscriptError ? e : new TranscriptError(message, e instanceof GeminiError ? e.status : 500);
  } finally {
    working.delete(rec.id);
  }
}
