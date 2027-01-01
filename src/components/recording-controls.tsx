"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, useMemo } from "react";
import { Button, buttonClass } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import dynamic from "next/dynamic";
import { SectionBoundary } from "@/components/section-boundary";
import { useRecorder, screenRecordingSupported, audioRecordingSupported, type RecordMode, type RecLevels, type RecorderState } from "@/lib/use-recorder";
import { fmtClock, fmtDuration, recordingLabel } from "@/lib/recordings";
import { fmtBytes } from "@/lib/format";
import { istDayKey } from "@/lib/ist";
import { cn } from "@/lib/cn";
import { useLatest } from "@/lib/use-latest";
import { anchorRect } from "@/lib/viewport";
import { IconCircleDot, IconDownload, IconX, IconMic, IconVideo, IconChevronDown, IconPlay, IconCheck, IconPresentation, IconAlert, IconMonitor } from "@/components/ui/icons";

// This overlay sits in every page's shell, but the check dialog (screen / mic test) and the
// player are only needed when a recording starts or is played back: their code loads then.
const loadRecordCheck = () => import("@/components/record-check");
const RecordCheck = dynamic(() => loadRecordCheck().then((m) => m.RecordCheck));
const RecordingDialog = dynamic(() => import("@/components/recording-dialog").then((m) => m.RecordingDialog));

/** Fetch the check dialog's code in idle time on the meeting screens, so Record opens it at once. */
function useRecordCheckPreload(on: boolean) {
  useEffect(() => {
    if (!on) return;
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
    const go = () => void loadRecordCheck().catch(() => {});
    if (w.requestIdleCallback) {
      const id = w.requestIdleCallback(go, { timeout: 5000 });
      return () => w.cancelIdleCallback?.(id);
    }
    const t = window.setTimeout(go, 2000);
    return () => window.clearTimeout(t);
  }, [on]);
}

/** The check dialog failed to draw: say so and leave the check, instead of a stuck invisible step. */
function CheckFailed({ onCancel }: { onCancel: () => void }) {
  const { toast } = useToast();
  const done = useRef(false);
  useEffect(() => {
    if (done.current) return;
    done.current = true;
    toast("Couldn't open the recording check", "error");
    onCancel();
  }, [toast, onCancel]);
  return null;
}

/** True on the meeting's day in India and any day after — open or closed. */
export function canRecordMeeting(m: { status: "open" | "finalized"; held_at: string }): boolean {
  // A closed meeting can still be recorded (a follow-up talk) — no reopening needed.
  return istDayKey(new Date().toISOString()) >= istDayKey(m.held_at);
}

/** The record menu's width (w-64), for choosing the side it opens to. */
const MENU_WIDTH = 256;

/**
 * "Record meeting" on the meeting page: a menu with the two ways to record.
 * While a recording runs the same spot becomes one chip — a soft red dot,
 * the time as hh:mm:ss and the stop square — nothing else.
 */
