"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import type { ChatAttachment } from "@/lib/chat/types";

export const VOICE_MAX_SECONDS = 120;
export const isVoiceNote = (a: Pick<ChatAttachment, "mime">) => a.mime.startsWith("audio/");

const mmss = (s: number) => (Number.isFinite(s) && s >= 0 ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}` : "0:00");

/** A voice note in a message: play / pause, a bar you can tap to seek, the time. */
export function VoiceNote({ src, name, mine }: { src: string; name: string; mine: boolean }) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [dur, setDur] = useState(0);
  const [at, setAt] = useState(0);

  // Browser-recorded WebM carries no length until it has been read to the end: ask for a far point once,
  // the browser then knows the real length, and go back to the start.
  const onMeta = () => {
    const el = audio.current;
    if (!el) return;
    if (Number.isFinite(el.duration) && el.duration > 0) return setDur(el.duration);
    const fix = () => {
      el.removeEventListener("durationchange", fix);
      if (Number.isFinite(el.duration)) setDur(el.duration);
      el.currentTime = 0;
    };
    el.addEventListener("durationchange", fix);
    el.currentTime = 1e7;
  };

  const toggle = () => {
    const el = audio.current;
    if (!el) return;
    if (el.paused) {
      // One voice note at a time across the page.
      document.querySelectorAll("audio[data-voice]").forEach((o) => o !== el && (o as HTMLAudioElement).pause());
      void el.play().catch(() => setPlaying(false));
    } else el.pause();
  };

  const pct = dur ? Math.min(100, (at / dur) * 100) : 0;
  return (
    <div className={cn("flex w-[260px] max-w-full items-center gap-2.5 rounded-xl px-2 py-1.5 ring-1", mine ? "bg-surface/70 ring-chat-mine-line" : "bg-canvas ring-line")}>
      <audio
        ref={audio}
        data-voice
        src={src}
        preload="metadata"
        onLoadedMetadata={onMeta}
        onTimeUpdate={(e) => setAt(e.currentTarget.currentTime)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setAt(0);
        }}
        aria-label={name}
      />
      <button type="button" onClick={toggle} className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-ink text-on-ink transition-transform active:scale-95" aria-label={playing ? "Pause voice note" : "Play voice note"}>
        {playing ? (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <rect x="6" y="5" width="4" height="14" rx="1" />
            <rect x="14" y="5" width="4" height="14" rx="1" />
          </svg>
        ) : (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z" />
          </svg>
        )}
      </button>
      <div className="min-w-0 flex-1">
        <div
          role="slider"
          tabIndex={0}
          aria-label="Position"
          aria-valuemin={0}
          aria-valuemax={Math.round(dur)}
          aria-valuenow={Math.round(at)}
          onClick={(e) => {
            const el = audio.current;
            if (!el || !dur) return;
            const r = e.currentTarget.getBoundingClientRect();
            el.currentTime = Math.max(0, Math.min(dur, ((e.clientX - r.left) / r.width) * dur));
          }}
          onKeyDown={(e) => {
            const el = audio.current;
            if (!el || !dur) return;
            if (e.key === "ArrowRight") el.currentTime = Math.min(dur, el.currentTime + 5);
            else if (e.key === "ArrowLeft") el.currentTime = Math.max(0, el.currentTime - 5);
            else if (e.key === " " || e.key === "Enter") {
              e.preventDefault();
              toggle();
            }
          }}
          className="relative h-6 cursor-pointer"
        >
          <span className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-ink/15" />
          <span className="absolute left-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-ink" style={{ width: `${pct}%` }} />
          <span className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-ink shadow" style={{ left: `${pct}%` }} />
        </div>
        <span className="block text-[11px] tabular-nums text-ink-subtle">
          {playing || at > 0 ? mmss(at) : mmss(dur)}
          {playing || at > 0 ? ` / ${mmss(dur)}` : " · Voice note"}
        </span>
      </div>
    </div>
  );
}

/** The best sound format this browser records, and the file name it should carry. */
function recordingFormat(): { mime: string; ext: string } | null {
  if (typeof MediaRecorder === "undefined") return null;
  const options = [
    { mime: "audio/webm;codecs=opus", ext: "weba" },
    { mime: "audio/webm", ext: "weba" },
    { mime: "audio/mp4", ext: "m4a" },
    { mime: "audio/ogg;codecs=opus", ext: "ogg" },
  ];
  return options.find((o) => MediaRecorder.isTypeSupported(o.mime)) ?? null;
}

export const canRecordVoice = () => typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia && !!recordingFormat();

/**
 * Record a voice note (up to 2 minutes; stops by itself at the limit). `stop()` resolves with the file,
 * `cancel()` throws the recording away. The microphone is released either way.
 */
export function useVoiceRecorder(onLimit: () => void) {
  const [state, setState] = useState<"idle" | "starting" | "recording">("idle");
  const [seconds, setSeconds] = useState(0);
  const [level, setLevel] = useState(0);
  const rec = useRef<{ mr: MediaRecorder; stream: MediaStream; chunks: Blob[]; started: number; tick: number; ctx: AudioContext | null; raf: number; fmt: { mime: string; ext: string } } | null>(null);
  const limitRef = useRef(onLimit);
  useEffect(() => {
    limitRef.current = onLimit;
  }, [onLimit]);

  // Bumped by every release (cancel, stop, unmount): a microphone granted after that is let go at once.
  const gen = useRef(0);
  const release = useCallback(() => {
    gen.current++;
    const r = rec.current;
    if (r) {
      window.clearInterval(r.tick);
      cancelAnimationFrame(r.raf);
      r.stream.getTracks().forEach((t) => t.stop());
      void r.ctx?.close().catch(() => {});
      rec.current = null;
    }
    // Always back to idle — also when Discard is pressed while the browser is still asking for the
    // microphone (no recorder yet): start() then lets the late stream go and must not leave "Starting…".
    setState("idle");
    setSeconds(0);
    setLevel(0);
  }, []);

  useEffect(() => release, [release]);

  const start = useCallback(async (): Promise<string | null> => {
    const fmt = recordingFormat();
    if (!fmt) return "This browser can't record voice notes";
    setState("starting");
    const g = gen.current;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      if (gen.current === g) setState("idle");
      return (e as Error)?.name === "NotAllowedError" ? "Allow the microphone for this site to record a voice note" : "Couldn't use the microphone";
    }
    // Cancelled or unmounted while the browser asked: don't leave the microphone on (and no timer).
    if (gen.current !== g) {
      stream.getTracks().forEach((t) => t.stop());
      return null;
    }
    let mr: MediaRecorder;
    try {
      mr = new MediaRecorder(stream, { mimeType: fmt.mime, audioBitsPerSecond: 32_000 });
    } catch {
      // The browser can't record this format after all: let the microphone go, back to idle.
      stream.getTracks().forEach((t) => t.stop());
      setState("idle");
      return "This browser can't record voice notes";
    }
    const chunks: Blob[] = [];
    mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    mr.start(1000);
    // A live level meter, so it's clear the microphone hears you.
    let ctx: AudioContext | null = null;
    let raf = 0;
    try {
      ctx = new AudioContext();
      const an = ctx.createAnalyser();
      an.fftSize = 256;
      ctx.createMediaStreamSource(stream).connect(an);
      const buf = new Uint8Array(an.fftSize);
      const loop = () => {
        an.getByteTimeDomainData(buf);
        let peak = 0;
        for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
        setLevel(Math.min(1, peak / 64));
        raf = requestAnimationFrame(loop);
        if (rec.current) rec.current.raf = raf;
      };
      raf = requestAnimationFrame(loop);
    } catch {
      ctx = null;
    }
    const started = Date.now();
    const tick = window.setInterval(() => {
      const s = Math.floor((Date.now() - started) / 1000);
      setSeconds(s);
      if (s >= VOICE_MAX_SECONDS) limitRef.current();
    }, 250);
    rec.current = { mr, stream, chunks, started, tick, ctx, raf, fmt };
    setState("recording");
    return null;
  }, []);

  const stop = useCallback(async (): Promise<File | null> => {
    const r = rec.current;
    if (!r) return null;
    const took = (Date.now() - r.started) / 1000;
    await new Promise<void>((res) => {
      r.mr.onstop = () => res();
      try {
        r.mr.stop();
      } catch {
        res();
      }
    });
    const blob = new Blob(r.chunks, { type: r.fmt.mime.split(";")[0] });
    const ext = r.fmt.ext;
    release();
    if (took < 0.8 || blob.size < 1200) return null; // a tap, not a recording
    const stamp = new Date().toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" }).replace(/[,:]/g, "").replace(/\s+/g, " ");
    return new File([blob], `Voice note ${stamp}.${ext}`, { type: blob.type });
  }, [release]);

  return { state, seconds, level, start, stop, cancel: release };
}

export { mmss as voiceTime };
