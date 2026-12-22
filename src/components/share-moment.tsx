"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/field";
import { Spinner } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { IconChevronRight, IconClock, IconCopy, IconLink, IconMail, IconSend, IconVideo } from "@/components/ui/icons";
import { useSession } from "@/components/providers/session-provider";
import { MAX_TARGETS, sendToTarget, TargetGrid, type Target } from "@/components/chat/share-to-chat";
import { RecordingDialog } from "@/components/recording-dialog";
import { isAudioRecording } from "@/components/recordings";
import { mutate, useCachedFetch } from "@/lib/client-cache";
import { momentBody } from "@/lib/chat/moment";
import { clockLabel } from "@/lib/ask";
import { CLIP_DAYS, CLIP_MAX_SEC, CLIP_MIN_SEC, CLIP_TITLE_MAX, clipLength } from "@/lib/clip-rules";
import { canCutClips, cutClip } from "@/lib/cut-clip";
import { deleteJson, postJson } from "@/lib/http";
import { istDate } from "@/lib/time";
import type { Recording, RecordingShare } from "@/lib/types";

/*
 * Sharing a recording, all of it or one point: the steps of the recording dialog (components/recording-dialog.tsx)
 * under its video, and the Share buttons on pages without the player.
 */

export interface Moment {
  recordingId: string;
  title: string;
  /** Seconds from the recording's start. */
  at: number;
}
const EVENT = "ft:share-moment";

/** Share a moment from a page without the player (Decisions, Ask). */
export function shareMoment(m: Moment) {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { ...m, at: Math.max(0, Math.floor(m.at)) } }));
}

/** In chat for everyone who has chat; public links and e-mail are the admins'. */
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
  return m && r ? <RecordingDialog key={`${m.recordingId}:${m.at}:${m.title}`} r={r} share={m} onClose={() => setM(null)} /> : null;
}

/* ---------------- the steps ---------------- */

export type Shared = { whole: boolean; title: string; from: number; to: number };
export type Point = { title: string; from: number; to: number; /** The point as it was found, before "Change time". */ first: number; last: number; total: number; /** Where it ends is known (the topic list is here). */ known: boolean };

const WARN = "rounded-lg bg-amber-50 px-3 py-2 text-[12.5px] leading-snug text-amber-800";
const BIG = "h-11 w-full sm:h-10";
const FIELD = "text-[16px] font-normal sm:text-[14px]";

/** What is under the video: it scrolls; its main button stays at the bottom. */
function StepBody({ children, foot }: { children: React.ReactNode; foot?: React.ReactNode }) {
  return (
    <>
      <div className={cn("step-in scroll-quiet flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5", !foot && "pb-[max(1rem,env(safe-area-inset-bottom))]")}>{children}</div>
      {foot && <div className="shrink-0 border-t border-line bg-surface px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5">{foot}</div>}
    </>
  );
}

function Choice({ on, onPick, name, sub, icon }: { on: boolean; onPick: () => void; name: string; sub: string; icon: React.ReactNode }) {
  return (
    <button type="button" aria-pressed={on} onClick={onPick} className={cn("flex min-w-0 flex-1 items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors", on ? "border-ink bg-ink/[0.04] ring-1 ring-ink" : "border-line hover:border-ink/25")}>
      <span className={cn("hidden shrink-0 min-[420px]:block", on ? "text-ink" : "text-ink-subtle")}>{icon}</span>
      <span className="min-w-0">
        <span className="block text-[13.5px] font-semibold leading-tight text-ink">{name}</span>
        <span className="mt-0.5 block text-[12px] tabular-nums leading-tight text-ink-muted">{sub}</span>
      </span>
    </button>
  );
}

function Way({ icon, name, sub, onClick }: { icon: React.ReactNode; name: string; sub: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex w-full items-center gap-3 px-3 py-3 text-left transition-colors hover:bg-canvas">
      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-ink/[0.06] text-ink">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-[14px] font-semibold text-ink">{name}</span>
        <span className="block text-[12.5px] leading-snug text-ink-muted">{sub}</span>
      </span>
      <IconChevronRight size={16} className="shrink-0 text-ink-subtle" />
    </button>
  );
}