export function RecordButton({ meetingId, title, className }: { meetingId: string; title: string; className?: string }) {
  const { state, start, stop } = useRecorder();
  const [open, setOpen] = useState(false);
  // The menu opens towards the side with room: from the button's right edge when
  // a left-anchored menu would run past the screen (phones, where the page clips it).
  const [alignRight, setAlignRight] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  if (!audioRecordingSupported()) return null;
  const mine = state.meetingId === meetingId;
  if (state.phase === "recording" && mine) return <RecordingChip seconds={state.seconds} mode={state.mode} onStop={stop} className={className} />;
  const busy = state.phase === "checking" || state.phase === "starting" || state.phase === "recording" || state.phase === "finishing";
  const pick = (mode: RecordMode) => {
    setOpen(false);
    void start(meetingId, title, mode);
  };
  return (
    <span ref={ref} className={cn("relative inline-flex", className)}>
      <Button
        variant="secondary"
        size="sm"
        onClick={() => {
          const r = ref.current ? anchorRect(ref.current) : null;
          setAlignRight(!!r && r.left + MENU_WIDTH + 8 > r.vw);
          setOpen((o) => !o);
        }}
        disabled={busy}
        title={busy && !mine ? "Another recording is running" : "Record this meeting"}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <IconCircleDot size={14} className="text-rose-500" /> Record meeting <IconChevronDown size={13} className="-mr-0.5 text-ink-subtle" />
      </Button>
      {open && (
        <div role="menu" className={cn("absolute top-full z-30 mt-1 w-64 overflow-hidden rounded-xl border border-line bg-surface p-1 shadow-pop", alignRight ? "right-0" : "left-0")}>
          {screenRecordingSupported() && (
            <button type="button" role="menuitem" onClick={() => pick("screen")} className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-canvas">
              <IconVideo size={16} className="mt-0.5 shrink-0 text-ink-muted" />
              <span>
                <span className="block text-[13px] font-medium text-ink">Screen + audio</span>
                <span className="block text-[11.5px] text-ink-subtle">The whole screen, its sound and your microphone — checked before it starts</span>
              </span>
            </button>
          )}
          <button type="button" role="menuitem" onClick={() => pick("audio")} className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-canvas">
            <IconMic size={16} className="mt-0.5 shrink-0 text-ink-muted" />
            <span>
              <span className="block text-[13px] font-medium text-ink">Audio only</span>
              <span className="block text-[11.5px] text-ink-subtle">Just the microphone — small file, works on phones</span>
            </span>
          </button>
        </div>
      )}
    </span>
  );
}

/** One chip: ● 00:12:34 ■ — soft red on white; the square stops. */
function RecordingChip({ seconds, mode, onStop, className }: { seconds: number; mode?: RecordMode; onStop?: () => void; className?: string }) {
  return (
    <span className={cn("inline-flex h-8 items-center gap-2 rounded-full bg-rose-50 pl-2.5 text-[12.5px] font-semibold tabular-nums text-rose-700 ring-1 ring-inset ring-rose-200", onStop ? "pr-1" : "pr-2.5", className)} role="status" aria-label={`Recording, ${fmtClock(seconds)}`}>
      <span className="h-2 w-2 animate-pulse rounded-full bg-rose-500" aria-hidden />
      {fmtClock(seconds)}
      {mode === "audio" && <IconMic size={12} className="opacity-70" />}
      {onStop && (
        <button type="button" onClick={onStop} className="tap ml-0.5 flex h-6 w-6 [--tap:36px] items-center justify-center rounded-full hover:bg-rose-100" aria-label="Stop recording" title="Stop recording">
          <span className="block h-2.5 w-2.5 rounded-[2px] bg-rose-600" aria-hidden />
        </button>
      )}
    </span>
  );
}

/** Quiet badge for lists: "● Recording · 00:00:12". */
export function RecordingBadge({ seconds, className }: { seconds: number; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-rose-700 ring-1 ring-inset ring-rose-200", className)}>
      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-rose-500" aria-hidden /> Recording · {fmtClock(seconds)}
    </span>
  );
}

/**
 * Two live dots in the dock — microphone and computer sound — that brighten with the level.
 * Polls the recorder's taps on its own 250 ms timer, so only this tiny component re-renders.
 */
const BARS = 26;
/** Below this there is only room noise (use-recorder's own silence watch uses the same idea). */
const HEARD = 0.004;
const QUIET_AFTER_MS = 10_000;

