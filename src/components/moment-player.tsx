"use client";

import { useEffect, useState } from "react";
import { RecordingDialog } from "@/components/recording-dialog";
import { useToast } from "@/components/ui/toast";
import { useCachedFetch } from "@/lib/client-cache";
import type { Recording } from "@/lib/types";

const EVENT = "ft:moment";

/**
 * Play a recording from a moment RIGHT HERE, over the current page — from Ask, search or the
 * Decisions log. It used to jump to /recordings?play=…, which took people off their page, and the
 * address (still holding ?play) played the video again after a later Back. Closing the player now
 * leaves the person exactly where they were (an open Ask panel stays open). `at` = seconds.
 */
export function openMoment(recordingId: string, at: number | null) {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { id: recordingId, at: at === null ? 0 : Math.max(0, Math.floor(at - 3)) } }));
}

/** Mounted once in the app shell. */
export function MomentPlayerHost() {
  const [m, setM] = useState<{ id: string; at: number } | null>(null);
  const { toast } = useToast();
  useEffect(() => {
    const on = (e: Event) => setM((e as CustomEvent<{ id: string; at: number }>).detail);
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, []);
  const { data, error } = useCachedFetch<{ recording: Recording }>(m ? `/api/recordings/${m.id}` : null);
  // Not one this person may open (or gone): say so once per pick; nothing opens.
  useEffect(() => {
    if (m && error) toast("That recording isn't available to you", "error");
  }, [m, error, toast]);
  const r = m && !error && data?.recording?.id === m.id ? data.recording : null;
  if (!m || !r) return null;
  // Keyed by recording + moment: picking another moment starts the player there.
  return <RecordingDialog key={`${m.id}:${m.at}`} r={r} start={m.at} onClose={() => setM(null)} />;
}
