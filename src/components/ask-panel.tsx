"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/cn";
import { openMoment } from "@/components/moment-player";
import { postJson } from "@/lib/http";
import { useSession } from "@/components/providers/session-provider";
import { useToast } from "@/components/ui/toast";
import { PlatformGlyph, StatusBadge } from "@/components/ui/task-chips";
import { IconCheck, IconMic, IconPlay, IconSend, IconX, IconCalendar, IconChat } from "@/components/ui/icons";
import { JUGNU, JugnuAvatar } from "@/components/jugnu";
import { canRecordVoice, useVoiceRecorder, voiceTime } from "@/components/chat/voice-note";
import { clockLabel, type AskResult } from "@/lib/ask";
import { RELEASE_STATUS_META, taskRef } from "@/lib/domain";
import { fmtDateTime, istDate } from "@/lib/time";
import { ShareMomentButton } from "@/components/share-moment";

/**
 * "Ask": Jugnu peeking in from the right edge of every page (steps out on hover) opens a side panel
 * that answers questions about tasks, meetings, recordings and chat — only what the asker may open.
 * The page stays usable beside it on wide screens; on phones the panel covers the screen.
 */

const ASK_EVENT = "ft:ask";
const STORE = "ft_ask_thread";
type Turn = { id: number; q: string; loading?: boolean; result?: AskResult; error?: string };

export function openAskPanel(opts: { q?: string; voice?: boolean } = {}) {
  window.dispatchEvent(new CustomEvent(ASK_EVENT, { detail: opts }));
}

/*
 * The conversation lives OUTSIDE the panel: a question keeps running after the panel is closed and
 * its answer is there on reopening (the edge tab shows a dot meanwhile). Kept for the tab's session.
 */
const thread = {
  turns: null as Turn[] | null,
  fresh: false,
  panelOpen: false,
  subs: new Set<() => void>(),
  snap: { turns: [] as Turn[], fresh: false },
};
function load(): Turn[] {
  if (thread.turns) return thread.turns;
  try {
    thread.turns = (JSON.parse(sessionStorage.getItem(STORE) ?? "[]") as Turn[]).filter((t) => !t.loading);
  } catch {
    thread.turns = [];
  }
  thread.snap = { turns: thread.turns, fresh: thread.fresh };
  return thread.turns;
}
function setThread(update: (ts: Turn[]) => Turn[], finished = false) {
  thread.turns = update(load());
  if (finished && !thread.panelOpen) thread.fresh = true;
  thread.snap = { turns: thread.turns, fresh: thread.fresh };
  try {
    sessionStorage.setItem(STORE, JSON.stringify(thread.turns.filter((t) => !t.loading).slice(-12)));
  } catch {}
  thread.subs.forEach((f) => f());
}
const EMPTY = { turns: [] as Turn[], fresh: false };
function useThread() {
  return useSyncExternalStore(
    (f) => {
      thread.subs.add(f);
      return () => thread.subs.delete(f);
    },
    () => (load(), thread.snap),
    () => EMPTY,
  );
}
function markSeen(open: boolean) {
  thread.panelOpen = open;
  if (open && thread.fresh) setThread((ts) => ts);
  if (open) thread.fresh = false;
  thread.snap = { turns: load(), fresh: thread.fresh };
  thread.subs.forEach((f) => f());
}
let seq = 0;
const failText = (status: number, msg?: string) => (status === 0 ? "Couldn't reach the server — check your connection." : msg || "Couldn't answer that just now — try again.");

/** The last answered turns: they let "and on iOS?" be understood. */
const recentTurns = (n: number, max: number) => load().filter((t) => t.result?.answer).slice(-n).map((t) => ({ q: t.q.slice(0, 300), a: t.result!.answer.slice(0, max) }));

async function askQuestion(question: string) {
  const text = question.trim();
  if (text.length < 3) return;
  const id = ++seq + Date.now();
  const history = recentTurns(3, 600);
  setThread((ts) => [...ts, { id, q: text, loading: true }]);
  const r = await postJson<AskResult & { error?: string }>("/api/ask", { q: text, history }, "POST", 45_000);
  setThread((ts) => ts.map((t) => (t.id !== id ? t : r.ok && r.data?.answer ? { id, q: text, result: r.data } : { id, q: text, error: failText(r.status, r.data?.error) })), true);
}

