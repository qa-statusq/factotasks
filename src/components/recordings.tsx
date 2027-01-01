"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { DownloadButton } from "@/components/ui/download-button";
import { Sheet } from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/misc";
import { Avatar } from "@/components/ui/avatar";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { useSession } from "@/components/providers/session-provider";
import { useCachedFetch, mutate, mutatePrefix } from "@/lib/client-cache";
import { kickTranscripts } from "@/components/transcript-runner";
import { SectionBoundary } from "@/components/section-boundary";
import { postJson, deleteJson } from "@/lib/http";
import { istDate } from "@/lib/time";
import { When } from "@/components/ui/live-time";
import { Skeleton } from "@/components/ui/skeleton";
import { fmtDuration, recordingLabel } from "@/lib/recordings";
import { fmtBytes } from "@/lib/format";
import { cn } from "@/lib/cn";
import { IconPlay, IconSend, IconTrash, IconEdit, IconX, IconMic, IconVideo, IconFile, IconRefresh, IconCheck, IconPin } from "@/components/ui/icons";
import type { Recording, RecordingTranscript } from "@/lib/types";
import { timeoutSignal, copyText } from "@/lib/compat";
import { useCanShareMoments } from "@/components/share-moment";
import { RecordingDialog, SheetFailed } from "@/components/recording-dialog";

/** The recordings of one meeting (sidebar card) or of every meeting (the Recordings screen). */
export function RecordingList({ recordings, cacheKey, showMeeting, emptyText }: { recordings: Recording[]; cacheKey: string; showMeeting?: boolean; emptyText?: string }) {
  const { isAdmin } = useSession();
  const [playing, setPlaying] = useState<{ r: Recording; share?: boolean } | null>(null);
  const [transcript, setTranscript] = useState<Recording | null>(null);
  const [gone, setGone] = useState<Set<string>>(new Set());
  const shown = recordings.filter((r) => !gone.has(r.id));
  if (!shown.length) return emptyText ? <p className="text-[12px] text-ink-subtle">{emptyText}</p> : null;
  return (
    <>
      <ul className="flex flex-col divide-y divide-line/70">
        {shown.map((r) => (
          <RecordingRow key={r.id} r={r} cacheKey={cacheKey} showMeeting={showMeeting} canManage={isAdmin} onPlay={() => setPlaying({ r })} onShare={() => setPlaying({ r, share: true })} onTranscript={() => setTranscript(r)} onGone={(back) => setGone((prev) => { const n = new Set(prev); if (back) n.delete(r.id); else n.add(r.id); return n; })} />
        ))}
      </ul>
      {playing && <RecordingDialog r={playing.r} share={playing.share ? "whole" : undefined} onClose={() => setPlaying(null)} />}
      {transcript && <TranscriptSheet r={transcript} onClose={() => setTranscript(null)} />}
    </>
  );
}

