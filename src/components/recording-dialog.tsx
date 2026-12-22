"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/button";
import { DownloadButton } from "@/components/ui/download-button";
import { Input } from "@/components/ui/field";
import { SheetFrame } from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { useModalChrome } from "@/components/ui/use-modal-chrome";
import { IconChevronLeft, IconMic, IconSend, IconX } from "@/components/ui/icons";
import { useSession } from "@/components/providers/session-provider";
import { SectionBoundary } from "@/components/section-boundary";
import { meetingLine } from "@/components/chat/moment-card";
import { PartBar, PartOverlay, usePart } from "@/components/part-player";
import { isAudioRecording, prepareRecording, recordingFileName } from "@/components/recordings";
import { EmailStep, PublicStep, ShareStep, useCanShareMoments, type Point, type Shared } from "@/components/share-moment";
import { useCachedFetch } from "@/lib/client-cache";
import { clockLabel, rankByTopic, topicTerms, type AskResult } from "@/lib/ask";
import { CLIP_MAX_SEC, CLIP_MIN_SEC, clipLength, pointEnd } from "@/lib/clip-rules";
import { postJson } from "@/lib/http";
import { recordingLabel } from "@/lib/recordings";
import { istDate } from "@/lib/time";
import type { Recording, RecordingTopic, RecordingTranscript } from "@/lib/types";

type Step = "watch" | "share" | "public" | "email";

/**
 * One dialog for a recording: watching it, and sharing all of it or one point. The video keeps its place and
 * is never loaded twice: only what is under it changes. Each step is one press of Back, Escape or the arrow.
 * `share` opens it at sharing ("whole", or a point from Decisions / Ask).
 */
export function RecordingDialog(props: { r: Recording; onClose: () => void; start?: number; share?: "whole" | { title: string; at: number } }) {
  return (
    <SectionBoundary name="recording-player" fallback={<SheetFailed text="Couldn't open this recording" onClose={props.onClose} />}>
      <DialogView {...props} />
    </SectionBoundary>
  );
}

/** A sheet that failed to draw: say so and close it (the page and the list stay usable). */
export function SheetFailed({ text, onClose }: { text: string; onClose: () => void }) {
  const { toast } = useToast();
  const done = useRef(false);
  useEffect(() => {
    if (done.current) return;
    done.current = true;
    toast(text, "error");
    onClose();
  }, [text, toast, onClose]);
  return null;
}

/** Its own entry in the browser's history while a step is open. */
function StepChrome({ onBack, panel }: { onBack: () => void; panel: React.RefObject<HTMLDivElement | null> }) {
  useModalChrome(onBack, panel);
  return null;
}

