"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { IconLock, IconMic, IconPlay, IconVideo } from "@/components/ui/icons";
import { PartPlayer } from "@/components/part-player";
import { openMoment } from "@/components/moment-player";
import { useCachedFetch } from "@/lib/client-cache";
import { clockLabel } from "@/lib/ask";
import { pointEnd } from "@/lib/clip-rules";
import { recordingShot } from "@/lib/recording-shot";
import { istDate } from "@/lib/time";
import type { MomentCard as Card, SharedMoment } from "@/lib/chat/moment";

/** "Weekly meeting, 17 Dec 2026"; a title that already ends with its day isn't given it twice. */
export function meetingLine(title: string, heldAt: string): string {
  const day = istDate(heldAt);
  return title.includes(day) ? title : `${title}, ${day}`;
}

/**
 * A shared recording, or one point of it. It fills the message bubble like a sent video: the picture with
 * a play button and its length, the title under it. It plays right there, and only what was shared.
 */
export function ChatMoment({ m }: { m: SharedMoment }) {
  const [play, setPlay] = useState(false);
  const { data } = useCachedFetch<{ cards: Card[] }>(`/api/chat/moment-cards?ids=${m.recordingId}`);
  const card = data?.cards.find((c) => c.id === m.recordingId) ?? null;
  const locked = !!data && !card;
  const shut = locked || !!card?.gone;
  const to = m.whole ? Math.floor(card?.duration ?? 0) : card ? (m.to ?? pointEnd(card.points, m.at, card.duration)) : (m.to ?? 0);
  const length = to > m.at ? clockLabel(to - m.at) : "";
  const title = card && m.title === "Recording" ? card.meeting : m.title;
  const { box, shot } = useShot(m.recordingId, m.at || 1, !!card && !card.gone && !card.audio && !play);
  // A recording whose length isn't known plays in the full player.
  const start = () => (to > m.at ? setPlay(true) : openMoment(m.recordingId, m.at));
  return (
    <div ref={box} className="w-[300px] max-w-full">
      {shut ? (
        <div className="grid h-16 place-items-center bg-ink/[0.07] text-ink-subtle">{locked ? <IconLock size={20} /> : <IconVideo size={20} />}</div>
      ) : play && card ? (
        <div onTouchStart={(e) => e.stopPropagation()}>
          <PartPlayer id={m.recordingId} audio={card.audio} from={m.at} to={to} whole={m.whole} auto />
        </div>
      ) : (
        <button type="button" disabled={!card} onClick={start} title="Play" className={cn("group/play relative block w-full overflow-hidden bg-[#17191d]", card?.audio ? "h-20" : "aspect-video")}>
          {/* eslint-disable-next-line @next/next/no-img-element -- a picture made in this browser */}
          {shot && <img src={shot} alt="" className="absolute inset-0 h-full w-full object-contain animate-fade-in" />}
          {shot && <span className="absolute inset-0 bg-black/20" />}
          <span className="absolute left-1/2 top-1/2 grid h-12 w-12 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-black/70 text-white ring-1 ring-white/20 transition-transform duration-200 group-hover/play:scale-105 motion-reduce:transition-none">
            <IconPlay size={19} />
          </span>
          {card?.audio && <IconMic size={16} className="absolute left-3 top-3 text-white/70" />}
          {length && <span className="absolute bottom-2 right-2 rounded-md bg-black/75 px-1.5 py-0.5 text-[11.5px] font-semibold tabular-nums text-white">{length}</span>}
        </button>
      )}
      <div className="px-3.5 pb-2.5 pt-2">
        <p className="break-words text-[14px] font-semibold leading-snug text-ink">{title}</p>
        <p className="mt-0.5 break-words text-[12.5px] leading-snug text-ink-muted">
          {locked ? "Only this meeting's people can open it" : card?.gone ? "The video was removed to save space" : m.whole ? `Whole recording${card ? `, ${istDate(card.held_at)}` : ""}` : card ? meetingLine(card.meeting, card.held_at) : "Recording"}
        </p>
        {play && !m.whole && (
          <button
            type="button"
            onClick={() => {
              setPlay(false);
              openMoment(m.recordingId, m.at);
            }}
            className="tap mt-1 text-[12.5px] font-semibold text-ink hover:underline"
          >
            Open full recording
          </button>
        )}
      </div>
    </div>
  );
}

/** The picture behind the play button, taken once the card is on the screen. */
function useShot(id: string, at: number, ready: boolean) {
  const box = useRef<HTMLDivElement>(null);
  const [shot, setShot] = useState<string | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el || !ready || shot) return;
    let alive = true;
    const io = new IntersectionObserver((e) => {
      if (!e.some((x) => x.isIntersecting)) return;
      io.disconnect();
      void recordingShot(id, at).then((s) => alive && setShot(s));
    });
    io.observe(el);
    return () => {
      alive = false;
      io.disconnect();
    };
  }, [id, at, ready, shot]);
  return { box, shot };
}