function RecordingRow({ r, cacheKey, showMeeting, canManage, onPlay, onShare, onTranscript, onGone }: { r: Recording; cacheKey: string; showMeeting?: boolean; canManage: boolean; onPlay: () => void; onShare: () => void; onTranscript: () => void; onGone: (back: boolean) => void }) {
  const { toast } = useToast();
  const { confirm, prompt } = useDialog();
  const canShare = useCanShareMoments();
  const [busy, setBusy] = useState(false);
  const ready = r.status === "ready";
  // (065) The storage cleanup removed the video: the recording stays for its action items and topics.
  const gone = ready && !r.drive_file_id;
  const playable = ready && !gone;
  // The cleanup's notice went out: the video goes a week after it (unless kept).
  const goesOn = playable && !r.keep && r.cleanup_warned_at ? istDate(new Date(Date.parse(r.cleanup_warned_at) + 7 * 86_400_000).toISOString()) : null;

  async function setKeep(keep: boolean) {
    setBusy(true);
    const { ok, data } = await postJson(`/api/recordings/${r.id}`, { keep }, "PATCH");
    setBusy(false);
    if (ok) {
      mutate(cacheKey);
      mutatePrefix("/api/recordings");
      toast(keep ? "Kept — the storage cleanup won't remove this video" : "No longer kept");
    } else toast(data?.error || "Couldn't change it", "error");
  }

  async function rename() {
    const base = recordingLabel(r);
    const name = await prompt({ title: "Rename recording", defaultValue: base, confirmLabel: "Rename" });
    if (!name || name.trim() === base) return;
    setBusy(true);
    const { ok, data } = await postJson(`/api/recordings/${r.id}`, { name: name.trim() }, "PATCH");
    setBusy(false);
    if (ok) {
      mutate(cacheKey);
      mutatePrefix("/api/recordings");
      toast("Renamed");
    } else toast(data?.error || "Couldn't rename", "error");
  }
  async function remove() {
    if (!(await confirm({ title: "Delete this recording?", message: "It is deleted permanently — it can't be recovered — and people it was shared with lose access.", confirmLabel: "Delete", tone: "danger" }))) return;
    // The row goes at once; the file is deleted for good in the background and the row only returns if that fails.
    onGone(false);
    toast("Recording deleted");
    const { ok, data } = await deleteJson(`/api/recordings/${r.id}`);
    if (ok) {
      mutate(cacheKey);
      mutatePrefix("/api/recordings");
    } else {
      onGone(true);
      toast(data?.error || "Couldn't delete the recording", "error");
    }
  }

  return (
    <li className="group flex items-start gap-3 py-2.5">
      <button type="button" onClick={onPlay} disabled={!playable} className={cn("mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg", playable ? "bg-ink text-on-ink hover:bg-ink-hover" : "bg-canvas text-ink-subtle")} aria-label={playable ? "Play" : gone ? "Video removed" : r.status === "uploading" ? "Still being recorded" : "Upload failed"} title={playable ? "Play" : gone ? "The video was removed to save space — action items and topics are kept" : r.status === "uploading" ? "Still being recorded — it can be played once it is saved" : "Upload failed"}>
        {playable ? <IconPlay size={15} /> : gone ? <IconVideo size={15} /> : r.status === "uploading" ? <Spinner className="h-4 w-4" /> : <IconX size={15} />}
      </button>
      <div className="min-w-0 flex-1">
        <button type="button" onClick={onPlay} disabled={!playable} className="flex max-w-full items-start gap-1.5 text-left text-[13.5px] font-medium leading-snug text-ink hover:text-brand-700 disabled:text-ink-muted" title={recordingLabel(r)}>
          {isAudioRecording(r) ? <IconMic size={13} className="mt-[3px] shrink-0 text-ink-subtle" /> : <IconVideo size={13} className="mt-[3px] shrink-0 text-ink-subtle" />}
          <span className="line-clamp-2 min-w-0 break-words">{recordingLabel(r)}</span>
        </button>
        {showMeeting && r.meeting && (
          <Link href={`/meetings/${r.meeting.id}`} className="line-clamp-2 break-words text-[12px] text-ink-muted hover:text-ink" title={r.meeting.title}>
            {r.meeting.title}
          </Link>
        )}
        <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px] text-ink-subtle">
          <span className="tabular-nums">{fmtDuration(r.duration_sec)}</span>
          <span>·</span>
          <span className="tabular-nums">{fmtBytes(r.size_bytes)}</span>
          {r.status !== "ready" && (
            <>
              <span>·</span>
              <span className={r.status === "failed" ? "font-semibold text-red-600" : "font-semibold text-amber-700"}>{r.status === "failed" ? "Upload failed" : "Recording…"}</span>
            </>
          )}
          {gone && (
            <>
              <span>·</span>
              <span className="font-medium text-ink-muted" title="Removed by the storage cleanup to save space. Action items, decisions and topics are kept.">Video removed{r.video_removed_at ? ` ${istDate(r.video_removed_at)}` : ""}</span>
            </>
          )}
          {goesOn && (
            <>
              <span>·</span>
              <span className="font-semibold text-amber-700" title="The storage cleanup removes old videos to save space. Download it, or an admin can keep it.">Video removed on {goesOn}</span>
            </>
          )}
          {playable && r.keep && (
            <>
              <span>·</span>
              <span className="inline-flex items-center gap-0.5 font-medium text-brand-700" title="Kept: the storage cleanup never removes this video"><IconPin size={11} /> Kept</span>
            </>
          )}
          <span>·</span>
          <When iso={r.created_at} />
          {r.recorder && (
            <>
              <span>·</span>
              <span className="inline-flex min-w-0 max-w-full items-center gap-1" title={r.recorder.name}>
                <Avatar user={r.recorder} size="xs" className="shrink-0" /> <span className="min-w-0 truncate">{r.recorder.name}</span>
              </span>
            </>
          )}
        </div>
        {ready && (canManage || r.transcript_status === "done" || (playable && canShare)) && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {/* Members see Action items only once they exist; making them (the free AI allowance) is the admins'. */}
            {(canManage || r.transcript_status === "done") && (
            <Button
              variant={r.transcript_status === "done" ? "success" : r.transcript_status === "running" ? "warning" : r.transcript_status === "failed" ? "failed" : "secondary"}
              size="sm"
              onClick={onTranscript}
              className="h-7 px-2 text-[12px]"
              title={r.transcript_status === "done" ? "Action items are ready — open them" : r.transcript_status === "running" ? "Action items are being made in the background" : r.transcript_status === "failed" ? "Making the action items stopped — open to try again" : "What was decided and what has to be done — short English points"}
            >
              {r.transcript_status === "done" ? <IconCheck size={13} /> : r.transcript_status === "running" ? <Spinner className="h-3 w-3" /> : <IconFile size={13} />}
              {r.transcript_status === "running" ? "Finding action items…" : "Action items"}
            </Button>
            )}
            {canManage && playable && <DownloadButton url={`/api/recordings/${r.id}/stream`} name={recordingFileName(r)} size={r.size_bytes} className="h-7 px-2 text-[12px] [&_span]:inline" />}
            {playable && canShare && (
              <Button variant="secondary" size="sm" onClick={onShare} className="h-7 px-2 text-[12px]">
                <IconSend size={13} /> Share
              </Button>
            )}
            {canManage && (
              <>
                {playable && (r.keep !== undefined) && (
                  <button type="button" onClick={() => setKeep(!r.keep)} disabled={busy} className={cn("tap rounded-md p-1 [--tap:28px]", r.keep ? "text-brand-700 hover:bg-brand-50" : "text-ink-subtle hover:bg-canvas hover:text-ink")} aria-label={r.keep ? "Stop keeping" : "Keep"} aria-pressed={!!r.keep} title={r.keep ? "Kept: the storage cleanup never removes this video — click to stop keeping it" : "Keep: the storage cleanup never removes this video"}>
                    <IconPin size={14} />
                  </button>
                )}
                <button type="button" onClick={rename} disabled={busy} className="tap rounded-md p-1 text-ink-subtle [--tap:28px] hover:bg-canvas hover:text-ink" aria-label="Rename" title="Rename">
                  <IconEdit size={14} />
                </button>
                <button type="button" onClick={remove} disabled={busy} className="tap rounded-md p-1 text-ink-subtle [--tap:28px] hover:bg-red-50 hover:text-red-600" aria-label="Delete" title="Delete">
                  <IconTrash size={14} />
                </button>
              </>
            )}
          </div>
        )}
        {!ready && canManage && (
          <div className="mt-1.5">
            <button type="button" onClick={remove} disabled={busy} className="text-[12px] font-medium text-ink-subtle hover:text-red-600">
              Remove
            </button>
          </div>
        )}
      </div>
    </li>
  );
}