function DialogView({ r, onClose, start, share }: { r: Recording; onClose: () => void; start?: number; share?: "whole" | { title: string; at: number } }) {
  const { isAdmin } = useSession();
  const { toast } = useToast();
  const canShare = useCanShareMoments();
  const panel = useRef<HTMLDivElement>(null);
  const root: Step = share ? "share" : "watch";
  const [step, setStep] = useState<Step>(root);
  // Making a clip: leaving in the middle would throw it away, only Cancel does that.
  const [busy, setBusy] = useState(false);
  const [seek, setSeek] = useState<{ t: number; n: number } | null>(null);
  const [now, setNow] = useState(Math.floor(start ?? 0));

  // (065) The storage cleanup removed the video: the topics stay (their times can't be played).
  const gone = r.status === "ready" && !r.drive_file_id;
  const title = r.meeting ? r.meeting.title : recordingLabel(r);
  const about = r.meeting ? meetingLine(r.meeting.title, r.meeting.held_at) : `${recordingLabel(r)}, ${istDate(r.created_at)}`;

  /* what is shared */
  const indexed = r.transcript_status === "done";
  const { data: heard, error: unheard } = useCachedFetch<{ transcript: RecordingTranscript | null }>(indexed ? `/api/recordings/${r.id}/transcript` : null);
  const topics = heard?.transcript?.topics ?? [];
  const [point, setPoint] = useState<{ title: string; at: number } | null>(share && share !== "whole" ? share : null);
  const [whole, setWhole] = useState(share === "whole");
  const [moved, setMoved] = useState<{ from: number; to: number } | null>(null);
  const total = Math.max(1, Math.floor(r.duration_sec ?? (point ? point.at + CLIP_MAX_SEC : 0)));
  const first = point ? Math.max(0, Math.min(Math.floor(point.at), total - CLIP_MIN_SEC)) : 0;
  const last = pointEnd(topics.map((t) => t.at), first, total);
  const chosen: Point | null = point && { title: point.title, first, last, total, ...(moved ?? { from: first, to: last }), known: !indexed || !!heard || !!unheard };
  const shared: Shared = whole || !chosen ? { whole: true, title, from: 0, to: total } : { whole: false, title: chosen.title, from: chosen.from, to: chosen.to };

  const begin = (p: { title: string; at: number } | null) => {
    setPoint(p);
    setWhole(!p);
    setMoved(null);
    setStep("share");
  };
  // "Only a part" while the whole recording is chosen: the point being played, from where the player is.
  const pickPart = () => {
    if (!point) {
      const near = topics.filter((t) => t.at <= now + 4).sort((a, b) => b.at - a.at)[0] ?? topics[0];
      setPoint({ title: near?.topic ?? title, at: near && now - near.at < 45 ? near.at : now });
      setMoved(null);
    }
    setWhole(false);
  };
  const back = () => {
    if (busy) return toast("The clip is still being made", "info", "Press Cancel to stop it.");
    if (step === root) return onClose();
    setStep(step === "public" || step === "email" ? "share" : "watch");
  };
  const sent = () => (root === "share" ? onClose() : setStep("watch"));
  const deep = step === "watch" ? 0 : step === "share" ? 1 : 2;
  const base = root === "share" ? 1 : 0;

  const heads: Record<Step, [string, string]> = {
    watch: [title, [recordingLabel(r) === title ? istDate(r.created_at) : recordingLabel(r), r.duration_sec ? clipLength(r.duration_sec) : ""].filter(Boolean).join(", ")],
    share: ["Share", about],
    public: ["Public link", shared.whole ? "Whole recording" : shared.title],
    email: ["Share by email", "Whole recording"],
  };
  const round = "tap grid h-9 w-9 shrink-0 place-items-center rounded-lg text-ink-muted transition-colors hover:bg-canvas hover:text-ink";
  return (
    <SheetFrame title={title} onClose={back} className="h-[94svh] sm:w-[560px]">
      <div ref={panel} tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
        {deep > base && <StepChrome onBack={back} panel={panel} />}
        {deep > base + 1 && <StepChrome onBack={back} panel={panel} />}
        <div className="flex shrink-0 items-center gap-1.5 px-4 py-3 sm:px-5">
          {step !== root && (
            <button type="button" onClick={back} title="Back" className={cn(round, "-ml-2")}>
              <IconChevronLeft size={19} />
            </button>
          )}
          <div className="min-w-0 flex-1">
            <h2 className="break-words text-[17px] font-semibold leading-tight tracking-[-0.01em] text-ink">{heads[step][0]}</h2>
            <p className="mt-0.5 break-words text-[12.5px] leading-snug text-ink-subtle">{heads[step][1]}</p>
          </div>
          {step === "watch" && !gone && r.status === "ready" && (
            <>
              {isAdmin && <DownloadButton url={`/api/recordings/${r.id}/stream`} name={recordingFileName(r)} size={r.size_bytes} className="h-9 shrink-0" />}
              {canShare && (
                <Button size="sm" className="h-9 shrink-0" onClick={() => begin(null)}>
                  <IconSend size={14} /> Share
                </Button>
              )}
            </>
          )}
          <button type="button" onClick={back} title={step === root ? "Close" : "Back"} className={cn(round, "-mr-2")}>
            <IconX size={18} />
          </button>
        </div>
        {gone ? (
          <div className="mx-4 rounded-xl border border-line bg-canvas px-4 py-6 text-center sm:mx-5">
            <p className="text-[13.5px] font-medium text-ink">The video was removed to save space</p>
            <p className="mt-1 text-[12.5px] text-ink-muted">{r.video_removed_at ? `Removed ${istDate(r.video_removed_at)} by the storage cleanup. ` : ""}Its action items, decisions and what was discussed when are kept.</p>
          </div>
        ) : (
          <div className={cn("shrink-0 sm:px-5", isAudioRecording(r) && "px-4")}>
            <div className={cn("mx-auto", !isAudioRecording(r) && "w-[min(100%,62svh)] sm:w-[min(100%,70svh)]")}>
              <MediaPlayer r={r} start={start} seek={seek} onTime={setNow} sharing={step !== "watch"} part={shared.whole || step === "watch" ? null : shared} />
            </div>
          </div>
        )}
        {step === "watch" ? (
          <div className="scroll-quiet min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-5">
            <RecordingTopics r={r} now={now} onPick={(t) => setSeek((s) => ({ t, n: (s?.n ?? 0) + 1 }))} onShare={begin} />
          </div>
        ) : step === "share" ? (
          <ShareStep r={r} point={chosen} shared={shared} onWhole={() => setWhole(true)} onPart={pickPart} onMove={setMoved} onPublic={() => setStep("public")} onEmail={() => setStep("email")} onSent={sent} />
        ) : step === "public" ? (
          <PublicStep r={r} shared={shared} busy={busy} setBusy={setBusy} onDone={() => setStep("share")} />
        ) : (
          <EmailStep r={r} />
        )}
      </div>
    </SheetFrame>
  );
}

