"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { DownloadButton } from "@/components/ui/download-button";
import { Input, Textarea } from "@/components/ui/field";
import { Sheet } from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/misc";
import { Avatar } from "@/components/ui/avatar";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { useSession } from "@/components/providers/session-provider";
import { useCachedFetch, mutate, mutatePrefix, reportAuthFailure } from "@/lib/client-cache";
import { postJson, deleteJson } from "@/lib/http";
import { istTime, istDate } from "@/lib/time";
import { When } from "@/components/ui/live-time";
import { fmtDuration, recordingLabel } from "@/lib/recordings";
import { fmtBytes } from "@/lib/format";
import { cn } from "@/lib/cn";
import { IconPlay, IconSend, IconTrash, IconEdit, IconX, IconMic, IconVideo, IconFile, IconSearch, IconDownload, IconRefresh, IconCheck } from "@/components/ui/icons";
import type { Recording, RecordingShare, RecordingTranscript } from "@/lib/types";
import { timeoutSignal, copyText } from "@/lib/compat";

/** The recordings of one meeting (sidebar card) or of every meeting (the Recordings screen). */
export function RecordingList({ recordings, cacheKey, showMeeting, emptyText }: { recordings: Recording[]; cacheKey: string; showMeeting?: boolean; emptyText?: string }) {
  const { isAdmin } = useSession();
  const [playing, setPlaying] = useState<Recording | null>(null);
  const [sharing, setSharing] = useState<Recording | null>(null);
  const [transcript, setTranscript] = useState<Recording | null>(null);
  const [gone, setGone] = useState<Set<string>>(new Set());
  const shown = recordings.filter((r) => !gone.has(r.id));
  if (!shown.length) return emptyText ? <p className="text-[12px] text-ink-subtle">{emptyText}</p> : null;
  return (
    <>
      <ul className="flex flex-col divide-y divide-line/70">
        {shown.map((r) => (
          <RecordingRow key={r.id} r={r} cacheKey={cacheKey} showMeeting={showMeeting} canManage={isAdmin} onPlay={() => setPlaying(r)} onShare={() => setSharing(r)} onTranscript={() => setTranscript(r)} onGone={(back) => setGone((prev) => { const n = new Set(prev); if (back) n.delete(r.id); else n.add(r.id); return n; })} />
        ))}
      </ul>
      {playing && <PlayerSheet r={playing} onClose={() => setPlaying(null)} />}
      {sharing && <ShareSheet r={sharing} cacheKey={cacheKey} onClose={() => setSharing(null)} />}
      {transcript && <TranscriptSheet r={transcript} onClose={() => setTranscript(null)} />}
    </>
  );
}