/** The sound going into the recording, as a moving wave: green while something is heard, amber after 10 quiet seconds. */
function LevelWave({ levels }: { levels: () => RecLevels }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [src, setSrc] = useState({ mic: false, system: false });
  useEffect(() => {
    const past: number[] = new Array(BARS).fill(0);
    let heard = performance.now();
    // Straight to the bars: nothing re-renders while a meeting is being recorded.
    const t = window.setInterval(() => {
      const lv = levels();
      const mic = lv.mic !== null;
      const system = lv.system !== null;
      setSrc((s) => (s.mic === mic && s.system === system ? s : { mic, system }));
      const now = Math.max(lv.mic ?? 0, lv.system ?? 0);
      if (now > HEARD) heard = performance.now();
      past.push(now);
      past.shift();
      const el = ref.current;
      if (!el) return;
      el.classList.toggle("wave-quiet", performance.now() - heard > QUIET_AFTER_MS);
      past.forEach((v, i) => {
        (el.children[i] as HTMLElement).style.transform = `scaleY(${Math.min(1, 0.12 + Math.sqrt(v) * 2.6).toFixed(2)})`;
      });
    }, 110);
    return () => window.clearInterval(t);
  }, [levels]);
  const what = [src.mic && "microphone", src.system && "computer sound"].filter(Boolean).join(" and ");
  return (
    <span className="inline-flex shrink-0 items-center gap-2 text-ink-subtle" title={what ? `Recording the ${what}` : undefined} aria-hidden>
      <span className="hidden items-center gap-1 sm:inline-flex">
        {src.mic && <IconMic size={12} />}
        {src.system && <IconMonitor size={12} />}
      </span>
      <span ref={ref} className={cn("wave", !what && "invisible")}>
        {Array.from({ length: BARS }, (_, i) => (
          <i key={i} />
        ))}
      </span>
    </span>
  );
}

/** The sound warning while recording: amber for "check this", grey for "may be fine". */
function SoundWarning({ text, soft, className, onClose }: { text: string; soft: boolean; className?: string; onClose: () => void }) {
  return (
    <div role="alert" className={cn("pointer-events-auto flex max-w-full items-start gap-2 rounded-xl border py-2 pl-3 pr-1.5 text-[12.5px] shadow-[0_6px_24px_rgba(0,0,0,0.12)]", soft ? "border-line bg-surface text-ink-muted" : "border-amber-300 bg-amber-50 text-amber-900", className)}>
      <IconAlert size={14} className={cn("mt-0.5 shrink-0", soft ? "text-ink-subtle" : "text-amber-600")} />
      <span className="min-w-0 flex-1">{text}</span>
      <button
        type="button"
        onClick={onClose}
        title="Close"
        aria-label="Close"
        className={cn("tap -my-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md", soft ? "text-ink-subtle hover:bg-canvas hover:text-ink" : "text-amber-700 hover:bg-amber-100")}
      >
        <IconX size={13} />
      </button>
    </div>
  );
}

/** The shared screen went away while recording: the sound goes on, the person decides. */
function ShareLost({ onShare, onStop }: { onShare: () => void; onStop: () => void }) {
  return (
    <div role="alert" className="pointer-events-auto w-[26rem] max-w-full rounded-xl border border-amber-300 bg-amber-50 p-3 text-amber-900 shadow-[0_6px_24px_rgba(0,0,0,0.12)]">
      <p className="flex items-start gap-2 text-[13px] font-semibold">
        <IconMonitor size={15} className="mt-px shrink-0 text-amber-600" /> Screen sharing stopped
      </p>
      <p className="mt-1 text-[12.5px]">Your microphone is still being recorded. Share the screen again to go on with the picture, or stop and save.</p>
      <div className="mt-2.5 flex flex-wrap gap-2">
        <Button size="sm" onClick={onShare}>Share screen again</Button>
        <Button size="sm" variant="secondary" onClick={onStop}>Stop and save</Button>
      </div>
    </div>
  );
}

/** The one thing worth saying while recording, the most serious first. */
function recordingNotice(s: RecorderState): { text: string; soft: boolean } | null {
  if (s.refused) return { text: `This recording can't be saved to the meeting: ${s.refused}. It goes on, and you can download it when you stop.`, soft: false };
  if (s.waiting === "signin") return { text: "Your sign-in ended, but the recording goes on. Sign in again in a new tab of this browser and it saves by itself.", soft: false };
  if (s.gap) return { text: s.gap, soft: false };
  if (s.warning && !s.warning.soft) return s.warning;
  if (s.waiting === "network") return { text: "No connection right now. The recording goes on and is kept on this device; it is sent when you are back online.", soft: true };
  // Laptops keep recording with the screen off; phones don't.
  if (s.awake === false && window.matchMedia("(pointer: coarse)").matches) return { text: "This device may turn its screen off, which can stop the recording. Turn off battery saver, or touch the screen now and then.", soft: false };
  return s.warning;
}

