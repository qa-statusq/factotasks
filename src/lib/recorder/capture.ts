import type { RecordMode } from "./types";

/**
 * What gets recorded: the whole screen (every tab and window) with any sound it
 * makes plus the microphone, or the microphone alone. Pure browser plumbing —
 * no React, no upload — so the provider and the pre-record check only deal with state.
 *
 * Three steps: the check dialog ACQUIRES the screen and the microphone (acquireScreen /
 * acquireMic) and verifies them live; Start hands both streams to buildCapture(), which mixes
 * them into one recordable stream — so the browser never asks twice.
 */
const VIDEO_MIMES = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm", "video/mp4"];
const AUDIO_MIMES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];

export function screenRecordingSupported(): boolean {
  return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getDisplayMedia && typeof MediaRecorder !== "undefined";
}
export function audioRecordingSupported(): boolean {
  return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined";
}

/**
 * The screen share, ALWAYS asking for the computer's sound. Browsers never let a page switch the
 * "Also share system audio" toggle on by itself, so the check dialog verifies the audio track
 * arrived instead. Options a browser doesn't know are ignored by it.
 */
export function acquireScreen(prefer: "monitor" | "browser" = "monitor"): Promise<MediaStream> {
  // `prefer` opens the browser's picker on that list: the entire screen, or a Chrome TAB (older Macs
  // share sound only from a tab).
  return navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: 20, max: 30 }, ...({ displaySurface: prefer } as object) },
    audio: { ...({ suppressLocalAudioPlayback: false } as object), echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    ...({ selfBrowserSurface: "include", surfaceSwitching: "include", systemAudio: "include", windowAudio: "system", monitorTypeSurfaces: "include" } as object),
  });
}

/** The microphone (a chosen one when `deviceId` is given). */
export function acquireMic(deviceId?: string): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) },
  });
}

/** A live audio track of the stream, or null. */
export function liveAudio(s: MediaStream | null): MediaStreamTrack | null {
  return s?.getAudioTracks().find((t) => t.readyState === "live") ?? null;
}

/** Root-mean-square level (0..1) of what an analyser hears right now. */
export function levelOf(a: AnalyserNode, buf: Float32Array<ArrayBuffer>): number {
  a.getFloatTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  return Math.sqrt(sum / buf.length);
}

/** An analyser listening to one track (never connected to the speakers). */
export function tapTrack(ctx: AudioContext, track: MediaStreamTrack): AnalyserNode {
  const a = ctx.createAnalyser();
  a.fftSize = 1024;
  a.smoothingTimeConstant = 0.3;
  ctx.createMediaStreamSource(new MediaStream([track])).connect(a);
  return a;
}

export interface Capture {
  /** One video track (screen mode) and one audio track (sound and mic mixed). */
  stream: MediaStream;
  /** The container/codec this browser records in for the mode. */
  mime: string;
  /** The screen share itself, to notice "Stop sharing" in the browser's own bar. */
  display: MediaStream | null;
  /** The sources as captured, for the health monitor. micTrack / micMeter change when the mic is swapped. */
  micTrack: MediaStreamTrack | null;
  systemTrack: MediaStreamTrack | null;
  /** Level taps on each source (same AudioContext as the mixer). */
  micMeter: AnalyserNode | null;
  systemMeter: AnalyserNode | null;
  /**
   * Plugs a new microphone into the running recording (the old one was unplugged, or the preferred one
   * came back). The recorded track never changes, so the recorder keeps going. False = nothing swapped.
   */
  swapMic: (mic: MediaStream) => boolean;
  /** The sound graph was put to sleep (a phone call, the screen off): wake it. */
  wake: () => void;
  /** Stops every device and the audio graph; `keep` leaves the devices on for the next part. Safe to call twice. */
  release: (keep?: boolean) => void;
}

/**
 * The streams the check dialog acquired → one recordable stream. Takes ownership: release()
 * stops them. Call from the Start click (the AudioContext is resumed under that gesture).
 *
 * Sound ALWAYS goes through one mixer (even a single source): the recorder records the mixer's
 * output track, which stays alive when a device is unplugged — so a microphone pulled out and
 * plugged back in is reconnected into the same recording (swapMic) instead of ending its sound.
 */