function RecordingRow({ r, cacheKey, showMeeting, canManage, onPlay, onShare, onTranscript, onGone }: { r: Recording; cacheKey: string; showMeeting?: boolean; canManage: boolean; onPlay: () => void; onShare: () => void; onTranscript: () => void; onGone: (back: boolean) => void }) {
  const { toast } = useToast();
  const { confirm, prompt } = useDialog();
  const [busy, setBusy] = useState(false);
  const ready = r.status === "ready";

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
      <button type="button" onClick={onPlay} disabled={!ready} className={cn("mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg", ready ? "bg-ink text-on-ink hover:bg-ink-hover" : "bg-canvas text-ink-subtle")} aria-label={ready ? "Play" : r.status === "uploading" ? "Still being recorded" : "Upload failed"} title={ready ? "Play" : r.status === "uploading" ? "Still being recorded — it can be played once it is saved" : "Upload failed"}>
        {ready ? <IconPlay size={15} /> : r.status === "uploading" ? <Spinner className="h-4 w-4" /> : <IconX size={15} />}
      </button>
      <div className="min-w-0 flex-1">
        <button type="button" onClick={onPlay} disabled={!ready} className="flex max-w-full items-center gap-1.5 truncate text-left text-[13.5px] font-medium text-ink hover:text-brand-700 disabled:text-ink-muted">
          {isAudioRecording(r) ? <IconMic size={13} className="shrink-0 text-ink-subtle" /> : <IconVideo size={13} className="shrink-0 text-ink-subtle" />}
          <span className="truncate">{recordingLabel(r)}</span>
        </button>
        {showMeeting && r.meeting && (
          <Link href={`/meetings/${r.meeting.id}`} className="block truncate text-[12px] text-ink-muted hover:text-ink">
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
          <span>·</span>
          <When iso={r.created_at} />
          {r.recorder && (
            <>
              <span>·</span>
              <span className="inline-flex items-center gap-1">
                <Avatar user={r.recorder} size="xs" /> {r.recorder.name}
              </span>
            </>
          )}
        </div>
        {ready && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <Button variant="secondary" size="sm" onClick={onTranscript} className="h-7 px-2 text-[12px]" title="Transcript, summary and action items">
              <IconFile size={13} /> Transcript
            </Button>
            {canManage && <DownloadButton url={`/api/recordings/${r.id}/stream`} name={recordingFileName(r)} size={r.size_bytes} className="h-7 px-2 text-[12px] [&_span]:inline" />}
            {canManage && (
              <>
                <Button variant="secondary" size="sm" onClick={onShare} className="h-7 px-2 text-[12px]">
                  <IconSend size={13} /> Share
                </Button>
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

/**
 * Inline player — the file streams through the panel, no Google sign-in. A
 * recording opened for the first time ever is made seekable in the
 * background while it plays; then the player switches over to that version
 * without losing the place (or the play / pause state).
 */
function MediaPlayer({ r }: { r: Recording }) {
  const ref = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const [rev, setRev] = useState(0);
  const [preparing, setPreparing] = useState(false);
  const resume = useRef<{ t: number; playing: boolean } | null>(null);
  useEffect(() => {
    let alive = true;
    const slow = window.setTimeout(() => alive && setPreparing(true), 600);
    void prepareRecording(r.id).then((built) => {
      window.clearTimeout(slow);
      if (!alive) return;
      setPreparing(false);
      if (!built) return;
      const el = ref.current;
      resume.current = el ? { t: el.currentTime, playing: !el.paused } : null;
      setRev((x) => x + 1);
    });
    return () => {
      alive = false;
      window.clearTimeout(slow);
    };
  }, [r.id]);
  const src = `/api/recordings/${r.id}/stream${rev ? `?v=${rev}` : ""}`;
  const onLoaded = () => {
    const el = ref.current;
    const back = resume.current;
    resume.current = null;
    if (!el || !back) return;
    el.currentTime = back.t;
    if (back.playing) void el.play().catch(() => undefined);
  };
  return (
    <div className="flex flex-col gap-2">
      {isAudioRecording(r) ? (
        <div className="flex flex-col items-center gap-4 rounded-lg bg-canvas px-4 py-8">
          <span className="flex h-14 w-14 items-center justify-center rounded-full bg-ink text-on-ink">
            <IconMic size={24} />
          </span>
          <audio ref={ref} key={src} src={src} controls autoPlay={!rev} preload="metadata" onLoadedMetadata={onLoaded} className="w-full" />
        </div>
      ) : (
        <video ref={ref} key={src} src={src} controls autoPlay={!rev} playsInline preload="metadata" onLoadedMetadata={onLoaded} className="aspect-video w-full rounded-lg bg-black" />
      )}
      {preparing && (
        <p className="flex items-center gap-2 text-[12px] text-ink-subtle" role="status">
          <Spinner className="h-3.5 w-3.5" /> Preparing quick jumping for this recording (first time only)…
        </p>
      )}
    </div>
  );
}

export function PlayerSheet({ r, onClose }: { r: Recording; onClose: () => void }) {
  const { isAdmin } = useSession();
  return (
    <Sheet title={r.meeting ? r.meeting.title : recordingLabel(r)} description={`${recordingLabel(r)} · ${fmtDuration(r.duration_sec)} · ${fmtBytes(r.size_bytes)}`} onClose={onClose} wide
      footer={
        <div className="flex items-center justify-end gap-2">
          {isAdmin && <DownloadButton url={`/api/recordings/${r.id}/stream`} name={recordingFileName(r)} size={r.size_bytes} />}
          <Button size="sm" onClick={onClose}>Close</Button>
        </div>
      }
    >
      <MediaPlayer r={r} />
    </Sheet>
  );
}

/** Share with e-mail addresses: Google sends each one an invitation to the Drive file. */
function ShareSheet({ r, cacheKey, onClose }: { r: Recording; cacheKey: string; onClose: () => void }) {
  const { toast } = useToast();
  const key = `/api/recordings/${r.id}`;
  const { data, refresh } = useCachedFetch<{ recording: Recording & { shares: RecordingShare[] } }>(key);
  const shares = data?.recording.shares ?? [];
  const [removing, setRemoving] = useState<Set<string>>(new Set());
  const [emails, setEmails] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function send() {
    if (!emails.trim() || busy) return;
    setBusy(true);
    const { ok, data: d } = await postJson<{ added?: string[]; failed?: { email: string; error: string }[]; error?: string }>(`/api/recordings/${r.id}/shares`, { emails, message: message.trim() || null });
    setBusy(false);
    if (!ok) return toast(d?.error || "Couldn't share", "error");
    refresh();
    mutate(cacheKey);
    setEmails("");
    if (d?.failed?.length) toast(`Shared with ${d.added?.length ?? 0}; failed: ${d.failed.map((f) => f.email).join(", ")}`, "error");
    else toast(d?.added?.length ? `Shared with ${d.added.join(", ")}` : "Already shared with everyone listed");
  }
  async function revoke(s: RecordingShare) {
    // The row goes at once; the access is removed in the background and the row only comes back if that fails.
    setRemoving((prev) => new Set(prev).add(s.id));
    if (data) mutate(key, { recording: { ...data.recording, shares: data.recording.shares.filter((x) => x.id !== s.id) } });
    toast(`Access removed for ${s.email}`);
    const { ok, data: d } = await deleteJson(`/api/recordings/${r.id}/shares?share=${s.id}`);
    setRemoving((prev) => {
      const n = new Set(prev);
      n.delete(s.id);
      return n;
    });
    if (!ok) {
      refresh();
      toast(d?.error || `Couldn't remove access for ${s.email}`, "error");
    }
  }

  return (
    <Sheet title="Share recording" description={`${r.meeting ? `${r.meeting.title} · ` : ""}${recordingLabel(r)} — each address gets an e-mail with a link to watch it.`} onClose={onClose}
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={onClose}>Close</Button>
          <Button size="sm" onClick={send} disabled={busy || !emails.trim()}>
            {busy ? <Spinner /> : <IconSend size={14} />} Share
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-1 text-[12.5px] font-medium text-ink">
          E-mail addresses
          <Input value={emails} onChange={(e) => setEmails(e.target.value)} placeholder="name@company.com, another@company.com" inputMode="email" autoFocus className="h-9 text-[13px]" />
          <span className="text-[11.5px] font-normal text-ink-subtle">Up to 10 at a time, separated by commas.</span>
        </label>
        <label className="flex flex-col gap-1 text-[12.5px] font-medium text-ink">
          Message <span className="font-normal text-ink-subtle">(optional, goes in the e-mail)</span>
          <Textarea value={message} onChange={(e) => setMessage(e.target.value)} rows={2} maxLength={1000} placeholder="Recording of this week's mobile apps meeting." className="text-[13px]" />
        </label>
        <div>
          <p className="mb-1 text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-subtle">Has access</p>
          {shares.length ? (
            <ul className="divide-y divide-line/70 rounded-lg border border-line">
              {shares.filter((s) => !removing.has(s.id)).map((s) => (
                <li key={s.id} className="flex items-center gap-2 px-3 py-2 text-[13px]">
                  <span className="min-w-0 flex-1 truncate">{s.email}</span>
                  <span className="text-[11.5px] text-ink-subtle" title={istTime(s.created_at)}>
                    {istDate(s.created_at)}
                  </span>
                  <button type="button" onClick={() => revoke(s)} className="tap rounded-md p-1 text-ink-subtle hover:bg-red-50 hover:text-red-600" aria-label={`Remove access for ${s.email}`} title="Remove access">
                    <IconX size={14} />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[12.5px] text-ink-subtle">Nobody outside the panel yet. Team members watch it here without any sharing.</p>
          )}
        </div>
      </div>
    </Sheet>
  );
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
      <RecordingList recordings={list} cacheKey={key} emptyText={data && !data.enabled ? "Recording isn't set up on this server yet." : "None yet. Use Record meeting above, or the record button while presenting."} />
    </section>
  );
}

/* ---------------- transcript ---------------- */

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = window.setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        window.clearTimeout(t);
        reject(new DOMException("aborted", "AbortError"));
      },
      { once: true }
    );
  });

type TranscriptResponse = { transcript: RecordingTranscript | null; enabled: boolean };

/**
 * Transcript, summary and action items of a recording (free AI). The browser drives it one piece
 * at a time — each request transcribes about 20 minutes — so closing the sheet only pauses it and
 * "Continue" picks up where it stopped. Free-tier pauses are waited out with a countdown.
 */
function TranscriptSheet({ r, onClose }: { r: Recording; onClose: () => void }) {
  const { isAdmin } = useSession();
  const { toast } = useToast();
  const { confirm } = useDialog();
  const key = `/api/recordings/${r.id}/transcript`;
  const { data, error: loadError } = useCachedFetch<TranscriptResponse>(key);
  const [live, setLive] = useState<RecordingTranscript | null | undefined>(undefined);
  const t = live !== undefined ? live : data?.transcript;
  const [running, setRunning] = useState(false);
  const [wait, setWait] = useState<{ until: number; message: string } | null>(null);
  const [daily, setDaily] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [query, setQuery] = useState("");
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    if (!wait) return;
    const i = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(i);
  }, [wait]);

  async function run(first: "start" | "next" | "restart") {
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setRunning(true);
    setWait(null);
    setDaily(null);
    let action = first;
    try {
      // Bounded: pieces + summary + a few free-tier pauses (a 4-hour meeting is ~13 units).
      for (let n = 0; n < 80 && !ac.signal.aborted; n++) {
        const res = await fetch(key, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }), signal: ac.signal });
        const j = (await res.json().catch(() => ({}))) as { transcript?: RecordingTranscript; busy?: boolean; error?: string; retry_after_sec?: number; daily?: boolean };
        if (res.status === 401) {
          reportAuthFailure({ status: 401 });
          return;
        }
        action = "next";
        if (res.ok && j.transcript) {
          setLive(j.transcript);
          mutate(key, { transcript: j.transcript, enabled: true });
          if (j.transcript.status !== "running") {
            if (j.transcript.status === "done") toast("Transcript ready");
            return;
          }
          if (j.busy) await sleep(5000, ac.signal);
          continue;
        }
        if (res.status === 429 && j.daily) {
          setDaily(j.error || "Today's free AI allowance is used up");
          return;
        }
        if (res.status === 429 || res.status === 503) {
          const sec = Math.min(300, Math.max(5, j.retry_after_sec ?? 30));
          setNow(Date.now());
          setWait({ until: Date.now() + sec * 1000, message: j.error || "The free AI is busy for a moment" });
          await sleep(sec * 1000, ac.signal);
          setWait(null);
          continue;
        }
        toast(j.error || "Couldn't make the transcript", "error");
        // Show the stored state (e.g. failed, with its reason).
        const g = await fetch(key, { credentials: "same-origin", signal: ac.signal })
          .then((x) => (x.ok ? (x.json() as Promise<TranscriptResponse>) : null))
          .catch(() => null);
        if (g) setLive(g.transcript);
        return;
      }
    } catch (e) {
      if ((e as { name?: string } | null)?.name !== "AbortError") toast("The connection dropped — press Continue to pick up where it stopped", "error");
    } finally {
      if (abort.current === ac) {
        abort.current = null;
        setRunning(false);
        setWait(null);
      }
    }
  }

  async function redo() {
    if (!(await confirm({ title: "Make the transcript again?", message: "The current transcript, summary and action items are replaced. This uses the free AI allowance again.", confirmLabel: "Make again" }))) return;
    void run("restart");
  }

  const enabled = data?.enabled !== false;
  const total = t?.total ?? Math.max(1, Math.ceil((r.duration_sec ?? 0) / 1200));
  const done = t?.done ?? 0;
  const pct = t?.status === "done" ? 100 : Math.round((Math.min(done, total) / (total + 1)) * 100);
  const stage = done < total ? `Transcribing part ${Math.min(done + 1, total)} of ${total}…` : "Writing the summary and action items…";
  const lines = (t?.text ?? "").split("\n").filter(Boolean);
  const q = query.trim().toLowerCase();
  const shownLines = q ? lines.filter((l) => l.toLowerCase().includes(q)) : lines;
  const waitSec = wait ? Math.max(0, Math.ceil((wait.until - now) / 1000)) : 0;
  const fileBase = recordingFileName(r).replace(/\.[a-z0-9]{2,4}$/i, "");
  const itemLine = (a: RecordingTranscript["action_items"][number]) => `${a.text}${a.owner ? ` — ${a.owner}` : ""}${a.due ? ` (${a.due})` : ""}`;

  async function copy(text: string, what: string) {
    if (await copyText(text)) toast(`${what} copied`);
    else toast("Couldn't copy", "error");
  }
  function download() {
    if (!t) return;
    const body = [
      `${r.meeting?.title ?? recordingLabel(r)} — ${recordingLabel(r)}`,
      "",
      t.action_items.length ? `ACTION ITEMS\n${t.action_items.map((a) => `- ${itemLine(a)}`).join("\n")}\n` : "",
      t.summary ? `SUMMARY\n${t.summary}\n` : "",
      "TRANSCRIPT",
      t.text,
    ].join("\n");
    const url = URL.createObjectURL(new Blob([body], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${fileBase} transcript.txt`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  return (
    <Sheet
      title="Transcript"
      description={`${r.meeting ? `${r.meeting.title} · ` : ""}${recordingLabel(r)} · ${fmtDuration(r.duration_sec)}`}
      onClose={onClose}
      wide
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {t?.status === "done" && (
            <>
              <Button variant="secondary" size="sm" onClick={download}>
                <IconDownload size={14} /> Download .txt
              </Button>
              {isAdmin && (
                <Button variant="secondary" size="sm" onClick={redo} disabled={running}>
                  <IconRefresh size={14} /> Make again
                </Button>
              )}
            </>
          )}
          <Button size="sm" onClick={onClose}>Close</Button>
        </div>
      }
    >
      {!data && !loadError ? (
        <div className="flex justify-center py-10">
          <Spinner />
        </div>
      ) : !enabled && !t ? (
        <p className="text-[13px] text-ink-muted">Transcripts aren&apos;t set up on this server yet — an admin needs to add the free Gemini API key.</p>
      ) : !t ? (
        <div className="flex flex-col items-start gap-3">
          <p className="text-[13px] text-ink-muted">
            The AI writes down everything said — Gujarati, Hindi and English as spoken — then a short summary and the <b className="font-semibold text-ink">action items</b>, so no task from the meeting is missed.
          </p>
          <p className="text-[12px] text-ink-subtle">Free AI · about a minute for every 20 minutes of meeting · keep this open while it works (closing only pauses it).</p>
          <Button size="sm" onClick={() => run("start")} disabled={running}>
            {running ? <Spinner /> : <IconFile size={14} />} Make transcript
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {t.status !== "done" && (
            <div className="rounded-lg border border-line bg-canvas p-3" role="status" aria-live="polite">
              {t.status === "failed" ? (
                <div className="flex flex-col items-start gap-2">
                  <p className="text-[13px] font-semibold text-red-600">The transcript stopped</p>
                  {t.error && <p className="text-[12.5px] text-ink-muted">{t.error}</p>}
                  <Button size="sm" onClick={() => run("restart")} disabled={running}>
                    <IconRefresh size={14} /> Try again
                  </Button>
                </div>
              ) : (
                <>
                  <div className="flex items-center gap-2 text-[13px]">
                    {running && !wait && <Spinner className="h-3.5 w-3.5" />}
                    <span className="min-w-0 flex-1 font-medium text-ink">{daily ? "Paused for today" : wait ? `${wait.message} — continuing in ${waitSec}s` : running ? stage : `Paused at ${done} of ${total} parts`}</span>
                    <span className="text-[12px] tabular-nums text-ink-subtle">{pct}%</span>
                  </div>
                  <div className="mt-2 h-1 overflow-hidden rounded-full bg-line/70">
                    <div className="h-full rounded-full bg-emerald-500 transition-[width] duration-500" style={{ width: `${Math.max(3, pct)}%` }} />
                  </div>
                  {daily && <p className="mt-2 text-[12.5px] text-ink-muted">{daily}. Open this again tomorrow and press Continue — the parts already done are kept.</p>}
                  {!running && (
                    <Button size="sm" className="mt-2.5" onClick={() => run("next")}>
                      Continue
                    </Button>
                  )}
                  {running && <p className="mt-2 text-[11.5px] text-ink-subtle">Keep this open — closing it pauses the transcript.</p>}
                </>
              )}
            </div>
          )}

          {t.status === "done" && (
            <section>
              <div className="mb-1.5 flex items-center gap-2">
                <h3 className="text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-subtle">Action items</h3>
                <span className="rounded-full bg-canvas px-1.5 text-[11px] tabular-nums text-ink-muted">{t.action_items.length}</span>
                {t.action_items.length > 0 && (
                  <button type="button" onClick={() => copy(t.action_items.map((a) => `- ${itemLine(a)}`).join("\n"), "Action items")} className="ml-auto text-[12px] font-medium text-ink-subtle hover:text-ink">
                    Copy all
                  </button>
                )}
              </div>
              {t.action_items.length ? (
                <ul className="divide-y divide-line/70 rounded-lg border border-line">
                  {t.action_items.map((a, i) => (
                    <li key={i} className="flex items-start gap-2 px-3 py-2">
                      <IconCheck size={13} className="mt-1 shrink-0 text-ink-subtle" />
                      <div className="min-w-0 flex-1">
                        <p className="break-words text-[13px] text-ink">{a.text}</p>
                        {(a.owner || a.due) && <p className="text-[11.5px] text-ink-subtle">{[a.owner, a.due].filter(Boolean).join(" · ")}</p>}
                      </div>
                      <button type="button" onClick={() => copy(a.text, "Task")} className="shrink-0 rounded-md px-1.5 py-0.5 text-[11.5px] font-medium text-ink-subtle hover:bg-canvas hover:text-ink" title="Copy">
                        Copy
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-[12.5px] text-ink-subtle">No tasks were heard in this recording.</p>
              )}
            </section>
          )}

          {t.status === "done" && t.summary && (
            <section>
              <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-subtle">Summary</h3>
              <div className="whitespace-pre-wrap break-words rounded-lg bg-canvas px-3 py-2 text-[13px] leading-relaxed text-ink">{t.summary}</div>
            </section>
          )}

          {lines.length > 0 && (
            <section>
              <div className="mb-1.5 flex flex-wrap items-center gap-2">
                <h3 className="text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-subtle">Transcript{t.status !== "done" ? " so far" : ""}</h3>
                <button type="button" onClick={() => copy(t.text, "Transcript")} className="ml-auto text-[12px] font-medium text-ink-subtle hover:text-ink">
                  Copy all
                </button>
              </div>
              <label className="relative mb-2 block">
                <IconSearch size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-subtle" />
                <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find in transcript" className="h-8 pl-7 text-[12.5px]" aria-label="Find in transcript" />
              </label>
              <div className="max-h-[50vh] overflow-y-auto rounded-lg border border-line px-3 py-2">
                {shownLines.length ? (
                  shownLines.map((l, i) => {
                    const m = /^\[([\d:]+)\]\s*(.*)$/.exec(l);
                    return (
                      <p key={i} className="flex gap-2 py-0.5 text-[13px] leading-relaxed text-ink">
                        {m && <span className="shrink-0 font-mono text-[11.5px] leading-[1.6rem] tabular-nums text-ink-subtle">{m[1]}</span>}
                        <span className="min-w-0 break-words">{m ? m[2] : l}</span>
                      </p>
                    );
                  })
                ) : (
                  <p className="py-2 text-[12.5px] text-ink-subtle">Nothing matches “{query}”.</p>
                )}
              </div>
            </section>
          )}
        </div>
      )}
    </Sheet>
  );
}
