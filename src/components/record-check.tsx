"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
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

/** What to tell people whose screen share came without the computer's sound. */
function systemAudioHelp(p: AudioPlatform): { lines: string[]; canShare: boolean } {
  switch (p) {
    case "windows-chromium":
      return { canShare: true, lines: ["Click “Share again”, pick Entire screen, and switch on “Also share system audio” at the bottom of the window before you press Share."] };
    case "mac-chromium":
      return {
        canShare: true,
        lines: [
          "Click “Share again” and pick Entire screen — “Also share system audio” shows at the bottom on macOS 14.2 or later with Chrome up to date. Switch it on.",
          "No such switch? Update macOS and Chrome, or share the Chrome TAB the call runs in (tab sound works on every Mac). Otherwise only the microphone hears the room.",
        ],
      };
    case "safari":
      return { canShare: false, lines: ["Safari can't share the computer's sound. Open the panel in Chrome to record what the call plays; here only the microphone is recorded."] };
    case "firefox":
      return { canShare: false, lines: ["Firefox can't share the computer's sound. Open the panel in Chrome or Edge to record what the call plays; here only the microphone is recorded."] };
    default:
      return { canShare: true, lines: ["Click “Share again” and switch on the option to share audio in the browser's share window."] };
  }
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

  const share = useCallback(async () => {
    setSharing(true);
    setShareError(null);
    try {
      const s = await acquireScreen();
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
        if (micBar.current) micBar.current.style.width = `${Math.min(100, Math.round(Math.sqrt(l) * 260))}%`;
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

  const help = systemAudioHelp(platform);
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
    ...(screen ? [{ key: "sys", label: "Computer sound", s: (waiveSys && !sysPresent ? "ok" : sysState) as RowState }] : []),
  ];
  const doneCount = checks.filter((c) => c.s === "ok").length;
  return createPortal(
    <div className="fixed inset-0 z-[110] flex items-end justify-center bg-ink/50 backdrop-blur-[2px] sm:items-center sm:p-4">
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="rec-check-title"
        className="flex max-h-[94svh] w-full flex-col overflow-hidden rounded-t-2xl bg-surface shadow-pop ring-1 ring-ink/5 outline-none animate-slide-up sm:max-w-[40rem] sm:rounded-2xl"
      >
        {/* Header: what this is, for which meeting, and the three checks at a glance. */}
        <div className="shrink-0 border-b border-line px-4 pb-3.5 pt-4 sm:px-5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 id="rec-check-title" className="flex items-center gap-2 text-[17px] font-semibold leading-tight tracking-[-0.01em] text-ink">
                <span className="h-2.5 w-2.5 rounded-full bg-rose-500" aria-hidden />
                Ready to record?
              </h2>
              <p className="mt-1 truncate text-[12.5px] text-ink-subtle" title={title}>
                {title}
              </p>
            </div>
            <button type="button" onClick={onCancel} className="tap -mr-1.5 -mt-1 rounded-lg p-1.5 text-ink-subtle transition-colors hover:bg-canvas hover:text-ink" aria-label="Close">
              <IconX size={18} />
            </button>
          </div>
          <ol className="mt-3 flex flex-wrap items-center gap-1.5" aria-label="Checks">
            {checks.map((c) => (
              <li
                key={c.key}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-medium ring-1 ring-inset",
                  c.s === "ok" ? "bg-emerald-50 text-emerald-800 ring-emerald-200" : c.s === "bad" ? "bg-rose-50 text-rose-700 ring-rose-200" : "bg-canvas text-ink-muted ring-line"
                )}
              >
                {c.s === "ok" ? <IconCheck size={12} /> : c.s === "bad" ? <IconAlert size={12} /> : <span className="h-2.5 w-2.5 animate-spin rounded-full border-[1.5px] border-line border-t-ink-muted" aria-hidden />}
                {c.label}
              </li>
            ))}
            <li className="ml-auto text-[11.5px] tabular-nums text-ink-subtle">
              {doneCount}/{checks.length} ready
            </li>
          </ol>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 py-3.5 sm:px-5">
          {/* Screen: a big preview, or one clear way to choose what to share. */}
          {screen && (
            <section aria-label="Screen">
              <div className={cn("relative overflow-hidden rounded-xl ring-1 ring-inset", display ? "bg-black ring-line" : "bg-canvas ring-line")}>
                {display ? (
                  <video ref={videoRef} muted playsInline autoPlay className="aspect-video max-h-[min(30vh,16rem)] w-full object-contain" aria-label="Preview of the shared screen" />
                ) : (
                  <div className="flex flex-col items-center justify-center gap-3 px-4 py-6 text-center sm:px-6 [@media(min-height:820px)]:py-10">
                    <span className="flex h-11 w-11 items-center justify-center rounded-full bg-surface text-ink-muted ring-1 ring-line">
                      <IconMonitor size={20} />
                    </span>
                    <p className="max-w-sm text-[12.5px] leading-relaxed text-ink-muted">
                      Pick <b className="text-ink">Entire screen</b>
                      {help.canShare ? (
                        <>
                          {" "}and turn on <b className="text-ink">Also share system audio</b> so the call&apos;s voices are recorded.
                        </>
                      ) : (
                        "."
                      )}
                    </p>
                    <Button size="sm" onClick={share} disabled={sharing}>
                      <IconMonitor size={13} /> {sharing ? "Choosing…" : "Choose what to share"}
                    </Button>
                  </div>
                )}
                {display && (
                  <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-gradient-to-t from-black/70 to-transparent px-3 pb-2 pt-6">
                    <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-white">
                      {screenOk ? <IconCheck size={13} /> : <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden />}
                      {screenOk ? (surface && surface !== "monitor" ? `Sharing a ${surface === "browser" ? "tab" : "window"}` : "Your screen is visible") : "Waiting for the picture…"}
                    </span>
                    <button type="button" onClick={share} disabled={sharing} className="inline-flex items-center gap-1 rounded-md bg-white/15 px-2 py-1 text-[11.5px] font-medium text-white backdrop-blur hover:bg-white/25">
                      <IconRefresh size={12} /> Change
                    </button>
                  </div>
                )}
              </div>
              {surface && surface !== "monitor" && screenOk && <p className="mt-1.5 text-[11.5px] text-ink-subtle">Only that {surface === "browser" ? "tab" : "window"} will be in the recording.</p>}
              {shareError && <p className="mt-1.5 text-[12px] text-rose-600">{shareError}</p>}
            </section>
          )}

          <div className={cn("grid gap-3", screen && "sm:grid-cols-2")}>
            {/* Microphone */}
            <section className={cn("rounded-xl border p-3.5", micError ? "border-rose-200 bg-rose-50/40" : "border-line")} aria-label="Microphone">
              <div className="flex items-center gap-2">
                <span className={cn("flex h-7 w-7 shrink-0 items-center justify-center rounded-lg", micHeard ? "bg-emerald-50 text-emerald-700" : micError ? "bg-rose-50 text-rose-600" : "bg-canvas text-ink-muted")}>
                  <IconMic size={14} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-semibold leading-tight text-ink">Microphone</p>
                  <p className={cn("text-[11.5px] leading-tight", micHeard ? "text-emerald-700" : micError ? "text-rose-600" : "text-ink-subtle")}>{micError ? "Not available" : micHeard ? "Working" : "Say something…"}</p>
                </div>
              </div>
              {micError ? (
                <div className="mt-2.5 space-y-2">
                  <p className="text-[12px] leading-relaxed text-rose-700">{micError}</p>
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
                      <input type="checkbox" checked={waiveMic} onChange={(e) => setWaiveMic(e.target.checked)} className="h-4 w-4 shrink-0 accent-ink" /> Record without a microphone
                    </label>
                  )}
                </div>
              ) : (
                <div className="mt-2.5 space-y-2">
                  <Meter barRef={micBar} label="Microphone level" />
                  {devices.length > 1 ? (
                    <select
                      value={deviceId}
                      onChange={(e) => {
                        setDeviceId(e.target.value);
                        setMicHeard(false);
                        void openMic(e.target.value);
                      }}
                      className="h-9 w-full truncate rounded-lg border border-line bg-surface px-2 text-[16px] text-ink sm:h-8 sm:text-[12px]"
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
                      <input type="checkbox" checked={waiveMic} onChange={(e) => setWaiveMic(e.target.checked)} className="h-4 w-4 shrink-0 accent-ink" /> Can&apos;t speak now — it&apos;s fine
                    </label>
                  )}
                </div>
              )}
            </section>

            {/* Computer sound */}
            {screen && (
              <section className={cn("rounded-xl border p-3.5", sysState === "bad" && !waiveSys ? "border-rose-200 bg-rose-50/40" : "border-line")} aria-label="Computer sound">
                <div className="flex items-center gap-2">
                  <span className={cn("flex h-7 w-7 shrink-0 items-center justify-center rounded-lg", sysPresent ? "bg-emerald-50 text-emerald-700" : display ? "bg-rose-50 text-rose-600" : "bg-canvas text-ink-muted")}>
                    <IconPlay size={13} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-semibold leading-tight text-ink">Computer sound</p>
                    <p className={cn("text-[11.5px] leading-tight", sysPresent ? "text-emerald-700" : display ? "text-rose-600" : "text-ink-subtle")}>{sysPresent ? (sysHeard ? "Recorded" : "Shared") : display ? "Not shared" : "After you share the screen"}</p>
                  </div>
                </div>
                {sysPresent ? (
                  <div className="mt-2.5 space-y-2">
                    <Meter barRef={sysBar} label="Computer sound level" />
                    <div className="flex items-center gap-2">
                      <Button size="sm" variant="secondary" onClick={testTone} className="h-7 px-2.5 text-[12px]">
                        <IconPlay size={11} /> Test sound
                      </Button>
                      <span className="text-[11.5px] text-ink-subtle">{sysHeard ? "Heard ✓" : "the bar should jump"}</span>
                    </div>
                  </div>
                ) : display ? (
                  <div className="mt-2.5 space-y-2">
                    <p className="text-[12px] font-medium leading-relaxed text-rose-700">Voices from the call (Meet, Zoom, Teams…) would be missing.</p>
                    {help.lines.map((l) => (
                      <p key={l} className="text-[11.5px] leading-relaxed text-ink-muted">
                        {l}
                      </p>
                    ))}
                    {help.canShare && (
                      <Button size="sm" onClick={share} disabled={sharing} className="h-7 px-2.5 text-[12px]">
                        <IconRefresh size={12} /> Share again with sound
                      </Button>
                    )}
                    <label className="flex items-center gap-1.5 text-[11.5px] text-ink-muted">
                      <input type="checkbox" checked={waiveSys} onChange={(e) => setWaiveSys(e.target.checked)} className="h-4 w-4 shrink-0 accent-ink" /> Record without it (microphone only)
                    </label>
                  </div>
                ) : (
                  <p className="mt-2.5 text-[11.5px] leading-relaxed text-ink-subtle">The sound of the call is checked as soon as the screen is shared.</p>
                )}
              </section>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-col gap-2 border-t border-line bg-canvas/50 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:flex-row sm:items-center sm:justify-between sm:gap-3 sm:px-5">
          <p className={cn("min-w-0 text-[12px]", ready ? "font-medium text-emerald-700" : "text-ink-subtle")}>{ready ? "Everything is ready." : screen && !display ? "Choose what to share to continue." : "Waiting for every check…"}</p>
          <div className="flex shrink-0 gap-2 [&>*]:flex-1 sm:[&>*]:flex-none">
            <Button variant="secondary" size="sm" onClick={onCancel}>
              Cancel
            </Button>
            <Button variant="record" size="sm" onClick={startNow} disabled={!ready}>
              <span className="h-2 w-2 rounded-full bg-white" aria-hidden /> Start recording
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