/**
 * The player: the file streams through the panel. A recording opened for the first time ever is made seekable
 * in the background while it plays; then it switches over to that version without losing the place. While one
 * point is being shared (`part`) the same video keeps to that point, with a small bar in place of the browser's.
 */
function MediaPlayer({ r, start = 0, seek, onTime, sharing, part }: { r: Recording; start?: number; seek: { t: number; n: number } | null; onTime: (sec: number) => void; sharing: boolean; part: { from: number; to: number } | null }) {
  const audio = isAudioRecording(r);
  const [rev, setRev] = useState(0);
  const [ref, p] = usePart(part, rev);
  const started = useRef(false);
  // Sharing begins with a quiet player.
  useEffect(() => {
    if (sharing) ref.current?.pause();
  }, [sharing, ref]);
  // Another recording opened over it (Ask, Decisions): two videos never talk at once.
  useEffect(() => {
    const quiet = () => ref.current?.pause();
    window.addEventListener("ft:share-moment", quiet);
    window.addEventListener("ft:moment", quiet);
    return () => {
      window.removeEventListener("ft:share-moment", quiet);
      window.removeEventListener("ft:moment", quiet);
    };
  }, [ref]);
  // A point picked in the list: jump there and play.
  useEffect(() => {
    const el = ref.current;
    if (!el || !seek) return;
    started.current = true;
    el.currentTime = seek.t;
    void el.play().catch(() => undefined);
  }, [seek, ref]);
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
      // Made seekable before the first load finished: the asked-for moment still wins (and it plays).
      if (!started.current && start > 0) {
        started.current = true;
        resume.current = { t: start, playing: true };
      } else resume.current = el ? { t: el.currentTime, playing: !el.paused } : null;
      setRev((x) => x + 1);
    });
    return () => {
      alive = false;
      window.clearTimeout(slow);
    };
  }, [r.id, start, ref]);
  const src = `/api/recordings/${r.id}/stream${rev ? `?v=${rev}` : ""}`;
  const onLoaded = () => {
    const el = ref.current;
    const back = resume.current;
    resume.current = null;
    // One point is being shared: usePart puts it at that point.
    if (part) return;
    // Opened at a moment (a search result): start there, once.
    if (el && !back && start > 0 && !started.current) {
      started.current = true;
      el.currentTime = start;
      return;
    }
    if (!el || !back) return;
    el.currentTime = back.t;
    if (back.playing) void el.play().catch(() => undefined);
  };
  const on = { ref, src, autoPlay: !rev && !sharing, controls: !part, preload: "metadata", onLoadedMetadata: onLoaded, onTimeUpdate: (e: React.SyntheticEvent<HTMLMediaElement>) => onTime(Math.floor(e.currentTarget.currentTime)) } as const;
  return (
    <div className="flex flex-col gap-2">
      {audio ? (
        <div className="overflow-hidden rounded-xl bg-canvas">
          <div className="flex items-center gap-3 px-4 py-4">
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-ink text-on-ink">
              <IconMic size={20} />
            </span>
            <audio key={src} {...on} className={cn("w-full", part && "hidden")} />
            {part && <span className="text-[13px] text-ink-muted">Sound only</span>}
          </div>
          {part && <PartBar p={p} audio />}
        </div>
      ) : (
        <div className="overflow-hidden bg-black sm:rounded-xl">
          <div className="relative">
            {part && <PartOverlay p={p} />}
            <video key={src} {...on} playsInline onClick={part ? p.toggle : undefined} className={cn("aspect-video w-full", part && "cursor-pointer")} />
          </div>
          {part && <PartBar p={p} audio={false} />}
        </div>
      )}
      {preparing && (
        <p className="flex items-center gap-2 px-4 text-[12px] text-ink-subtle sm:px-0" role="status">
          <Spinner className="h-3.5 w-3.5" /> Preparing quick jumping for this recording (first time only)
        </p>
      )}
    </div>
  );
}