export const isAudioRecording = (r: Pick<Recording, "mime">) => r.mime.startsWith("audio/");

/** The file name a download gets: the recording's name with its type's extension. */
export function recordingFileName(r: Pick<Recording, "name" | "mime">): string {
  const ext = r.mime.includes("mp4") ? "mp4" : r.mime.includes("ogg") ? "ogg" : "webm";
  return /\.[a-z0-9]{2,4}$/i.test(r.name) ? r.name : `${r.name}.${ext}`;
}

/**
 * Make a recording seekable for good (its seek index, built once — see
 * /api/recordings/[id]/index). Resolves true when it was built just now, so a
 * player that is already open reloads the video to use it.
 */
export async function prepareRecording(id: string): Promise<boolean> {
  try {
    const r = await fetch(`/api/recordings/${id}/index`, { method: "POST", credentials: "same-origin", keepalive: false, signal: timeoutSignal(75_000) });
    const j = (await r.json().catch(() => null)) as { built?: boolean } | null;
    return !!j?.built;
  } catch {
    return false;
  }
}

/** Sidebar card on the meeting page: this meeting's recordings. */
export function MeetingRecordingsCard({ meetingId }: { meetingId: string }) {
  const key = `/api/meetings/${meetingId}/recordings`;
  const { data } = useCachedFetch<{ recordings: Recording[]; enabled: boolean }>(key);
  const list = data?.recordings ?? [];
  return (
    <section id="recordings" className="rounded-xl border border-line bg-surface p-4 scroll-mt-20">
      <h2 className="mb-2 flex items-center gap-2 text-[13px] font-semibold text-ink">
        Recordings
        {list.length > 0 && <span className="rounded-full bg-canvas px-1.5 text-[11px] font-medium tabular-nums text-ink-muted">{list.length}</span>}
        <Link href="/recordings" className="ml-auto text-[11.5px] font-medium text-ink-subtle hover:text-ink">All recordings</Link>
      </h2>
      {data ? (
        <RecordingList recordings={list} cacheKey={key} emptyText={!data.enabled ? "Recording isn't set up on this server yet." : "None yet. Use Record meeting above, or the record button while presenting."} />
      ) : (
        // Loading: a row the size of a recording, so the boxes below don't jump when it arrives.
        <div className="flex items-start gap-3 py-2.5" aria-hidden>
          <Skeleton className="h-9 w-9 shrink-0 rounded-lg" />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Skeleton className="h-3.5 w-1/2" />
            <Skeleton className="h-3 w-3/4" />
            <Skeleton className="mt-1 h-7 w-40 rounded-md" />
          </div>
        </div>
      )}
    </section>
  );
}

