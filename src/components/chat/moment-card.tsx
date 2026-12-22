"use client";

import { useState } from "react";
import { cn } from "@/lib/cn";
import { IconLock, IconPlay, IconX } from "@/components/ui/icons";
import { PartPlayer } from "@/components/part-player";
import { openMoment } from "@/components/moment-player";
import { useCachedFetch } from "@/lib/client-cache";
import { clockLabel } from "@/lib/ask";
import { clipLength, pointEnd } from "@/lib/clip-rules";
import { istDate } from "@/lib/time";
import type { MomentCard as Card, SharedMoment } from "@/lib/chat/moment";

/** "Weekly meeting, 17 Dec 2026"; a title that already ends with its day isn't given it twice. */
export function meetingLine(title: string, heldAt: string): string {
  const day = istDate(heldAt);
  return title.includes(day) ? title : `${title}, ${day}`;
}

/**
 * A shared recording moment. It is drawn straight in the message bubble (no box in a box): press it and
 * only that point plays, right there. The line under it shows where the point sits in the recording.
 */
export function ChatMoment({ m }: { m: SharedMoment }) {
  const [open, setOpen] = useState(false);
  const { data } = useCachedFetch<{ cards: Card[] }>(`/api/chat/moment-cards?ids=${m.recordingId}`);
  const card = data?.cards.find((c) => c.id === m.recordingId) ?? null;
  const locked = !!data && !card;
  const to = card ? (m.to ?? pointEnd(card.points, m.at, card.duration)) : m.to;
  const total = Math.max(card?.duration ?? 0, to ?? 0, 1);
  const width = to ? Math.min(100, Math.max(3, ((to - m.at) / total) * 100)) : 0;
  const play = open && !!card && !!to && !card.gone;
  return (
    <div className="w-[312px] max-w-full py-0.5">
      {play && (
        <div className="-mx-1.5 mb-2.5" onTouchStart={(e) => e.stopPropagation()}>
          <PartPlayer id={m.recordingId} audio={card.audio} from={m.at} to={to} auto />
        </div>
      )}
      <button type="button" disabled={!card || card.gone} onClick={() => setOpen(!open)} title={play ? "Close the video" : undefined} className="group flex w-full items-center gap-3 text-left">
        <span className={cn("grid h-10 w-10 shrink-0 place-items-center rounded-full transition-transform duration-200 group-enabled:group-hover:scale-105 motion-reduce:transition-none", locked || card?.gone ? "bg-ink/[0.07] text-ink-subtle" : "bg-ink text-on-ink")}>
          {locked ? <IconLock size={16} /> : play ? <IconX size={16} /> : <IconPlay size={16} />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block break-words text-[14px] font-semibold leading-snug text-ink">{m.title}</span>
          <span className="mt-0.5 block break-words text-[12.5px] leading-snug text-ink-muted">
            {locked ? "Only this meeting's people can open it" : card?.gone ? "The video was removed to save space" : card ? meetingLine(card.meeting, card.held_at) : "Recording"}
          </span>
        </span>
      </button>
      {!locked && !card?.gone && (
        <div className="mt-2 flex h-[18px] items-center gap-2.5 text-[12px] font-medium tabular-nums text-ink-muted">
          <span>{clockLabel(m.at)}</span>
          <span className="relative h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-ink/[0.12]">
            {card && <i className="absolute inset-y-0 rounded-full bg-ink" style={{ left: `${Math.min(100 - width, (m.at / total) * 100)}%`, width: `${width}%` }} />}
          </span>
          {play ? (
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                openMoment(m.recordingId, m.at);
              }}
              className="tap font-semibold text-ink hover:underline"
            >
              Full recording
            </button>
          ) : (
            to && <span>{clipLength(to - m.at)}</span>
          )}
        </div>
      )}
    </div>
  );
}