async function askByVoice(file: File) {
  const id = ++seq + Date.now();
  const history = recentTurns(2, 160).map((t) => ({ q: t.q.slice(0, 120), a: t.a }));
  setThread((ts) => [...ts, { id, q: "…", loading: true }]);
  try {
    const res = await fetch("/api/ask/voice", { method: "POST", headers: { "Content-Type": file.type || "audio/webm", "X-Ask-History": encodeURIComponent(JSON.stringify(history)) }, body: file });
    const data = (await res.json().catch(() => ({}))) as AskResult & { heard?: string; error?: string };
    setThread((ts) => ts.map((t) => (t.id !== id ? t : res.ok && data.answer ? { id, q: data.heard || "(voice)", result: data } : { id, q: data.heard || "(voice)", error: failText(res.status, data.error) })), true);
  } catch {
    setThread((ts) => ts.map((t) => (t.id !== id ? t : { id, q: "(voice)", error: failText(0) })), true);
  }
}

/** Suggestions fit the page you're on. */
function suggestionsFor(path: string): { title: string; items: string[] } {
  if (path.startsWith("/releases") || path.startsWith("/apps")) return { title: "Releases", items: ["What's left for the next release?", "When did the last version go live on Android?", "What do users complain about in reviews?", "Which fixes shipped this month?"] };
  if (path.startsWith("/meetings") || path.startsWith("/recordings") || path.startsWith("/decisions")) return { title: "Meetings", items: ["What was decided in the last meeting?", "Summarise the last meeting", "When did we discuss the 5 star rating?", "How do I make the MOM?"] };
  if (path.startsWith("/team") || path.startsWith("/analytics")) return { title: "Team", items: ["Who is blocked right now?", "What did the team finish this week?", "Which tasks are overdue?", "Which tasks are on hold?"] };
  if (path.startsWith("/chat")) return { title: "Chat", items: ["What did people ask me in chat today?", "Messages about the login crash", "Tasks due tomorrow for me", "What did I finish this week?"] };
  return { title: "For you", items: ["What's due today for me?", "What was decided in the last meeting?", "What is planned for the next release?", "What can you help me with?"] };
}
const pageName = (p: string) =>
  p === "/" ? "Dashboard" : (p.split("/")[1] ?? "").replace(/^\w/, (c) => c.toUpperCase()).replace("Notifications", "Inbox") || "Dashboard";

const TINTS = ["bg-blue-50 text-blue-700 dark:text-blue-300", "bg-violet-50 text-violet-700 dark:text-violet-300", "bg-rose-50 text-rose-700 dark:text-rose-300", "bg-amber-50 text-amber-800 dark:text-amber-300"];
const ICONS = ["◷", "‖", "✓", "★"];


