"use client";

import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { postJson, deleteJson } from "@/lib/http";
import { mutate, mutatePrefix } from "@/lib/client-cache";
import { tabMemGet, tabMemRemove, tabMemSet, timeoutSignal } from "@/lib/compat";
import { useLatest } from "@/lib/use-latest";
import { useSession } from "@/components/providers/session-provider";
import type { Recording } from "@/lib/types";
import { IDLE, type RecordMode, type RecorderState } from "@/lib/recorder/types";
import { acquireMic, acquireScreen, buildCapture, levelOf, recorderOptions, screenRecordingSupported, audioRecordingSupported, type Capture } from "@/lib/recorder/capture";
import { putChunk, type PutResult } from "@/lib/recorder/upload";
import { FileUpload, type UploadIo } from "@/lib/recorder/file-upload";
import { LocalCopy, leftBehind } from "@/lib/recorder/local-copy";
import { keepAwake } from "@/lib/recorder/keep-awake";
import { holdSessionEnd, releaseSessionEnd } from "@/lib/signout";
import { reportClientError } from "@/components/error-reporter";
import { fmtDuration } from "@/lib/recordings";

export type { RecorderPhase, RecordMode, RecorderState } from "@/lib/recorder/types";
export { screenRecordingSupported, audioRecordingSupported } from "@/lib/recorder/capture";

/** Live input levels while recording (0..1), null for a source that isn't recorded. */
export interface RecLevels {
  mic: number | null;
  system: number | null;
}

/* Health monitor thresholds: a level below QUIET is silence (room hiss sits well under it). */
const QUIET = 0.004;
const MIC_SILENT_MS = 60_000;
const SYSTEM_SILENT_MS = 3 * 60_000;
const MONITOR_MS = 500;
/** The screen share ended, nobody answered and nobody speaks: stop by itself after this long. */
const FORGOTTEN_MS = 10 * 60_000;
/** Recorded sound arrives every second; a hole longer than this was a pause by the device. */
const GAP_MS = 15_000;
/** A connection problem shorter than this isn't worth a word. */
const WAITING_SHOWN_MS = 8_000;

/**
 * One recorder for the whole panel. It lives above the pages, so a recording
 * started on the meeting page keeps running when the deck opens, and the
 * recording dock follows the presenter to every screen of this tab.
 *
 * Only Stop ends a recording. Everything else is survived:
 *  - no internet, an ended sign-in, a busy server: recorder/file-upload keeps the bytes and sends them later;
 *  - the shared screen goes away (a projector unplugged, "Stop sharing"): the sound goes on in the same file and
 *    the person can share again, which continues as the next part;
 *  - the browser's recorder fails: a new part starts by itself with the same screen and microphone;
 *  - the page is closed or killed: the device's copy (recorder/local-copy) is sent the next time the panel opens;
 *  - a phone's screen would go off: it is kept on (recorder/keep-awake).
 * What did go wrong is reported to the error log, so an interruption can be explained afterwards.
 *
 * Laptop browsers only for screen capture; audio-only works on phones too.
 */
const PENDING_KEY = "ft_rec_pending";

interface RecorderApi {
  state: RecorderState;
  /** Opens the pre-record check for the meeting (phase "checking"); recording begins from it. */
  start: (meetingId: string, title: string, mode?: RecordMode) => Promise<void>;
  /** From the check dialog: record with the streams it acquired (ownership passes to the recorder). */
  begin: (display: MediaStream | null, mic: MediaStream | null) => void;
  /** Close the check dialog without recording. */
  cancelCheck: () => void;
  /** Current input levels — read by the dock on its own timer, so samples never re-render the app. */
  levels: () => RecLevels;
  stop: () => void;
  /** The screen share ended: pick a screen again; the recording continues as its next part. */
  shareAgain: () => Promise<void>;
  retry: () => void;
  /** Clear a finished or failed card. Does nothing while recording or saving. */
  dismiss: () => void;
  /** Hide the "was paused" notice. */
  closeGap: () => void;
}

const NO_LEVELS: RecLevels = { mic: null, system: null };
const Ctx = createContext<RecorderApi>({ state: IDLE, start: async () => undefined, begin: () => undefined, cancelCheck: () => undefined, levels: () => NO_LEVELS, stop: () => undefined, shareAgain: async () => undefined, retry: () => undefined, dismiss: () => undefined, closeGap: () => undefined });

export function useRecorder(): RecorderApi {
  return useContext(Ctx);
}

