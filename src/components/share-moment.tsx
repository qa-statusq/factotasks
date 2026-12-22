"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { Sheet } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { Textarea } from "@/components/ui/field";
import { Spinner } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { IconSend } from "@/components/ui/icons";
import { useSession } from "@/components/providers/session-provider";
import { meetingLine, MomentFace } from "@/components/chat/moment-card";
import { sendToTarget, TargetPicker, type Target } from "@/components/chat/share-to-chat";
import { isAudioRecording, prepareRecording } from "@/components/recordings";
import { mutate, useCachedFetch } from "@/lib/client-cache";
import { momentBody } from "@/lib/chat/moment";
import { clockLabel } from "@/lib/ask";
import { CLIP_DAYS, CLIP_MAX_SEC, CLIP_MIN_SEC, CLIP_TITLE_MAX, clipLength } from "@/lib/clip-rules";
import { canCutClips, cutClip } from "@/lib/cut-clip";
import { deleteJson } from "@/lib/http";
import { istDate } from "@/lib/time";
import type { Recording } from "@/lib/types";

export interface Moment {
  recordingId: string;
  title: string;
  /** Seconds from the recording's start. */
  at: number;
}
const EVENT = "ft:share-moment";

/** Open the Share sheet for a moment of a recording, over whatever is on screen. */
export function shareMoment(m: Moment) {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { ...m, at: Math.max(0, Math.floor(m.at)) } }));
}

/** In chat for everyone who has chat; a public link is the admins'. */
export function useCanShareMoments() {
  const { me, isAdmin } = useSession();
  return isAdmin || (!!me && me.chat !== false);
}

export function ShareMomentButton({ m, className }: { m: Moment; className?: string }) {
  if (!useCanShareMoments()) return null;
  return (
    <button type="button" onClick={() => shareMoment(m)} title="Share this moment" className={cn("tap inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 text-[12px] font-medium text-ink-muted hover:border-ink/20 hover:text-ink", className)}>
      <IconSend size={12} /> Share
    </button>
  );
}