export function buildCapture(mode: RecordMode, display: MediaStream | null, mic: MediaStream | null): Capture {
  const opened = [display, mic].filter((s): s is MediaStream => !!s);
  let ctx: AudioContext | null = null;
  let dest: MediaStreamAudioDestinationNode | null = null;
  let micSource: MediaStreamAudioSourceNode | null = null;
  let released = false;
  const release = (keep = false) => {
    if (released) return;
    released = true;
    if (!keep) for (const s of opened) s.getTracks().forEach((t) => t.stop());
    void ctx?.close().catch(() => undefined);
  };
  try {
    const tracks: MediaStreamTrack[] = [];
    if (mode === "screen" && display) tracks.push(...display.getVideoTracks().filter((t) => t.readyState === "live"));
    const micTrack = liveAudio(mic);
    const systemTrack = mode === "screen" ? liveAudio(display) : null;
    let micMeter: AnalyserNode | null = null;
    let systemMeter: AnalyserNode | null = null;
    if (micTrack || systemTrack) {
      // One graph serves the mix and the level taps of the health monitor.
      ctx = new AudioContext();
      void ctx.resume().catch(() => undefined);
      dest = ctx.createMediaStreamDestination();
      if (systemTrack) {
        const src = ctx.createMediaStreamSource(new MediaStream([systemTrack]));
        src.connect(dest);
        systemMeter = meterOn(ctx, src);
      }
      if (micTrack) {
        micSource = ctx.createMediaStreamSource(new MediaStream([micTrack]));
        micSource.connect(dest);
        micMeter = meterOn(ctx, micSource);
      }
      tracks.push(...dest.stream.getAudioTracks());
    }
    const mime = (mode === "audio" ? AUDIO_MIMES : VIDEO_MIMES).find((m) => MediaRecorder.isTypeSupported(m)) ?? (mode === "audio" ? "audio/webm" : "video/webm");
    const cap: Capture = {
      stream: new MediaStream(tracks),
      mime,
      display,
      micTrack,
      systemTrack,
      micMeter,
      systemMeter,
      release,
      wake() {
        if (!released && ctx && ctx.state !== "running") void ctx.resume().catch(() => undefined);
      },
      swapMic(next) {
        const t = liveAudio(next);
        if (released || !ctx || !dest || !t) {
          next.getTracks().forEach((x) => x.stop());
          return false;
        }
        try {
          micSource?.disconnect();
        } catch {
          /* already gone */
        }
        cap.micTrack?.stop();
        micSource = ctx.createMediaStreamSource(new MediaStream([t]));
        micSource.connect(dest);
        cap.micMeter = meterOn(ctx, micSource);
        cap.micTrack = t;
        opened.push(next);
        void ctx.resume().catch(() => undefined);
        return true;
      },
    };
    return cap;
  } catch (e) {
    release();
    throw e;
  }
}

/** An analyser on a source node already in the graph (never connected to the speakers). */
function meterOn(ctx: AudioContext, src: AudioNode): AnalyserNode {
  const a = ctx.createAnalyser();
  a.fftSize = 1024;
  a.smoothingTimeConstant = 0.3;
  src.connect(a);
  return a;
}

/** Recorder settings: slides are mostly still, so 1.5 Mbit/s keeps a two-hour meeting near 1.3 GB and still crisp. */
export function recorderOptions(mode: RecordMode, mime: string): MediaRecorderOptions {
  return mode === "audio" ? { mimeType: mime, audioBitsPerSecond: 96_000 } : { mimeType: mime, videoBitsPerSecond: 1_500_000, audioBitsPerSecond: 96_000 };
}

/** Which advice to give about sharing the computer's sound. */
export type AudioPlatform = "windows-chromium" | "mac-chromium" | "safari" | "firefox" | "other-chromium" | "other";
export function audioPlatform(): AudioPlatform {
  if (typeof navigator === "undefined") return "other";
  const ua = navigator.userAgent;
  const firefox = /Firefox\//.test(ua);
  const chromium = !firefox && /(Chrome|Chromium|Edg)\//.test(ua);
  const safari = !chromium && !firefox && /Safari\//.test(ua);
  if (firefox) return "firefox";
  if (safari) return "safari";
  if (chromium && /Windows/.test(ua)) return "windows-chromium";
  if (chromium && /Macintosh|Mac OS X/.test(ua)) return "mac-chromium";
  return chromium ? "other-chromium" : "other";
}