export function AskPanelHost() {
  const { me } = useSession();
  const pathname = usePathname() ?? "/";
  const [open, setOpen] = useState(false);
  const [start, setStart] = useState<{ q?: string; voice?: boolean } | null>(null);

  useEffect(() => {
    if (!me) return;
    const onOpen = (e: Event) => {
      const d = ((e as CustomEvent).detail ?? {}) as { q?: string; voice?: boolean };
      setStart(d.q || d.voice ? { ...d } : null);
      setOpen(true);
    };
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "j") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener(ASK_EVENT, onOpen);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener(ASK_EVENT, onOpen);
      window.removeEventListener("keydown", onKey);
    };
  }, [me]);

  useEffect(() => markSeen(open), [open]);
  const { turns, fresh } = useThread();

  if (!me) return null;
  const hidden = pathname.startsWith("/meetings/") && (pathname.endsWith("/present") || pathname.endsWith("/print"));
  if (hidden) return null;
  return (
    <>
      {!open && (
        <EdgeTab
          key={pathname}
          questions={suggestionsFor(pathname).items}
          fresh={fresh}
          busy={turns.some((t) => t.loading)}
          onOpen={(q) => {
            setStart(q ? { q } : null);
            setOpen(true);
          }}
        />
      )}
      {open && <AskPanel pathname={pathname} start={start} onStarted={() => setStart(null)} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Hover timing: a pass over the edge does nothing, a short slip off him doesn't send him back. */
const PEEK_IN = 70;
const PEEK_QUESTIONS = 450;
const PEEK_OUT = 260;

/**
 * Closed: Jugnu peeks in from the right edge. Hover / focus: he steps out, opens his wings and
 * "Ask Jugnu · Ctrl J" opens beside him; staying a moment drops three questions for this page
 * below him — a click asks one straight away. Styles: .jugnu-dock in globals.css.
 */
export function EdgeTab({ onOpen, questions, fresh = false, busy = false }: { onOpen: (q?: string) => void; questions: string[]; fresh?: boolean; busy?: boolean }) {
  const [stage, setStage] = useState<0 | 1 | 2>(0); // resting | stepped out | with questions
  const timers = useRef<number[]>([]);
  const clear = () => {
    timers.current.forEach((t) => window.clearTimeout(t));
    timers.current = [];
  };
  useEffect(() => clear, []);
  const enter = () => {
    clear();
    timers.current = [
      window.setTimeout(() => setStage((s) => (s === 0 ? 1 : s)), PEEK_IN),
      window.setTimeout(() => setStage(2), PEEK_IN + PEEK_QUESTIONS),
    ];
  };
  const leave = () => {
    clear();
    timers.current = [window.setTimeout(() => setStage(0), PEEK_OUT)];
  };
  const asks = !fresh && !busy;
  const label = fresh ? "Your answer is ready" : busy ? "Looking it up…" : `Ask ${JUGNU}`;
  return (
    <div
      className={cn("jugnu-dock", stage > 0 && "jugnu-open", stage === 2 && asks && "jugnu-asks")}
      // Touch screens have no hover: a tap opens the panel.
      onPointerEnter={(e) => e.pointerType === "mouse" && enter()}
      onPointerLeave={(e) => e.pointerType === "mouse" && leave()}
      onFocus={(e) => e.target.matches(":focus-visible") && enter()}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && leave()}
    >
      <button type="button" onClick={() => onOpen()} aria-label={fresh ? `${JUGNU} — your answer is ready` : `Ask ${JUGNU}`} className="jugnu-pill">
        <span className="jugnu-label">
          <span>
            <b>{label}</b>
            {asks && (
              <span className="flex gap-1 pr-3">
                <kbd>Ctrl</kbd>
                <kbd>J</kbd>
              </span>
            )}
          </span>
        </span>
        <span className="relative grid shrink-0 place-items-center">
          <JugnuAvatar size={38} mood={fresh ? "happy" : busy ? "thinking" : "idle"} />
          {fresh && <span className="absolute -left-0.5 top-0 h-2.5 w-2.5 rounded-full bg-rose-500 ring-2 ring-surface" aria-hidden />}
        </span>
      </button>
      {asks && (
        <div className="jugnu-questions">
          {questions.slice(0, 3).map((q, i) => (
            <button key={q} type="button" onClick={() => onOpen(q)} style={{ "--i": i } as CSSProperties}>
              {q}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function AskPanel({ pathname, start, onStarted, onClose }: { pathname: string; start: { q?: string; voice?: boolean } | null; onStarted: () => void; onClose: () => void }) {
  const { toast } = useToast();
  const { me } = useSession();
  const { turns } = useThread();
  const panel = useRef<HTMLElement>(null);
  const [q, setQ] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const busy = turns.some((t) => t.loading);

  useEffect(() => {
    requestAnimationFrame(() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight }));
  }, [turns]);

  useEffect(() => {
    box.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // The phone's Back button / back gesture (and the browser's Back) closes the panel instead of
  // leaving the page: opening adds one history entry; closing any other way takes it off again.
  // Not the shared modal hook — that locks the page scroll and traps focus, and on wide screens the
  // page stays usable next to the panel.
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);
  // strip: the close came from a click outside, which may be a link starting a navigation — a
  // history.back() then could land AFTER that navigation and undo it. Just drop our marker instead.
  const hist = useRef<{ pushed: boolean; undo: number | null; strip: boolean }>({ pushed: false, undo: null, strip: false });
  useEffect(() => {
    const h = hist.current;
    const mine = () => (window.history.state as { __ask?: boolean } | null)?.__ask === true;
    if (h.undo !== null) {
      // Remounted at once (React's dev double effect): keep the entry.
      window.clearTimeout(h.undo);
      h.undo = null;
    } else if (!h.pushed) {
      const prev = window.history.state;
      window.history.pushState({ ...(prev && typeof prev === "object" ? prev : {}), __ask: true }, "");
      h.pushed = true;
    }
    const onPop = () => {
      if (mine()) return; // a dialog opened above the panel was closed: stay open
      h.pushed = false;
      closeRef.current();
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      // Closed from the panel (✕, Esc, outside click) while our entry is on top: step back over it.
      // A link that navigated has replaced the entry already — history is left alone then.
      h.undo = window.setTimeout(() => {
        h.undo = null;
        if (h.pushed && mine()) {
          if (h.strip) {
            const { __ask: _a, ...rest } = window.history.state as Record<string, unknown>;
            window.history.replaceState(rest, "");
          } else window.history.back();
        }
        h.pushed = false;
        h.strip = false;
      }, 0);
    };
  }, []);

  // A click anywhere outside closes it (wide screens; on phones it covers the page). A question
  // already asked keeps going — its answer is here on reopening. Not while recording a question.
  const listeningRef = useRef(false);
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (listeningRef.current || !window.matchMedia("(min-width: 1024px)").matches) return;
      const el = e.target as Element | null;
      if (!el || panel.current?.contains(el)) return;
      // Toasts, menus and dialogs opened from inside the panel live in portals: leave them alone.
      if (el.closest("[role=dialog], [role=menu], [role=listbox], [aria-live]")) return;
      hist.current.strip = true;
      onClose();
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [onClose]);

  const ask = (question: string) => {
    if (question.trim().length < 3) return;
    setQ("");
    void askQuestion(question);
  };

  /* Voice: English, Gujarati or Hindi; the server writes the question down and answers it. */
  const [voiceOk] = useState(() => canRecordVoice());
  const finish = useRef<() => void>(() => {});
  const voice = useVoiceRecorder(() => finish.current());
  const listening = voice.state !== "idle";
  useEffect(() => {
    listeningRef.current = listening;
  }, [listening]);
  const sendVoice = async () => {
    const file = await voice.stop();
    if (!file) return toast("That was too short — hold on and ask again.", "error");
    void askByVoice(file);
  };
  useEffect(() => {
    finish.current = () => void sendVoice();
  });
  const startVoice = async () => {
    const err = await voice.start();
    if (err) toast(err, "error");
  };

  // Opened with a question (from search) or straight into listening.
  useEffect(() => {
    if (!start) return;
    if (start.q) void askQuestion(start.q);
    else if (start.voice && voiceOk) void startVoice();
    onStarted();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [start]);

  const sug = suggestionsFor(pathname);
  const first = me?.first_name?.trim().split(/\s+/)[0];
  const hello = first ? `Hello, ${first}` : "Hello";
  const empty = turns.length === 0;

  return (
    <section
      ref={panel}
      aria-label={JUGNU}
      className="ask-slide fixed inset-0 z-[60] flex animate-fade-in flex-col overflow-hidden bg-surface pb-[env(safe-area-inset-bottom)] motion-reduce:animate-none lg:inset-y-0 lg:left-auto lg:right-0 lg:w-[420px] lg:animate-none lg:rounded-l-2xl lg:border-l lg:border-line lg:shadow-[-24px_0_60px_rgba(28,28,26,.12)] lg:ring-1 lg:ring-ink/5"
    >
      <div className="ask-grad h-[3px] shrink-0" aria-hidden />
      <header className="flex shrink-0 items-center gap-2.5 px-4 pb-2 pt-3 sm:pl-5">
        <span className="jugnu-wave grid shrink-0 place-items-center"><JugnuAvatar size={30} mood={turns.some((t) => t.loading) ? "thinking" : "idle"} /></span>
        <span className="min-w-0 flex-1 leading-tight">
          <span className="block truncate text-[15px] font-semibold text-ink">{JUGNU}</span>
          <span className="block truncate text-[11.5px] text-ink-subtle">{turns.some((t) => t.loading) ? "Looking it up…" : "Your FactoTasks helper"}</span>
        </span>
        {!empty && (
          <button type="button" onClick={() => setThread(() => [])} className="h-8 shrink-0 rounded-full border border-line px-3 text-[12.5px] font-medium text-ink-muted hover:bg-canvas hover:text-ink">
            New chat
          </button>
        )}
        <button type="button" onClick={onClose} aria-label="Close" title="Close (Esc)" className="tap grid h-9 w-9 shrink-0 place-items-center rounded-[10px] text-ink-muted hover:bg-canvas hover:text-ink">
          <IconX size={18} />
        </button>
      </header>

      <div ref={scroller} className="scroll-quiet min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4">
        {empty ? (
          <div className="flex flex-col">
            <div className="ask-rise pb-5 pt-3">
              <span className="jugnu-wave mb-3 inline-grid"><JugnuAvatar size={52} mood="happy" /></span>
              <div className="ask-gtext text-[28px] font-semibold leading-tight tracking-[-0.02em]">{hello}</div>
              <div className="mt-0.5 text-[20px] font-medium tracking-[-0.01em] text-ink-subtle">I&apos;m {JUGNU} — what do you want to know?</div>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              {sug.items.map((s, i) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => void ask(s)}
                  style={{ animationDelay: `${60 + i * 50}ms` }}
                  className="ask-rise flex min-h-[96px] flex-col justify-between gap-2.5 rounded-2xl border border-line bg-surface p-3.5 text-left text-[13.5px] leading-snug text-ink transition-colors hover:border-violet-300 hover:bg-violet-50/50"
                >
                  <span>{s}</span>
                  <span className={cn("grid h-7 w-7 place-items-center rounded-full text-[13px]", TINTS[i % TINTS.length])} aria-hidden>{ICONS[i % ICONS.length]}</span>
                </button>
              ))}
            </div>
            <p className="mt-4 text-[12px] text-ink-subtle">Only what you can already open · English · ગુજરાતી · हिंदी</p>
          </div>
        ) : (
          <div className="flex flex-col gap-5">
            {turns.map((t) => (
              <TurnView key={t.id} t={t} onAsk={(s) => void ask(s)} onClose={onClose} />
            ))}
          </div>
        )}
      </div>

      <footer className="shrink-0 px-3 pb-4 pt-2 sm:px-4">
        <div className={cn("ask-ring rounded-[22px] p-[1.5px]", (busy || listening) && "ask-ring-fast")}>
        <div className="rounded-[20.5px] bg-surface px-3.5 pb-2 pt-3">
          {listening ? (
            <div className="flex h-[44px] items-center gap-2 text-[13.5px] text-ink">
              <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-red-500" aria-hidden />
              Listening… {voiceTime(voice.seconds)}
              <button type="button" onClick={() => voice.cancel()} className="ml-auto text-[12.5px] text-ink-muted hover:text-ink">Cancel</button>
            </div>
          ) : (
            <textarea
              ref={box}
              rows={2}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (!busy) void ask(q);
                }
              }}
              placeholder={`Ask ${JUGNU} about ${pageName(pathname) === "Dashboard" ? "tasks, meetings, releases" : pageName(pathname).toLowerCase() + ", tasks, meetings"}…`}
              aria-label="Your question"
              className="block w-full resize-none bg-transparent text-[14.5px] leading-snug text-ink outline-none placeholder:text-ink-subtle"
            />
          )}
          <div className="mt-1 flex items-center gap-2">
            <span className="truncate text-[11.5px] text-ink-subtle">Enter to ask · Ctrl J</span>
            {voiceOk && (
              <button
                type="button"
                onClick={() => (listening ? void sendVoice() : void startVoice())}
                aria-label={listening ? "Done — ask" : "Ask by voice"}
                title={listening ? "Done — ask" : "Ask by voice"}
                className={cn("ml-auto grid h-9 w-9 shrink-0 place-items-center rounded-full", listening ? "bg-violet-600 text-white" : "bg-canvas text-ink-muted hover:text-ink")}
              >
                <IconMic size={15} />
              </button>
            )}
            {!listening && (
              <button
                type="button"
                disabled={busy || q.trim().length < 3}
                onClick={() => void ask(q)}
                aria-label="Ask"
                className={cn("grid h-9 w-9 shrink-0 place-items-center rounded-full bg-ink text-on-ink transition-opacity disabled:opacity-30", !voiceOk && "ml-auto")}
              >
                <IconSend size={14} />
              </button>
            )}
          </div>
        </div>
        </div>
      </footer>
    </section>
  );
}

function TurnView({ t, onAsk, onClose }: { t: Turn; onAsk: (q: string) => void; onClose: () => void }) {
  const r = t.result;
  // Phones: the panel covers the page, so following a link closes it.
  const follow = () => {
    if (window.matchMedia("(max-width: 1023px)").matches) onClose();
  };
  const row = "flex items-center gap-2.5 px-3 py-2.5 text-[13px] text-ink hover:bg-canvas";
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex justify-end">
        <div className="ask-rise max-w-[85%] break-words rounded-[18px] rounded-br-[4px] bg-canvas px-3.5 py-2.5 text-[14px] text-ink">{t.q}</div>
      </div>
      <div className="flex gap-2.5">
        <JugnuAvatar size={26} follow={false} mood={t.loading ? "thinking" : r && !revealed.has(t.id) ? "happy" : "idle"} className="mt-0.5" />
        <div className="flex min-w-0 flex-1 flex-col gap-2.5">
          {t.loading ? (
            <Thinking q={t.q} />
          ) : t.error ? (
            <div className="flex flex-col items-start gap-1.5">
              <p className="text-[13px] text-red-600 dark:text-red-400">{t.error}</p>
              {t.q !== "(voice)" && t.q !== "…" && (
                <button type="button" onClick={() => onAsk(t.q)} className="text-[12.5px] font-medium text-ink-muted underline-offset-2 hover:text-ink hover:underline">Try again</button>
              )}
            </div>
          ) : r ? (
            <>
              <RevealText id={t.id} text={r.answer} className="whitespace-pre-line break-words text-[14.5px] leading-relaxed text-ink" />
              {!!r.tasks?.length && (
                <div className="ask-rise overflow-hidden rounded-2xl border border-line divide-y divide-line [animation-delay:120ms]">
                  {r.tasks.slice(0, 8).map((tk) => (
                    <Link key={tk.id} href={`/tasks/${tk.id}`} onClick={follow} className={row}>
                      <span className="shrink-0 text-[12px] font-semibold tabular-nums text-ink-subtle">{taskRef(tk.number)}</span>
                      <span className="min-w-0 flex-1 break-words leading-snug">{tk.title}</span>
                      <StatusBadge status={tk.status} className="shrink-0" />
                    </Link>
                  ))}
                  {r.tasks.length > 8 && <div className="px-3 py-2 text-[12px] text-ink-muted">+{r.tasks.length - 8} more</div>}
                </div>
              )}
              {!!r.moments?.length && (
                <div className="ask-rise overflow-hidden rounded-2xl border border-line divide-y divide-line [animation-delay:120ms]">
                  {r.moments.slice(0, 5).map((m) => (
                    <div key={`${m.recording_id}-${m.at}`} className="flex items-center">
                    <button type="button" onClick={() => openMoment(m.recording_id, m.at)} className={cn(row, "min-w-0 flex-1 text-left")} title="Play here — closing the player brings you back">
                      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-canvas text-ink-muted ring-1 ring-line"><IconPlay size={11} /></span>
                      <span className="min-w-0 flex-1">
                        <span className="block break-words font-medium leading-snug">{m.topic}</span>
                        <span className="block break-words text-[12px] text-ink-muted">
                          {m.meeting_title ?? m.recording_name} · at {clockLabel(m.at)}
                        </span>
                      </span>
                    </button>
                    <ShareMomentButton m={{ recordingId: m.recording_id, at: m.at, title: m.topic }} className="mr-2.5" />
                    </div>
                  ))}
                </div>
              )}
              {!!r.meetings?.length && (
                <div className="ask-rise overflow-hidden rounded-2xl border border-line divide-y divide-line [animation-delay:120ms]">
                  {r.meetings.slice(0, 5).map((m) => (
                    <Link key={m.id} href={`/meetings/${m.id}`} onClick={follow} className={row}>
                      <IconCalendar size={15} className="shrink-0 text-ink-muted" />
                      <span className="min-w-0 flex-1">
                        <span className="block break-words font-medium leading-snug">{m.title}</span>
                        <span className="block break-words text-[12px] text-ink-muted">
                          {fmtDateTime(m.held_at)}
                          {m.points.length ? ` · ${m.points.length} point${m.points.length > 1 ? "s" : ""}` : ""}
                        </span>
                      </span>
                    </Link>
                  ))}
                </div>
              )}
              {!!r.releases?.length && (
                <div className="ask-rise overflow-hidden rounded-2xl border border-line divide-y divide-line [animation-delay:120ms]">
                  {r.releases.slice(0, 6).map((v) => (
                    <Link key={v.id} href={`/apps/${v.app_id}?tab=releases`} onClick={follow} className={row}>
                      <PlatformGlyph platform={v.platform} size={15} />
                      <span className="min-w-0 flex-1">
                        <span className="block break-words font-medium leading-snug">{v.app} {v.version}</span>
                        <span className="block text-[12px] text-ink-muted">{RELEASE_STATUS_META[v.status]?.label ?? v.status}{v.released_at ? ` on ${istDate(v.released_at)}` : v.planned_date ? `${v.status === "planned" ? "" : ", planned"} for ${istDate(`${v.planned_date}T06:00:00Z`)}` : ""}</span>
                      </span>
                    </Link>
                  ))}
                </div>
              )}
              {!!r.messages?.length && (
                <div className="ask-rise overflow-hidden rounded-2xl border border-line divide-y divide-line [animation-delay:120ms]">
                  {r.messages.slice(0, 5).map((m) => (
                    <Link key={m.id} href={m.parent_id && !m.also_in_chat ? `/chat/${m.chat_id}?thread=${m.parent_id}` : `/chat/${m.chat_id}?m=${m.seq}`} onClick={follow} className={row}>
                      <IconChat size={15} className="shrink-0 text-ink-muted" />
                      <span className="min-w-0 flex-1 truncate">{m.body}</span>
                      <span className="shrink-0 text-[11.5px] text-ink-subtle">{fmtDateTime(m.created_at)}</span>
                    </Link>
                  ))}
                </div>
              )}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** While asking: what it is doing, and shimmering lines where the answer will be. */
/** Steps that follow the question (tasks / meetings / recordings / chat / releases), worded a little
 *  differently each time so the wait never reads the same twice. */
function thinkingSteps(q: string): string[] {
  const t = q.toLowerCase();
  const pick = (...xs: string[]) => xs[Math.floor(Math.random() * xs.length)];
  const where = /record|video|discuss|said|kahyu|kidhu|bola|moment/.test(t) ? pick("Listening back through recordings", "Scanning what was discussed", "Finding the moment in the recordings")
    : /^(hi|hello|hey|thanks|thank you)\b/.test(t) ? pick("Saying hello", "Thinking of a reply")
    : /^how (do|can|to)\b|where is|kevi rite|kaise/.test(t) ? pick("Looking in the help pages", "Finding the steps")
    : /rating|review|crash|complain/.test(t) ? pick("Reading the store reviews", "Checking the app's ratings")
    : /meeting|mom|decid|decision/.test(t) ? pick("Looking through your meetings", "Opening the meeting notes", "Checking what was decided")
    : /chat|message|msg|group/.test(t) ? pick("Searching your chats", "Reading through messages", "Looking in your groups")
    : /release|version|live|store|play store|app store/.test(t) ? pick("Checking the releases", "Looking at versions and dates", "Reading the release log")
    : /task|due|overdue|hold|pending|finish/.test(t) ? pick("Searching your tasks", "Going through the task list")
    : pick("Looking in tasks, meetings and recordings", "Searching everywhere you can open");
  const detail = /how many|count|kitna|ketla/.test(t) ? pick("Counting them up", "Adding up the numbers")
    : /who|kon|kaun/.test(t) ? pick("Checking who did what", "Matching people to tasks")
    : /when|kyare|kab|date/.test(t) ? pick("Lining up the dates", "Checking when it happened")
    : pick("Keeping only what you can open", "Picking the best matches", "Sorting by what matters");
  return [pick("Understanding your question", "Reading your question", "Working out what you mean"), where, detail, pick("Writing the answer", "Putting it together", "Almost there")];
}

/** The wait: a checklist that ticks itself off (tied to the question), a live timer once it is slow,
 *  and shimmer lines below. */
function Thinking({ q }: { q: string }) {
  const [steps] = useState(() => thinkingSteps(q));
  const [step, setStep] = useState(0);
  const [secs, setSecs] = useState(0);
  useEffect(() => {
    const at = [700, 1900, 3600];
    const timers = at.map((ms, i) => window.setTimeout(() => setStep(i + 1), ms));
    const tick = window.setInterval(() => setSecs((x) => x + 1), 1000);
    return () => {
      timers.forEach((x) => window.clearTimeout(x));
      window.clearInterval(tick);
    };
  }, []);
  return (
    <div className="flex flex-col gap-3 pt-0.5">
      <ol className="flex flex-col gap-1.5">
        {steps.map((label, i) => {
          if (i > step) return null;
          const done = i < step;
          return (
            <li key={i} className="ask-rise flex min-w-0 items-center gap-2 text-[13px]">
              {done ? (
                <span className="ask-pop grid h-4 w-4 shrink-0 place-items-center rounded-full bg-emerald-500 text-white"><IconCheck size={10} /></span>
              ) : (
                <span className="relative grid h-4 w-4 shrink-0 place-items-center">
                  <span className="absolute inset-0 animate-ping rounded-full bg-[#9b72cb]/40 motion-reduce:animate-none" />
                  <span className="h-2 w-2 rounded-full bg-[#9b72cb]" />
                </span>
              )}
              <span data-nowrap className={cn("min-w-0 truncate", done ? "text-ink-subtle" : "ask-gtext font-medium")}>{label}{done ? "" : "…"}</span>
              {!done && i === steps.length - 1 && secs >= 5 && <span className="shrink-0 tabular-nums text-[11.5px] text-ink-subtle">{secs}s</span>}
            </li>
          );
        })}
      </ol>
      <div className="flex flex-col gap-2">
        <div className="ask-shim h-3 w-full" />
        <div className="ask-shim h-3 w-[86%] [animation-delay:150ms]" />
        <div className="ask-shim h-3 w-[58%] [animation-delay:300ms]" />
      </div>
    </div>
  );
}

/** Answers write themselves in, word by word — only the first time a turn is shown. */
const revealed = new Set<number>();
function RevealText({ id, text, className }: { id: number; text: string; className?: string }) {
  const [animate] = useState(() => !revealed.has(id));
  useEffect(() => {
    revealed.add(id);
  }, [id]);
  if (!animate) return <p className={className}>{text}</p>;
  const parts = text.split(/(\s+)/);
  let w = 0;
  return (
    <p className={className}>
      {parts.map((p, i) => {
        if (/^\s+$/.test(p)) return p; // spaces and line breaks as they are
        const d = Math.min(w++, 60) * 28;
        return <span key={i} className="ask-word" style={{ animationDelay: `${d}ms` }}>{p}</span>;
      })}
    </p>
  );
}
