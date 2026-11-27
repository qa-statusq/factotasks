"use client";

import { useEffect } from "react";
import { mutate, mutatePrefix } from "@/lib/client-cache";
import { timeoutSignal } from "@/lib/compat";

/**
 * Keeps recording action-item jobs moving from ANY open panel page — nobody has to keep the
 * recording's sheet open. One tab per browser drives (Web Locks), one job unit at a time; each
 * unit is one short request. The server's 30-minute cron covers the time no tab is open.
 *
 * Wakes on: page load, a job being started ("ft:transcripts" event), and every few minutes while
 * the tab is visible (one tiny request that lists unfinished jobs — usually none).
 */
const EVENT = "ft:transcripts";
const IDLE_CHECK_MS = 3 * 60_000;

/** Tell the runner a job was just started (from the action-items sheet). */
export function kickTranscripts() {
  window.dispatchEvent(new Event(EVENT));
}

export function TranscriptRunner() {
  useEffect(() => {
    let stopped = false;
    let running = false;
    /** Per job: don't try again before this time (a free-tier pause, a daily limit). */
    const notBefore = new Map<string, number>();
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

    async function drive() {
      const ids = await fetch("/api/transcripts/running", { credentials: "same-origin", signal: timeoutSignal(15_000) })
        .then((r) => (r.ok ? (r.json() as Promise<{ running?: string[] }>) : { running: [] }))
        .then((j) => j.running ?? [])
        .catch(() => [] as string[]);
      for (const id of ids) {
        while (!stopped) {
          if ((notBefore.get(id) ?? 0) > Date.now()) break;
          const res = await fetch(`/api/recordings/${id}/transcript`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "next" }), signal: timeoutSignal(300_000) }).catch(() => null);
          if (!res) {
            notBefore.set(id, Date.now() + 30_000);
            break;
          }
          const j = (await res.json().catch(() => ({}))) as { transcript?: { status?: string }; busy?: boolean; retry_after_sec?: number; daily?: boolean };
          // Every screen showing this job (its sheet, the recording lists) refreshes.
          mutate(`/api/recordings/${id}/transcript`);
          if (res.status === 429 || res.status === 503 || j.busy) {
            // A daily limit waits for tomorrow (the cron picks it up); a short pause is waited out here.
            // A daily pause waits until the allowance resets (the server says how long); a short one is waited out here.
            const wait = j.daily ? Math.min(24 * 3600, Math.max(300, j.retry_after_sec ?? 6 * 3600)) * 1000 : Math.min(120, Math.max(5, j.retry_after_sec ?? 30)) * 1000;
            notBefore.set(id, Date.now() + wait);
            if (!j.daily && wait <= 60_000) {
              await sleep(wait);
              continue;
            }
            break;
          }
          if (!res.ok || j.transcript?.status !== "running") {
            if (j.transcript?.status) {
              // The recording's button turns green (or red) everywhere; the meeting's task check shows the new points.
              mutatePrefix("/api/meetings/");
              mutatePrefix("/api/recordings");
            }
            break;
          }
        }
      }
    }

    async function wake() {
      if (stopped || running || document.visibilityState === "hidden") return;
      running = true;
      try {
        const locks = (navigator as Navigator & { locks?: { request: (name: string, opts: { ifAvailable: boolean }, cb: (lock: unknown) => Promise<void>) => Promise<void> } }).locks;
        // Another tab of this browser already drives: let it.
        if (locks) await locks.request("ft-transcripts", { ifAvailable: true }, async (lock) => (lock ? drive() : undefined));
        else await drive();
      } finally {
        running = false;
      }
    }

    const onEvent = () => void wake();
    window.addEventListener(EVENT, onEvent);
    document.addEventListener("visibilitychange", onEvent);
    const t = window.setInterval(onEvent, IDLE_CHECK_MS);
    const first = window.setTimeout(onEvent, 4000); // after the page has settled
    return () => {
      stopped = true;
      window.removeEventListener(EVENT, onEvent);
      document.removeEventListener("visibilitychange", onEvent);
      window.clearInterval(t);
      window.clearTimeout(first);
    };
  }, []);
  return null;
}