/** Mounted once in the app shell. */
export function ShareMomentHost() {
  const [m, setM] = useState<Moment | null>(null);
  const { toast } = useToast();
  useEffect(() => {
    const on = (e: Event) => setM((e as CustomEvent<Moment>).detail);
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, []);
  const { data, error } = useCachedFetch<{ recording: Recording }>(m ? `/api/recordings/${m.recordingId}` : null);
  useEffect(() => {
    if (m && error) toast("That recording isn't available to you", "error");
  }, [m, error, toast]);
  const r = m && !error && data?.recording?.id === m.recordingId ? data.recording : null;
  return m && r ? <ShareSheet key={`${m.recordingId}:${m.at}:${m.title}`} m={m} r={r} onClose={() => setM(null)} /> : null;
}

function ShareSheet({ m, r, onClose }: { m: Moment; r: Recording; onClose: () => void }) {
  const { me, isAdmin } = useSession();
  const inChat = !!me && me.chat !== false;
  const [way, setWay] = useState<"chat" | "public">(inChat ? "chat" : "public");
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  // Leaving in the middle would throw the half-made clip away: only Cancel does that.
  const close = () => (busy ? toast("The clip is still being made", "info", "Press Cancel to stop it.") : onClose());
  const sub = r.meeting ? meetingLine(r.meeting.title, r.meeting.held_at) : istDate(r.created_at);
  const top = inChat && isAdmin && !busy && (
    <div className="flex">
    <Segmented
      value={way}
      onChange={setWay}
      options={[
        { value: "chat", label: "In chat" },
        { value: "public", label: "Public link" },
      ]}
    />
    </div>
  );
  return way === "chat" ? <ChatWay m={m} r={r} sub={sub} top={top} onClose={onClose} /> : <PublicWay m={m} r={r} sub={sub} top={top} busy={busy} setBusy={setBusy} onClose={onClose} onTryClose={close} />;
}

/* ---------------- in chat ---------------- */

function ChatWay({ m, r, sub, top, onClose }: { m: Moment; r: Recording; sub: string; top: React.ReactNode; onClose: () => void }) {
  const { toast } = useToast();
  const end = Math.max(0, Math.floor(r.duration_sec ?? m.at) - 1);
  const [at, setAt] = useState(m.at);
  const [pick, setPick] = useState<Target | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const { data: access, error } = useCachedFetch<{ user_ids: string[] }>(`/api/recordings/${r.id}/viewers`);
  // Groups may hold people who weren't in this meeting: say how many before it is sent.
  const group = pick?.chatId && pick.hint !== "Person" ? pick.chatId : null;
  const { data: missing } = useCachedFetch<{ cant: number }>(group ? `/api/recordings/${r.id}/viewers?chat=${group}` : null);
  const cant = group ? missing?.cant ?? 0 : 0;

  async function send() {
    if (!pick || busy) return;
    setBusy(true);
    const problem = await sendToTarget(pick, momentBody({ note, title: m.title, recordingId: r.id, at }, window.location.origin));
    setBusy(false);
    if (problem) return toast(problem, "error");
    toast(`Shared in ${pick.label}`, "success");
    onClose();
  }

  return (
    <Sheet
      title="Share this moment"
      description={sub}
      onClose={onClose}
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={!pick || busy} onClick={() => void send()}>
            {busy ? <Spinner className="h-3.5 w-3.5" /> : <IconSend size={14} />} Send
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        {top}
        <div className="flex flex-wrap items-center gap-2 rounded-xl bg-canvas px-3 py-2.5 text-[13px] text-ink">
          <span className="mr-auto">
            It will play from <b className="tabular-nums">{clockLabel(at)}</b>
          </span>
          <Button size="sm" variant="secondary" onClick={() => setAt(Math.max(0, at - 5))}>
            5s earlier
          </Button>
          <Button size="sm" variant="secondary" onClick={() => setAt(Math.min(end, at + 5))}>
            5s later
          </Button>
        </div>
        <div>
          <TargetPicker access={access ? { user_ids: access.user_ids, app_ids: null } : null} failed={!!error} pick={pick} onPick={setPick} what="recording" />
          {cant > 0 && (
            <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-[12.5px] leading-snug text-amber-800">
              {cant === 1 ? "1 person" : `${cant} people`} in this group can&apos;t open this recording. They will see the card, but the video will not open for them.
            </p>
          )}
        </div>
        <Textarea rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note (optional)" className="text-[14px]" />
        <div>
          <p className="mb-1.5 text-[12px] font-medium text-ink-muted">What they will see</p>
          <div className="flex items-center gap-3 rounded-xl border border-line bg-surface p-2">
            <MomentFace title={m.title} line={sub} at={at} />
          </div>
        </div>
      </div>
    </Sheet>
  );
}

/* ---------------- public link ---------------- */

type Clip = { id: string; title: string; from_sec: number; to_sec: number; created_at: string; expires_at: string | null; views: number };

function PublicWay({ m, r, sub, top, busy, setBusy, onClose, onTryClose }: { m: Moment; r: Recording; sub: string; top: React.ReactNode; busy: boolean; setBusy: (b: boolean) => void; onClose: () => void; onTryClose: () => void }) {
  const { toast } = useToast();
  const total = Math.floor(r.duration_sec ?? m.at + CLIP_MAX_SEC);
  const first = Math.min(m.at, Math.max(0, total - CLIP_MIN_SEC));
  const [from, setFrom] = useState(first);
  const [to, setTo] = useState(Math.min(total, first + 75));
  const [title, setTitle] = useState(m.title.length > CLIP_TITLE_MAX ? m.title.slice(0, CLIP_TITLE_MAX).replace(/\s+\S*$/, "") : m.title);
  const [days, setDays] = useState("30");
  const [seen, setSeen] = useState(false);
  const [share, setShare] = useState(0);
  const [saving, setSaving] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const stop = useRef<AbortController | null>(null);
  useEffect(() => () => stop.current?.abort(), []);
  const key = `/api/recordings/${r.id}/clips`;
  const { data, error, refresh } = useCachedFetch<{ clips: Clip[] }>(key);
  const lo = Math.max(0, first - 120);
  const hi = Math.min(total, first + 60 + CLIP_MAX_SEC);
  // A different part must be watched again before it goes out.
  const setStart = (v: number) => {
    const a = Math.max(lo, Math.min(v, to - CLIP_MIN_SEC));
    setSeen(false);
    setFrom(a);
    if (to - a > CLIP_MAX_SEC) setTo(a + CLIP_MAX_SEC);
  };
  const setEnd = (v: number) => {
    const b = Math.min(hi, Math.max(v, from + CLIP_MIN_SEC));
    setSeen(false);
    setTo(b);
    if (b - from > CLIP_MAX_SEC) setFrom(b - CLIP_MAX_SEC);
  };
  const audio = isAudioRecording(r);

  async function create() {
    if (busy || !seen || !title.trim()) return;
    const c = new AbortController();
    stop.current = c;
    setBusy(true);
    setShare(0);
    try {
      const blob = await cutClip({ src: `/api/recordings/${r.id}/stream`, audioOnly: audio, from, to, signal: c.signal, onProgress: setShare });
      setSaving(true);
      const res = await fetch(key, { method: "POST", credentials: "same-origin", headers: { "content-type": blob.type, "x-clip": encodeURIComponent(JSON.stringify({ title: title.trim(), from, to, days: Number(days) })) }, body: blob, signal: c.signal });
      const d = (await res.json().catch(() => null)) as { path?: string; error?: string } | null;
      if (!res.ok || !d?.path) throw new Error(d?.error || "Couldn't save the clip — try again");
      setUrl(`${window.location.origin}${d.path}`);
      refresh();
    } catch (e) {
      if ((e as Error).name !== "AbortError") toast((e as Error).message || "The clip couldn't be made — try again", "error");
    } finally {
      stop.current = null;
      setSaving(false);
      setBusy(false);
    }
  }

  async function off(c: Clip) {
    if (data) mutate(key, { clips: data.clips.filter((x) => x.id !== c.id) });
    const res = await deleteJson(`${key}?clip=${c.id}`);
    if (!res.ok) {
      refresh();
      return toast(res.data?.error || "Couldn't turn the link off", "error");
    }
    toast("Link turned off", "success", "Nobody can open it now.");
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(url!);
      toast("Link copied", "success");
    } catch {
      toast("Couldn't copy — select the link and copy it", "error");
    }
  }

  const left = Math.max(0, Math.ceil((to - from) * (1 - share)));
  return (
    <Sheet
      title="Share this moment"
      description={sub}
      onClose={onTryClose}
      footer={
        url ? (
          <div className="flex justify-end">
            <Button size="sm" onClick={onClose}>
              Done
            </Button>
          </div>
        ) : (
          <div className="flex items-center justify-end gap-2">
            <Button variant="secondary" size="sm" onClick={() => (busy ? stop.current?.abort() : onClose())}>
              Cancel
            </Button>
            <Button size="sm" disabled={!seen || !title.trim() || busy || !!error || !canCutClips()} onClick={() => void create()}>
              {busy && <Spinner className="h-3.5 w-3.5" />} {busy ? "Making the clip" : "Create public link"}
            </Button>
          </div>
        )
      }
    >
      <div className="flex flex-col gap-4">
        {top}
        {url ? (
          <>
            <div>
              <p className="text-[16px] font-semibold text-ink">The link is ready</p>
              <p className="mt-0.5 text-[13px] text-ink-muted">
                Anyone with it can {audio ? "listen to" : "watch"} these {clipLength(to - from)}. {days === "0" ? "It works until you turn it off." : `It stops working after ${days} days.`} Copy it now: it is shown only once.
              </p>
            </div>
            <div className="flex flex-col gap-2 rounded-xl border border-line bg-canvas p-3 sm:flex-row sm:items-center">
              <span className="min-w-0 flex-1 select-all break-all text-[13px] font-medium text-ink">{url}</span>
              <Button size="sm" onClick={() => void copy()}>
                Copy link
              </Button>
            </div>
            <a href={url} target="_blank" rel="noopener noreferrer" className="self-start text-[13px] font-semibold text-ink-muted hover:text-ink hover:underline">
              See it as a visitor
            </a>
          </>
        ) : busy ? (
          <div className="flex flex-col gap-3 rounded-xl border border-line p-4">
            <p className="text-[14px] font-semibold text-ink">{saving ? "Saving the clip" : "Making the clip"}</p>
            <div className="h-1.5 overflow-hidden rounded-full bg-canvas">
              <i className="block h-full rounded-full bg-ink transition-[width] duration-300" style={{ width: `${Math.max(3, share * 100)}%` }} />
            </div>
            <p className="text-[13px] leading-snug text-ink-muted">{saving ? "Almost done." : `About ${clipLength(left)} left. It plays the part once, without sound here, so that only this part goes out. Keep this tab open in front.`}</p>
          </div>
        ) : (
          <>
            {error && <p className="rounded-lg bg-amber-50 px-3 py-2 text-[12.5px] leading-snug text-amber-800">{/071/.test(String(error)) ? "Public links aren't ready on this panel yet. The database update 071 is needed first." : "Couldn't load the public links. Close this and try again."}</p>}
            {!canCutClips() && <p className="rounded-lg bg-amber-50 px-3 py-2 text-[12.5px] leading-snug text-amber-800">This browser can&apos;t make clips. Open the panel in Chrome or Edge on a computer.</p>}
            <PartPlayer id={r.id} audio={audio} from={from} to={to} />
            <div>
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-[13px] font-semibold text-ink">Part to share</span>
                <span className="text-[13px] font-medium tabular-nums text-ink-muted">{clipLength(to - from)}</span>
              </div>
              <div className="relative mt-2 h-11 rounded-lg bg-canvas ring-1 ring-inset ring-line">
                <i className="absolute inset-y-0 rounded-md bg-blue-200" style={{ left: `${((from - lo) / (hi - lo)) * 100}%`, right: `${((hi - to) / (hi - lo)) * 100}%` }} />
                <input type="range" className="clip-range" aria-label="Start" min={lo} max={hi} value={from} onChange={(e) => setStart(Number(e.target.value))} />
                <input type="range" className="clip-range" aria-label="End" min={lo} max={hi} value={to} onChange={(e) => setEnd(Number(e.target.value))} />
              </div>
              <div className="mt-3 grid grid-cols-2 gap-3">
                <Nudge label="Starts at" v={from} set={setStart} />
                <Nudge label="Ends at" v={to} set={setEnd} />
              </div>
              <p className="mt-1.5 text-[12px] text-ink-subtle">Up to {CLIP_MAX_SEC / 60} minutes.</p>
            </div>
            <label className="flex flex-col gap-1 text-[13px] font-semibold text-ink">
              Title on the public page
              <Textarea rows={2} value={title} maxLength={CLIP_TITLE_MAX} onChange={(e) => setTitle(e.target.value.replace(/\n/g, " "))} className="font-normal" />
            </label>
            <div className="flex flex-col items-start gap-1.5">
              <span className="text-[13px] font-semibold text-ink">Link works for</span>
              <Segmented size="sm" value={days} onChange={setDays} options={CLIP_DAYS.map((d) => ({ value: String(d), label: d ? `${d} days` : "No end" }))} />
            </div>
            <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-line px-3 py-2.5 text-[13px] leading-snug text-ink">
              <input type="checkbox" checked={seen} onChange={(e) => setSeen(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{audio ? "I listened to this part. Nothing private is said." : "I watched this part. Nothing private is said or shown on the screen."}</span>
            </label>
          </>
        )}
        {!busy && !!data?.clips.length && (
          <div className="mt-2">
            <p className="mb-1.5 text-[13px] font-semibold text-ink">Public links from this recording</p>
            <ul className="divide-y divide-line/70 rounded-xl border border-line">
              {data.clips.map((c) => (
                <li key={c.id} className="flex items-center gap-3 px-3 py-2.5">
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-[13.5px] font-medium text-ink">{c.title}</span>
                    <span className="block text-[12px] text-ink-muted">
                      {clockLabel(c.from_sec)} to {clockLabel(c.to_sec)}, opened {c.views === 1 ? "once" : `${c.views} times`}
                      {c.expires_at ? `, works until ${istDate(c.expires_at)}` : ""}
                    </span>
                  </span>
                  <Button size="sm" variant="secondary" onClick={() => void off(c)}>
                    Turn off
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Sheet>
  );
}

function Nudge({ label, v, set }: { label: string; v: number; set: (n: number) => void }) {
  const b = "h-full px-2.5 text-[13px] font-medium text-ink-muted hover:text-ink";
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[12px] font-medium text-ink-muted">{label}</span>
      <span className="flex h-9 items-center rounded-lg border border-line bg-surface">
        <button type="button" title="5 seconds earlier" onClick={() => set(v - 5)} className={b}>
          −5s
        </button>
        <span className="flex-1 text-center text-[14px] font-semibold tabular-nums text-ink">{clockLabel(v)}</span>
        <button type="button" title="5 seconds later" onClick={() => set(v + 5)} className={b}>
          +5s
        </button>
      </span>
    </div>
  );
}

/** Plays only the chosen part: what the public will get. */
function PartPlayer({ id, audio, from, to }: { id: string; audio: boolean; from: number; to: number }) {
  const ref = useRef<HTMLVideoElement>(null);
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
  // Another start: show its first picture.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.pause();
    if (el.readyState >= 1) el.currentTime = from;
  }, [from, to]);
  const toggle = () => {
    const el = ref.current;
    if (!el) return;
    if (!el.paused) return el.pause();
    if (el.currentTime < from - 0.3 || el.currentTime >= to - 0.2) el.currentTime = from;
    void el.play().catch(() => undefined);
  };
  return (
    <div className="overflow-hidden rounded-xl bg-black">
      <div className="relative">
      {loading && !audio && (
        <span className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-2 text-[13px] font-medium text-white">
          <Spinner className="h-4 w-4" /> Loading this part
        </span>
      )}
      <video
        key={rev}
        ref={ref}
        src={`/api/recordings/${id}/stream${rev ? "?v=1" : ""}`}
        playsInline
        preload="metadata"
        onClick={toggle}
        onLoadedMetadata={(e) => (e.currentTarget.currentTime = from)}
        onSeeking={() => setLoading(true)}
        onWaiting={() => setLoading(true)}
        onSeeked={() => setLoading(false)}
        onPlaying={() => setLoading(false)}
        onPlay={() => setOn(true)}
        onPause={() => setOn(false)}
        onTimeUpdate={(e) => {
          const el = e.currentTarget;
          setT(Math.min(to, Math.max(from, el.currentTime)));
          if (el.currentTime >= to) el.pause();
        }}
        className={cn("w-full cursor-pointer", audio ? "hidden" : "aspect-video")}
      />
      </div>
      <div className="flex items-center gap-3 px-3 py-2 text-[12.5px] font-medium tabular-nums text-white">
        <button type="button" onClick={toggle} className="w-12 shrink-0 text-left font-semibold">
          {on ? "Pause" : "Play"}
        </button>
        <input
          type="range"
          aria-label="Position"
          min={from}
          max={to}
          step={0.1}
          value={Math.min(to, Math.max(from, t))}
          onChange={(e) => {
            const v = Number(e.target.value);
            setT(v);
            if (ref.current) ref.current.currentTime = v;
          }}
          className="h-1 min-w-0 flex-1 accent-white"
        />
        <span className="shrink-0">
          {clockLabel(Math.min(to, Math.max(from, t)) - from)} / {clockLabel(to - from)}
        </span>
      </div>
    </div>
  );
}