export function ShareStep({ r, point, shared, onWhole, onPart, onMove, onPublic, onEmail, onSent }: { r: Recording; point: Point | null; shared: Shared; onWhole: () => void; onPart: () => void; onMove: (v: { from: number; to: number } | null) => void; onPublic: () => void; onEmail: () => void; onSent: () => void }) {
  const { me, isAdmin } = useSession();
  const { toast } = useToast();
  const inChat = !!me && me.chat !== false;
  const watch = isAudioRecording(r) ? "listen to" : "watch";
  const [edit, setEdit] = useState(false);
  const [picks, setPicks] = useState<Target[]>([]);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const { data: access, error: noAccess } = useCachedFetch<{ user_ids: string[] }>(inChat ? `/api/recordings/${r.id}/viewers` : null);
  // Groups may hold people who weren't in this meeting: say how many before it is sent.
  const groups = picks.filter((t) => t.chatId && t.hint !== "Person");
  const { data: missing } = useCachedFetch<{ cants?: Record<string, number> }>(groups.length ? `/api/recordings/${r.id}/viewers?chat=${groups.map((t) => t.chatId).sort().join(",")}` : null);
  const cant = groups.map((t) => ({ label: t.label, n: missing?.cants?.[t.chatId!] ?? 0 })).filter((x) => x.n > 0);
  const { data: mailed } = useCachedFetch<{ recording: { shares?: RecordingShare[] } }>(isAdmin && shared.whole ? `/api/recordings/${r.id}` : null);
  const people = mailed?.recording.shares?.length ?? 0;

  async function send() {
    if (!picks.length || sending) return;
    setSending(true);
    const body = momentBody({ note, title: shared.title, recordingId: r.id, at: shared.from, to: shared.whole ? null : shared.to, whole: shared.whole }, window.location.origin);
    const left: Target[] = [];
    let why = "";
    for (const t of picks) {
      const problem = await sendToTarget(t, body);
      if (problem) {
        left.push(t);
        why = problem;
      }
    }
    setSending(false);
    if (left.length) {
      // Only the ones that failed stay picked: Send tries just those again.
      setPicks(left);
      return toast(left.length === picks.length ? why : `Not sent to ${left.map((t) => t.label).join(", ")}`, "error", left.length === picks.length ? undefined : why);
    }
    toast(picks.length === 1 ? `Shared in ${picks[0].label}` : `Shared in ${picks.length} chats`, "success");
    onSent();
  }

  const lo = point ? Math.max(0, point.first - 60) : 0;
  const hi = point ? Math.max(point.last, Math.min(point.total, point.last + 60)) : 1;
  const move = (from: number, to: number) => onMove(point && from === point.first && to === point.last ? null : { from, to });
  const setStart = (v: number) => {
    if (!point) return;
    const a = Math.max(lo, Math.min(v, point.to - CLIP_MIN_SEC));
    move(a, Math.min(point.to, a + CLIP_MAX_SEC));
  };
  const setEnd = (v: number) => {
    if (!point) return;
    const b = Math.min(hi, Math.max(v, point.from + CLIP_MIN_SEC));
    move(Math.max(point.from, b - CLIP_MAX_SEC), b);
  };
  const ready = shared.whole || !!point?.known;

  return (
    <StepBody
      foot={
        picks.length > 0 && (
          <div className="flex flex-col gap-2">
            {cant.length > 0 && (
              <p className={WARN}>
                {cant.map((c) => `${c.n} in ${c.label}`).join(", ")} can&apos;t open this recording. The video stays locked for them.
              </p>
            )}
            <div className="flex items-end gap-2">
              <Textarea rows={1} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note" className={cn("min-w-0 flex-1", FIELD)} />
              <Button className="h-11 shrink-0 sm:h-10" disabled={sending || !ready} onClick={() => void send()}>
                {sending ? <Spinner className="h-3.5 w-3.5" /> : <IconSend size={15} />} {picks.length > 1 ? `Send to ${picks.length}` : "Send"}
              </Button>
            </div>
          </div>
        )
      }
    >
      <div>
        <div className="flex gap-2">
          <Choice on={!shared.whole} onPick={onPart} icon={<IconClock size={18} />} name={point ? "This point" : "Only a part"} sub={point ? (point.known ? `${clockLabel(point.from)} to ${clockLabel(point.to)}` : `From ${clockLabel(point.from)}`) : "Pick from and to"} />
          <Choice on={shared.whole} onPick={onWhole} icon={<IconVideo size={18} />} name="Whole recording" sub={r.duration_sec ? clipLength(r.duration_sec) : "From start to end"} />
        </div>
        {!shared.whole && point && (
          <div className="mt-2.5">
            <div className="flex items-start gap-3">
              <p className="min-w-0 flex-1 break-words text-[13px] leading-snug text-ink-muted">{point.title}</p>
              <button type="button" onClick={() => setEdit(!edit)} className="tap shrink-0 text-[13px] font-semibold text-ink hover:underline">
                {edit ? "Done" : "Change time"}
              </button>
            </div>
            {edit && (
              <div className="mt-2 rounded-xl bg-canvas p-3">
                <div className="relative mb-3 h-11 rounded-lg bg-surface ring-1 ring-inset ring-line">
                  <i className="absolute inset-y-0 rounded-md bg-blue-200" style={{ left: `${((point.from - lo) / (hi - lo)) * 100}%`, right: `${((hi - point.to) / (hi - lo)) * 100}%` }} />
                  <input type="range" className="clip-range" aria-label="Start" min={lo} max={hi} value={point.from} onChange={(e) => setStart(Number(e.target.value))} />
                  <input type="range" className="clip-range" aria-label="End" min={lo} max={hi} value={point.to} onChange={(e) => setEnd(Number(e.target.value))} />
                </div>
                <div className="flex gap-3">
                  <Nudge label="Starts at" v={point.from} set={setStart} />
                  <Nudge label="Ends at" v={point.to} set={setEnd} />
                </div>
              </div>
            )}
          </div>
        )}
      </div>
      {inChat && <TargetGrid access={access ? { user_ids: access.user_ids, app_ids: null } : null} failed={!!noAccess} picks={picks} onPicks={setPicks} />}
      {inChat && picks.length >= MAX_TARGETS && <p className="-mt-3 text-[12.5px] text-ink-muted">Up to {MAX_TARGETS} at a time.</p>}
      {isAdmin && (
        <section>
          <h3 className="mb-2 text-[14px] font-semibold text-ink">Outside the team</h3>
          <div className="divide-y divide-line/70 overflow-hidden rounded-xl border border-line">
            <Way icon={<IconLink size={16} />} name="Public link" sub={`Anyone with the link can ${watch} ${shared.whole ? "the whole recording" : "only this part"}`} onClick={onPublic} />
            {shared.whole && <Way icon={<IconMail size={16} />} name="Email" sub={people ? `Only invited people. ${people} ${people === 1 ? "has" : "have"} access now` : "Only the people you invite can open it"} onClick={onEmail} />}
          </div>
        </section>
      )}
    </StepBody>
  );
}

