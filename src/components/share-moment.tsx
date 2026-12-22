"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { SheetFoot, SheetFrame, SheetHead } from "@/components/ui/sheet";
import { useModalChrome } from "@/components/ui/use-modal-chrome";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/field";
import { Spinner } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { IconChevronRight, IconSend } from "@/components/ui/icons";
import { useSession } from "@/components/providers/session-provider";
import { meetingLine } from "@/components/chat/moment-card";
import { sendToTarget, TargetPicker, type Target } from "@/components/chat/share-to-chat";
import { PartPlayer } from "@/components/part-player";
import { isAudioRecording } from "@/components/recordings";
import { mutate, useCachedFetch } from "@/lib/client-cache";
import { momentBody } from "@/lib/chat/moment";
import { clockLabel } from "@/lib/ask";
import { CLIP_DAYS, CLIP_MAX_SEC, CLIP_MIN_SEC, CLIP_TITLE_MAX, clipLength, pointEnd } from "@/lib/clip-rules";
import { canCutClips, cutClip } from "@/lib/cut-clip";
import { deleteJson } from "@/lib/http";
import { istDate } from "@/lib/time";
import type { Recording, RecordingTranscript } from "@/lib/types";

export interface Moment {
  recordingId: string;
  title: string;
  /** Seconds from the recording's start. */
  at: number;
}
const EVENT = "ft:share-moment";

/** Share a moment from a page without the player (Decisions, Ask). The player shares inside its own dialog. */
export function shareMoment(m: Moment) {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { ...m, at: Math.max(0, Math.floor(m.at)) } }));
}

/** In chat for everyone who has chat; a public link is the admins'. */
export function useCanShareMoments() {
  const { me, isAdmin } = useSession();
  return isAdmin || (!!me && me.chat !== false);
}

export function ShareMomentButton({ m, className, onShare = shareMoment }: { m: Moment; className?: string; onShare?: (m: Moment) => void }) {
  if (!useCanShareMoments()) return null;
  return (
    <button type="button" onClick={() => onShare(m)} title="Share this moment" className={cn("tap inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 text-[12px] font-medium text-ink-muted hover:border-ink/20 hover:text-ink", className)}>
      <IconSend size={12} /> Share
    </button>
  );
}

/** One size for the player and sharing, so nothing jumps when the content changes. */
export const SHARE_FRAME = "h-[94svh] sm:w-[620px]";

/** Leaving in the middle would throw the half-made clip away: only Cancel does that. */
export function useShareLeave(done: () => void) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  return { busy, setBusy, done, leave: () => (busy ? toast("The clip is still being made", "info", "Press Cancel to stop it.") : done()) };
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
  return m && r ? <AloneSheet key={`${m.recordingId}:${m.at}:${m.title}`} m={m} r={r} onClose={() => setM(null)} /> : null;
}

function AloneSheet({ m, r, onClose }: { m: Moment; r: Recording; onClose: () => void }) {
  const sharing = useShareLeave(onClose);
  return (
    <SheetFrame title="Share this point" onClose={sharing.leave} className={SHARE_FRAME}>
      <SharePart m={m} r={r} {...sharing} />
    </SheetFrame>
  );
}

