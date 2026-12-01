"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/misc";
import { useModalChrome } from "@/components/ui/use-modal-chrome";
import { IconCheck, IconAlert, IconMic, IconMonitor, IconX, IconRefresh, IconPlay } from "@/components/ui/icons";
import { cn } from "@/lib/cn";
import { acquireMic, acquireScreen, audioPlatform, levelOf, liveAudio, tapTrack, type AudioPlatform } from "@/lib/recorder/capture";
import type { RecordMode } from "@/lib/recorder/types";

const subscribeNever = () => () => {};

/** A level (RMS 0..1) above this while the mic is live counts as "heard you". */
const HEARD = 0.02;
/** The computer's sound counts as flowing above this (the test tone is far louder). */
const SYS_HEARD = 0.01;

/** The browser's switch, drawn small inside the steps so people know what to look for. */
function Toggle({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-line bg-surface px-1.5 py-0.5 align-middle text-[11.5px] text-ink">
      <span className="relative inline-block h-3 w-5 rounded-full bg-blue-600" aria-hidden>
        <span className="absolute right-0.5 top-0.5 h-2 w-2 rounded-full bg-white" />
      </span>
      {label}
    </span>
  );
}

type Prefer = "monitor" | "browser";
interface SoundGuide {
  canShare: boolean;
  why: string;
  steps: React.ReactNode[];
  note?: string;
  button: string;
  prefer: Prefer;
  alt?: { label: string; prefer: Prefer };
}

/**
 * What to do when the share came WITHOUT the call's sound — decided from what actually happened, since a
 * page can't read the macOS version (Chrome reports every Mac alike):
 *  - entire screen on a Mac with no sound = an older macOS, where Chrome takes sound only from a TAB;
 *  - a tab without sound = "Also share tab audio" was off; a window = windows can't carry sound;
 *  - Windows / newer Macs: the entire screen with "Also share system audio";
 *  - Safari / Firefox can't share it at all.
 */
function soundGuide(p: AudioPlatform, surface: string | null): SoundGuide {
  const b = (t: string) => <b className="font-semibold text-ink">{t}</b>;
  if (p === "safari" || p === "firefox") {
    return { canShare: false, why: `${p === "safari" ? "Safari" : "Firefox"} can't share the call's sound. Open the panel in Chrome to record it — here only your microphone is recorded.`, steps: [], button: "", prefer: "monitor" };
  }
  if (p === "mac-chromium" && surface === "monitor") {
    return {
      canShare: true,
      why: "On this Mac, Chrome can take sound only from a Chrome tab — not from the whole screen or the Zoom app.",
      steps: [
        <>Have the call open {b("in Chrome")} (Google Meet, or Zoom&apos;s “Join from browser”)</>,
        <>Click {b("Share the call's tab")} below</>,
        <>Choose {b("Chrome Tab")} and pick the call&apos;s tab</>,
        <>Keep <Toggle label="Also share tab audio" /> on</>,
      ],
      note: "The recording then shows that tab only (the call), not your whole screen.",
      button: "Share the call's tab",
      prefer: "browser",
      alt: { label: "Newer Mac (macOS 14.2+)? Share the entire screen again with “Also share system audio” on.", prefer: "monitor" },
    };
  }
  if (surface === "browser") {
    return {
      canShare: true,
      why: "This tab was shared without its sound.",
      steps: [<>Click {b("Share again with sound")} below</>, <>Under {b("Chrome Tab")}, pick the call&apos;s tab</>, <>Turn on <Toggle label="Also share tab audio" /></>],
      button: "Share again with sound",
      prefer: "browser",
    };
  }
  if (surface === "window") {
    return {
      canShare: true,
      why: "A single window can't share its sound.",
      steps: [<>Click {b("Share again with sound")} below</>, <>Choose the {b("Entire screen")} tab</>, <>Turn on <Toggle label="Also share system audio" /></>],
      button: "Share again with sound",
      prefer: "monitor",
    };
  }
  return {
    canShare: true,
    why: "Voices from Meet / Zoom won't be recorded. Fix it in 3 steps:",
    steps: [<>Click {b("Share again with sound")} below</>, <>Choose the {b("Entire screen")} tab</>, <>Turn on <Toggle label="Also share system audio" /></>],
    button: "Share again with sound",
    prefer: "monitor",
    ...(p === "mac-chromium" ? { alt: { label: "No such switch on your Mac? Share the call's Chrome tab instead.", prefer: "browser" as Prefer } } : {}),
  };
}