/**
 * What was discussed when, under the player: typing filters the list on the spot (no AI, forgiving
 * spelling); Enter with no match asks the AI once — any language — about this recording only.
 */
function RecordingTopics({ r, now, onPick, onShare }: { r: Recording; now: number; onPick: (sec: number) => void; onShare: (m: { title: string; at: number }) => void }) {
  const ready = r.transcript_status === "done";
  const { data } = useCachedFetch<{ transcript: RecordingTranscript | null }>(ready ? `/api/recordings/${r.id}/transcript` : null);
  const indexed = data?.transcript?.topics ?? null;
  const topics = indexed ?? [];
  const [q, setQ] = useState("");
  const [asked, setAsked] = useState<{ q: string; loading: boolean; answer?: string; hits?: RecordingTopic[] } | null>(null);
  const can = useCanShareMoments() && !!r.drive_file_id;
  // The point being played.
  const at = topics.reduce<number | null>((best, t) => (t.at <= now + 4 && t.at > (best ?? -1) ? t.at : best), null);
  const needle = q.trim();
  const local = needle.length >= 2 ? rankByTopic(topics.map((x) => ({ x, title: x.topic, description: `${x.said} ${x.who ?? ""}` })), topicTerms(needle, [])).map((y) => y.x) : topics;
  const aiHits = asked && asked.q === needle ? asked : null;
  const shown = aiHits?.hits ?? local;

  async function askAi() {
    if (needle.length < 3 || aiHits) return;
    setAsked({ q: needle, loading: true });
    const res = await postJson<AskResult & { error?: string }>("/api/ask", { q: needle, recording_id: r.id }, "POST", 45_000);
    if (!res.ok || !res.data) return setAsked({ q: needle, loading: false, answer: res.data?.error || "Couldn't answer that just now — try again.", hits: [] });
    setAsked({ q: needle, loading: false, answer: res.data.answer, hits: (res.data.moments ?? []).map((m) => ({ at: m.at, topic: m.topic, said: m.said, who: m.who })) });
  }

  if (!ready || !data) return null;
  if (!indexed) return <p className="text-[13px] text-ink-subtle">The list of what was discussed when is being prepared for this recording — check back later.</p>;
  if (!topics.length) return <p className="text-[13px] text-ink-subtle">No topics could be picked out of this recording.</p>;
  return (
    <section className="flex flex-col gap-2.5" aria-label="What was discussed when">
      <h3 className="text-[14px] font-semibold text-ink">What was discussed when</h3>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void askAi();
        }}
      >
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a topic or ask a question" aria-label="Find a topic in this recording" />
      </form>
      {aiHits?.loading ? (
        <p className="flex items-center gap-2 text-[12px] text-ink-muted" role="status">
          <Spinner className="h-3.5 w-3.5" /> Looking through this recording…
        </p>
      ) : aiHits?.answer ? (
        <p className="rounded-lg bg-canvas px-3 py-2 text-[12.5px] text-ink">{aiHits.answer}</p>
      ) : needle.length >= 2 && !local.length ? (
        <p className="text-[12px] text-ink-muted">No topic with those words — press Enter to ask the AI.</p>
      ) : null}
      <ul className="-mx-2">
        {shown.map((t) => (
          <li key={`${t.at}-${t.topic}`} className={cn("flex items-center gap-1 rounded-xl transition-colors", at === t.at ? "bg-ink/[0.05]" : "hover:bg-ink/[0.03]")}>
            <button type="button" onClick={() => onPick(Math.max(0, t.at - 3))} className="flex min-w-0 flex-1 items-start gap-3 rounded-xl px-2 py-2.5 text-left">
              <span className="w-[50px] shrink-0 pt-px text-right text-[12.5px] font-semibold tabular-nums text-ink-muted">{clockLabel(t.at)}</span>
              <span className="min-w-0 flex-1">
                <span className="block break-words text-[14px] font-semibold leading-snug text-ink">{t.topic}</span>
                <span className="block break-words text-[12.5px] leading-snug text-ink-muted">
                  {t.who ? `${t.who}: ` : ""}
                  {t.said}
                </span>
              </span>
            </button>
            {can && (
              <button type="button" onClick={() => onShare({ title: t.topic, at: t.at })} title="Share only this point" className="tap mr-1 grid h-9 w-9 shrink-0 place-items-center rounded-full text-ink-muted transition-colors hover:bg-surface hover:text-ink hover:shadow-xs">
                <IconSend size={15} />
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