/** A step inside the player's dialog: Escape, Back and the arrow leave only this step. */
function Step({ onBack, children }: { onBack: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useModalChrome(onBack, ref);
  return (
    <div ref={ref} tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
      {children}
    </div>
  );
}

type Clip = { id: string; title: string; from_sec: number; to_sec: number; created_at: string; expires_at: string | null; views: number };
const WARN = "rounded-lg bg-amber-50 px-3 py-2 text-[12.5px] leading-snug text-amber-800";
const BIG = "h-11 flex-1 sm:h-9 sm:flex-none";

/**
 * Sharing one point: the content of a dialog (the player's own, or one opened from Decisions / Ask). It
 * starts as exactly that point — from its time to where the next one starts — in chat or as a public link.
 */
export function SharePart({ m, r, nested, busy, setBusy, done, leave }: { m: Moment; r: Recording; nested?: boolean; busy: boolean; setBusy: (b: boolean) => void; done: () => void; leave: () => void }) {
  const { me, isAdmin } = useSession();
  const { toast } = useToast();
  const inChat = !!me && me.chat !== false;
  const [way, setWay] = useState<"chat" | "public">(inChat ? "chat" : "public");
  const audio = isAudioRecording(r);
  const sub = r.meeting ? meetingLine(r.meeting.title, r.meeting.held_at) : istDate(r.created_at);

  /* the part */
  const indexed = r.transcript_status === "done";
  const { data: heard, error: unheard } = useCachedFetch<{ transcript: RecordingTranscript | null }>(indexed ? `/api/recordings/${r.id}/transcript` : null);
  const known = !indexed || !!heard || !!unheard;
  const total = Math.floor(r.duration_sec ?? m.at + CLIP_MAX_SEC);
  const first = Math.max(0, Math.min(Math.floor(m.at), total - CLIP_MIN_SEC));
  const last = pointEnd((heard?.transcript?.topics ?? []).map((t) => t.at), first, total);
  const [moved, setMoved] = useState<{ from: number; to: number } | null>(null);
  const [edit, setEdit] = useState(false);
  const { from, to } = moved ?? { from: first, to: last };
  const lo = Math.max(0, first - 60);
  const hi = Math.max(last, Math.min(total, last + 60));
  // A different part must be watched again before it goes out.
  const [seen, setSeen] = useState(false);
  const move = (a: number, b: number) => {
    setSeen(false);
    setMoved(a === first && b === last ? null : { from: a, to: b });
  };
  const setStart = (v: number) => {
    const a = Math.max(lo, Math.min(v, to - CLIP_MIN_SEC));
    move(a, Math.min(to, a + CLIP_MAX_SEC));
  };
  const setEnd = (v: number) => {
    const b = Math.min(hi, Math.max(v, from + CLIP_MIN_SEC));
    move(Math.max(from, b - CLIP_MAX_SEC), b);
  };

  /* in chat */
  const [pick, setPick] = useState<Target | null>(null);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const { data: access, error: noAccess } = useCachedFetch<{ user_ids: string[] }>(way === "chat" ? `/api/recordings/${r.id}/viewers` : null);
  // Groups may hold people who weren't in this meeting: say how many before it is sent.
  const group = pick?.chatId && pick.hint !== "Person" ? pick.chatId : null;
  const { data: missing } = useCachedFetch<{ cant: number }>(group ? `/api/recordings/${r.id}/viewers?chat=${group}` : null);
  const cant = group ? missing?.cant ?? 0 : 0;

  async function send() {
    if (!pick || sending) return;
    setSending(true);
    const problem = await sendToTarget(pick, momentBody({ note, title: m.title, recordingId: r.id, at: from, to }, window.location.origin));
    setSending(false);
    if (problem) return toast(problem, "error");
    toast(`Shared in ${pick.label}`, "success");
    done();
  }

  /* public link */
  const [title, setTitle] = useState(m.title.length > CLIP_TITLE_MAX ? m.title.slice(0, CLIP_TITLE_MAX).replace(/\s+\S*$/, "") : m.title);
  const [days, setDays] = useState("30");
  const [share, setShare] = useState(0);
  const [saving, setSaving] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [old, setOld] = useState(false);
  const stop = useRef<AbortController | null>(null);
  useEffect(() => () => stop.current?.abort(), []);
  const key = `/api/recordings/${r.id}/clips`;
  const { data: links, error: noLinks, refresh } = useCachedFetch<{ clips: Clip[] }>(isAdmin && way === "public" ? key : null);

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
    if (links) mutate(key, { clips: links.clips.filter((x) => x.id !== c.id) });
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
  const closeTitle = nested ? "Back to the recording" : "Close";
  const content = (
    <>
      <SheetHead title="Share this point" description={sub} onClose={leave} onBack={nested ? leave : undefined} closeTitle={closeTitle} />
      <div className="shrink-0 bg-canvas px-4 py-3 sm:px-5">
        <div className={cn("mx-auto", !audio && "w-[min(100%,29svh)] min-w-[200px] sm:w-[min(100%,46svh)]")}>
          <PartPlayer id={r.id} audio={audio} from={from} to={to} />
        </div>
      </div>
      <div className="scroll-quiet flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">
        {busy ? (
          <div className="flex flex-col gap-3 rounded-xl border border-line p-4">
            <p className="text-[15px] font-semibold text-ink">{saving ? "Saving the clip" : "Making the clip"}</p>
            <div className="h-1.5 shrink-0 overflow-hidden rounded-full bg-canvas">
              <i className="block h-full rounded-full bg-ink transition-[width] duration-300" style={{ width: `${Math.max(3, share * 100)}%` }} />
            </div>
            <p className="text-[13px] leading-snug text-ink-muted">{saving ? "Almost done." : `About ${clipLength(left)} left. It plays the part once, without sound here, so that only this part goes out. Keep this tab open in front.`}</p>
          </div>
        ) : url ? (
          <>
            <div>
              <p className="text-[16px] font-semibold text-ink">The link is ready</p>
              <p className="mt-0.5 text-[13px] leading-snug text-ink-muted">
                Anyone with it can {audio ? "listen to" : "watch"} these {clipLength(to - from)}. {days === "0" ? "It works until you turn it off." : `It stops working after ${days} days.`} Copy it now, it is shown only once.
              </p>
            </div>
            <div className="flex flex-col gap-3 rounded-xl border border-line bg-canvas p-3 sm:flex-row sm:items-center">
              <span className="min-w-0 flex-1 select-all break-all text-[13.5px] font-medium text-ink">{url}</span>
              <Button size="sm" className="h-11 sm:h-9" onClick={() => void copy()}>
                Copy link
              </Button>
            </div>
            <a href={url} target="_blank" rel="noopener noreferrer" className="self-start text-[13px] font-semibold text-ink-muted hover:text-ink hover:underline">
              See it as a visitor
            </a>
          </>
        ) : (
          <>
            <div>
              <p className="break-words text-[15px] font-semibold leading-snug text-ink">{m.title}</p>
              <div className="mt-1 flex items-center gap-2 text-[13px] text-ink-muted">
                <span className="min-w-0 flex-1 tabular-nums">
                  {known ? (
                    <>
                      <b className="font-semibold text-ink">{clockLabel(from)}</b> to <b className="font-semibold text-ink">{clockLabel(to)}</b>, {clipLength(to - from)}
                    </>
                  ) : (
                    <>From {clockLabel(from)}</>
                  )}
                </span>
                <button type="button" onClick={() => setEdit(!edit)} className="tap -mr-2 shrink-0 rounded-md px-2 py-1.5 text-[13px] font-semibold text-ink hover:bg-canvas">
                  {edit ? "Done" : "Change time"}
                </button>
              </div>
              {edit && (
                <div className="mt-2 rounded-xl bg-canvas p-3">
                  <div className="relative mb-3 h-11 rounded-lg bg-surface ring-1 ring-inset ring-line">
                    <i className="absolute inset-y-0 rounded-md bg-blue-200" style={{ left: `${((from - lo) / (hi - lo)) * 100}%`, right: `${((hi - to) / (hi - lo)) * 100}%` }} />
                    <input type="range" className="clip-range" aria-label="Start" min={lo} max={hi} value={from} onChange={(e) => setStart(Number(e.target.value))} />
                    <input type="range" className="clip-range" aria-label="End" min={lo} max={hi} value={to} onChange={(e) => setEnd(Number(e.target.value))} />
                  </div>
                  <div className="flex gap-3">
                    <Nudge label="Starts at" v={from} set={setStart} />
                    <Nudge label="Ends at" v={to} set={setEnd} />
                  </div>
                  {moved && (
                    <button type="button" onClick={() => move(first, last)} className="tap mt-2.5 text-[12.5px] font-semibold text-ink-muted hover:text-ink hover:underline">
                      Back to this point only
                    </button>
                  )}
                </div>
              )}
            </div>
            {inChat && isAdmin && (
              <div className="grid shrink-0 grid-cols-2 gap-1 rounded-xl bg-ink/[0.06] p-1">
                {(["chat", "public"] as const).map((k) => (
                  <button key={k} type="button" onClick={() => setWay(k)} className={cn("h-10 rounded-lg text-[13.5px] font-semibold transition-colors sm:h-9", way === k ? "bg-surface text-ink shadow-xs" : "text-ink-muted hover:text-ink")}>
                    {k === "chat" ? "In chat" : "Public link"}
                  </button>
                ))}
              </div>
            )}
            {way === "chat" ? (
              <>
                <div>
                  <TargetPicker flat access={access ? { user_ids: access.user_ids, app_ids: null } : null} failed={!!noAccess} pick={pick} onPick={setPick} what="recording" />
                  {cant > 0 && (
                    <p className={cn("mt-2", WARN)}>
                      {cant === 1 ? "1 person" : `${cant} people`} in this group can&apos;t open this recording. They will see the card, but the video will not open for them.
                    </p>
                  )}
                </div>
                <Textarea rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note (optional)" className="shrink-0 text-[16px] sm:text-[14px]" />
              </>
            ) : (
              <>
                {noLinks && <p className={WARN}>{/071/.test(String(noLinks)) ? "Public links aren't ready on this panel yet. The database update 071 is needed first." : "Couldn't load the public links. Close this and try again."}</p>}
                {!canCutClips() && <p className={WARN}>This browser can&apos;t make clips. Open the panel in Chrome or Edge on a computer.</p>}
                <label className="flex flex-col gap-1.5 text-[13px] font-semibold text-ink">
                  Title people will see
                  <Textarea rows={1} value={title} maxLength={CLIP_TITLE_MAX} onChange={(e) => setTitle(e.target.value.replace(/\n/g, " "))} className="shrink-0 text-[16px] font-normal sm:text-[14px]" />
                </label>
                <div className="flex flex-col gap-1.5">
                  <span className="text-[13px] font-semibold text-ink">Link works for</span>
                  <div className="grid grid-cols-4 gap-2">
                    {CLIP_DAYS.map((d) => (
                      <button key={d} type="button" onClick={() => setDays(String(d))} className={cn("h-11 rounded-lg border text-[13px] font-medium transition-colors sm:h-9", days === String(d) ? "border-ink bg-ink text-on-ink" : "border-line text-ink-muted hover:text-ink")}>
                        {d ? `${d} days` : "No end"}
                      </button>
                    ))}
                  </div>
                </div>
                <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-line px-3 py-3 text-[13px] leading-snug text-ink">
                  <input type="checkbox" checked={seen} onChange={(e) => setSeen(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{audio ? "I listened to this part. Nothing private is said." : "I watched this part. Nothing private is said or shown on the screen."}</span>
                </label>
              </>
            )}
          </>
        )}
        {!busy && way === "public" && !!links?.clips.length && (
          <div className="border-t border-line pt-3">
            <button type="button" onClick={() => setOld(!old)} className="tap flex w-full items-center gap-2 text-left text-[13px] font-semibold text-ink">
              <span className="flex-1">
                {links.clips.length} public {links.clips.length === 1 ? "link" : "links"} from this recording
              </span>
              <IconChevronRight size={15} className={cn("shrink-0 text-ink-subtle transition-transform", old && "rotate-90")} />
            </button>
            {old && (
              <ul className="mt-2 divide-y divide-line/70">
                {links.clips.map((c) => (
                  <li key={c.id} className="flex items-center gap-3 py-2.5">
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
            )}
          </div>
        )}
      </div>
      <SheetFoot>
        <div className="flex items-center justify-end gap-2">
          {url && !busy ? (
            <Button size="sm" className={BIG} onClick={done}>
              Done
            </Button>
          ) : (
            <>
              <Button variant="secondary" size="sm" className={BIG} onClick={() => (busy ? stop.current?.abort() : done())}>
                Cancel
              </Button>
              {way === "chat" ? (
                <Button size="sm" className={BIG} disabled={!pick || sending || !known} onClick={() => void send()}>
                  {sending ? <Spinner className="h-3.5 w-3.5" /> : <IconSend size={14} />} Send
                </Button>
              ) : (
                <Button size="sm" className={BIG} disabled={!seen || !title.trim() || busy || !known || !!noLinks || !canCutClips()} onClick={() => void create()}>
                  {busy && <Spinner className="h-3.5 w-3.5" />} {busy ? "Making it" : "Create link"}
                </Button>
              )}
            </>
          )}
        </div>
      </SheetFoot>
    </>
  );
  return nested ? <Step onBack={leave}>{content}</Step> : content;
}

function Nudge({ label, v, set }: { label: string; v: number; set: (n: number) => void }) {
  const b = "h-full px-3 text-[13px] font-medium text-ink-muted hover:text-ink";
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <span className="text-[12px] font-medium text-ink-muted">{label}</span>
      <span className="flex h-11 items-center rounded-lg border border-line bg-surface sm:h-9">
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