type RowState = "ok" | "wait" | "bad";

/** A level bar whose width is written straight to the DOM — samples never re-render React. */
function Meter({ barRef, label }: { barRef: React.RefObject<HTMLSpanElement | null>; label: string }) {
  return (
    <span className="relative block h-1.5 w-full overflow-hidden rounded-full bg-line/70" aria-hidden title={label}>
      <span ref={barRef} className="absolute inset-y-0 left-0 w-0 rounded-full bg-emerald-500 transition-[width] duration-100 ease-out" />
    </span>
  );
}

/**
 * The pre-record check. Nothing is recorded until every source is verified live:
 *  - Screen: what is shared, as a live preview.
 *  - Microphone: a level meter that has to move ("say something"); another mic can be picked.
 *  - Computer sound: the share must carry an audio track (browsers never let a page switch
 *    "Also share system audio" on, so it is checked instead); a test tone proves it flows.
 * Start hands the very streams acquired here to the recorder — the browser never asks twice.
 */
export function RecordCheck({ mode, title, onCancel, onStart }: { mode: RecordMode; title: string; onCancel: () => void; onStart: (display: MediaStream | null, mic: MediaStream | null) => void }) {
  const screen = mode === "screen";
  const panelRef = useRef<HTMLDivElement | null>(null);
  const mounted = useSyncExternalStore(subscribeNever, () => true, () => false);
  const platform = useSyncExternalStore(subscribeNever, audioPlatform, () => "other" as AudioPlatform);

  const [display, setDisplay] = useState<MediaStream | null>(null);
  const [mic, setMic] = useState<MediaStream | null>(null);
  const [sharing, setSharing] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const [micError, setMicError] = useState<string | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState<string>("");
  const [screenOk, setScreenOk] = useState(false);
  const [micHeard, setMicHeard] = useState(false);
  const [sysHeard, setSysHeard] = useState(false);
  const [sysEnded, setSysEnded] = useState(false);
  const [waiveSys, setWaiveSys] = useState(false);
  const [waiveMic, setWaiveMic] = useState(false);
  const [surface, setSurface] = useState<string | null>(null);

  // Streams this dialog owns until Start hands them over (then `handed` keeps cleanup off them).
  const owned = useRef<{ display: MediaStream | null; mic: MediaStream | null; handed: boolean; closed: boolean }>({ display: null, mic: null, handed: false, closed: false });
  const ctxRef = useRef<AudioContext | null>(null);
  const micBar = useRef<HTMLSpanElement | null>(null);
  const sysBar = useRef<HTMLSpanElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const stopStream = (s: MediaStream | null) => s?.getTracks().forEach((t) => t.stop());
  const ctx = useCallback(() => {
    if (!ctxRef.current || ctxRef.current.state === "closed") ctxRef.current = new AudioContext();
    void ctxRef.current.resume().catch(() => undefined);
    return ctxRef.current;
  }, []);

  // Everything goes when the dialog does — unless the recorder took the streams.
  useEffect(() => {
    const o = owned.current;
    o.closed = false;
    return () => {
      o.closed = true;
      if (!o.handed) {
        stopStream(o.display);
        stopStream(o.mic);
      }
      void ctxRef.current?.close().catch(() => undefined);
      ctxRef.current = null;
    };
  }, []);

  // Resets happen in the click handlers that re-open it; the first open starts from the initial state.
  const openMic = useCallback(async (id?: string) => {
    try {
      const s = await acquireMic(id || undefined);
      // The dialog went (or recording began) while the browser was asking: don't keep the mic on.
      if (owned.current.closed || owned.current.handed) return stopStream(s);
      setMicError(null);
      stopStream(owned.current.mic);
      owned.current.mic = s;
      setMic(s);
      const list = (await navigator.mediaDevices.enumerateDevices?.()) ?? [];
      setDevices(list.filter((d) => d.kind === "audioinput" && d.deviceId && d.deviceId !== "communications"));
      setDeviceId(s.getAudioTracks()[0]?.getSettings().deviceId ?? id ?? "");
    } catch (e) {
      const name = (e as { name?: string } | null)?.name;
      setMicError(name === "NotAllowedError" ? "The microphone is blocked — allow it from the icon in the address bar, then try again." : name === "NotFoundError" ? "No microphone found — plug one in, then try again." : "The microphone couldn't be opened — another app may be using it.");
    }
  }, []);

  // The mic is opened at once (no gesture needed); the screen waits for the button, after the advice.
  useEffect(() => {
    const t = window.setTimeout(() => void openMic(), 0);
    return () => window.clearTimeout(t);
  }, [openMic]);

  const share = useCallback(async (prefer: Prefer = "monitor") => {
    setSharing(true);
    setShareError(null);
    try {
      const s = await acquireScreen(prefer);
      if (owned.current.closed || owned.current.handed) return stopStream(s);
      stopStream(owned.current.display);
      owned.current.display = s;
      setScreenOk(false);
      setSysHeard(false);
      setSysEnded(false);
      setWaiveSys(false);
      setSurface((s.getVideoTracks()[0]?.getSettings() as { displaySurface?: string }).displaySurface ?? null);
      setDisplay(s);
      // "Stop sharing" in the browser's bar during the check: back to choosing.
      s.getVideoTracks()[0]?.addEventListener("ended", () => {
        if (owned.current.display !== s || owned.current.handed) return;
        owned.current.display = null;
        setDisplay(null);
        setScreenOk(false);
      });
      s.getAudioTracks()[0]?.addEventListener("ended", () => {
        if (owned.current.display === s && !owned.current.handed) setSysEnded(true);
      });
    } catch (e) {
      const name = (e as { name?: string } | null)?.name;
      if (name !== "NotAllowedError" && name !== "AbortError") setShareError("The screen couldn't be shared. Try again.");
    } finally {
      setSharing(false);
    }
  }, []);

  // Live preview of what is shared; ticked once real frames arrive.
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !display) return;
    v.srcObject = display;
    const check = () => {
      if (v.videoWidth > 0) setScreenOk(true);
    };
    v.addEventListener("loadeddata", check);
    v.addEventListener("resize", check);
    void v.play().catch(() => undefined);
    return () => {
      v.removeEventListener("loadeddata", check);
      v.removeEventListener("resize", check);
      v.srcObject = null;
    };
  }, [display]);

  // Level meters: one analyser per source, ~8 samples a second, widths written to the DOM.
  const micTrack = liveAudio(mic);
  const sysTrack = screen ? liveAudio(display) : null;
  useEffect(() => {
    if (!micTrack && !sysTrack) return;
    const c = ctx();
    const micA = micTrack ? tapTrack(c, micTrack) : null;
    const sysA = sysTrack ? tapTrack(c, sysTrack) : null;
    const buf = new Float32Array(1024);
    let heardMic = false;
    let heardSys = false;
    const t = window.setInterval(() => {
      if (micA) {
        const l = levelOf(micA, buf);
        const w = `${Math.min(100, Math.round(Math.sqrt(l) * 260))}%`;
        if (micBar.current) micBar.current.style.width = w;
        if (!heardMic && l > HEARD) {
          heardMic = true;
          setMicHeard(true);
        }
      }
      if (sysA) {
        const l = levelOf(sysA, buf);
        if (sysBar.current) sysBar.current.style.width = `${Math.min(100, Math.round(Math.sqrt(l) * 260))}%`;
        if (!heardSys && l > SYS_HEARD) {
          heardSys = true;
          setSysHeard(true);
        }
      }
    }, 120);
    return () => {
      window.clearInterval(t);
      micA?.disconnect();
      sysA?.disconnect();
    };
  }, [micTrack, sysTrack, ctx]);

  /** A soft two-note chime through the speakers: if the computer's sound is shared, its meter jumps. */
  const testTone = useCallback(() => {
    const c = ctx();
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, c.currentTime);
    g.gain.exponentialRampToValueAtTime(0.2, c.currentTime + 0.05);
    g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + 0.9);
    g.connect(c.destination);
    const o = c.createOscillator();
    o.type = "sine";
    o.frequency.setValueAtTime(660, c.currentTime);
    o.frequency.setValueAtTime(880, c.currentTime + 0.35);
    o.connect(g);
    o.start();
    o.stop(c.currentTime + 0.95);
    o.onended = () => g.disconnect();
  }, [ctx]);

  useModalChrome(onCancel, panelRef);

  const screenState: RowState = !screen ? "ok" : screenOk ? "ok" : display ? "wait" : shareError ? "bad" : "wait";
  const micState: RowState = micError ? "bad" : micHeard ? "ok" : "wait";
  const sysPresent = !!sysTrack && !sysEnded;
  const sysState: RowState = sysPresent ? "ok" : display ? "bad" : "wait";
  const micReady = micHeard || waiveMic;
  const sysReady = sysPresent || waiveSys;
  const ready = screen ? !!display && screenOk && micReady && sysReady && (!!mic || waiveMic) : micHeard && !!mic;

  const startNow = () => {
    if (!ready) return;
    owned.current.handed = true;
    onStart(screen ? display : null, micError && waiveMic ? null : mic);
  };

  if (!mounted) return null;
  const checks: { key: string; label: string; s: RowState }[] = [
    ...(screen ? [{ key: "screen", label: "Screen", s: screenState }] : []),
    { key: "mic", label: "Microphone", s: waiveMic && !micHeard ? "ok" : micState },
    ...(screen ? [{ key: "sys", label: "Call's sound", s: (waiveSys && !sysPresent ? "ok" : sysState) as RowState }] : []),
  ];
  const doneCount = checks.filter((c) => c.s === "ok").length;
  const what = !screen ? "Sound only" : !display ? "Nothing yet" : surface === "browser" ? "A browser tab" : surface === "window" ? "A window" : "Entire screen";
  const guide = soundGuide(platform, surface);
  return createPortal(
    <div className="fixed inset-0 z-[110] flex items-end justify-center bg-black/45 backdrop-blur-[2px] sm:items-center sm:p-4">
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="rec-check-title"
        className={cn(
          "flex max-h-[94svh] w-full flex-col overflow-hidden rounded-t-2xl bg-surface shadow-pop ring-1 ring-ink/5 outline-none animate-slide-up sm:rounded-2xl",
          screen ? "sm:max-w-[60rem] md:h-[min(38rem,92svh)] md:flex-row" : "sm:max-w-[30rem]"
        )}
      >
        {/* LEFT: what will be recorded — the live picture once shared; before that, one plain first step. */}
        <section aria-label="What will be recorded" className={cn("flex shrink-0 flex-col gap-3 border-line bg-canvas/60 p-4 sm:p-5", screen && "md:min-h-0 md:min-w-0 md:flex-1 md:border-r")}>
          <div className="flex min-h-8 items-center gap-2">
            <span className="text-[13px] font-semibold text-ink">{screen ? "Preview" : "Microphone"}</span>
            {screen && display && <span className="rounded-md bg-surface px-1.5 py-0.5 text-[11.5px] font-medium text-ink-muted ring-1 ring-inset ring-line">{what}</span>}
            <span className="flex-1" />
            {screen && display && (
              <Button variant="secondary" size="sm" onClick={() => void share()} disabled={sharing} className="h-8 px-2.5 text-[12.5px]">
                <IconRefresh size={12} /> Change
              </Button>
            )}
            <button type="button" onClick={onCancel} className="tap -mr-1.5 rounded-lg p-1.5 text-ink-subtle hover:bg-surface hover:text-ink md:hidden" aria-label="Close">
              <IconX size={18} />
            </button>
          </div>

          {screen ? (
            display ? (
              <div className="relative overflow-hidden rounded-lg bg-black ring-1 ring-line md:min-h-0 md:flex-1">
                <video ref={videoRef} muted playsInline autoPlay className="block aspect-video max-h-[26svh] w-full object-contain md:absolute md:inset-0 md:h-full md:max-h-none md:aspect-auto" aria-label="Preview of the shared screen" />
                {!screenOk && (
                  <span className="absolute inset-0 flex items-center justify-center gap-2 text-[12px] text-white/80">
                    <Spinner className="h-3.5 w-3.5" /> Waiting for the picture…
                  </span>
                )}
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-line bg-surface px-6 py-8 text-center md:min-h-0 md:flex-1">
                <svg width="56" height="44" viewBox="0 0 56 44" fill="none" aria-hidden className="text-ink-subtle">
                  <rect x="1.5" y="1.5" width="53" height="33" rx="4" stroke="currentColor" strokeWidth="1.5" />
                  <path d="M20 42.5h16M28 35v7.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
                <h3 className="mt-4 text-[15px] font-semibold text-ink">Share your screen</h3>
                <p className="mt-1 max-w-[22rem] text-[13px] leading-relaxed text-ink-muted">
                  {guide.canShare ? (
                    <>
                      Pick <b className="font-medium text-ink">Entire screen</b> and turn on <b className="font-medium text-ink">Also share system audio</b> so the call&apos;s voices are recorded.
                    </>
                  ) : (
                    "Pick what to share. This browser records only your microphone, not the call's sound."
                  )}
                </p>
                <Button onClick={() => void share()} disabled={sharing} autoFocus className="mt-5">
                  <IconMonitor size={15} /> {sharing ? "Choosing…" : "Choose what to share"}
                </Button>
              </div>
            )
          ) : (
            <div className="flex flex-col items-center gap-3 rounded-lg border border-line bg-surface px-5 py-6 text-center">
              <span className={cn("flex h-12 w-12 items-center justify-center rounded-full transition-colors", micHeard ? "bg-emerald-50 text-emerald-700" : "bg-canvas text-ink-muted")}>
                <IconMic size={22} />
              </span>
              <span className="block w-full max-w-xs">
                <Meter barRef={micBar} label="Microphone level" />
              </span>
              <p className="text-[12.5px] text-ink-muted">{micHeard ? "We can hear you." : "Say something — the bar should move."}</p>
            </div>
          )}

          {screen && display && <p className="text-[12px] text-ink-subtle">{surface && surface !== "monitor" ? `Only this ${surface === "browser" ? "tab" : "window"} is recorded.` : "Only what you see here is recorded."}</p>}
          {shareError && <p className="text-[12px] text-rose-600">{shareError}</p>}
        </section>

        {/* RIGHT: the checks; the one that needs fixing explains how, step by step. */}
        <section className={cn("flex min-h-0 flex-1 flex-col", screen && "md:w-[23rem] md:flex-none")}>
          <header className="flex shrink-0 items-start gap-3 px-4 pb-3 pt-4 sm:px-5">
            <div className="min-w-0 flex-1">
              <h2 id="rec-check-title" className="flex items-center gap-2 text-[17px] font-semibold leading-tight text-ink">
                <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-rose-500" aria-hidden />
                Ready to record?
              </h2>
              <p className="mt-0.5 line-clamp-2 break-words text-[12.5px] text-ink-subtle" title={title}>
                {title}
              </p>
            </div>
            <button type="button" onClick={onCancel} className="tap -mr-1.5 -mt-1 hidden rounded-lg p-1.5 text-ink-subtle transition-colors hover:bg-canvas hover:text-ink md:inline-flex" aria-label="Close">
              <IconX size={18} />
            </button>
          </header>

          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain px-4 pb-3 sm:px-5">
            {/* Screen */}
            {screen && (
              <CheckCard icon={<IconMonitor size={16} />} label="Screen" state={screenState} status={screenOk ? "Shared" : display ? "Starting…" : "Not shared yet"}>
                {!display && <p className="text-[12px] leading-relaxed text-ink-muted">Start with <b className="font-semibold text-ink">Choose what to share</b>{" "}<span className="md:hidden">above</span><span className="hidden md:inline">on the left</span>.</p>}
              </CheckCard>
            )}

            {/* Microphone */}
            <CheckCard icon={<IconMic size={16} />} label="Microphone" state={waiveMic && !micHeard ? "ok" : micState} status={micError ? "Not available" : micHeard ? "Working" : waiveMic ? "Skipped" : "Say something…"}>
              {micError ? (
                <div className="space-y-2">
                  <p className="text-[12px] leading-relaxed text-rose-700">{micError}</p>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setMicError(null);
                        setMicHeard(false);
                        void openMic(deviceId);
                      }}
                      className="h-7 px-2.5 text-[12px]"
                    >
                      <IconRefresh size={12} /> Try again
                    </Button>
                    {screen && (
                      <label className="flex items-center gap-1.5 text-[12px] text-ink-muted">
                        <input type="checkbox" checked={waiveMic} onChange={(e) => setWaiveMic(e.target.checked)} className="h-4 w-4 shrink-0 accent-brand-600" /> Record without a microphone
                      </label>
                    )}
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  {screen && <Meter barRef={micBar} label="Microphone level" />}
                  {devices.length > 1 ? (
                    <select
                      value={deviceId}
                      onChange={(e) => {
                        setDeviceId(e.target.value);
                        setMicHeard(false);
                        void openMic(e.target.value);
                      }}
                      className="h-9 w-full truncate rounded-lg border border-line bg-surface px-2 text-[16px] text-ink sm:h-8 sm:text-[12.5px]"
                      aria-label="Microphone"
                    >
                      {devices.map((d, i) => (
                        <option key={d.deviceId} value={d.deviceId}>
                          {d.label || `Microphone ${i + 1}`}
                        </option>
                      ))}
                    </select>
                  ) : (
                    micTrack?.label && <p className="truncate text-[11.5px] text-ink-subtle">{micTrack.label}</p>
                  )}
                  {!micHeard && screen && (
                    <label className="flex items-center gap-1.5 text-[11.5px] text-ink-subtle">
                      <input type="checkbox" checked={waiveMic} onChange={(e) => setWaiveMic(e.target.checked)} className="h-4 w-4 shrink-0 accent-brand-600" /> Can&apos;t speak now — it&apos;s fine
                    </label>
                  )}
                </div>
              )}
            </CheckCard>

            {/* Call's sound */}
            {screen && (
              <CheckCard
                icon={<SpeakerIcon />}
                label="Call's sound"
                state={waiveSys && !sysPresent ? "ok" : sysState}
                status={sysPresent ? (sysHeard ? "Heard" : "Shared") : waiveSys ? "Skipped" : display ? "Not shared" : "Comes with the share"}
              >
                {sysPresent ? (
                  <div className="space-y-2">
                  <Meter barRef={sysBar} label="Call's sound level" />
                  <div className="flex items-center gap-2.5">
                    <Button size="sm" variant="secondary" onClick={testTone} className="h-8 shrink-0 px-2.5 text-[12px]">
                      <IconPlay size={11} /> Test sound
                    </Button>
                    <span className={cn("min-h-[2.4em] min-w-0 flex-1 text-[11.5px] leading-snug", sysHeard ? "font-medium text-emerald-700" : "text-ink-subtle")}>
                      {sysHeard ? "Heard ✓ — the call's sound will be in the recording." : "Plays a short chime — the bar above should jump."}
                    </span>
                  </div>
                  </div>
                ) : waiveSys ? (
                  <p className="text-[12px] text-ink-muted">
                    Only your microphone will be recorded.{" "}
                    <button type="button" onClick={() => setWaiveSys(false)} className="font-medium text-ink underline-offset-2 hover:underline">
                      Undo
                    </button>
                  </p>
                ) : display ? (
                  <div className="space-y-2.5">
                    <p className="text-[12.5px] leading-relaxed text-orange-900">{guide.why}</p>
                    {guide.steps.length > 0 && (
                      <ol className="space-y-1.5">
                        {guide.steps.map((s, i) => (
                          <li key={i} className="flex items-start gap-2 text-[12.5px] leading-snug text-ink-muted">
                            <span className="mt-px flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-orange-200 bg-surface text-[11px] font-bold text-orange-700">{i + 1}</span>
                            <span className="min-w-0">{s}</span>
                          </li>
                        ))}
                      </ol>
                    )}
                    {guide.note && <p className="text-[11.5px] text-orange-800/80">{guide.note}</p>}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                      {guide.canShare && (
                        <Button size="sm" onClick={() => void share(guide.prefer)} disabled={sharing} className="h-8 px-3 text-[12.5px]">
                          {sharing ? "Choosing…" : guide.button}
                        </Button>
                      )}
                      <button type="button" onClick={() => setWaiveSys(true)} className="text-[12px] font-medium text-ink-muted underline-offset-2 hover:text-ink hover:underline">
                        Record without it
                      </button>
                    </div>
                    {guide.alt && (
                      <button type="button" onClick={() => void share(guide.alt!.prefer)} disabled={sharing} className="text-left text-[11.5px] text-ink-subtle underline-offset-2 hover:text-ink hover:underline">
                        {guide.alt.label}
                      </button>
                    )}
                  </div>
                ) : null}
              </CheckCard>
            )}
          </div>

          <footer className="flex shrink-0 flex-col gap-1.5 border-t border-line bg-canvas/50 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5">
            <Button variant="record" onClick={startNow} disabled={!ready} className="h-11 w-full justify-center text-[14px]">
              <span className="h-2 w-2 rounded-full bg-white" aria-hidden /> Start recording
            </Button>
            <div className="flex items-center justify-between gap-2">
              <span className={cn("text-[12px]", ready ? "font-medium text-emerald-700" : "text-ink-subtle")}>{ready ? "Everything is ready." : `${doneCount} of ${checks.length} ready`}</span>
              <button type="button" onClick={onCancel} className="h-8 rounded-lg px-2 text-[13px] font-medium text-ink-muted hover:bg-canvas hover:text-ink">
                Cancel
              </button>
            </div>
          </footer>
        </section>
      </div>
    </div>,
    document.body
  );
}

