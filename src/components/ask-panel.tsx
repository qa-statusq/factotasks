"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/cn";
import { postJson } from "@/lib/http";
import { useSession } from "@/components/providers/session-provider";
import { useToast } from "@/components/ui/toast";
import { Spinner } from "@/components/ui/misc";
import { StatusBadge } from "@/components/ui/task-chips";
import { IconMic, IconPlay, IconSend, IconSparkle, IconX, IconCalendar, IconChat } from "@/components/ui/icons";
import { canRecordVoice, useVoiceRecorder, voiceTime } from "@/components/chat/voice-note";
import { clockLabel, type AskResult } from "@/lib/ask";
import { taskRef } from "@/lib/domain";
import { fmtDateTime } from "@/lib/time";

/**
 * "Ask": a slim tab on the right edge of every page (compact; slides out on hover) opens a side panel
 * that answers questions about tasks, meetings, recordings and chat — only what the asker may open.
 * The page stays usable beside it on wide screens; on phones the panel covers the screen.
 */

const ASK_EVENT = "ft:ask";
const STORE = "ft_ask_thread";
type Turn = { id: number; q: string; loading?: boolean; result?: AskResult; error?: string };

export function openAskPanel(opts: { q?: string; voice?: boolean } = {}) {
  window.dispatchEvent(new CustomEvent(ASK_EVENT, { detail: opts }));
}

/** Suggestions fit the page you're on. */
function suggestionsFor(path: string): { title: string; items: string[] } {
  if (path.startsWith("/releases") || path.startsWith("/apps")) return { title: "Releases", items: ["What's left for the next release?", "When did the last version go live on Android?", "Which fixes shipped this month?", "Which tasks are on hold?"] };
  if (path.startsWith("/meetings") || path.startsWith("/recordings") || path.startsWith("/decisions")) return { title: "Meetings", items: ["What was decided in the last meeting?", "Who took action items last week?", "When did we discuss the 5 star rating?", "Which meeting tasks are still open?"] };
  if (path.startsWith("/team") || path.startsWith("/analytics")) return { title: "Team", items: ["Who is blocked right now?", "What did the team finish this week?", "Which tasks are overdue?", "Which tasks are on hold?"] };
  if (path.startsWith("/chat")) return { title: "Chat", items: ["What did people ask me in chat today?", "Messages about the login crash", "Tasks due tomorrow for me", "What did I finish this week?"] };
  return { title: "For you", items: ["What's due today for me?", "What did I finish this week?", "Which tasks are on hold?", "What was decided in the last meeting?"] };
}
const pageName = (p: string) =>
  p === "/" ? "Dashboard" : (p.split("/")[1] ?? "").replace(/^\w/, (c) => c.toUpperCase()).replace("Notifications", "Inbox") || "Dashboard";