/** One file of a recording: its recorder, devices, upload and the device's copy. */
interface Part {
  rec: MediaRecorder;
  cap: Capture;
  up: FileUpload;
  copy: LocalCopy;
  /** performance.now() at its start. */
  at: number;
  /** Date.now() of the last data (this clock also runs while a laptop sleeps). */
  lastData: number;
  /** Its length, fixed when it was asked to stop. */
  seconds: number | null;
  /** The next part took over: it finishes in the background. */
  replaced: boolean;
}

/** Server calls of an upload; each answers instead of throwing. */
function uploadIo(meetingId: string, mime: string): UploadIo {
  return {
    create: () => postJson<{ recording?: Recording; error?: string }>(`/api/meetings/${meetingId}/recordings`, { mime }).then((r) => ({ status: r.status, recording: r.ok ? r.data?.recording : undefined, error: r.data?.error })),
    put: putChunk,
    status: uploadStatus,
    discard: (id) => void deleteJson(`/api/recordings/${id}`),
    wait: (ms) =>
      new Promise((resolve) => {
        const go = () => {
          window.clearTimeout(t);
          window.removeEventListener("online", go);
          document.removeEventListener("visibilitychange", shown);
          resolve();
        };
        const shown = () => document.visibilityState === "visible" && go();
        const t = window.setTimeout(go, ms);
        window.addEventListener("online", go);
        document.addEventListener("visibilitychange", shown);
      }),
    now: () => performance.now(),
  };
}
async function uploadStatus(id: string): Promise<PutResult> {
  try {
    const r = await fetch(`/api/recordings/${id}/chunk`, { credentials: "same-origin", cache: "no-store", signal: timeoutSignal(15_000) });
    const j = (await r.json().catch(() => ({}))) as Partial<PutResult>;
    return { ...j, ok: r.ok, status: r.status };
  } catch {
    return { ok: false, status: 0 };
  }
}
/** Make it seekable now (its seek index is built once, server side) so the first person to open it jumps around at once. */
const indexNow = (r: Recording | null) => {
  if (r) void fetch(`/api/recordings/${r.id}/index`, { method: "POST", credentials: "same-origin", keepalive: true }).catch(() => undefined);
};

/** For the error log: what happened, and the state of things around it. Never the meeting's name. */
function report(what: string, more: Record<string, string | number | boolean> = {}) {
  const facts = { ...more, online: navigator.onLine, visible: document.visibilityState === "visible" };
  reportClientError(new Error(`${what} (${Object.entries(facts).map(([k, v]) => `${k}=${v}`).join(", ")})`), "recorder");
}

/** A system notification, for someone looking at another window while it happens. */
function tell(title: string, body: string) {
  try {
    if (typeof Notification === "undefined" || Notification.permission !== "granted" || (document.visibilityState === "visible" && document.hasFocus())) return;
    void navigator.serviceWorker?.ready.then((sw) => sw.showNotification(title, { body, tag: "ft-recorder", icon: "/brand/icon-192.png", data: { url: location.pathname } })).catch(() => undefined);
  } catch {
    /* the panel itself says it too */
  }
}