/* ---------------- action items ---------------- */

type TranscriptResponse = { transcript: RecordingTranscript | null; enabled: boolean };
type Point = RecordingTranscript["action_items"][number];

const pointLine = (a: Point) => `${a.app ? `[${a.app}] ` : ""}${a.text}${a.owner ? ` — ${a.owner}` : ""}${a.due ? ` (by ${a.due})` : ""}`;

/**
 * The meeting's action items and decisions, heard in the recording by the free AI — short English
 * points, whatever language was spoken. Started here, then it runs in the background (any open
 * panel tab moves it on, the server's cron when none is): close this, come back, see the progress.
 */
export function TranscriptSheet({ r, onClose }: { r: Recording; onClose: () => void }) {
  return (
    <SectionBoundary name="recording-action-items" fallback={<SheetFailed text="Couldn't show the action items" onClose={onClose} />}>
      <TranscriptSheetView r={r} onClose={onClose} />
    </SectionBoundary>
  );
}

function TranscriptSheetView({ r, onClose }: { r: Recording; onClose: () => void }) {
  const { isAdmin } = useSession();
  const { toast } = useToast();
  const { confirm } = useDialog();
  const key = `/api/recordings/${r.id}/transcript`;
  const { data, error: loadError, refresh } = useCachedFetch<TranscriptResponse>(key);
  const [busy, setBusy] = useState(false);
  const t = data?.transcript ?? null;
  const running = t?.status === "running";

  // While it runs, this sheet only WATCHES (the runner does the work): a light re-read every few seconds.
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, 6000);
    return () => window.clearInterval(id);
  }, [running, refresh]);

  async function cancel() {
    if (!(await confirm({ title: "Cancel finding action items?", message: "It stops now and what was found so far is removed. You can start again any time.", confirmLabel: "Cancel it", tone: "danger" }))) return;
    setBusy(true);
    const res = await postJson<{ error?: string }>(key, { action: "cancel" });
    setBusy(false);
    if (!res.ok) return toast(res.data?.error || "Couldn't cancel", "error");
    mutate(key, { transcript: null, enabled: true });
    mutatePrefix("/api/recordings");
    mutate(`/api/meetings/${r.meeting_id}/recordings`);
    toast("Cancelled");
  }

  async function start(action: "start" | "restart") {
    if (action === "restart" && !(await confirm({ title: "Find the action items again?", message: "The current list is replaced by a new one from the recording.", confirmLabel: "Find again" }))) return;
    setBusy(true);
    const res = await postJson<{ transcript?: RecordingTranscript; error?: string }>(key, { action });
    setBusy(false);
    if (!res.ok || !res.data?.transcript) return toast(res.data?.error || "Couldn't start", "error");
    mutate(key, { transcript: res.data.transcript, enabled: true });
    // The recording's button turns "being made" everywhere it shows.
    mutatePrefix("/api/recordings");
    mutate(`/api/meetings/${r.meeting_id}/recordings`);
    kickTranscripts();
    toast("Started — it keeps going in the background, you can close this");
  }

  const tasks = (t?.action_items ?? []).filter((a) => a.kind !== "decision");
  const decisions = (t?.action_items ?? []).filter((a) => a.kind === "decision");
  const allText = [tasks.length ? ["Action items:", ...tasks.map((a) => `• ${pointLine(a)}`)].join("\n") : "", decisions.length ? ["Decisions:", ...decisions.map((a) => `• ${pointLine(a)}`)].join("\n") : ""].filter(Boolean).join("\n\n");
  const copy = async (text: string, what: string) => ((await copyText(text)) ? toast(`${what} copied`) : toast("Couldn't copy", "error"));
  const pct = t && t.total ? Math.round((t.done / t.total) * 100) : 0;
  const lastPiece = t ? t.done >= t.total - (t.total > 1 ? 1 : 0) : false;

  return (
    <Sheet
      title="Action items"
      description={recordingLabel(r)}
      onClose={onClose}
      footer={
        t && t.status === "done" ? (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {isAdmin && (
              <Button variant="secondary" size="sm" onClick={() => start("restart")} disabled={busy} className="mr-auto">
                <IconRefresh size={13} /> Find again
              </Button>
            )}
            <Button size="sm" onClick={() => copy(allText, "Action items")} disabled={!allText}>
              Copy all
            </Button>
          </div>
        ) : undefined
      }
    >
      {!data && !loadError ? (
        <div className="flex items-center gap-2 py-6 text-[13px] text-ink-muted">
          <Spinner /> Loading…
        </div>
      ) : data && !data.enabled ? (
        <p className="text-[13px] text-ink-muted">This isn&apos;t set up on this server yet — an admin needs to add the free Gemini API key.</p>
      ) : !t ? (
        <div className="flex flex-col items-start gap-3">
          <p className="text-[13px] leading-relaxed text-ink-muted">
            The AI listens to the recording and lists only <b className="text-ink">what has to be done</b> — instructions, &ldquo;this will be done&rdquo;, new tasks — and the <b className="text-ink">decisions</b>, as short English points, whether the meeting was in English, Hindi or Gujarati.
          </p>
          <p className="text-[12px] text-ink-subtle">It runs in the background: close this and carry on; open it again any time to see how far it is. Usually a few minutes; longer when the free AI service is busy.</p>
          {isAdmin ? (
            <Button onClick={() => start("start")} disabled={busy}>
              {busy ? <Spinner /> : <IconCheck size={14} />} Find action items
            </Button>
          ) : (
            <p className="text-[12px] text-ink-subtle">An admin makes these; they show here once ready.</p>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {running && (
            <div className="rounded-lg border border-line bg-canvas/60 p-3">
              <div className="flex flex-wrap items-center gap-2 text-[13px] text-ink">
                <Spinner />
                <span className="min-w-0 flex-1 basis-[11rem] font-medium">{lastPiece && t.total > 1 ? "Putting the list together…" : t.total > 1 ? `Listening to the recording — ${t.done} of ${t.total - 1} parts done…` : "Listening to the recording…"}</span>
                <span className="text-[12px] tabular-nums text-ink-subtle">{pct}%</span>
                {isAdmin && (
                  <Button variant="secondary" size="sm" onClick={cancel} disabled={busy} className="h-7 px-2.5 text-[12px]">
                    Cancel
                  </Button>
                )}
              </div>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-line/70">
                <div className="h-full rounded-full bg-emerald-500 transition-[width] duration-500" style={{ width: `${Math.max(4, pct)}%` }} />
              </div>
              {t.note && <p className="mt-2 rounded-md bg-amber-50 px-2 py-1 text-[11.5px] text-amber-800">{t.note}</p>}
              <p className="mt-2 text-[11.5px] text-ink-subtle">
                Keeps going in the background — you can close this. Last progress <When iso={t.updated_at} />.
              </p>
            </div>
          )}
          {t.status === "failed" && (
            <div className="flex flex-col items-start gap-2 rounded-lg bg-red-50 p-3 text-[12.5px] text-red-800">
              <span className="break-words">{t.error || "It stopped with a problem."}</span>
              {isAdmin ? (
                <Button size="sm" variant="secondary" onClick={() => start("restart")} disabled={busy}>
                  <IconRefresh size={13} /> Try again
                </Button>
              ) : (
                <span className="text-[12px] text-red-700/80">An admin can try again from here.</span>
              )}
            </div>
          )}

          {(tasks.length > 0 || decisions.length > 0) && (
            <>
              {running && <p className="-mb-2 text-[12px] font-medium text-ink-muted">Found so far</p>}
              <PointList title="Action items" items={tasks} onCopy={(a) => copy(pointLine(a), "Point")} />
              <PointList title="Decisions" items={decisions} onCopy={(a) => copy(pointLine(a), "Point")} />
            </>
          )}
          {t.status === "done" && !tasks.length && !decisions.length && <p className="text-[13px] text-ink-muted">No tasks or decisions were heard in this recording.</p>}
        </div>
      )}
    </Sheet>
  );
}

function PointList({ title, items, onCopy }: { title: string; items: Point[]; onCopy: (a: Point) => void }) {
  if (!items.length) return null;
  return (
    <section>
      <h3 className="mb-1.5 text-[12px] font-medium text-ink-muted">
        {title} <span className="tabular-nums text-ink-muted">· {items.length}</span>
      </h3>
      <ol className="flex flex-col divide-y divide-line/60 rounded-lg border border-line/70">
        {items.map((a, i) => (
          <li key={i} className="group flex items-start gap-2 px-2.5 py-2 text-[13px] sm:gap-2.5 sm:px-3">
            <span className="mt-px w-5 shrink-0 text-right tabular-nums text-ink-subtle">{i + 1}.</span>
            <span className="min-w-0 flex-1 break-words">
              <span className="text-ink">{a.text}</span>
              {(a.app || a.owner || a.due) && (
                <span className="mt-0.5 flex flex-wrap gap-1.5">
                  {a.app && <span className="rounded bg-sky-50 px-1.5 py-px text-[11px] font-medium text-sky-800">{a.app}</span>}
                  {a.owner && <span className="rounded bg-canvas px-1.5 py-px text-[11px] text-ink-muted">{a.owner}</span>}
                  {a.due && <span className="rounded bg-amber-50 px-1.5 py-px text-[11px] text-amber-800">by {a.due}</span>}
                </span>
              )}
            </span>
            <button type="button" onClick={() => onCopy(a)} className="shrink-0 rounded px-1.5 py-1 text-[11.5px] text-ink-subtle opacity-80 sm:py-0.5 sm:opacity-60 hover:bg-canvas hover:text-ink hover:opacity-100 group-hover:opacity-100" title="Copy this point">
              Copy
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}