const momentHref = (recId: string, at: number) => `/recordings?play=${recId}&t=${Math.max(0, Math.floor(at - 3))}`;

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

  if (!me) return null;
  const hidden = pathname.startsWith("/meetings/") && (pathname.endsWith("/present") || pathname.endsWith("/print"));
  if (hidden) return null;
  return (
    <>
      {!open && <EdgeTab onOpen={() => setOpen(true)} />}
      {open && <AskPanel pathname={pathname} start={start} onStarted={() => setStart(null)} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Compact: a violet sliver on the right edge (sparkle only); hover / focus slides the whole tab out. */
export function EdgeTab({ onOpen }: { onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      title="Ask anything (Ctrl J)"
      aria-label="Ask anything"
      className={cn(
        "group fixed right-0 top-[42%] z-30 flex h-[88px] w-10 translate-x-[20px] items-center rounded-l-xl bg-violet-600 text-white shadow-[-3px_3px_12px_rgba(124,58,237,.30)] outline-none transition-transform duration-200 ease-out hover:translate-x-0 focus-visible:translate-x-0 motion-reduce:transition-none",
        // Touch screens have no hover: a slightly wider, still slim tab.
        "[@media(hover:none)]:h-14 [@media(hover:none)]:translate-x-[14px]",
      )}
    >
      <span className="flex w-5 shrink-0 justify-center group-hover:hidden group-focus-visible:hidden [@media(hover:none)]:w-[26px]">
        <IconSparkle size={13} />
      </span>
      <span className="hidden w-10 flex-col items-center gap-1.5 group-hover:flex group-focus-visible:flex">
        <IconSparkle size={16} />
        <span className="rotate-180 text-[11.5px] font-semibold tracking-wide [writing-mode:vertical-rl]">Ask</span>
      </span>
    </button>
  );
}

export function AskPanel({ pathname, start, onStarted, onClose }: { pathname: string; start: { q?: string; voice?: boolean } | null; onStarted: () => void; onClose: () => void }) {
  const { toast } = useToast();
  const [turns, setTurns] = useState<Turn[]>(() => {
    try {
      return (JSON.parse(sessionStorage.getItem(STORE) ?? "[]") as Turn[]).filter((t) => !t.loading);
    } catch {
      return [];
    }
  });
  const [q, setQ] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const busy = turns.some((t) => t.loading);

  useEffect(() => {
    try {
      sessionStorage.setItem(STORE, JSON.stringify(turns.filter((t) => !t.loading).slice(-12)));
    } catch {}
    requestAnimationFrame(() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight }));
  }, [turns]);

  useEffect(() => {
    box.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const ask = useCallback(async (question: string) => {
    const text = question.trim();
    if (text.length < 3) return;
    const id = ++seq.current + Date.now();
    setTurns((ts) => [...ts, { id, q: text, loading: true }]);
    setQ("");
    const r = await postJson<AskResult & { error?: string }>("/api/ask", { q: text }, "POST", 45_000);
    setTurns((ts) =>
      ts.map((t) =>
        t.id !== id ? t
          : r.ok && r.data?.answer ? { id, q: text, result: r.data }
          : { id, q: text, error: r.status === 0 ? "Couldn't reach the server — check your connection." : r.data?.error || "Couldn't answer that just now — try again." },
      ),
    );
  }, []);

  /* Voice: English, Gujarati or Hindi; the server writes the question down and answers it. */
  const [voiceOk] = useState(() => canRecordVoice());
  const finish = useRef<() => void>(() => {});
  const voice = useVoiceRecorder(() => finish.current());
  const listening = voice.state !== "idle";
  const sendVoice = async () => {
    const file = await voice.stop();
    if (!file) return toast("That was too short — hold on and ask again.", "error");
    const id = ++seq.current + Date.now();
    setTurns((ts) => [...ts, { id, q: "…", loading: true }]);
    try {
      const res = await fetch("/api/ask/voice", { method: "POST", headers: { "Content-Type": file.type || "audio/webm" }, body: file });
      const data = (await res.json().catch(() => ({}))) as AskResult & { heard?: string; error?: string };
      setTurns((ts) => ts.map((t) => (t.id !== id ? t : res.ok && data.answer ? { id, q: data.heard || "(voice)", result: data } : { id, q: data.heard || "(voice)", error: data.error || "Couldn't answer that just now — try again." })));
    } catch {
      setTurns((ts) => ts.map((t) => (t.id !== id ? t : { id, q: "(voice)", error: "Couldn't reach the server — check your connection." })));
    }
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
    if (start.q) void ask(start.q);
    else if (start.voice && voiceOk) void startVoice();
    onStarted();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [start]);

  const sug = suggestionsFor(pathname);
  const empty = turns.length === 0;

  return (
    <section
      aria-label="Ask"
      className="fixed inset-0 z-[60] flex animate-fade-in flex-col bg-surface pb-[env(safe-area-inset-bottom)] motion-reduce:animate-none lg:inset-y-0 lg:left-auto lg:right-0 lg:w-[400px] lg:border-l lg:border-line lg:shadow-[-20px_0_50px_rgba(0,0,0,.10)]"
    >
      <header className="flex shrink-0 items-center gap-2.5 border-b border-line px-4 py-3">
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px] bg-violet-50 text-violet-600 dark:text-violet-300">
          <IconSparkle size={17} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[14.5px] font-semibold text-ink">Ask</div>
          <div className="truncate text-[11.5px] text-ink-muted">English · ગુજરાતી · हिंदी — type or speak</div>
        </div>
        {!empty && (
          <button type="button" onClick={() => setTurns([])} className="h-8 shrink-0 rounded-lg border border-line px-2.5 text-[12.5px] font-medium text-ink-muted hover:bg-canvas hover:text-ink">
            New
          </button>
        )}
        <button type="button" onClick={onClose} aria-label="Close" title="Close (Esc)" className="tap grid h-9 w-9 shrink-0 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink">
          <IconX size={18} />
        </button>
      </header>

      <div ref={scroller} className="scroll-quiet min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4">
        {empty ? (
          <div className="flex flex-col gap-4">
            <div>
              <div className="text-[17px] font-semibold text-ink">What do you want to know?</div>
              <p className="mt-0.5 text-[12.5px] text-ink-muted">Tasks, releases, meetings and chat — only what you can already open.</p>
            </div>
            <div className="text-[11.5px] font-semibold text-ink-subtle">Suggested on {pageName(pathname)}</div>
            <div className="grid grid-cols-2 gap-2">
              {sug.items.map((s) => (
                <button key={s} type="button" onClick={() => void ask(s)} className="rounded-xl border border-line bg-surface p-3 text-left text-[13px] leading-snug text-ink transition-colors hover:border-violet-300 hover:bg-violet-50/60">
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-5">
            {turns.map((t) => (
              <TurnView key={t.id} t={t} onAsk={(s) => void ask(s)} onClose={onClose} />
            ))}
          </div>
        )}
      </div>

      <footer className="shrink-0 border-t border-line p-3">
        <div className={cn("rounded-2xl border-[1.5px] bg-surface px-3 pb-2 pt-2.5 transition-colors", listening ? "border-violet-500" : "border-violet-200 focus-within:border-violet-400 dark:border-violet-800")}>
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
              placeholder={`Ask about ${pageName(pathname) === "Dashboard" ? "tasks, meetings, releases" : pageName(pathname).toLowerCase() + ", tasks, meetings"}…`}
              aria-label="Your question"
              className="block w-full resize-none bg-transparent text-[14px] leading-snug text-ink outline-none placeholder:text-ink-subtle"
            />
          )}
          <div className="mt-1 flex items-center gap-2">
            <span className="truncate text-[11px] text-ink-subtle">Enter to ask · Ctrl J opens · Esc closes</span>
            {voiceOk && (
              <button
                type="button"
                onClick={() => (listening ? void sendVoice() : void startVoice())}
                aria-label={listening ? "Done — ask" : "Ask by voice"}
                title={listening ? "Done — ask" : "Ask by voice"}
                className={cn("ml-auto grid h-8 w-8 shrink-0 place-items-center rounded-[10px]", listening ? "bg-violet-600 text-white" : "bg-violet-50 text-violet-700 hover:bg-violet-100 dark:text-violet-300")}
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
                className={cn("grid h-8 w-8 shrink-0 place-items-center rounded-[10px] bg-ink text-on-ink disabled:opacity-40", !voiceOk && "ml-auto")}
              >
                <IconSend size={14} />
              </button>
            )}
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
        <div className="max-w-[85%] break-words rounded-[14px] rounded-br-[4px] bg-canvas px-3 py-2 text-[13.5px] text-ink ring-1 ring-line">{t.q}</div>
      </div>
      <div className="flex gap-2.5">
        <span className="mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-lg bg-violet-50 text-violet-600 dark:text-violet-300">
          <IconSparkle size={13} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-2.5">
          {t.loading ? (
            <div className="flex items-center gap-2 py-1 text-[13px] text-ink-muted">
              <Spinner className="h-3.5 w-3.5" /> Looking…
            </div>
          ) : t.error ? (
            <div className="flex flex-col items-start gap-1.5">
              <p className="text-[13px] text-red-600 dark:text-red-400">{t.error}</p>
              {t.q !== "(voice)" && t.q !== "…" && (
                <button type="button" onClick={() => onAsk(t.q)} className="text-[12.5px] font-medium text-ink-muted underline-offset-2 hover:text-ink hover:underline">Try again</button>
              )}
            </div>
          ) : r ? (
            <>
              <p className="whitespace-pre-line break-words text-[13.5px] leading-relaxed text-ink">{r.answer}</p>
              {!!r.tasks?.length && (
                <div className="overflow-hidden rounded-xl border border-line divide-y divide-line">
                  {r.tasks.slice(0, 8).map((tk) => (
                    <Link key={tk.id} href={`/tasks/${tk.id}`} onClick={follow} className={row}>
                      <span className="shrink-0 text-[12px] font-semibold tabular-nums text-ink-subtle">{taskRef(tk.number)}</span>
                      <span className="min-w-0 flex-1 truncate">{tk.title}</span>
                      <StatusBadge status={tk.status} className="shrink-0" />
                    </Link>
                  ))}
                  {r.tasks.length > 8 && <div className="px-3 py-2 text-[12px] text-ink-muted">+{r.tasks.length - 8} more</div>}
                </div>
              )}
              {!!r.moments?.length && (
                <div className="overflow-hidden rounded-xl border border-line divide-y divide-line">
                  {r.moments.slice(0, 5).map((m) => (
                    <Link key={`${m.recording_id}-${m.at}`} href={momentHref(m.recording_id, m.at)} onClick={follow} className={row}>
                      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-canvas text-ink-muted ring-1 ring-line"><IconPlay size={11} /></span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{m.topic}</span>
                        <span className="block truncate text-[12px] text-ink-muted">
                          {m.meeting_title ?? m.recording_name} · at {clockLabel(m.at)}
                        </span>
                      </span>
                    </Link>
                  ))}
                </div>
              )}
              {!!r.meetings?.length && (
                <div className="overflow-hidden rounded-xl border border-line divide-y divide-line">
                  {r.meetings.slice(0, 5).map((m) => (
                    <Link key={m.id} href={`/meetings/${m.id}`} onClick={follow} className={row}>
                      <IconCalendar size={15} className="shrink-0 text-ink-muted" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{m.title}</span>
                        <span className="block truncate text-[12px] text-ink-muted">
                          {fmtDateTime(m.held_at)}
                          {m.points.length ? ` · ${m.points.length} point${m.points.length > 1 ? "s" : ""}` : ""}
                        </span>
                      </span>
                    </Link>
                  ))}
                </div>
              )}
              {!!r.messages?.length && (
                <div className="overflow-hidden rounded-xl border border-line divide-y divide-line">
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
