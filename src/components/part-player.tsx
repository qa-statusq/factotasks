"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { Spinner } from "@/components/ui/misc";
import { IconMaximize, IconPlay } from "@/components/ui/icons";
import { prepareRecording } from "@/components/recordings";
import { clockLabel } from "@/lib/ask";
import { useLatest } from "@/lib/use-latest";

/**
 * Keeps a video inside one part of the recording: it starts at the part's first picture, stops at its end.
 * Used by the recording dialog while a point is being shared (its own player, no second one) and by the
 * chat card. Give the returned ref to the video. `part` null = off, the video is left alone. `rev` = the video element was made again.
 */
export function usePart(part: { from: number; to: number; whole?: boolean } | null, rev: number, auto?: boolean) {
  const media = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const want = useRef(!!auto);
  const [on, setOn] = useState(false);
  const [t, setT] = useState(0);
  const [loading, setLoading] = useState(true);
  const active = !!part;
  const from = part?.from ?? 0;
  const to = part?.to ?? 0;
  const whole = !!part?.whole;
  useEffect(() => {
    const el = media.current;
    if (!el || !active) return;
    const place = () => {
      el.currentTime = from;
      if (want.current) void el.play().catch(() => undefined);
    };
    const wait = () => setLoading(true);
    const ready = () => setLoading(false);
    const play = () => ((want.current = true), setOn(true));
    const pause = () => ((want.current = false), setOn(false));
    const time = () => {
      setT(el.currentTime);
      if (!whole && el.currentTime >= to && !el.paused) el.pause();
    };
    // The browser's own controls only while it fills the screen.
    const screen = () => (el.controls = document.fullscreenElement === el);
    const heard: [string, () => void][] = [["loadedmetadata", place], ["seeking", wait], ["waiting", wait], ["seeked", ready], ["playing", ready], ["error", ready], ["play", play], ["pause", pause], ["timeupdate", time], ["fullscreenchange", screen]];
    heard.forEach(([k, f]) => el.addEventListener(k, f));
    if (el.readyState >= 1) {
      el.pause();
      el.currentTime = from;
    }
    // Already at that picture: no seek follows.
    const still = window.setTimeout(() => {
      setT(el.currentTime);
      if (el.readyState >= 2 && !el.seeking) setLoading(false);
    }, 60);
    return () => {
      window.clearTimeout(still);
      heard.forEach(([k, f]) => el.removeEventListener(k, f));
      setOn(false);
    };
  }, [active, from, to, whole, rev]);
  const toggle = () => {
    const el = media.current;
    if (!el || document.fullscreenElement === el) return;
    if (!el.paused) return el.pause();
    if (el.ended || el.currentTime < from - 0.3 || (!whole && el.currentTime >= to - 0.2)) el.currentTime = from;
    void el.play().catch(() => undefined);
  };
  const jump = (v: number) => {
    setT(v);
    if (media.current) media.current.currentTime = v;
  };
  const full = () => {
    const el = media.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (el?.requestFullscreen) void el.requestFullscreen().catch(() => undefined);
    else el?.webkitEnterFullscreen?.();
  };
  const hush = () => {
    want.current = false;
    media.current?.pause();
  };
  return [media, { hush, on, loading, now: Math.min(to, Math.max(from, t)), from, to, toggle, jump, full }] as const;
}
export type PartState = ReturnType<typeof usePart>[1];

/** Over the picture: loading, or the play button. The press itself lands on the video. */
export function PartOverlay({ p }: { p: PartState }) {
  if (!p.loading && p.on) return null;
  return (
    <span className="pointer-events-none absolute inset-0 z-10 grid place-items-center bg-black/25 text-[13px] font-medium text-white">
      {p.loading ? (
        <span className="flex items-center gap-2">
          <Spinner className="h-4 w-4" /> Loading
        </span>
      ) : (
        <span className="grid h-12 w-12 place-items-center rounded-full bg-black/70">
          <IconPlay size={19} />
        </span>
      )}
    </span>
  );
}

export function PartBar({ p, audio }: { p: PartState; audio: boolean }) {
  return (
    <div className="flex h-9 items-center gap-3 bg-black px-3 text-[12.5px] font-medium tabular-nums text-white">
      <button type="button" onClick={p.toggle} className="tap w-10 shrink-0 text-left font-semibold">
        {p.on ? "Pause" : "Play"}
      </button>
      <input type="range" aria-label="Position" min={p.from} max={p.to} step={0.1} value={p.now} onChange={(e) => p.jump(Number(e.target.value))} className="h-1 min-w-0 flex-1 accent-white" />
      <span className="shrink-0">
        {clockLabel(p.now - p.from)} / {clockLabel(p.to - p.from)}
      </span>
      {!audio && (
        <button type="button" onClick={p.full} title="Full screen" className="tap -mr-1 shrink-0 rounded p-1 text-white/80 hover:text-white">
          <IconMaximize size={14} />
        </button>
      )}
    </div>
  );
}

/** Plays one part of a recording (or all of it) in place, on a shared card in chat. */
export function PartPlayer({ id, audio, from, to, whole, auto }: { id: string; audio: boolean; from: number; to: number; whole?: boolean; auto?: boolean }) {
  const [rev, setRev] = useState(0);
  const [ref, p] = usePart({ from, to, whole }, rev, auto);
  useEffect(() => {
    let alive = true;
    void prepareRecording(id).then((built) => {
      if (alive && built) setRev(1);
    });
    return () => {
      alive = false;
    };
  }, [id]);
  // Sharing or the player opened over it: two videos never talk at once.
  const hush = useLatest(p.hush);
  useEffect(() => {
    const quiet = () => hush.current();
    window.addEventListener("ft:share-moment", quiet);
    window.addEventListener("ft:moment", quiet);
    return () => {
      window.removeEventListener("ft:share-moment", quiet);
      window.removeEventListener("ft:moment", quiet);
    };
  }, [hush]);
  return (
    <div className="overflow-hidden bg-black">
      <div className="relative">
        {!audio && <PartOverlay p={p} />}
        <video key={rev} ref={ref} src={`/api/recordings/${id}/stream${rev ? "?v=1" : ""}`} playsInline preload="metadata" onClick={p.toggle} className={cn("w-full cursor-pointer", audio ? "hidden" : "aspect-video")} />
      </div>
      <PartBar p={p} audio={audio} />
    </div>
  );
}