type Clip = { id: string; title: string; whole?: boolean; from_sec: number; to_sec: number; created_at: string; expires_at: string | null; views: number };

export function PublicStep({ r, shared, busy, setBusy, onDone }: { r: Recording; shared: Shared; busy: boolean; setBusy: (b: boolean) => void; onDone: () => void }) {
  const { toast } = useToast();
  const audio = isAudioRecording(r);
  const { whole, from, to } = shared;
  const [title, setTitle] = useState(shared.title.length > CLIP_TITLE_MAX ? shared.title.slice(0, CLIP_TITLE_MAX).replace(/\s+\S*$/, "") : shared.title);
  const [days, setDays] = useState<number>(30);
  const [sure, setSure] = useState(false);
  const [progress, setProgress] = useState(0);
  const [saving, setSaving] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const stop = useRef<AbortController | null>(null);
  useEffect(() => () => stop.current?.abort(), []);
  const key = `/api/recordings/${r.id}/clips`;
  const { data: links, error: noLinks, refresh } = useCachedFetch<{ clips: Clip[]; whole_ready?: boolean }>(key);
  const notReady = noLinks ? (/071/.test(String(noLinks)) ? "Public links aren't ready on this panel yet. The database update 071 is needed first." : "Couldn't load the public links. Close this and try again.") : whole && links?.whole_ready === false ? "Links to the whole recording aren't ready on this panel yet. The database update 072 is needed first." : !whole && !canCutClips() ? "This browser can't make clips. Open the panel in Chrome or Edge on a computer." : null;

  async function create() {
    if (busy || !sure || !title.trim()) return;
    const c = new AbortController();
    stop.current = c;
    setBusy(true);
    setProgress(0);
    try {
      const blob = whole ? null : await cutClip({ src: `/api/recordings/${r.id}/stream`, audioOnly: audio, from, to, signal: c.signal, onProgress: setProgress });
      setSaving(true);
      const ask = whole ? { title: title.trim(), whole: true, days } : { title: title.trim(), from, to, days };
      const res = await fetch(key, { method: "POST", credentials: "same-origin", headers: { "x-clip": encodeURIComponent(JSON.stringify(ask)), ...(blob ? { "content-type": blob.type } : {}) }, body: blob, signal: c.signal });
      const d = (await res.json().catch(() => null)) as { path?: string; error?: string } | null;
      if (!res.ok || !d?.path) throw new Error(d?.error || "Couldn't make the link. Try again.");
      setUrl(`${window.location.origin}${d.path}`);
      refresh();
    } catch (e) {
      if ((e as Error).name !== "AbortError") toast((e as Error).message || "The link couldn't be made. Try again.", "error");
    } finally {
      stop.current = null;
      setSaving(false);
      setBusy(false);
    }
  }

  async function off(c: Clip) {
    if (links) mutate(key, { ...links, clips: links.clips.filter((x) => x.id !== c.id) });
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
      toast("Couldn't copy. Select the link and copy it.", "error");
    }
  }

  if (url)
    return (
      <StepBody
        key="ready"
        foot={
          <Button className={BIG} onClick={onDone}>
            Done
          </Button>
        }
      >
        <div className="flex flex-col gap-3">
          <h3 className="text-[16px] font-semibold text-ink">The link is ready</h3>
          <div className="flex flex-col gap-3 rounded-xl border border-line bg-canvas p-3">
            <span className="select-all break-all text-[14px] font-medium text-ink">{url}</span>
            <Button className={BIG} onClick={() => void copy()}>
              <IconCopy size={15} /> Copy link
            </Button>
          </div>
          <p className="text-[13px] leading-snug text-ink-muted">
            Anyone with it can {audio ? "listen to" : "watch"} {whole ? "the whole recording" : `these ${clipLength(to - from)}`}. {days ? `It works for ${days} days, or until you turn it off.` : "It works until you turn it off."} Copy it now, it is shown only once.
          </p>
          <a href={url} target="_blank" rel="noopener noreferrer" className="self-start text-[13px] font-semibold text-ink-muted hover:text-ink hover:underline">
            See it as a visitor
          </a>
        </div>
      </StepBody>
    );

  if (busy && !whole)
    return (
      <StepBody
        key="making"
        foot={
          <Button variant="secondary" className={BIG} onClick={() => stop.current?.abort()}>
            Cancel
          </Button>
        }
      >
        <div>
          <p className="text-[16px] font-semibold text-ink">{saving ? "Saving the clip" : "Making the clip"}</p>
          <div className="my-3 h-1.5 overflow-hidden rounded-full bg-canvas">
            <i className="block h-full rounded-full bg-ink transition-[width] duration-300" style={{ width: `${Math.max(3, progress * 100)}%` }} />
          </div>
          <p className="text-[13px] leading-snug text-ink-muted">{saving ? "Almost done." : `About ${clipLength(Math.max(0, Math.ceil((to - from) * (1 - progress))))} left. Only this part is copied, so nobody can reach the rest. Keep this tab open in front.`}</p>
        </div>
      </StepBody>
    );

  return (
    <StepBody
      key="form"
      foot={
        <Button className={BIG} disabled={!sure || !title.trim() || busy || !!notReady || !links} onClick={() => void create()}>
          {busy && <Spinner className="h-3.5 w-3.5" />} Create link
        </Button>
      }
    >
      {notReady && <p className={WARN}>{notReady}</p>}
      <label className="flex flex-col gap-1.5 text-[13px] font-semibold text-ink">
        Title people will see
        <Textarea rows={1} value={title} maxLength={CLIP_TITLE_MAX} onChange={(e) => setTitle(e.target.value.replace(/\n/g, " "))} className={FIELD} />
      </label>
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] font-semibold text-ink">Works for</span>
        <div className="grid grid-cols-4 gap-1 rounded-xl bg-ink/[0.06] p-1">
          {CLIP_DAYS.map((d) => (
            <button key={d} type="button" aria-pressed={days === d} onClick={() => setDays(d)} className={cn("h-10 rounded-lg text-[13px] font-semibold transition-colors sm:h-9", days === d ? "bg-surface text-ink shadow-xs" : "text-ink-muted hover:text-ink")}>
              {d ? `${d} days` : "No end"}
            </button>
          ))}
        </div>
      </div>
      <label className={cn("flex cursor-pointer items-start gap-3 rounded-xl px-3 py-3 text-[13px] leading-snug", whole ? "bg-amber-50 text-amber-800" : "bg-canvas text-ink")}>
        <input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0" />
        <span>
          {whole
            ? `Everything said${audio ? "" : " and shown"} in ${r.duration_sec ? `these ${clipLength(r.duration_sec)}` : "this recording"} will be public. I checked that this is fine.`
            : audio
              ? "I listened to this part. Nothing private is said."
              : "I watched this part. Nothing private is said or shown."}
        </span>
      </label>
      {!!links?.clips.length && (
        <section>
          <h3 className="text-[13px] font-semibold text-ink">Links that work now</h3>
          <ul className="divide-y divide-line/70">
            {links.clips.map((c) => (
              <li key={c.id} className="flex items-center gap-3 py-2.5">
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-[13.5px] text-ink">{c.title}</span>
                  <span className="block text-[12px] leading-snug text-ink-muted">
                    {c.whole ? "Whole recording" : `${clockLabel(c.from_sec)} to ${clockLabel(c.to_sec)}`}, opened {c.views === 1 ? "once" : `${c.views} times`}
                    {c.expires_at ? `, works until ${istDate(c.expires_at)}` : ""}
                  </span>
                </span>
                <Button size="sm" variant="secondary" onClick={() => void off(c)}>
                  Turn off
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </StepBody>
  );
}

/** Only for people outside the panel: each address gets an e-mail with a link to the whole recording. */
export function EmailStep({ r }: { r: Recording }) {
  const { toast } = useToast();
  const key = `/api/recordings/${r.id}`;
  const { data, refresh } = useCachedFetch<{ recording: Recording & { shares: RecordingShare[] } }>(key);
  const shares = data?.recording.shares ?? [];
  const [emails, setEmails] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function send() {
    if (!emails.trim() || busy) return;
    setBusy(true);
    const { ok, data: d } = await postJson<{ added?: string[]; failed?: { email: string; error: string }[]; error?: string }>(`${key}/shares`, { emails, message: message.trim() || null });
    setBusy(false);
    if (!ok) return toast(d?.error || "Couldn't share", "error");
    refresh();
    if (d?.failed?.length) {
      setEmails(d.failed.map((f) => f.email).join(", "));
      return toast(`Not sent to ${d.failed.map((f) => f.email).join(", ")}`, "error", d.failed[0].error);
    }
    setEmails("");
    setMessage("");
    toast(d?.added?.length ? `Shared with ${d.added.join(", ")}` : "They already have access", "success");
  }

  async function revoke(s: RecordingShare) {
    // The row goes at once and only comes back if removing the access fails.
    if (data) mutate(key, { ...data, recording: { ...data.recording, shares: shares.filter((x) => x.id !== s.id) } });
    const { ok, data: d } = await deleteJson(`${key}/shares?share=${s.id}`);
    refresh();
    if (!ok) return toast(d?.error || `Couldn't remove access for ${s.email}`, "error");
    toast(`Access removed for ${s.email}`, "success");
  }

  return (
    <StepBody
      foot={
        <Button className={BIG} disabled={busy || !emails.trim()} onClick={() => void send()}>
          {busy ? <Spinner className="h-3.5 w-3.5" /> : <IconSend size={15} />} Send invitation
        </Button>
      }
    >
      <label className="flex flex-col gap-1.5 text-[13px] font-semibold text-ink">
        Email addresses
        <Input value={emails} onChange={(e) => setEmails(e.target.value)} placeholder="name@company.com" inputMode="email" autoCapitalize="none" className={cn("h-11 sm:h-10", FIELD)} />
        <span className="text-[12.5px] font-normal leading-snug text-ink-muted">Up to 10, separated by commas. Only these people can open it. The team already can, here in the panel.</span>
      </label>
      <label className="flex flex-col gap-1.5 text-[13px] font-semibold text-ink">
        Message (optional)
        <Textarea rows={2} value={message} maxLength={1000} onChange={(e) => setMessage(e.target.value)} className={FIELD} />
      </label>
      {shares.length > 0 && (
        <section>
          <h3 className="text-[13px] font-semibold text-ink">Has access</h3>
          <ul className="divide-y divide-line/70">
            {shares.map((s) => (
              <li key={s.id} className="flex items-center gap-3 py-2.5">
                <span className="min-w-0 flex-1">
                  <span className="block break-all text-[13.5px] text-ink">{s.email}</span>
                  <span className="block text-[12px] text-ink-muted">Since {istDate(s.created_at)}</span>
                </span>
                <Button size="sm" variant="secondary" onClick={() => void revoke(s)}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </StepBody>
  );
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