export function RecorderProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<RecorderState>(IDLE);
  const patch = useCallback((p: Partial<RecorderState>) => setState((s) => ({ ...s, ...p })), []);
  const live = useLatest(state);
  const uid = useSession().me?.id ?? "";
  const me = useLatest(uid);
  const meeting = useRef<{ id: string; title: string } | null>(null);
  const starting = useRef(false);
  /** The part being recorded, or the last one while it is being saved. */
  const part = useRef<Part | null>(null);
  /** The running part's devices and sound graph (null once released). */
  const capture = useRef<Capture | null>(null);
  const timer = useRef(0);
  const startedAt = useRef(0);
  const monitor = useRef(0);
  /** Stops watching for the microphone being unplugged / plugged back in. */
  const unwatchMic = useRef<() => void>(() => undefined);
  const waitingShown = useRef(0);
  /** Times a failed recorder was started again, so a broken device can't loop. */
  const revived = useRef<number[]>([]);
  /** nextPart() for the handlers of a running part, which are made before it. */
  const nextRef = useRef<(old: Part, display: MediaStream | null, mic: MediaStream | null) => boolean>(() => false);

  const refreshLists = useCallback((meetingId: string) => {
    mutate(`/api/meetings/${meetingId}/recordings`);
    mutatePrefix("/api/recordings");
  }, []);

  /** Stops watching the running part (its devices are released by the part itself). */
  const unwatch = useCallback(() => {
    window.clearInterval(timer.current);
    window.clearInterval(monitor.current);
    unwatchMic.current();
    unwatchMic.current = () => undefined;
    capture.current = null;
  }, []);
  useEffect(
    () => () => {
      capture.current?.release();
      unwatch();
    },
    [unwatch]
  );

  // A session that ends while a meeting is being recorded (or a failed one is still waiting to be saved)
  // never takes the tab to the login screen: the capture goes on, the dock says to sign in again in
  // another tab, and the upload continues by itself once that is done.
  useEffect(() => {
    holdSessionEnd(() => {
      const s = live.current;
      return s.phase === "starting" || s.phase === "recording" || s.phase === "finishing" || (s.phase === "error" && !!s.blob);
    });
    return () => holdSessionEnd(null);
  }, [live]);
  useEffect(() => {
    if (state.phase === "idle" || state.phase === "done" || (state.phase === "error" && !state.blob)) void releaseSessionEnd();
  }, [state.phase, state.blob]);

  // The screen stays on from the first second until the file is saved.
  const busy = state.phase === "starting" || state.phase === "recording" || state.phase === "finishing";
  useEffect(() => {
    if (!busy) return;
    return keepAwake((awake) => patch({ awake }));
  }, [busy, patch]);

  // Leaving the tab mid-recording: warn first. If it still goes, the device's copy is sent when the panel is
  // back; only without one is the upload closed here with what has arrived (a beacon survives the unload).
  useEffect(() => {
    if (state.phase !== "recording" && state.phase !== "finishing") return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    const gone = () => {
      const p = part.current;
      if (!p?.up.id || p.copy.ok) return;
      const seconds = Math.floor((performance.now() - p.at) / 1000);
      tabMemSet(PENDING_KEY, JSON.stringify({ id: p.up.id, meetingId: meeting.current?.id, title: meeting.current?.title, seconds, at: Date.now() }));
      navigator.sendBeacon(`/api/recordings/${p.up.id}/finalize`, new Blob([JSON.stringify({ duration_sec: seconds })], { type: "application/json" }));
    };
    window.addEventListener("beforeunload", warn);
    window.addEventListener("pagehide", gone);
    return () => {
      window.removeEventListener("beforeunload", warn);
      window.removeEventListener("pagehide", gone);
    };
  }, [state.phase]);

  /** Shows a recording that was finished after the page went away — unless another one is on screen. */
  const showKept = useCallback(
    (meetingId: string | null, title: string, seconds: number, r: Recording) => {
      if (meetingId) refreshLists(meetingId);
      setState((s) => (s.phase === "idle" ? { ...IDLE, meetingId, title, phase: "done", seconds, recordedBytes: r.size_bytes, saved: r, note: "The page was closed while recording, so it ends there." } : s));
    },
    [refreshLists]
  );
  // Back after the page went away mid-recording, without a copy on the device: what had arrived was kept.
  useEffect(() => {
    const raw = tabMemGet(PENDING_KEY);
    if (!raw) return;
    tabMemRemove(PENDING_KEY);
    let p: { id: string; meetingId?: string; title?: string; seconds?: number } | null = null;
    try {
      p = JSON.parse(raw);
    } catch {
      p = null;
    }
    if (!p?.id) return;
    const pending = p;
    void postJson<{ recording?: Recording; error?: string }>(`/api/recordings/${pending.id}/finalize`, { duration_sec: pending.seconds ?? null }).then((r) => {
      if (r.ok && r.data?.recording) showKept(pending.meetingId ?? null, pending.title ?? "", pending.seconds ?? 0, r.data.recording);
      else setState({ ...IDLE, meetingId: pending.meetingId ?? null, title: pending.title ?? "", phase: "error", error: r.data?.error || "The recording was interrupted by a reload and nothing of it could be kept" });
    });
  }, [showKept]);
  // …and with one: send the rest and close it. Twice, because the closed page lets go of its copy a moment later.
  useEffect(() => {
    if (!uid) return;
    let running = false;
    const sweep = async () => {
      if (running) return;
      running = true;
      await leftBehind(uid, async (r, blobs) => {
        const total = blobs.reduce((n, b) => n + b.size, 0);
        let sent = 0;
        if (r.recordingId) {
          const s = await uploadStatus(r.recordingId);
          if (!s.ok && s.status !== 404) return false; // offline or signed out: another time
          if (s.ok && s.done && (s.recording?.size_bytes ?? 0) >= total) {
            refreshLists(r.meetingId);
            return true;
          }
          sent = s.received ?? 0;
          if (sent > total) {
            // The last parts went up but never reached the copy: close it with what the server has.
            const f = await postJson<{ recording?: Recording }>(`/api/recordings/${r.recordingId}/finalize`, { duration_sec: Math.round(r.seconds) });
            if (f.data?.recording) showKept(r.meetingId, r.title, Math.round(r.seconds), f.data.recording);
            return f.ok;
          }
        }
        if (!total) return true;
        report("A recording was cut off by the page closing; sending the rest from the device", { seconds: Math.round(r.seconds), mode: r.mode, leftKB: Math.round((total - sent) / 1024) });
        return new Promise<boolean>((resolve) => {
          const up = new FileUpload(
            uploadIo(r.meetingId, r.mime),
            {
              onDone: (rec) => {
                indexNow(rec);
                if (rec) showKept(r.meetingId, r.title, Math.round(r.seconds), rec);
                resolve(true);
              },
              onEmpty: () => resolve(true),
              onRefused: () => resolve(false),
            },
            r.mime,
            () => r.seconds,
            { id: r.recordingId, blobs, sent }
          );
          void up.finish(r.seconds);
        });
      }).catch(() => undefined);
      running = false;
    };
    const a = window.setTimeout(sweep, 1500);
    const b = window.setTimeout(sweep, 20_000);
    return () => {
      window.clearTimeout(a);
      window.clearTimeout(b);
    };
  }, [uid, refreshLists, showKept]);

  /** "No internet" only after it has lasted a little; gone at once when it works again. */
  const showWaiting = useCallback(
    (w: RecorderState["waiting"]) => {
      window.clearTimeout(waitingShown.current);
      if (!w) return patch({ waiting: null });
      if (w === "signin") return patch({ waiting: w });
      waitingShown.current = window.setTimeout(() => {
        patch({ waiting: w });
        report("A recording is waiting for a connection");
      }, WAITING_SHOWN_MS);
    },
    [patch]
  );

  const stop = useCallback(() => {
    const p = part.current;
    if (!p || p.seconds !== null) return;
    p.seconds = (performance.now() - p.at) / 1000;
    patch({ phase: "finishing", finishProgress: 0, finishStartedAt: performance.now(), shareLost: false });
    if (p.rec.state !== "inactive") p.rec.stop(); // the last data, then onstop
  }, [patch]);
  const stopRef = useLatest(stop);

  const start = useCallback(
    async (meetingId: string, title: string, mode: RecordMode = "screen") => {
      const supported = mode === "audio" ? audioRecordingSupported() : screenRecordingSupported();
      if (!supported) {
        setState({ ...IDLE, meetingId, title, mode, phase: "error", error: mode === "audio" ? "This browser can't record audio" : "This browser can't record the screen — use Chrome or Edge on a laptop" });
        return;
      }
      // One recording at a time: not while one is being checked, started, recorded or saved.
      const p = live.current.phase;
      if (starting.current || p === "checking" || p === "starting" || p === "recording" || p === "finishing") return;
      meeting.current = { id: meetingId, title };
      setState({ ...IDLE, meetingId, title, mode, phase: "checking" });
    },
    [live]
  );

  const cancelCheck = useCallback(() => {
    setState((s) => (s.phase === "checking" ? IDLE : s));
  }, []);

  /** Levels for the dock's meters: read on demand, never stored in state. */
  const levelBuf = useRef<Float32Array<ArrayBuffer> | null>(null);
  const levels = useCallback((): RecLevels => {
    const c = capture.current;
    if (!c) return NO_LEVELS;
    const buf = (levelBuf.current ??= new Float32Array(1024));
    return {
      mic: c.micMeter && c.micTrack?.readyState === "live" ? levelOf(c.micMeter, buf) : null,
      system: c.systemMeter && c.systemTrack?.readyState === "live" ? levelOf(c.systemMeter, buf) : null,
    };
  }, []);

  /**
   * Watches the sound while recording, so nobody learns AFTER the meeting that it has none:
   * a source that ended or was muted, a microphone silent for a minute, the computer's sound
   * silent for three (soft — a call can be quiet). State changes only when the message does.
   */
  const startMonitor = useCallback(
    (cap: Capture) => {
      window.clearInterval(monitor.current);
      const buf = new Float32Array(1024);
      const t0 = performance.now();
      let micHeard = t0;
      let sysHeard = t0;
      let mutedSince = 0;
      let last = "";
      let micSeen = cap.micTrack;
      let rejoinedUntil = 0;
      monitor.current = window.setInterval(() => {
        const now = performance.now();
        let w: { text: string; soft: boolean } | null = null;
        const mic = cap.micTrack;
        // Once the share is gone its sound is too — that is said on its own.
        const sys = live.current.shareLost ? null : cap.systemTrack;
        // A call or a locked phone puts the sound graph to sleep; it has to be woken by hand.
        cap.wake();
        if (mic !== micSeen) {
          // A new microphone was plugged in: its silence counts from now.
          if (micSeen && mic) rejoinedUntil = now + 6000;
          micSeen = mic;
          micHeard = now;
          mutedSince = 0;
        }
        if (mic) {
          if (mic.readyState === "ended") w = { text: "Your microphone was disconnected — plug it back in and it's picked up again by itself. The recording goes on.", soft: false };
          else {
            if (mic.muted) mutedSince ||= now;
            else mutedSince = 0;
            if (cap.micMeter && levelOf(cap.micMeter, buf) > QUIET) micHeard = now;
            if (mutedSince && now - mutedSince > 5000) w = { text: "Your microphone is muted by the computer — unmute it", soft: false };
            else if (now - micHeard > MIC_SILENT_MS) w = { text: `No sound from your microphone for ${Math.floor((now - micHeard) / 60_000)} min — check it isn't muted`, soft: false };
          }
        }
        // Nobody answered "the screen share ended" and the room is silent: the meeting is over.
        if (live.current.shareLost && now - micHeard > FORGOTTEN_MS) {
          stopRef.current();
          return;
        }
        if (!w && sys) {
          if (sys.readyState === "ended") w = { text: "The computer's sound stopped being shared — only the microphone is recorded now", soft: false };
          else {
            if (cap.systemMeter && levelOf(cap.systemMeter, buf) > QUIET) sysHeard = now;
            if (now - sysHeard > SYSTEM_SILENT_MS) w = { text: `No computer sound for ${Math.floor((now - sysHeard) / 60_000)} min — fine if nobody on the call is talking`, soft: true };
          }
        }
        if (!w && now < rejoinedUntil) {
          const label = mic?.label?.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, "");
          w = { text: `Microphone connected again${label ? ` (${label})` : ""} — the recording has its sound`, soft: true };
        }
        const key = w ? `${w.soft}|${w.text}` : "";
        if (key !== last) {
          last = key;
          patch({ warning: w });
        }
      }, MONITOR_MS);
    },
    [patch, live, stopRef]
  );

  /**
   * Keeps the microphone in the recording when it is unplugged and plugged back in (or the computer
   * switches inputs): a mic that ended is re-opened as soon as an input exists again (on the browser's
   * "devicechange" event, and every 2 s as a fallback), and when the microphone the recording started
   * with comes back while another one stands in, it is switched back to. The recorded track never
   * changes (capture.swapMic), so the recording itself never stops.
   */
  const watchMic = useCallback(
    (cap: Capture) => {
      const md = navigator.mediaDevices;
      if (!md || !cap.micTrack) return;
      const first = cap.micTrack.getSettings();
      // groupId names the physical device; deviceId "default" would follow whatever the OS picks.
      const wantGroup = first.groupId || null;
      let busy = false;
      let stopped = false;
      // A phone may hand the microphone back muted after a call or a locked screen: opened again, once per return.
      let returned = document.visibilityState === "visible" ? 0 : -1;
      const realInput = (d: MediaDeviceInfo) => d.kind === "audioinput" && d.deviceId !== "default" && d.deviceId !== "communications";
      const check = async () => {
        if (busy || stopped || capture.current !== cap) return;
        const cur = cap.micTrack;
        busy = true;
        try {
          const inputs = (await md.enumerateDevices().catch(() => [] as MediaDeviceInfo[])).filter((d) => d.kind === "audioinput");
          if (!inputs.length) return;
          // Some browsers leave an unplugged mic "live" but silent: its device missing from the list means it's gone.
          const curGroup = cur?.getSettings().groupId;
          const dead = !!cur?.muted && returned > 0 && Date.now() - returned > 3000;
          if (dead) returned = 0;
          const curLive = !dead && !!cur && cur.readyState === "live" && (!curGroup || inputs.some((d) => d.groupId === curGroup));
          const back = wantGroup ? inputs.find((d) => realInput(d) && d.groupId === wantGroup) : undefined;
          const onWanted = curLive && !!wantGroup && cur!.getSettings().groupId === wantGroup;
          // Nothing to do: the mic is live and either it is the one we started with or that one is still away.
          if (curLive && (onWanted || !back)) return;
          const next = await acquireMic(back?.deviceId).catch(() => (back ? acquireMic().catch(() => null) : null));
          if (!next) return;
          if (stopped || capture.current !== cap) {
            next.getTracks().forEach((t) => t.stop());
            return;
          }
          // The health monitor notices the new track and says "Microphone connected again".
          if (cap.swapMic(next)) cap.micTrack?.addEventListener("ended", onEnded);
        } finally {
          busy = false;
        }
      };
      const onEnded = () => void check();
      const onChange = () => void check();
      cap.micTrack.addEventListener("ended", onEnded);
      md.addEventListener("devicechange", onChange);
      const onShown = () => {
        returned = document.visibilityState === "visible" ? Date.now() : -1;
        if (returned > 0) cap.wake();
      };
      document.addEventListener("visibilitychange", onShown);
      const poll = window.setInterval(() => {
        if (cap.micTrack?.readyState !== "live" || (cap.micTrack.muted && returned > 0)) void check();
      }, 2000);
      unwatchMic.current = () => {
        stopped = true;
        md.removeEventListener("devicechange", onChange);
        document.removeEventListener("visibilitychange", onShown);
        window.clearInterval(poll);
      };
    },
    []
  );

  /** What a finished or refused upload means for the screen. */
  const uploadEvents = useCallback(
    (meetingId: string, mine: () => boolean, copy: () => LocalCopy) => ({
      onRow: (id: string) => {
        copy().setRow(id);
        refreshLists(meetingId); // the meeting's card shows the recording as in progress right away
      },
      onWaiting: (w: RecorderState["waiting"]) => {
        if (mine()) showWaiting(w);
      },
      onDone: (r: Recording | null) => {
        void copy().remove();
        indexNow(r);
        refreshLists(meetingId);
        if (mine()) patch({ phase: "done", saved: r, blob: null, waiting: null });
      },
      onEmpty: () => {
        void copy().remove();
        refreshLists(meetingId);
        if (mine()) patch({ phase: "error", error: "Nothing was recorded — it stopped before anything was captured", blob: null, saved: null });
      },
      onRefused: (error: string) => {
        report("The server refused a recording", { error });
        if (!mine()) return;
        const p = part.current;
        const s = live.current;
        // Refused before it got going (no access, the meeting is gone): say so now, not after the meeting.
        if (p && s.phase === "recording" && !p.up.sent && performance.now() - startedAt.current < 20_000) {
          p.replaced = true;
          p.rec.onstop = null;
          if (p.rec.state !== "inactive") p.rec.stop();
          p.cap.release();
          unwatch();
          void p.copy.remove();
          part.current = null;
          setState({ ...IDLE, meetingId, title: s.title, mode: s.mode, phase: "error", error });
        } else if (s.phase === "recording") patch({ refused: error });
        else patch({ phase: "error", error: `Couldn't save the recording: ${error}.`, blob: p?.up.blob() ?? s.blob, waiting: null });
      },
    }),
    [live, patch, refreshLists, showWaiting, unwatch]
  );

  /** Starts a file with these streams. The part before it (if any) goes on being saved in the background. */
  const startPart = useCallback(
    (mode: RecordMode, display: MediaStream | null, mic: MediaStream | null, m: { id: string; title: string }) => {
      // The browser's recorder gave up although the devices still work: go on with a new part.
      const revive = (p: Part): boolean => {
        const now = Date.now();
        revived.current = revived.current.filter((t) => now - t < 60_000);
        const screen = p.cap.display?.getVideoTracks().some((t) => t.readyState === "live") ? p.cap.display : null;
        const sound = p.cap.micTrack?.readyState === "live" ? new MediaStream([p.cap.micTrack]) : null;
        if (revived.current.length >= 3 || (!screen && !sound)) return false;
        revived.current.push(now);
        return nextRef.current(p, screen, sound);
      };
      const cap = buildCapture(mode, display, mic);
      try {
        if (!cap.stream.getTracks().length) throw Object.assign(new Error("nothing to record"), { name: "NotFoundError" });
        const rec = new MediaRecorder(cap.stream, recorderOptions(mode, cap.mime));
        const at = performance.now();
        rec.start(1000); // its first data comes a second from now
        const copy = new LocalCopy({ uid: me.current, meetingId: m.id, title: m.title, mode, mime: cap.mime });
        const length = () => (performance.now() - at) / 1000;
        const up: FileUpload = new FileUpload(uploadIo(m.id, cap.mime), uploadEvents(m.id, () => part.current?.up === up, () => copy), cap.mime, length);
        const p: Part = { rec, cap, up, copy, at, lastData: Date.now(), seconds: null, replaced: false };
        const sound = !!(cap.micTrack || cap.systemTrack);
        rec.ondataavailable = (e) => {
          if (!e.data.size) return;
          const gap = Date.now() - p.lastData;
          p.lastData = Date.now();
          // Held back and delivered late is fine; hardly any bytes for the time that passed means it was not recorded.
          if (sound && gap > GAP_MS && e.data.size < (gap / 1000) * 4000) {
            const clock = (t: number) => new Date(t).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
            patch({ gap: `This device paused the recording for ${fmtDuration(gap / 1000)} (${clock(Date.now() - gap)} to ${clock(Date.now())}). That part is missing; it is recording again now.` });
            report("The device paused a recording", { gapSeconds: Math.round(gap / 1000), mode });
          }
          copy.add(e.data, length());
          up.push(e.data);
          if (!p.replaced) patch({ recordedBytes: up.recorded });
        };
        rec.onerror = (e) => report("The browser's recorder failed", { error: String((e as Event & { error?: DOMException }).error?.name ?? "unknown"), seconds: Math.round(length()), mode });
        rec.onstop = () => {
          const asked = p.seconds !== null;
          p.seconds ??= length() - Math.max(0, Date.now() - p.lastData - 1000) / 1000;
          if (!asked && !p.replaced && revive(p)) return void up.finish(p.seconds);
          cap.release(p.replaced);
          if (!p.replaced) {
            unwatch();
            if (!asked) {
              report("A recording ended by itself", { seconds: Math.round(p.seconds), mode });
              patch({ note: "It ended by itself: the browser lost the screen and the microphone." });
              tell("Recording stopped", "The browser lost the screen and the microphone. What was recorded is being saved.");
            }
            if (up.state === "refused") patch({ phase: "error", error: `Couldn't save the recording: ${live.current.refused ?? "the server refused it"}.`, blob: up.blob() });
            else if (live.current.phase !== "finishing") patch({ phase: "finishing", finishProgress: 0, finishStartedAt: performance.now(), shareLost: false });
          }
          void up.finish(p.seconds);
        };
        // The share can end by itself (a projector unplugged, the shared window closed) or from the browser's own
        // "Stop sharing" bar; the two look the same. The sound goes on, and the person is asked.
        cap.display?.getVideoTracks()[0]?.addEventListener("ended", () => {
          if (part.current !== p || p.seconds !== null) return;
          report("The screen share ended during a recording", { seconds: Math.round(length()), mic: cap.micTrack?.readyState ?? "none" });
          if (cap.micTrack?.readyState === "live") {
            patch({ shareLost: true });
            tell("Screen sharing stopped", "The sound is still being recorded. Open FactoTasks to share the screen again or stop.");
          } else if (rec.state !== "inactive") {
            // No microphone: nothing is left to record.
            p.seconds = length();
            patch({ phase: "finishing", finishProgress: 0, finishStartedAt: performance.now(), note: "It ended when the screen share stopped." });
            rec.stop();
          }
        });
        part.current = p;
        capture.current = cap;
        window.clearInterval(timer.current);
        timer.current = window.setInterval(() => {
          patch({ seconds: Math.floor((performance.now() - startedAt.current) / 1000) });
          void up.pump();
        }, 1000);
        startMonitor(cap);
        unwatchMic.current();
        watchMic(cap);
        return p;
      } catch (e) {
        cap.release(true);
        throw e;
      }
    },
    [live, me, patch, startMonitor, watchMic, uploadEvents, unwatch]
  );

  /** Continues the recording as a new file with these streams; the old part is saved in the background. */
  const nextPart = useCallback(
    (old: Part, display: MediaStream | null, mic: MediaStream | null): boolean => {
      const m = meeting.current;
      if (!m) return false;
      old.replaced = true;
      try {
        startPart(display ? "screen" : "audio", display, mic, m);
      } catch {
        old.replaced = false;
        return false;
      }
      if (old.rec.state !== "inactive") {
        old.seconds ??= (performance.now() - old.at) / 1000;
        old.rec.stop();
      } else old.cap.release(true);
      patch({ shareLost: false, waiting: null, refused: null });
      return true;
    },
    [startPart, patch]
  );
  useEffect(() => {
    nextRef.current = nextPart;
  }, [nextPart]);

  const begin = useCallback(
    (display: MediaStream | null, mic: MediaStream | null) => {
      const m = meeting.current;
      const s0 = live.current;
      const drop = () => [display, mic].forEach((st) => st?.getTracks().forEach((t) => t.stop()));
      if (!m || starting.current || s0.phase !== "checking") {
        drop();
        return;
      }
      const mode = s0.mode;
      starting.current = true;
      revived.current = [];
      patch({ phase: "starting" });
      try {
        if (mode === "screen" && !display?.getVideoTracks().some((t) => t.readyState === "live")) throw Object.assign(new Error("screen gone"), { name: "NotFoundError" });
        startedAt.current = performance.now();
        // Recording starts NOW; the upload is opened alongside and the first pieces wait for it.
        const first = startPart(mode, display, mic, m);
        patch({ phase: "recording", seconds: 0, warning: null });
        void first.up.pump(); // opens the upload now
      } catch (e) {
        drop();
        unwatch();
        const name = (e as { name?: string } | null)?.name;
        setState({ ...IDLE, meetingId: m.id, title: m.title, mode, phase: "error", error: name === "NotFoundError" ? (mode === "audio" ? "No microphone was found" : "The screen share ended before recording started — try again") : "Couldn't start recording" });
      } finally {
        starting.current = false;
      }
    },
    [live, patch, startPart, unwatch]
  );

  const sharing = useRef(false);
  const shareAgain = useCallback(async () => {
    if (sharing.current || !live.current.shareLost) return;
    sharing.current = true;
    try {
      const display = await acquireScreen().catch(() => null);
      if (!display) return; // closed the browser's picker: still asked
      const p = part.current;
      const mic = p?.cap.micTrack;
      if (!p || p.seconds !== null || !live.current.shareLost || !nextRef.current(p, display, mic?.readyState === "live" ? new MediaStream([mic]) : null)) display.getTracks().forEach((t) => t.stop());
    } finally {
      sharing.current = false;
    }
  }, [live]);

  // The saving bar follows the bytes that were still to go when Stop was pressed.
  useEffect(() => {
    if (state.phase !== "finishing") return;
    const up = part.current?.up;
    if (!up) return;
    const base = up.sent;
    const t = window.setInterval(() => {
      const left = up.recorded - base;
      patch({ finishProgress: left > 0 ? Math.min(0.95, (up.sent - base) / left) : 0.95 });
    }, 250);
    return () => window.clearInterval(t);
  }, [state.phase, state.finishStartedAt, patch]);

  /** After a refusal: the kept file again, as a new recording. */
  const retry = useCallback(() => {
    const { blob, seconds, phase } = live.current;
    const m = meeting.current;
    const old = part.current;
    if (!blob || !m || phase !== "error" || !old) return;
    const length = old.seconds ?? seconds;
    const up: FileUpload = new FileUpload(uploadIo(m.id, blob.type || "video/webm"), uploadEvents(m.id, () => part.current?.up === up, () => old.copy), blob.type || "video/webm", () => length, { id: null, blobs: [blob], sent: 0 });
    part.current = { ...old, up };
    patch({ phase: "finishing", error: null, refused: null, finishProgress: 0, finishStartedAt: performance.now(), recordedBytes: blob.size });
    void up.finish(length);
  }, [live, patch, uploadEvents]);

  const dismiss = useCallback(() => {
    setState((s) => (s.phase === "recording" || s.phase === "finishing" || s.phase === "starting" || s.phase === "checking" ? s : IDLE));
  }, []);
  const closeGap = useCallback(() => patch({ gap: null }), [patch]);

  // One value per state change: consumers re-render when the recording moves, never because the provider's parent did.
  const api = useMemo<RecorderApi>(() => ({ state, start, begin, cancelCheck, levels, stop, shareAgain, retry, dismiss, closeGap }), [state, start, begin, cancelCheck, levels, stop, shareAgain, retry, dismiss, closeGap]);
  // The handlers read refs when CALLED (events), never during render; the compiler lint cannot see that through the context value.
  // eslint-disable-next-line react-hooks/refs
  return createElement(Ctx.Provider, { value: api }, children);
}
