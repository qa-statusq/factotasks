import type { Recording } from "@/lib/types";

/** "checking": the pre-record check dialog is open (nothing captured for the recording yet). */
export type RecorderPhase = "idle" | "checking" | "starting" | "recording" | "finishing" | "done" | "error";
export type RecordMode = "screen" | "audio";

export interface RecorderState {
  meetingId: string | null;
  title: string;
  mode: RecordMode;
  phase: RecorderPhase;
  /** Seconds recorded so far. */
  seconds: number;
  /** Bytes produced by the recorder so far (only ever grows while recording). */
  recordedBytes: number;
  /** 0..1 — after Stop: how much of the part still to send has gone (never reaches 1 before the file is confirmed). */
  finishProgress: number;
  error: string | null;
  saved: Recording | null;
  /** The whole recording as a file when saving failed, so it can still be downloaded. */
  blob: Blob | null;
  /** A word on how it ended, e.g. after a reload. */
  note: string | null;
  /** When Stop was pressed (ms since page load) — the saving bar paces itself from it. */
  finishStartedAt: number;
  /** A live problem with the sound while recording ("No sound from your microphone…"); soft = may be fine. */
  warning: { text: string; soft: boolean } | null;
  /** The shared screen went away; the sound is still being recorded. */
  shareLost: boolean;
  /** Nothing can be sent right now (the recording goes on and is kept on the device). */
  waiting: "network" | "signin" | null;
  /** The server refused this recording while it runs: it can only be downloaded at the end. */
  refused: string | null;
  /** The device paused the recording for a while: what is missing. */
  gap: string | null;
  /** The screen is kept on while recording; false = this device won't allow it. */
  awake: boolean | null;
}

export const IDLE: RecorderState = { meetingId: null, title: "", mode: "screen", phase: "idle", seconds: 0, recordedBytes: 0, finishProgress: 0, error: null, saved: null, blob: null, note: null, finishStartedAt: 0, warning: null, shareLost: false, waiting: null, refused: null, gap: null, awake: null };
