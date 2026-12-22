"use client";

import { useState } from "react";
import { cn } from "@/lib/cn";
import { IconLock, IconPlay, IconX } from "@/components/ui/icons";
import { MediaPlayer } from "@/components/recordings";
import { openMoment } from "@/components/moment-player";
import { useCachedFetch } from "@/lib/client-cache";
import { clockLabel } from "@/lib/ask";
import { istDate } from "@/lib/time";
import type { MomentCard as Card, SharedMoment } from "@/lib/chat/moment";
import type { Recording } from "@/lib/types";

/** "Weekly meeting, 17 Dec 2026"; a title that already ends with its day isn't given it twice. */
export function meetingLine(title: string, heldAt: string): string {
  const day = istDate(heldAt);
  return title.includes(day) ? title : `${title}, ${day}`;
}

/** The dark play tile and what it plays (also the preview in the Share sheet). */
export function MomentFace({ title, line, at, locked }: { title: string; line: string | null; at: number; locked?: boolean }) {
  return (
    <>
      <span className={cn("grid h-[54px] w-[72px] shrink-0 place-items-center rounded-lg", locked ? "bg-canvas text-ink-subtle" : "bg-black text-white")}>{locked ? <IconLock size={16} /> : <IconPlay size={17} />}</span>
      <span className="min-w-0 flex-1">
        <span className="block break-words text-[13.5px] font-semibold leading-snug text-ink">{title}</span>
        {line && <span className="block break-words text-[12px] leading-snug text-ink-muted">{line}</span>}
        <span className="block text-[12px] font-medium tabular-nums text-ink-muted">Plays from {clockLabel(at)}</span>
      </span>
    </>
  );
}

const BOX = "flex w-[380px] max-w-full items-center gap-3 rounded-xl border border-line bg-surface p-2 text-left";

/** A shared recording moment under a message: press it and it plays right there, from that time. */
export function ChatMoment({ m }: { m: SharedMoment }) {
  const [open, setOpen] = useState(false);
  const { data } = useCachedFetch<{ cards: Card[] }>(`/api/chat/moment-cards?ids=${m.recordingId}`);
  const card = data?.cards.find((c) => c.id === m.recordingId) ?? null;
  const rec = useCachedFetch<{ recording: Recording }>(open && card ? `/api/recordings/${m.recordingId}` : null).data?.recording;
  if (data && !card)
    return (
      <div className={BOX}>
        <MomentFace title={m.title} line="Only this meeting's people can open it" at={m.at} locked />
      </div>
    );
  const line = card ? meetingLine(card.meeting, card.held_at) : null;
  if (!open || !rec)
    return (
      <button type="button" disabled={!card} onClick={() => setOpen(true)} className={cn(BOX, "transition-colors hover:border-ink/25")}>
        <MomentFace title={m.title} line={open ? "Opening" : line} at={m.at} />
      </button>
    );
  return (
    <div className="w-[420px] max-w-full rounded-xl border border-line bg-surface p-2" onTouchStart={(e) => e.stopPropagation()}>
      {rec.drive_file_id ? <MediaPlayer r={rec} start={m.at} /> : <p className="px-2 py-4 text-center text-[13px] text-ink-muted">The video was removed to save space.</p>}
      <div className="flex items-start gap-2 px-1 pt-2">
        <span className="min-w-0 flex-1">
          <span className="block break-words text-[13.5px] font-semibold leading-snug text-ink">{m.title}</span>
          <span className="block break-words text-[12px] text-ink-muted">{line}</span>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              openMoment(m.recordingId, m.at);
            }}
            className="mt-1 text-[12.5px] font-semibold text-ink-muted hover:text-ink hover:underline"
          >
            Open full recording
          </button>
        </span>
        <button type="button" onClick={() => setOpen(false)} title="Close the video" className="tap shrink-0 rounded-md p-1 text-ink-subtle hover:bg-canvas hover:text-ink">
          <IconX size={14} />
        </button>
      </div>
    </div>
  );
}
