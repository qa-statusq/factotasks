import { LIMITS } from "@/lib/domain";

/**
 * Cuts one part of a recording into its own file, in the browser: the part is played once, silently, and
 * recorded again from its first picture to its last. The stored file can only be cut at certain points
 * (often seconds, sometimes over a minute apart), which would let out what was said before the start —
 * this way the clip begins exactly where it was set. It takes as long as the part itself.
 *
 * Pauses by itself while the tab is hidden or the video is loading, so nothing is lost or frozen.
 */
const VIDEO = ["video/mp4;codecs=avc1.640028,mp4a.40.2", "video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];
const AUDIO = ["audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm;codecs=opus", "audio/webm"];
const FPS = 15;

export const canCutClips = () => typeof MediaRecorder !== "undefined" && typeof AudioContext !== "undefined" && typeof HTMLCanvasElement !== "undefined" && "captureStream" in HTMLCanvasElement.prototype;

const once = (el: HTMLElement, ok: string, ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const end = (e?: Error) => {
      window.clearTimeout(t);
      el.removeEventListener(ok, good);
      el.removeEventListener("error", bad);
      signal.removeEventListener("abort", stop);
      if (e) reject(e);
      else resolve();
    };
    const good = () => end();
    const bad = () => end(new Error("The recording couldn't be read"));
    const stop = () => end(new DOMException("Cancelled", "AbortError"));
    const t = window.setTimeout(() => end(new Error("The recording is loading too slowly — try again")), ms);
    el.addEventListener(ok, good);
    el.addEventListener("error", bad);
    signal.addEventListener("abort", stop);
  });

export async function cutClip(o: { src: string; audioOnly: boolean; from: number; to: number; signal: AbortSignal; onProgress: (share: number) => void }): Promise<Blob> {
  if (!canCutClips()) throw new Error("This browser can't make clips — use Chrome or Edge");
  const mimeType = (o.audioOnly ? AUDIO : VIDEO).find((t) => MediaRecorder.isTypeSupported(t));
  if (!mimeType) throw new Error("This browser can't make clips — use Chrome or Edge");
  const el = document.createElement("video");
  el.playsInline = true;
  el.preload = "auto";
  // Started inside the click, so the browser lets it play.
  const ctx = new AudioContext();
  let ticker = 0;
  let recorder: MediaRecorder | null = null;
  const tracks: MediaStreamTrack[] = [];
  const tidy: (() => void)[] = [];
  try {
    await ctx.resume();
    const meta = once(el, "loadedmetadata", 45_000, o.signal);
    el.src = o.src;
    await meta;
    const seeked = once(el, "seeked", 60_000, o.signal);
    el.currentTime = o.from;
    await seeked;
    // Sound goes to the recorder only, not to the speakers.
    const out = ctx.createMediaStreamDestination();
    ctx.createMediaElementSource(el).connect(out);
    tracks.push(...out.stream.getAudioTracks());
    let paint = () => {};
    if (!o.audioOnly) {
      const w = el.videoWidth;
      const h = el.videoHeight;
      if (!w || !h) throw new Error("This part has no picture to share");
      const k = Math.min(1, 1920 / w, 1080 / h);
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(2, Math.round((w * k) / 2) * 2);
      canvas.height = Math.max(2, Math.round((h * k) / 2) * 2);
      const g = canvas.getContext("2d");
      if (!g) throw new Error("This browser can't make clips — use Chrome or Edge");
      paint = () => g.drawImage(el, 0, 0, canvas.width, canvas.height);
      paint();
      tracks.push(...canvas.captureStream(FPS).getVideoTracks());
    }
    // Kept under what one upload may carry, whatever the length.
    const room = Math.floor((LIMITS.attachmentInlineBytes * 0.8 * 8) / (o.to - o.from));
    const audioBitsPerSecond = 96_000;
    const rec = new MediaRecorder(new MediaStream(tracks), { mimeType, audioBitsPerSecond, ...(o.audioOnly ? {} : { videoBitsPerSecond: Math.min(2_500_000, room - audioBitsPerSecond) }) });
    recorder = rec;
    const parts: Blob[] = [];
    rec.ondataavailable = (e) => {
      if (e.data.size) parts.push(e.data);
    };
    const finished = new Promise<void>((resolve, reject) => {
      const stop = () => reject(new DOMException("Cancelled", "AbortError"));
      const fail = (m: string) => reject(new Error(m));
      let last = Date.now();
      let at = o.from;
      rec.onerror = () => fail("The clip couldn't be made — try again");
      const halt = () => {
        if (rec.state === "recording") rec.pause();
      };
      const go = () => {
        if (!document.hidden && rec.state === "paused") rec.resume();
      };
      const visible = () => {
        last = Date.now();
        if (document.hidden) {
          halt();
          el.pause();
        } else void el.play().catch(() => fail("The clip couldn't be made — try again"));
      };
      el.addEventListener("waiting", halt);
      el.addEventListener("playing", go);
      el.addEventListener("error", () => fail("The recording couldn't be read"));
      document.addEventListener("visibilitychange", visible);
      o.signal.addEventListener("abort", stop);
      tidy.push(() => document.removeEventListener("visibilitychange", visible), () => o.signal.removeEventListener("abort", stop));
      ticker = window.setInterval(() => {
        if (el.currentTime !== at) {
          at = el.currentTime;
          last = Date.now();
        } else if (!document.hidden && Date.now() - last > 45_000) return fail("The recording is loading too slowly — try again");
        o.onProgress(Math.min(1, Math.max(0, (at - o.from) / (o.to - o.from))));
        // The last picture painted is still inside the part.
        if (at >= o.to - 0.03 || el.ended) return resolve();
        paint();
      }, 1000 / FPS);
    });
    finished.catch(() => undefined);
    rec.start(1000);
    if (document.hidden) rec.pause();
    else await el.play();
    await finished;
    window.clearInterval(ticker);
    el.pause();
    const stopped = new Promise<void>((r) => (rec.onstop = () => r()));
    rec.stop();
    await stopped;
    const clip = new Blob(parts, { type: mimeType.split(";")[0] });
    if (clip.size < 1000) throw new Error("The clip came out empty — try again");
    if (clip.size > LIMITS.attachmentInlineBytes) throw new Error("The clip is too large — pick a shorter part");
    return clip;
  } finally {
    window.clearInterval(ticker);
    tidy.forEach((f) => f());
    if (recorder && recorder.state !== "inactive") recorder.stop();
    tracks.forEach((t) => t.stop());
    el.pause();
    el.removeAttribute("src");
    el.load();
    void ctx.close().catch(() => undefined);
  }
}