/** A warning's kind without its numbers, so "for 3 min" → "for 4 min" doesn't bring a closed one back. */
const warningKind = (w: { text: string; soft: boolean } | null) => (w ? `${w.soft}|${w.text.replace(/\d+/g, "#")}` : "");

const SAVED_SHOWN_MS = 12_000;

/**
 * The saving bar. Most of the file went up while recording, so after Stop only
 * a small tail is sent (shown for real, 0–60%); the storage then needs a
 * moment to close a file of this size, which no request reports on — that
 * part is paced by a size-based estimate and eases towards 98% until the
 * file is confirmed. Animated per frame, so it never sits still or jumps.
 */
function useSavingBar(active: boolean, startedAt: number, uploadFraction: number, totalBytes: number): number {
  const [shown, setShown] = useState(0);
  const target = useRef(0);
  // Live inputs are read through a ref: a progress event must feed the running loop, not restart it at 0.
  const live = useLatest({ uploadFraction, totalBytes });
  useEffect(() => {
    if (!active) return;
    let raf = 0;
    let first = true;
    let last = performance.now();
    const tick = () => {
      if (first) {
        first = false;
        target.current = 0;
        setShown(0);
      }
      const now = performance.now();
      const elapsed = now - startedAt;
      const expectedMs = 2200 + (live.current.totalBytes / 30_000_000) * 1000; // ~2 s fixed + 30 MB/s of closing work
      const paced = 1 - Math.exp(-elapsed / (expectedMs * 0.6));
      target.current = Math.min(0.98, 0.6 * Math.min(1, live.current.uploadFraction) + 0.38 * paced);
      const dt = Math.min(100, now - last);
      last = now;
      setShown((cur) => (target.current > cur ? Math.min(target.current, cur + (target.current - cur) * Math.min(1, dt / 180)) : cur));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [active, startedAt, live]);
  return active ? shown : 0;
}

/**
 * What the panel shows about its own recording:
 *  - while recording: a small dock at the bottom centre (never behind sticky
 *    headers, never where the offline strip lives) with the time and Stop;
 *    hidden on the deck, whose own band already shows the time;
 *  - after Stop: a centred "Saving recording" dialog with real progress;
 *  - once saved: the same dialog with Play and "View in meeting", which
 *    closes itself after a moment;
 *  - on failure: the dialog with Try again and a download of the file.
 */
export function RecorderOverlay() {
  const { state, stop, shareAgain, retry, dismiss, begin, cancelCheck, levels, closeGap } = useRecorder();
  const pathname = usePathname();
  const presenting = /^\/meetings\/[^/]+\/present$/.test(pathname ?? "");
  useRecordCheckPreload(/^\/meetings\/[^/]+/.test(pathname ?? ""));
  const { phase } = state;
  const { toast } = useToast();
  const [player, setPlayer] = useState(false);
  const [hold, setHold] = useState(false);
  // The kind of sound warning that was closed: it stays closed until a different warning comes (or this one clears and returns).
  const [closedKind, setClosedKind] = useState("");
  const notice = phase === "recording" ? recordingNotice(state) : null;
  const kind = warningKind(notice);
  if (!kind && closedKind) setClosedKind("");
  const warning = notice && kind !== closedKind ? notice : null;
  const closeWarning = () => (state.gap && notice?.text === state.gap ? closeGap() : setClosedKind(kind));
  const bar = useSavingBar(phase === "finishing", state.finishStartedAt, state.finishProgress / 0.95, state.recordedBytes);
  // The kept file's download link: one URL per file, revoked when the file goes (a blob can be hundreds of MB).
  const blobUrl = useMemo(() => (state.blob ? URL.createObjectURL(state.blob) : null), [state.blob]);
  useEffect(() => () => {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
  }, [blobUrl]);

  // A recording that never started (no microphone, no screen, permission refused) is a passing message, not a card.
  const startFailure = phase === "error" && !state.blob;
  useEffect(() => {
    if (!startFailure) return;
    toast(state.error || "Couldn't start recording", "error");
    dismiss();
  }, [startFailure, state.error, toast, dismiss]);

  // The saved dialog leaves on its own unless the pointer is on it (or the player is open).
  useEffect(() => {
    if (phase !== "done" || hold || player) return;
    const t = window.setTimeout(dismiss, SAVED_SHOWN_MS);
    return () => window.clearTimeout(t);
  }, [phase, hold, player, dismiss]);

  if (phase === "checking")
    return (
      <SectionBoundary name="record-check" fallback={<CheckFailed onCancel={cancelCheck} />}>
        <RecordCheck key={`${state.meetingId}:${state.mode}`} mode={state.mode} title={state.title} onCancel={cancelCheck} onStart={begin} />
      </SectionBoundary>
    );
  if (phase === "idle" || phase === "starting" || startFailure) return null;
  const pct = Math.round(bar * 100);
  const label = state.saved ? recordingLabel(state.saved) : state.title;

  if (phase === "recording") {
    // On the deck its own band shows the time; a sound problem still has to be seen.
    if (presenting)
      return state.shareLost || warning ? (
        <div className="pointer-events-none fixed inset-x-0 top-3 z-50 flex flex-col items-center gap-2 px-4">
          {state.shareLost && <ShareLost onShare={() => void shareAgain()} onStop={stop} />}
          {warning && <SoundWarning text={warning.text} soft={warning.soft} onClose={closeWarning} className="max-w-[40rem]" />}
        </div>
      ) : null;
    return (
      <div className="pointer-events-none fixed inset-x-0 bottom-[max(1rem,env(safe-area-inset-bottom))] z-50 flex flex-col items-center gap-2 px-4">
        {state.shareLost && <ShareLost onShare={() => void shareAgain()} onStop={stop} />}
        {warning && <SoundWarning text={warning.text} soft={warning.soft} onClose={closeWarning} className="max-w-[36rem]" />}
        {/* Phones: locking the phone by hand still cuts the microphone off; no web page can prevent that. */}
        {!warning && state.mode === "audio" && state.awake && <p className="hidden rounded-full border border-line bg-surface px-3 py-1 text-[12px] text-ink-muted shadow-sm [@media(pointer:coarse)]:block">The screen stays on. Don&rsquo;t lock the phone or leave this page.</p>}
        <div role="status" aria-live="polite" className="pointer-events-auto flex h-10 max-w-full items-center gap-3 rounded-full border border-line bg-surface pl-3.5 pr-1.5 text-[12.5px] text-ink shadow-[0_6px_24px_rgba(0,0,0,0.12)]">
          <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-rose-500" aria-hidden />
          <span className="shrink-0 font-semibold tabular-nums">{fmtClock(state.seconds)}</span>
          <span className="hidden h-4 w-px shrink-0 bg-line sm:block" aria-hidden />
          <span className="hidden min-w-0 max-w-[34rem] truncate text-ink-muted sm:block" title={state.title}>
            Recording {state.mode === "audio" || state.shareLost ? "audio" : "the screen"} · {state.title}
          </span>
          <LevelWave levels={levels} />
          <span className="hidden w-[4.5rem] shrink-0 text-right tabular-nums text-ink-subtle md:inline">{fmtBytes(state.recordedBytes)}</span>
          <button type="button" onClick={stop} className="tap ml-1 inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-line bg-canvas px-2.5 text-[12px] font-medium text-ink hover:bg-rose-50 hover:text-rose-700">
            <span className="block h-2 w-2 rounded-[2px] bg-rose-500" aria-hidden /> Stop
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="pointer-events-none fixed bottom-[calc(max(1rem,env(safe-area-inset-bottom))+var(--bottom-bar-h,0px))] right-4 z-[70] w-[22rem] max-w-[calc(100vw-2rem)]">
        <div
          role="dialog"
          aria-live="polite"
          aria-label={phase === "finishing" ? "Saving recording" : phase === "done" ? "Recording saved" : "Recording problem"}
          onPointerEnter={() => setHold(true)}
          onPointerLeave={() => setHold(false)}
          className="pointer-events-auto w-full rounded-xl border border-line bg-surface p-3.5 text-ink shadow-[0_8px_28px_rgba(0,0,0,0.14)]"
        >
          {phase === "finishing" && (
            <>
              <div className="flex items-center gap-2.5">
                <span className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-line border-t-ink" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-semibold leading-tight">Saving recording…</p>
                  <p className="text-[11.5px] text-ink-subtle">
                    {state.waiting === "network"
                      ? "No connection. It is kept on this device and sent when you are back online."
                      : state.waiting === "signin"
                        ? "Your sign-in ended. Sign in again in a new tab and it saves by itself."
                        : `${fmtDuration(state.seconds)} · ${fmtBytes(state.recordedBytes)} · keep this tab open`}
                  </p>
                </div>
                <span className="w-9 text-right text-[11.5px] tabular-nums text-ink-subtle">{pct}%</span>
              </div>
              <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-line/70">
                <div className="h-full rounded-full bg-emerald-500 transition-[width] duration-300 ease-out" style={{ width: `${Math.max(4, pct)}%` }} />
              </div>
            </>
          )}
          {phase === "done" && (
            <>
              <div className="flex items-start gap-2.5">
                <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-50 text-emerald-700">
                  <IconCheck size={13} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-semibold leading-tight">Recording saved</p>
                  <p className="truncate text-[11.5px] text-ink-subtle">
                    {label} · {fmtDuration(state.saved?.duration_sec ?? state.seconds)} · {fmtBytes(state.saved?.size_bytes ?? state.recordedBytes)}
                  </p>
                  {state.note && <p className="mt-1 text-[11.5px] text-ink-subtle">{state.note}</p>}
                </div>
                <button type="button" onClick={dismiss} className="tap -mr-1 -mt-1 rounded-md p-1 text-ink-subtle hover:bg-canvas hover:text-ink" aria-label="Dismiss" title="Dismiss">
                  <IconX size={14} />
                </button>
              </div>
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5 pl-[2.1rem]">
                {state.saved && (
                  <button type="button" onClick={() => setPlayer(true)} className={buttonClass("secondary", "sm", "h-7 px-2.5 text-[12px]")}>
                    <IconPlay size={12} /> Play recording
                  </button>
                )}
                {state.meetingId && (
                  <Link href={`/meetings/${state.meetingId}#recordings`} onClick={dismiss} className={buttonClass("secondary", "sm", "h-7 px-2.5 text-[12px]")}>
                    <IconPresentation size={12} /> View in meeting
                  </Link>
                )}
              </div>
            </>
          )}
          {phase === "error" && (
            <>
              <div className="flex items-start gap-2.5">
                <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-rose-50 text-rose-600">
                  <IconX size={13} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-semibold leading-tight">{state.blob ? "Couldn't save the recording" : "Recording didn't start"}</p>
                  <p className="text-[11.5px] text-ink-subtle">{state.error}</p>
                </div>
                <button type="button" onClick={dismiss} className="tap -mr-1 -mt-1 rounded-md p-1 text-ink-subtle hover:bg-canvas hover:text-ink" aria-label="Dismiss" title="Dismiss">
                  <IconX size={14} />
                </button>
              </div>
              {state.blob && (
                <div className="mt-2.5 flex flex-wrap items-center gap-1.5 pl-[2.1rem]">
                  <Button size="sm" onClick={retry} className="h-7 px-2.5 text-[12px]">Try again</Button>
                  <a href={blobUrl ?? undefined} download={`${state.title}.${state.mode === "audio" ? "weba" : "webm"}`} className={buttonClass("secondary", "sm", "h-7 px-2.5 text-[12px]")}>
                    <IconDownload size={12} /> Download ({fmtBytes(state.blob.size)})
                  </a>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {player && state.saved && <RecordingDialog r={state.saved} onClose={() => setPlayer(false)} />}
    </>
  );
}