/** One check: icon, name and state on one line; anything to do sits under it. */
function CheckCard({ icon, label, state, status, children }: { icon: React.ReactNode; label: string; state: RowState; status: string; children?: React.ReactNode }) {
  return (
    <div
      className={cn(
        "rounded-xl border p-3",
        state === "ok" ? "border-emerald-200 bg-emerald-50/60" : state === "bad" ? "border-orange-200 bg-orange-50/70" : "border-line bg-canvas/40"
      )}
    >
      <div className="flex items-center gap-2.5">
        <span className={cn("shrink-0", state === "ok" ? "text-emerald-700" : state === "bad" ? "text-orange-700" : "text-ink-subtle")}>{icon}</span>
        <span className="min-w-0 flex-1 text-[13.5px] font-semibold text-ink">{label}</span>
        <span className={cn("inline-flex shrink-0 items-center gap-1 text-[12px] font-semibold", state === "ok" ? "text-emerald-700" : state === "bad" ? "text-orange-700" : "text-ink-subtle")}>
          {state === "ok" ? <IconCheck size={12} /> : state === "bad" ? <IconAlert size={12} /> : <span className="h-2.5 w-2.5 animate-spin rounded-full border-[1.5px] border-line border-t-ink-muted" aria-hidden />}
          {status}
        </span>
      </div>
      {children && <div className="mt-2.5">{children}</div>}
    </div>
  );
}

function SpeakerIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 9v6h4l5 4V5L8 9H4z" />
      <path d="M16.5 8.5a5 5 0 0 1 0 7" />
    </svg>
  );
}
