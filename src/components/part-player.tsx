"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { Spinner } from "@/components/ui/misc";
import { IconMaximize, IconPlay } from "@/components/ui/icons";
import { prepareRecording } from "@/components/recordings";
import { clockLabel } from "@/lib/ask";

/** Plays only one part of a recording: in the Share dialog, and in place on a shared card in chat. */
export function PartPlayer({ id, audio, from, to, auto }: { id: string; audio: boolean; from: number; to: number; auto?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  const want = useRef(!!auto);
  const [on, setOn] = useState(false);
  const [t, setT] = useState(from);
  const [rev, setRev] = useState(0);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true;
    void prepareRecording(id).then((built) => {
      if (alive && built) setRev(1);
    });
    return () => {
      alive = false;
    };
  }, [id]);
  // Sharing opened over it: two videos never talk at once.
  useEffect(() => {
    const quiet = () => {
      want.current = false;
      ref.current?.pause();
    };
    window.addEventListener("ft:share-moment", quiet);
    window.addEventListener("ft:moment", quiet);
    return () => {
      window.removeEventListener("ft:share-moment", quiet);
      window.removeEventListener("ft:moment", quiet);
    };
  }, []);
  // Another start: show its first picture.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.readyState >= 1) {
      el.pause();
      el.currentTime = from;
    }
  }, [from, to]);
  // The browser's own controls only while it fills the screen.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const change = () => (el.controls = document.fullscreenElement === el);
    el.addEventListener("fullscreenchange", change);
    return () => el.removeEventListener("fullscreenchange", change);
  }, [rev]);
  const toggle = () => {
    const el = ref.current;
    if (!el || document.fullscreenElement === el) return;
    want.current = el.paused;
    if (!el.paused) return el.pause();
    if (el.ended || el.currentTime < from - 0.3 || el.currentTime >= to - 0.2) el.currentTime = from;
    void el.play().catch(() => undefined);
  };
  const full = () => {
    const el = ref.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (el?.requestFullscreen) void el.requestFullscreen().catch(() => undefined);
    else el?.webkitEnterFullscreen?.();
  };
  const now = Math.min(to, Math.max(from, t));
  return (
    <div className="overflow-hidden rounded-xl bg-black">
      <div className="relative">
        {!audio && (loading || !on) && (
          <span className="pointer-events-none absolute inset-0 z-10 grid place-items-center bg-black/25 text-[13px] font-medium text-white">
            {loading ? (
              <span className="flex items-center gap-2">
                <Spinner className="h-4 w-4" /> Loading this part
              </span>
            ) : (
              <span className="grid h-11 w-11 place-items-center rounded-full bg-black/70">
                <IconPlay size={17} />
              </span>
            )}
          </span>
        )}
        <video
          key={rev}
          ref={ref}
          src={`/api/recordings/${id}/stream${rev ? "?v=1" : ""}`}
          playsInline
          preload="metadata"
          onClick={toggle}
          onLoadedMetadata={(e) => {
            e.currentTarget.currentTime = from;
            if (want.current) void e.currentTarget.play().catch(() => undefined);
          }}
          onSeeking={() => setLoading(true)}
          onWaiting={() => setLoading(true)}
          onSeeked={() => setLoading(false)}
          onPlaying={() => setLoading(false)}
          onError={() => setLoading(false)}
          onPlay={() => setOn(true)}
          onPause={() => setOn(false)}
          onTimeUpdate={(e) => {
            const el = e.currentTarget;
            setT(Math.min(to, Math.max(from, el.currentTime)));
            if (el.currentTime >= to && !el.paused) el.pause();
          }}
          className={cn("w-full cursor-pointer", audio ? "hidden" : "aspect-video")}
        />
      </div>
      <div className="flex items-center gap-3 px-3 py-2 text-[12.5px] font-medium tabular-nums text-white">
        <button type="button" onClick={toggle} className="tap w-10 shrink-0 text-left font-semibold">
          {on ? "Pause" : "Play"}
        </button>
        <input
          type="range"
          aria-label="Position"
          min={from}
          max={to}
          step={0.1}
          value={now}
          onChange={(e) => {
            const v = Number(e.target.value);
            setT(v);
            if (ref.current) ref.current.currentTime = v;
          }}
          className="h-1 min-w-0 flex-1 accent-white"
        />
        <span className="shrink-0">
          {clockLabel(now - from)} / {clockLabel(to - from)}
        </span>
        {!audio && (
          <button type="button" onClick={full} title="Full screen" className="tap -mr-1 shrink-0 rounded p-1 text-white/80 hover:text-white">
            <IconMaximize size={14} />
          </button>
        )}
      </div>
    </div>
  );
}
