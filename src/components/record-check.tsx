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

function StatusDot({ s }: { s: RowState }) {
  return s === "ok" ? (
    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-50 text-emerald-700 ring-1 ring-inset ring-emerald-200" aria-label="OK">
      <IconCheck size={13} />
    </span>
  ) : s === "bad" ? (
    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-rose-50 text-rose-600 ring-1 ring-inset ring-rose-200" aria-label="Problem">
      <IconAlert size={13} />
    </span>
  ) : (
    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-canvas ring-1 ring-inset ring-line" aria-label="Checking">
      <span className="h-3 w-3 animate-spin rounded-full border-2 border-line border-t-ink-muted" aria-hidden />
    </span>
  );
}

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
  return createPortal(
    <div className="fixed inset-0 z-[110] flex items-end justify-center bg-ink/50 sm:items-center sm:p-4">
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="rec-check-title"
        className="flex max-h-[94svh] w-full flex-col overflow-hidden rounded-t-2xl bg-surface shadow-pop ring-1 ring-ink/5 outline-none animate-slide-up sm:max-w-[34rem] sm:rounded-2xl"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h2 id="rec-check-title" className="text-[17px] font-semibold leading-tight tracking-[-0.01em] text-ink">Before you record</h2>
            <p className="mt-0.5 truncate text-xs text-ink-subtle" title={title}>
              {screen ? "Check the screen, your microphone and the computer's sound" : "Check your microphone"} · {title}
            </p>
          </div>
          <button type="button" onClick={onCancel} className="tap -mr-1.5 -mt-1 rounded-lg p-1.5 text-ink-subtle transition-colors hover:bg-canvas hover:text-ink" aria-label="Close">
            <IconX size={18} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-5 py-4">
          {screen && (
            <section className="rounded-xl border border-line p-3">
              <div className="flex items-start gap-2.5">
                <StatusDot s={screenState} />
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-semibold text-ink">
                    <IconMonitor size={13} className="-mt-0.5 mr-1 inline text-ink-muted" />
                    {screenOk ? "Your screen is visible" : display ? "Waiting for the picture…" : "Share your screen"}
                  </p>
                  {!display && (
                    <p className="mt-0.5 text-[12px] leading-relaxed text-ink-muted">
                      In the window that opens, pick <b>Entire screen</b>
                      {help.canShare ? (
                        <>
                          {" "}and switch on <b>Also share system audio</b> so the call&apos;s voices are recorded.
                        </>
                      ) : (
                        "."
                      )}
                    </p>
                  )}
                  {surface && surface !== "monitor" && screenOk && (
                    <p className="mt-0.5 text-[12px] text-ink-muted">You&apos;re sharing a {surface === "browser" ? "tab" : "window"} — only it will be in the recording.</p>
                  )}
                  {shareError && <p className="mt-0.5 text-[12px] text-rose-600">{shareError}</p>}
                  {display && (
                    <video ref={videoRef} muted playsInline autoPlay className="mt-2 aspect-video w-full rounded-lg bg-black object-contain ring-1 ring-line" aria-label="Preview of the shared screen" />
                  )}
                  <div className="mt-2">
                    <Button size="sm" variant={display ? "secondary" : "primary"} onClick={share} disabled={sharing} className="h-8">
                      {display ? (
                        <>
                          <IconRefresh size={13} /> Share again
                        </>
                      ) : (
                        <>
                          <IconMonitor size={13} /> {sharing ? "Choosing…" : "Choose screen to share"}
                        </>
                      )}
                    </Button>
                  </div>
                </div>
              </div>
            </section>
          )}

          <section className="rounded-xl border border-line p-3">
            <div className="flex items-start gap-2.5">
              <StatusDot s={micState} />
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-semibold text-ink">
                  <IconMic size={13} className="-mt-0.5 mr-1 inline text-ink-muted" />
                  {micError ? "Microphone not available" : micHeard ? "Your microphone is working" : "Say something to test your microphone"}
                </p>
                {micError ? (
                  <p className="mt-0.5 text-[12px] text-rose-600">{micError}</p>
                ) : (
                  <div className="mt-2 space-y-2">
                    <Meter barRef={micBar} label="Microphone level" />
                    {devices.length > 1 && (
                      <select
                        value={deviceId}
                        onChange={(e) => {
                          setDeviceId(e.target.value);
                          setMicHeard(false);
                          void openMic(e.target.value);
                        }}
                        className="h-8 w-full rounded-lg border border-line bg-surface px-2 text-[12.5px] text-ink"
                        aria-label="Microphone"
                      >
                        {devices.map((d, i) => (
                          <option key={d.deviceId} value={d.deviceId}>
                            {d.label || `Microphone ${i + 1}`}
                          </option>
                        ))}
                      </select>
                    )}
                    {devices.length <= 1 && micTrack?.label && <p className="truncate text-[11.5px] text-ink-subtle">{micTrack.label}</p>}
                  </div>
                )}
                {micError && (
                  <div className="mt-2 flex flex-wrap items-center gap-3">
                    <Button size="sm" variant="secondary" onClick={() => {
                        setMicError(null);
                        setMicHeard(false);
                        void openMic(deviceId);
                      }} className="h-8">
                      <IconRefresh size={13} /> Try again
                    </Button>
                    {screen && (
                      <label className="inline-flex items-center gap-1.5 text-[12px] text-ink-muted">
                        <input type="checkbox" checked={waiveMic} onChange={(e) => setWaiveMic(e.target.checked)} /> Record without a microphone
                      </label>
                    )}
                  </div>
                )}
                {!micError && !micHeard && screen && (
                  <label className="mt-2 inline-flex items-center gap-1.5 text-[12px] text-ink-subtle">
                    <input type="checkbox" checked={waiveMic} onChange={(e) => setWaiveMic(e.target.checked)} /> I can&apos;t speak now — the microphone is fine
                  </label>
                )}
              </div>
            </div>
          </section>

          {screen && (
            <section className={cn("rounded-xl border p-3", sysState === "bad" ? "border-rose-200 bg-rose-50/40" : "border-line")}>
              <div className="flex items-start gap-2.5">
                <StatusDot s={sysState} />
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-semibold text-ink">
                    {sysPresent ? (sysHeard ? "The computer's sound is recorded" : "The computer's sound is shared") : display ? "The computer's sound is NOT shared" : "Computer sound (the call's voices)"}
                  </p>
                  {sysPresent ? (
                    <div className="mt-2 space-y-2">
                      <Meter barRef={sysBar} label="Computer sound level" />
                      <div className="flex flex-wrap items-center gap-2">
                        <Button size="sm" variant="secondary" onClick={testTone} className="h-8">
                          <IconPlay size={12} /> Play test sound
                        </Button>
                        <span className="text-[11.5px] text-ink-subtle">{sysHeard ? "Heard ✓" : "The bar should jump"}</span>
                      </div>
                    </div>
                  ) : display ? (
                    <div className="mt-1 space-y-1.5">
                      <p className="text-[12px] font-medium text-rose-700">Voices from the call (Meet, Zoom, Teams…) would be missing from the recording.</p>
                      {help.lines.map((l) => (
                        <p key={l} className="text-[12px] leading-relaxed text-ink-muted">
                          {l}
                        </p>
                      ))}
                      <label className="inline-flex items-center gap-1.5 pt-0.5 text-[12px] text-ink-muted">
                        <input type="checkbox" checked={waiveSys} onChange={(e) => setWaiveSys(e.target.checked)} /> Record without the computer&apos;s sound (microphone only)
                      </label>
                    </div>
                  ) : (
                    <p className="mt-0.5 text-[12px] text-ink-muted">Checked once you share the screen.</p>
                  )}
                </div>
              </div>
            </section>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-line bg-surface px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <p className="min-w-0 text-[11.5px] text-ink-subtle">{ready ? "All set." : screen && !display ? "Share the screen to continue." : "Waiting for every check…"}</p>
          <div className="flex shrink-0 gap-2">
            <Button variant="secondary" size="sm" onClick={onCancel}>
              Cancel
            </Button>
            <Button size="sm" onClick={startNow} disabled={!ready}>
              <span className="h-2 w-2 rounded-full bg-rose-400" aria-hidden /> Start recording
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
