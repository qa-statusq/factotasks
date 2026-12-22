"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { openMoment } from "@/components/moment-player";
import { JUGNU, JugnuAvatar } from "@/components/jugnu";
import { createPortal } from "react-dom";
import { usePathname, useRouter } from "next/navigation";
import { cn } from "@/lib/cn";
import { useCachedFetch } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { fmtBytes } from "@/lib/format";
import { useSession } from "@/components/providers/session-provider";
import { closeForNavigation, useModalChrome } from "@/components/ui/use-modal-chrome";
import { useToast } from "@/components/ui/toast";
import { Spinner } from "@/components/ui/misc";
import { IconApps, IconCalendar, IconChat, IconFile, IconMic, IconPlay, IconSearch, IconSend, IconSparkle, IconUser, IconUsers, IconX } from "@/components/ui/icons";
import { canRecordVoice, useVoiceRecorder, voiceTime } from "@/components/chat/voice-note";
import { prefetchChat, refreshList, searchFiles, searchMessages, useChatStore, type ChatFileHit } from "@/lib/chat/client";
import { openInDock } from "@/lib/chat/dock";
import { chatTitle, type ChatMessage, type ChatSummary } from "@/lib/chat/types";
import type { TaskCard, UserBrief } from "@/lib/types";
import { clockLabel, looksLikeQuestion, type AskMeeting, type AskMessage, type AskMoment, type AskResult } from "@/lib/ask";
import { PRIORITY_META, STATUS_META, taskRef } from "@/lib/domain";
import { fmtDateTime, fmtYmd } from "@/lib/time";
import { flatBody } from "@/lib/chat/moment";
import { ChatAvatar, listTime, previewText } from "@/components/chat/chat-ui";
import { Snippet } from "@/components/chat/conversation";
import { openAskPanel } from "@/components/ask-panel";

type Filter = "all" | "ask" | "dm" | "group" | "app" | "messages" | "files";
const ASK_FILTER = { value: "ask" as Filter, label: "Ask", icon: <IconSparkle size={16} /> };
const FILTERS: { value: Filter; label: string; icon: React.ReactNode }[] = [
  { value: "all", label: "Everything", icon: <IconSearch size={16} /> },
  { value: "dm", label: "People", icon: <IconUser size={16} /> },
  { value: "group", label: "Groups", icon: <IconUsers size={16} /> },
  { value: "app", label: "Apps", icon: <IconApps size={16} /> },
  { value: "messages", label: "Messages", icon: <IconChat size={16} /> },
  { value: "files", label: "Files", icon: <IconFile size={16} /> },
];

type Person = UserBrief & { title?: string | null };
type Item =
  | { key: string; type: "chat"; chat: ChatSummary }
  | { key: string; type: "person"; user: Person }
  | { key: string; type: "message"; m: AskMessage }
  | { key: string; type: "file"; f: ChatFileHit }
  | { key: string; type: "ask" }
  | { key: string; type: "task"; t: TaskCard }
  | { key: string; type: "meeting"; mt: AskMeeting }
  | { key: string; type: "moment"; mo: AskMoment };
type Section = { title: string; items: Item[]; loading?: boolean };

const OPEN_EVENT = "ft:chat-search";

export const ASK_EXAMPLES = ["What did I finish this week?", "Which tasks are on hold?", "When did we discuss the 5 star rating?", "What was decided in the last meeting?", "Tasks due tomorrow for me"];

/** Where a recording moment opens: the Recordings screen plays it from that second. */

type AskState = { q: string; loading: boolean; result?: AskResult; error?: string };

type OpenDetail = { q?: string; ask?: boolean; voice?: boolean };

/** Opens the chat search from anywhere (the quick chat's "Ctrl K" button), with text already typed. */
export function openChatSearch(q = "") {
  window.dispatchEvent(new CustomEvent<OpenDetail>(OPEN_EVENT, { detail: { q } }));
}

/** Asking happens in the Ask side panel; the search only hands a question over. */
export function openAsk(opts: { voice?: boolean; q?: string } = {}) {
  openAskPanel(opts);
}

/**
 * Mounted once in the app shell: Ctrl/⌘+K (and openChatSearch / openAsk) opens the search on any page.
 * Without chat (switched off for this person) it is Ask only.
 */
export function ChatSearchHost() {
  const { me } = useSession();
  const [open, setOpen] = useState<{ q: string; ask: boolean; voice?: boolean } | null>(null);
  const on = !!me;
  const chat = !!me && me.chat !== false;
  useEffect(() => {
    if (!on) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        // Without chat there is nothing to search: Ctrl K opens Ask.
        if (!chat) return openAskPanel();
        setOpen((o) => o ?? { q: "", ask: false });
      }
    };
    const onOpen = (e: Event) => {
      const d = ((e as CustomEvent<OpenDetail>).detail ?? {}) as OpenDetail;
      if (d.ask || !chat) return openAskPanel({ q: d.q, voice: d.voice });
      setOpen({ q: typeof d.q === "string" ? d.q : "", ask: !!d.ask, voice: !!d.voice });
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_EVENT, onOpen);
    };
  }, [on, chat]);
  return open ? <QuickSwitcher key={open.ask ? (open.voice ? "voice" : "ask") : "all"} initial={open.q} startAsk={open.ask || !chat} askOnly={!chat} listenAtOnce={!!open.voice} onClose={() => setOpen(null)} /> : null;
}

/** Ctrl/⌘+K: chats, people, messages and files in one search, one filter; Enter opens, a preview on the right. */
export function QuickSwitcher({ onClose, initial = "", startAsk = false, askOnly = false, listenAtOnce = false }: { onClose: () => void; initial?: string; startAsk?: boolean; askOnly?: boolean; listenAtOnce?: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const { me } = useSession();
  const { toast } = useToast();
  const list = useChatStore((s) => s.list);
  const { data } = useCachedFetch<{ users: Person[] }>("/api/users");
  const [q, setQ] = useState(initial);
  const [filter, setFilter] = useState<Filter>(startAsk ? "ask" : "all");
  // "Ask the panel": offered only when the server has the AI set up.
  const { data: askInfo } = useCachedFetch<{ enabled: boolean }>("/api/ask");
  const askOn = !!askInfo?.enabled;
  const filters = useMemo(() => (askOnly ? [ASK_FILTER] : FILTERS), [askOnly]);
  const [ask, setAsk] = useState<AskState | null>(null);
  const askSeq = useRef(0);
  const [active, setActive] = useState(0);
  const panel = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  useModalChrome(onClose, panel);
  // Desktop pages other than /chat open a pick in the quick chat window; elsewhere on the Chat page.
  const [toDock] = useState(() => window.matchMedia("(min-width: 1024px)").matches && !(pathname === "/chat" || pathname.startsWith("/chat/")));
  useEffect(() => {
    if (!list && !askOnly) void refreshList();
  }, [list, askOnly]);

  const term = q.trim();
  const needle = term.toLowerCase();
  const wantsMessages = term.length >= 2 && (filter === "all" || filter === "messages");
  const wantsFiles = term.length >= 2 && (filter === "all" || filter === "files");
  const [msgs, setMsgs] = useState<{ q: string; items: ChatMessage[] | null } | null>(null);
  const [files, setFiles] = useState<{ q: string; items: ChatFileHit[] | null } | null>(null);
  useEffect(() => {
    if (!wantsMessages || msgs?.q === term) return;
    const t = window.setTimeout(async () => setMsgs({ q: term, items: await searchMessages(term) }), 260);
    return () => window.clearTimeout(t);
  }, [term, wantsMessages, msgs?.q]);
  useEffect(() => {
    if (!wantsFiles || files?.q === term) return;
    const t = window.setTimeout(async () => setFiles({ q: term, items: await searchFiles(term) }), 260);
    return () => window.clearTimeout(t);
  }, [term, wantsFiles, files?.q]);
  const msgHits = msgs?.q === term ? msgs.items : undefined;
  const askFor = ask?.q === term ? ask : null;

  /** Asked on Enter only (never per keystroke): one question → one request. */
  const runAsk = async (question: string) => {
    const text = question.trim();
    if (text.length < 3) return;
    const seq = ++askSeq.current;
    setAsk({ q: text, loading: true });
    setActive(0);
    const r = await postJson<AskResult & { error?: string }>("/api/ask", { q: text }, "POST", 45_000);
    if (seq !== askSeq.current) return; // a newer question took over
    if (r.ok && r.data?.answer) setAsk({ q: text, loading: false, result: r.data });
    else setAsk({ q: text, loading: false, error: r.status === 0 ? "Couldn't reach the server — check your connection." : r.data?.error || "Couldn't answer that just now — try again." });
  };
  const fileHits = files?.q === term ? files.items : undefined;

  /* Ask by voice (stops by itself at 2 minutes); the server writes down the question (English, Gujarati or Hindi) and answers it. */
  const [voiceOk] = useState(() => canRecordVoice());
  const [voiceBusy, setVoiceBusy] = useState(false);
  const finishVoice = useRef<() => void>(() => {});
  const voice = useVoiceRecorder(() => finishVoice.current());
  const listening = voice.state !== "idle";
  const startVoice = async () => {
    if (filter !== "ask") setFilter("ask");
    const err = await voice.start();
    if (err) toast(err, "error");
  };
  // Opened from the Ask bar's mic: start listening straight away (once).
  const listenedOnce = useRef(false);
  useEffect(() => {
    if (!listenAtOnce || listenedOnce.current || !voiceOk) return;
    listenedOnce.current = true;
    void startVoice();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listenAtOnce, voiceOk]);
  const sendVoice = async () => {
    const file = await voice.stop();
    if (!file) return toast("That was too short — hold on and ask again.", "error");
    setVoiceBusy(true);
    const seq = ++askSeq.current;
    setAsk({ q: "…", loading: true });
    setQ("…");
    setActive(0);
    try {
      const r = await fetch("/api/ask/voice", { method: "POST", headers: { "Content-Type": file.type || "audio/webm" }, body: file });
      const data = (await r.json().catch(() => ({}))) as AskResult & { heard?: string; error?: string };
      if (seq !== askSeq.current) return;
      if (r.ok && data.heard && data.answer) {
        setQ(data.heard);
        setAsk({ q: data.heard, loading: false, result: data });
      } else {
        setQ(data.heard ?? "");
        setAsk(null);
        toast(data.error || "Couldn't answer that just now — try again.", "error");
      }
    } catch {
      if (seq === askSeq.current) {
        setQ("");
        setAsk(null);
        toast("Couldn't reach the server — check your connection.", "error");
      }
    } finally {
      setVoiceBusy(false);
    }
  };
  useEffect(() => {
    finishVoice.current = () => void sendVoice();
  });

  const names = useMemo(() => new Map((data?.users ?? []).map((u) => [u.id, u.name])), [data]);
  const nameOf = (id: string | null) => (id ? names.get(id) ?? "Someone" : "");
  const chatById = useMemo(() => new Map((list ?? []).map((c) => [c.id, c])), [list]);

  const { sections, counts } = useMemo(() => {
    const chats = (list ?? []).filter((c) => !needle || chatTitle(c, me?.id).toLowerCase().includes(needle));
    const recent = [...chats].sort((a, b) => (b.last_message_at ?? "").localeCompare(a.last_message_at ?? ""));
    const of = (kind: ChatSummary["kind"]) => recent.filter((c) => c.kind === kind);
    const dmWith = new Set((list ?? []).filter((c) => c.kind === "dm" && c.other).map((c) => c.other!.id));
    const people = needle ? (data?.users ?? []).filter((u) => u.is_active && u.id !== me?.id && !dmWith.has(u.id) && u.name.toLowerCase().includes(needle)).slice(0, 8) : [];
    const chatItems = (cs: ChatSummary[]): Item[] => cs.map((c) => ({ key: c.id, type: "chat", chat: c }));
    const personItems: Item[] = people.map((u) => ({ key: `u-${u.id}`, type: "person", user: u }));
    const msgItems: Item[] = (msgHits ?? []).map((m) => ({ key: `m-${m.id}`, type: "message", m }));
    const fileItems: Item[] = (fileHits ?? []).filter((f) => f.seq !== null).map((f) => ({ key: `f-${f.id}`, type: "file", f }));
    const res = askFor?.result;
    const askItems: Item[] = [
      ...(res?.tasks ?? []).map((t): Item => ({ key: `t-${t.id}`, type: "task", t })),
      ...(res?.meetings ?? []).map((mt): Item => ({ key: `mt-${mt.id}`, type: "meeting", mt })),
      ...(res?.messages ?? []).map((m): Item => ({ key: `am-${m.id}`, type: "message", m })),
      ...(res?.moments ?? []).map((mo): Item => ({ key: `mo-${mo.recording_id}-${mo.at}`, type: "moment", mo })),
    ];
    const counts: Record<Filter, number | null> = {
      all: null as number | null,
      ask: res ? askItems.length : null,
      dm: needle ? of("dm").length + people.length : null,
      group: needle ? of("group").length : null,
      app: needle ? of("app").length : null,
      messages: term.length >= 2 && msgHits ? msgHits.length : null,
      files: term.length >= 2 && fileHits ? fileItems.length : null,
    };
    if (needle) counts.all = [counts.dm, counts.group, counts.app, counts.messages, counts.files].reduce<number>((n, c) => n + (c ?? 0), 0);
    const s: Section[] = [];
    const cap = needle ? 6 : 8;
    if (filter === "ask") {
      const title = res?.target === "meetings" ? "Meetings" : res?.target === "messages" ? "Messages" : res?.target === "discussions" ? "In the recordings" : "Tasks";
      s.push({ title, items: askItems });
    } else if (filter === "all") {
      if (askOn && looksLikeQuestion(term)) s.push({ title: `Ask ${JUGNU}`, items: [{ key: "ask", type: "ask" }] });
      s.push({ title: needle ? "Chats" : "Recent chats", items: chatItems(recent.slice(0, cap)) });
      s.push({ title: "Start a chat", items: personItems.slice(0, 4) });
      if (term.length >= 2) {
        s.push({ title: "Messages", items: msgItems.slice(0, 5), loading: msgHits === undefined });
        s.push({ title: "Files", items: fileItems.slice(0, 4), loading: fileHits === undefined });
      }
    } else if (filter === "dm") {
      s.push({ title: "People", items: chatItems(of("dm").slice(0, 20)) }, { title: "Start a chat", items: personItems });
    } else if (filter === "group" || filter === "app") {
      s.push({ title: filter === "app" ? "App groups" : "Groups", items: chatItems(of(filter).slice(0, 30)) });
    } else if (filter === "messages") {
      s.push({ title: "Messages", items: msgItems, loading: term.length >= 2 && msgHits === undefined });
    } else {
      s.push({ title: "Files", items: fileItems, loading: term.length >= 2 && fileHits === undefined });
    }
    return { sections: s.filter((x) => x.items.length || x.loading), counts };
  }, [list, data, needle, term, me?.id, filter, msgHits, fileHits, askFor, askOn]);

  const flat = useMemo(() => sections.flatMap((s) => s.items), [sections]);
  const indexOf = useMemo(() => new Map(flat.map((it, i) => [it.key, i])), [flat]);
  const at = Math.min(active, Math.max(0, flat.length - 1));
  const current = flat[at];

  // Keep the picked row in view, and fetch its chat's newest messages for the preview (after a pause).
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-row="${at}"]`)?.scrollIntoView({ block: "nearest" });
  }, [at]);
  const previewChat = current?.type === "chat" ? current.chat.id : null;
  useEffect(() => {
    if (!previewChat) return;
    const t = window.setTimeout(() => prefetchChat(previewChat), 220);
    return () => window.clearTimeout(t);
  }, [previewChat]);

  const go = async (it: Item | undefined, fullPage = false) => {
    if (!it) return;
    const dock = toDock && !fullPage;
    const openChat = (chatId: string, seq?: number) => {
      if (dock) {
        onClose();
        openInDock(chatId, seq);
        return;
      }
      closeForNavigation(); // the dialog's closing must not cancel the navigation
      onClose();
      router.push(seq ? `/chat/${chatId}?m=${seq}` : `/chat/${chatId}`);
    };
    const openMessage = (chatId: string, seq: number, parent: string | null, also: boolean) => {
      if (parent && !also) {
        closeForNavigation();
        onClose();
        router.push(`/chat/${chatId}?thread=${parent}`);
      } else openChat(chatId, seq);
    };
    const openPage = (href: string) => {
      closeForNavigation();
      onClose();
      router.push(href);
    };
    if (it.type === "ask") {
      onClose();
      openAskPanel({ q: term });
    } else if (it.type === "task") openPage(`/tasks/${it.t.id}`);
    else if (it.type === "meeting") openPage(`/meetings/${it.mt.id}`);
    else if (it.type === "moment") {
      // Plays over the current page (no trip to Recordings): closing it returns here.
      onClose();
      openMoment(it.mo.recording_id, it.mo.at);
    }
    else if (it.type === "chat") openChat(it.chat.id);
    else if (it.type === "message") openMessage(it.m.chat_id, it.m.seq, it.m.parent_id, !!it.m.also_in_chat);
    else if (it.type === "file") openMessage(it.f.chat_id, it.f.seq!, it.f.parent_id, it.f.also_in_chat);
    else {
      const r = await postJson<{ id?: string; error?: string }>("/api/chats", { kind: "dm", user_id: it.user.id });
      if (!r.ok || !r.data?.id) return toast(r.data?.error || "Couldn't open the chat", "error");
      await refreshList();
      openChat(r.data.id);
    }
  };

  const pickFilter = (v: Filter) => {
    setFilter(v);
    setActive(0);
    // Keep typing where you were: a click on a scope must not take the cursor out of the box.
    panel.current?.querySelector<HTMLInputElement>("input")?.focus();
  };

  return createPortal(
    <div className="fixed inset-0 z-[110] flex items-start justify-center bg-black/40 px-3 pt-[8vh] animate-fade-in sm:px-4 sm:pt-[10vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panel} role="dialog" aria-modal="true" aria-label={askOnly ? "Ask the panel" : "Search chats"} className="flex h-[min(560px,84vh)] w-full max-w-[860px] animate-scale-in flex-col overflow-hidden rounded-[18px] border border-line bg-surface shadow-pop motion-reduce:animate-none">
        <label className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-2.5 text-ink-subtle sm:gap-3 sm:px-5 sm:py-3">
          {filter === "ask" ? <IconSparkle size={18} className="shrink-0" /> : <IconSearch size={18} className="shrink-0" />}
          <input
            autoFocus
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setActive(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const d = e.key === "ArrowDown" ? 1 : -1;
                setActive(flat.length ? (at + d + flat.length) % flat.length : 0);
              } else if (e.key === "Enter") {
                e.preventDefault();
                // In Ask, Enter asks a new (or failed) question; once answered it opens the picked row.
                if (filter === "ask" && (!askFor || askFor.error || !current)) {
                  if (!askFor?.loading) void runAsk(term);
                } else void go(current, e.ctrlKey || e.metaKey);
              } else if (e.key === "Tab") {
                e.preventDefault();
                const i = filters.findIndex((f) => f.value === filter);
                pickFilter(filters[(i + (e.shiftKey ? -1 : 1) + filters.length) % filters.length].value);
              }
            }}
            placeholder={listening ? "Listening… ask your question" : filter === "ask" ? "Ask about tasks, meetings, messages…" : "Search chats, people, messages, files…"}
            aria-label={filter === "ask" ? "Ask a question" : "Search chats, people, messages and files"}
            className="min-w-0 flex-1 truncate bg-transparent text-[16px] text-ink outline-none placeholder:text-ink-subtle"
          />
          {listening ? (
            <span className="flex shrink-0 items-center gap-1.5">
              <span className="relative flex h-2.5 w-2.5">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-500 opacity-60" />
                <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-red-500" />
              </span>
              <span className="text-[12.5px] font-semibold tabular-nums text-ink">{voiceTime(voice.seconds)}</span>
              <button type="button" onClick={voice.cancel} className="tap grid h-8 w-8 place-items-center rounded-full text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Cancel" title="Cancel">
                <IconX size={15} />
              </button>
              <button type="button" onClick={() => void sendVoice()} disabled={voice.state !== "recording"} className="tap grid h-8 w-8 place-items-center rounded-full bg-ink text-on-ink disabled:opacity-40" aria-label="Ask this" title="Ask this">
                <IconSend size={14} />
              </button>
            </span>
          ) : (
            <>
              {filter === "ask" && term.length >= 3 && !askFor?.loading && !(askFor?.result && !askFor.error) && (
                <button type="button" onClick={() => void runAsk(term)} className="tap grid h-8 w-8 shrink-0 place-items-center rounded-full bg-ink text-on-ink" aria-label="Ask" title="Ask (Enter)">
                  <IconSend size={14} />
                </button>
              )}
              {askOn && voiceOk && !voiceBusy && (
                <button type="button" onClick={() => void startVoice()} className="tap grid h-8 w-8 shrink-0 place-items-center rounded-full text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Ask by voice" title="Ask by voice — English, Gujarati or Hindi">
                  <IconMic size={17} />
                </button>
              )}
              <kbd className="hidden shrink-0 rounded-md border border-line bg-canvas px-1.5 py-px text-[11px] font-medium text-ink-muted sm:inline">Esc</kbd>
              <button type="button" onClick={onClose} className="tap grid h-8 w-8 shrink-0 place-items-center rounded-full text-ink-muted hover:bg-canvas hover:text-ink sm:hidden" aria-label="Close">
                <IconX size={16} />
              </button>
            </>
          )}
        </label>
        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          {/* Where to search: a list on the left (a strip on phones). */}
          <nav aria-label="Search in" role="tablist" aria-orientation="vertical" className={cn(askOnly && "hidden", "flex shrink-0 gap-1 overflow-x-auto border-b border-line bg-canvas p-2 [scrollbar-width:none] sm:w-[184px] sm:flex-col sm:gap-0.5 sm:overflow-visible sm:border-b-0 sm:border-r sm:p-2.5")}>
            {filters.map((f) => {
              const on = filter === f.value;
              const n = counts[f.value];
              return (
                <button
                  key={f.value}
                  type="button"
                  role="tab"
                  aria-selected={on}
                  onClick={() => pickFilter(f.value)}
                  className={cn(
                    "flex h-9 shrink-0 items-center gap-2.5 rounded-[9px] px-2.5 text-left text-[13px] transition-colors",
                    on ? "bg-surface font-semibold text-ink shadow-[0_1px_2px_rgba(15,15,14,0.08)] ring-1 ring-line" : "text-ink-muted hover:bg-ink/[0.04] hover:text-ink",
                  )}
                >
                  <span className={on ? "text-ink" : "text-ink-subtle"}>{f.icon}</span>
                  <span className="flex-1 whitespace-nowrap">{f.label}</span>
                  {n !== null && <span className={cn("text-[11.5px] tabular-nums", on ? "text-ink-muted" : "text-ink-subtle")}>{n}</span>}
                </button>
              );
            })}
            <p className="mt-auto hidden px-2.5 pt-3 text-[11px] leading-[1.7] text-ink-subtle sm:block">
              <span className="block"><Key>Tab</Key> next scope</span>
              <span className="block"><Key>Shift</Key>+<Key>Tab</Key> back</span>
            </p>
          </nav>
          <div ref={listRef} role="listbox" aria-label="Results" className="scroll-quiet min-h-0 min-w-0 flex-1 overflow-y-auto p-1.5 lg:max-w-[340px] lg:flex-none lg:basis-[340px]">
            {filter === "ask" && <AskHeader state={askFor} term={term} onExample={(ex) => { setQ(ex); void runAsk(ex); }} />}
            {filter === "ask" && !sections.length ? null : !list && filter !== "ask" ? (
              <div className="flex justify-center py-10 text-ink-subtle">
                <Spinner />
              </div>
            ) : !sections.length ? (
              <p className="px-4 py-12 text-center text-[13px] text-ink-muted">
                {(filter === "messages" || filter === "files") && term.length < 2 ? "Type at least 2 letters." : term ? `Nothing matches “${term}”.` : "No chats yet."}
              </p>
            ) : (
              sections.map((s) => (
                <Fragment key={s.title}>
                  <div className="px-2.5 pb-1 pt-2.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-muted">{s.title}</div>
                  {s.items.map((it) => {
                    const i = indexOf.get(it.key) ?? 0;
                    return (
                      <button
                        key={it.key}
                        type="button"
                        role="option"
                        aria-selected={i === at}
                        data-row={i}
                        onMouseMove={() => i !== at && setActive(i)}
                        onClick={() => void go(it)}
                        className={cn("flex w-full items-center gap-3 rounded-[10px] px-2.5 py-2 text-left", i === at ? "bg-ink/[0.06]" : "")}
                      >
                        <ResultRow it={it} chat={it.type === "message" ? chatById.get(it.m.chat_id) : it.type === "file" ? chatById.get(it.f.chat_id) : undefined} meId={me?.id ?? null} term={filter === "ask" ? "" : term} nameOf={nameOf} />
                        {i === at && <kbd className="hidden shrink-0 rounded border border-line bg-canvas px-1 text-[10.5px] text-ink-muted lg:inline">Enter</kbd>}
                      </button>
                    );
                  })}
                  {s.loading && (
                    <div className="flex justify-center py-3 text-ink-subtle">
                      <Spinner />
                    </div>
                  )}
                </Fragment>
              ))
            )}
          </div>
          <aside className="hidden min-w-0 flex-1 flex-col border-l border-line bg-canvas/70 p-4 lg:flex" aria-label="Preview">
            {!current ? (
              <p className="m-auto text-[13px] text-ink-subtle">{filter === "ask" ? "Results open here." : "Pick a result to see it here."}</p>
            ) : current.type === "ask" || current.type === "task" || current.type === "meeting" || current.type === "moment" ? (
              <AskPreview it={current} term={term} onOpen={() => void go(current)} />
            ) : (
              <Preview it={current} chatById={chatById} meId={me?.id ?? null} nameOf={nameOf} term={filter === "ask" ? "" : term} toDock={toDock} onOpen={(full) => void go(current, full)} />
            )}
          </aside>
        </div>
        <div className="hidden shrink-0 items-center gap-4 border-t border-line px-5 py-2.5 text-[11.5px] text-ink-muted lg:flex">
          <span><Key>↑</Key> <Key>↓</Key> move</span>
          <span><Key>Enter</Key> {filter === "ask" ? "ask / open" : toDock ? "open in quick chat" : "open"}</span>
          {toDock && filter !== "ask" && <span><Key>Ctrl</Key>+<Key>Enter</Key> full page</span>}
          <span><Key>Tab</Key> next scope</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}

const Key = ({ children }: { children: React.ReactNode }) => <kbd className="rounded border border-line bg-canvas px-1 py-px text-[10.5px] font-medium text-ink-muted">{children}</kbd>;

function PersonAvatar({ user, size }: { user: Person; size: number }) {
  return (
    <span className="grid shrink-0 place-items-center rounded-full font-semibold uppercase text-white" style={{ backgroundColor: user.color, width: size, height: size, fontSize: size * 0.36 }}>
      {(user.first_name?.[0] ?? user.name[0]) + (user.last_name?.[0] ?? "")}
    </span>
  );
}

const kindText = (c: ChatSummary) => (c.kind === "dm" ? "Person" : c.kind === "app" ? "App group" : `Group · ${c.member_count} members`);

const firstNameOf = (u: UserBrief) => u.first_name || u.name.split(" ")[0];
const appNames = (t: TaskCard) => (t.targets.length ? [...new Set(t.targets.map((x) => x.app.name))] : (t.general_apps ?? []).map((a) => a.name));

/** The answer above the results, or what to do (examples, "press Enter", looking…, a friendly error). */
function AskHeader({ state, term, onExample }: { state: AskState | null; term: string; onExample: (q: string) => void }) {
  if (state?.loading)
    return (
      <div className="flex items-center gap-2.5 px-3 py-4 text-[13px] text-ink-muted">
        <Spinner /> Looking…
      </div>
    );
  if (state?.error)
    return (
      <div className="m-1.5 rounded-xl bg-canvas px-3 py-2.5 text-[13px] text-ink-muted ring-1 ring-line">
        {state.error} <span className="text-ink-subtle">Press Enter to try again.</span>
      </div>
    );
  if (state?.result)
    return (
      <div className="m-1.5 flex items-start gap-2.5 rounded-xl bg-canvas px-3 py-2.5 ring-1 ring-line">
        <IconSparkle size={16} className="mt-0.5 text-ink-muted" />
        <p className="min-w-0 text-[13.5px] font-medium leading-snug text-ink">{state.result.answer}</p>
      </div>
    );
  if (term.length >= 3)
    return (
      <p className="px-3 py-4 text-[13px] text-ink-muted">
        Press <Key>Enter</Key> to ask.
      </p>
    );
  return (
    <div className="px-2 py-2.5">
      <p className="px-1 pb-2 text-[12.5px] text-ink-muted">Ask in plain words about tasks, meetings or chat messages. You only see what you can already open.</p>
      {ASK_EXAMPLES.map((ex) => (
        <button key={ex} type="button" onClick={() => onExample(ex)} className="flex w-full items-center gap-2 rounded-[10px] px-2 py-1.5 text-left text-[13px] text-ink hover:bg-ink/[0.05]">
          <IconSparkle size={14} className="text-ink-subtle" />
          <span className="truncate">{ex}</span>
        </button>
      ))}
    </div>
  );
}

function ResultRow({ it, chat, meId, term, nameOf }: { it: Item; chat?: ChatSummary; meId: string | null; term: string; nameOf: (id: string | null) => string }) {
  if (it.type === "ask") {
    return (
      <>
        <span className="grid h-[34px] w-[34px] shrink-0 place-items-center">
          <JugnuAvatar size={32} follow={false} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13.5px] font-semibold text-ink">Ask {JUGNU}</span>
          <span className="block truncate text-[12px] text-ink-muted">{term}</span>
        </span>
      </>
    );
  }
  if (it.type === "task") {
    const t = it.t;
    const bits = [appNames(t).join(", "), t.assignees.map(firstNameOf).join(", "), t.due_date ? `due ${fmtYmd(t.due_date)}` : ""].filter(Boolean);
    return (
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className="shrink-0 text-[12px] font-medium tabular-nums text-ink-muted">{taskRef(t.number)}</span>
          <span className="min-w-0 truncate text-[13.5px] font-semibold text-ink">{t.title}</span>
        </span>
        <span className="flex items-center gap-1.5 truncate text-[12px] text-ink-muted">
          <span className={cn("h-2 w-2 shrink-0 rounded-full", STATUS_META[t.status].dot)} aria-hidden />
          <span className="shrink-0">{STATUS_META[t.status].label}</span>
          {bits.length > 0 && <span className="truncate">· {bits.join(" · ")}</span>}
        </span>
      </span>
    );
  }
  if (it.type === "moment") {
    const m = it.mo;
    return (
      <>
        <span className="grid h-[34px] w-[46px] shrink-0 place-items-center rounded-[10px] bg-ink/[0.06] text-[12px] font-semibold tabular-nums text-ink">{clockLabel(m.at)}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13.5px] font-semibold text-ink">{m.topic}</span>
          <span className="block truncate text-[12px] text-ink-muted">
            {m.meeting_title ?? m.recording_name}
            {m.who ? ` · ${m.who}` : ""}
          </span>
        </span>
      </>
    );
  }
  if (it.type === "meeting") {
    const m = it.mt;
    return (
      <>
        <span className="grid h-[34px] w-[34px] shrink-0 place-items-center rounded-[10px] bg-ink/[0.06] text-ink-muted">
          <IconCalendar size={17} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13.5px] font-semibold text-ink">{m.title}</span>
          <span className="block truncate text-[12px] text-ink-muted">
            {fmtDateTime(m.held_at)}
            {m.series ? ` · ${m.series.name}` : ""}
            {m.points.length ? ` · ${m.points.length} noted` : ""}
          </span>
        </span>
      </>
    );
  }
  if (it.type === "chat") {
    const c = it.chat;
    return (
      <>
        <ChatAvatar chat={c} size={34} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13.5px] font-semibold text-ink">{chatTitle(c, meId ?? undefined)}</span>
          <span className="block truncate text-[12px] text-ink-muted">{c.last_message ? previewText(c, meId, (id) => nameOf(id).split(" ")[0]) : kindText(c)}</span>
        </span>
      </>
    );
  }
  if (it.type === "person") {
    return (
      <>
        <PersonAvatar user={it.user} size={34} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13.5px] font-semibold text-ink">{it.user.name}</span>
          <span className="block truncate text-[12px] text-ink-muted">{it.user.title ? `${it.user.title} · new chat` : "New chat"}</span>
        </span>
      </>
    );
  }
  if (it.type === "message") {
    return (
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2 text-[12px]">
          <span className="min-w-0 truncate font-semibold text-ink">{chat ? chatTitle(chat, meId ?? undefined) : "Chat"}</span>
          <span className="shrink-0 text-ink-subtle">
            {it.m.sender_id === meId ? "You" : nameOf(it.m.sender_id)} · {listTime(it.m.created_at)}
          </span>
        </span>
        <Snippet text={flatBody(it.m.body)} term={term} />
      </span>
    );
  }
  return (
    <>
      <span className="grid h-[34px] w-[34px] shrink-0 place-items-center rounded-[10px] bg-ink/[0.06] text-ink-muted">
        <IconFile size={17} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13.5px] font-semibold text-ink">{it.f.file_name}</span>
        <span className="block truncate text-[12px] text-ink-muted">
          {fmtBytes(it.f.size_bytes)} · {chat ? chatTitle(chat, meId ?? undefined) : "Chat"} · {listTime(it.f.created_at)}
        </span>
      </span>
    </>
  );
}

function Preview({ it, chatById, meId, nameOf, term, toDock, onOpen }: { it: Item; chatById: Map<string, ChatSummary>; meId: string | null; nameOf: (id: string | null) => string; term: string; toDock: boolean; onOpen: (fullPage: boolean) => void }) {
  const chatId = it.type === "chat" ? it.chat.id : it.type === "message" ? it.m.chat_id : it.type === "file" ? it.f.chat_id : null;
  const chat = chatId ? chatById.get(chatId) : undefined;
  const recent = useChatStore((s) => (it.type === "chat" ? s.threads[it.chat.id]?.messages : undefined));
  const last = useMemo(() => (recent ?? []).filter((m) => m.kind === "text" && !m.deleted_at && !m.parent_id).slice(-4), [recent]);
  const who = (id: string | null) => (id === meId ? "You" : nameOf(id).split(" ")[0]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex items-center gap-3">
        {it.type === "person" ? <PersonAvatar user={it.user} size={40} /> : chat ? <ChatAvatar chat={chat} size={40} /> : null}
        <div className="min-w-0">
          <div className="truncate text-[15px] font-bold text-ink">{it.type === "person" ? it.user.name : chat ? chatTitle(chat, meId ?? undefined) : "Chat"}</div>
          <div className="truncate text-[12px] text-ink-muted">{it.type === "person" ? it.user.title || "No chat yet" : chat ? kindText(chat) : ""}</div>
        </div>
      </div>
      <div className="scroll-quiet flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto">
        {it.type === "chat" &&
          (last.length ? (
            last.map((m) => (
              <div key={m.id} className="rounded-xl bg-surface px-3 py-2 text-[12.5px] text-ink ring-1 ring-line">
                <span className="font-semibold">{who(m.sender_id)}</span> <span className="text-ink-muted">· {listTime(m.created_at)}</span>
                <div className="line-clamp-3 break-words">{flatBody(m.body) || (m.attachments.length ? "File" : "")}</div>
              </div>
            ))
          ) : it.chat.last_message ? (
            <div className="rounded-xl bg-surface px-3 py-2 text-[12.5px] text-ink-muted ring-1 ring-line">{previewText(it.chat, meId, (id) => nameOf(id).split(" ")[0])}</div>
          ) : (
            <p className="text-[12.5px] text-ink-muted">No messages yet.</p>
          ))}
        {it.type === "message" && (
          <div className="rounded-xl bg-surface px-3 py-2.5 text-[13px] ring-1 ring-line">
            <div className="mb-1 text-[12px] text-ink-muted">
              <span className="font-semibold text-ink">{who(it.m.sender_id)}</span> · {listTime(it.m.created_at)}
              {it.m.parent_id && !it.m.also_in_chat ? " · in a thread" : ""}
            </div>
            <Snippet text={flatBody(it.m.body)} term={term} />
          </div>
        )}
        {it.type === "file" && (
          <div className="flex items-center gap-3 rounded-xl bg-surface px-3 py-3 ring-1 ring-line">
            <IconFile size={22} className="text-ink-muted" />
            <div className="min-w-0">
              <div className="truncate text-[13px] font-semibold text-ink">{it.f.file_name}</div>
              <div className="text-[12px] text-ink-muted">
                {fmtBytes(it.f.size_bytes)} · sent by {who(it.f.uploaded_by)} · {listTime(it.f.created_at)}
              </div>
            </div>
          </div>
        )}
        {it.type === "person" && <p className="text-[12.5px] text-ink-muted">Enter starts a one-to-one chat with {it.user.first_name || it.user.name}.</p>}
      </div>
      <div className="flex gap-2">
        <button type="button" onClick={() => onOpen(false)} className="h-9 flex-1 rounded-[10px] bg-ink text-[13px] font-semibold text-on-ink hover:bg-ink-hover">
          {it.type === "person" ? "Start chat" : toDock ? "Open in quick chat" : "Open"}
        </button>
        {toDock && it.type !== "person" && (
          <button type="button" onClick={() => onOpen(true)} className="h-9 rounded-[10px] border border-line bg-surface px-3.5 text-[13px] font-medium text-ink hover:bg-canvas">
            Full page
          </button>
        )}
      </div>
    </div>
  );
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-ink-subtle">{label}</dt>
      <dd className="min-w-0 break-words text-ink">{children}</dd>
    </>
  );
}

/** The right-hand preview for Ask: the question, a task, a meeting, or a moment of a recording. */
function AskPreview({ it, term, onOpen }: { it: Extract<Item, { type: "ask" | "task" | "meeting" | "moment" }>; term: string; onOpen: () => void }) {
  if (it.type === "ask") {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        <div className="flex items-center gap-2 text-[15px] font-bold text-ink">
          <IconSparkle size={18} /> Ask the panel
        </div>
        <p className="rounded-xl bg-surface px-3 py-2.5 text-[13px] text-ink ring-1 ring-line">{term}</p>
        <p className="text-[12.5px] text-ink-muted">Enter finds the matching tasks, meetings, recording moments or messages — only ones you can already open. Gujarati and Hindi work too.</p>
      </div>
    );
  }
  const button = (
    <button type="button" onClick={onOpen} className="inline-flex h-9 w-full shrink-0 items-center justify-center gap-1.5 rounded-[10px] bg-ink text-[13px] font-semibold text-on-ink hover:bg-ink-hover">
      {it.type === "task" ? "Open task" : it.type === "moment" ? (
        <>
          <IconPlay size={13} /> Play from {clockLabel(it.mo.at)}
        </>
      ) : "Open meeting"}
    </button>
  );
  if (it.type === "moment") {
    const m = it.mo;
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        <div className="min-w-0">
          <div className="text-[12px] font-medium tabular-nums text-ink-muted">At {clockLabel(m.at)}{m.who ? ` · ${m.who}` : ""}</div>
          <div className="line-clamp-3 break-words text-[15px] font-bold text-ink">{m.topic}</div>
          <div className="truncate text-[12px] text-ink-muted">
            {m.meeting_title ?? m.recording_name}
            {m.held_at ? ` · ${fmtDateTime(m.held_at)}` : ""}
          </div>
        </div>
        <p className="scroll-quiet min-h-0 flex-1 overflow-y-auto whitespace-pre-line break-words rounded-xl bg-surface px-3 py-2.5 text-[13px] leading-relaxed text-ink ring-1 ring-line">{m.said}</p>
        <p className="text-[11.5px] text-ink-subtle">Times are close, not exact: it starts a few seconds earlier.</p>
        {button}
      </div>
    );
  }
  if (it.type === "task") {
    const t = it.t;
    const apps = appNames(t);
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        <div className="min-w-0">
          <div className="text-[12px] font-medium tabular-nums text-ink-muted">{taskRef(t.number)}</div>
          <div className="line-clamp-3 break-words text-[15px] font-bold text-ink">{t.title}</div>
        </div>
        <div className="scroll-quiet flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
          <dl className="grid grid-cols-[76px_1fr] gap-x-2 gap-y-1.5 text-[12.5px]">
            <DetailRow label="Status">
              <span className="inline-flex items-center gap-1.5">
                <span className={cn("h-2 w-2 rounded-full", STATUS_META[t.status].dot)} aria-hidden />
                {STATUS_META[t.status].label}
                {t.requested_status && <span className="text-ink-muted">· asked: {STATUS_META[t.requested_status].label}</span>}
              </span>
            </DetailRow>
            <DetailRow label="Priority">{PRIORITY_META[t.priority].label}</DetailRow>
            <DetailRow label={apps.length > 1 ? "Apps" : "App"}>{apps.length ? apps.join(", ") : "General"}</DetailRow>
            <DetailRow label="Assigned">{t.assignees.length ? t.assignees.map((a) => a.name).join(", ") : "No one"}</DetailRow>
            {t.due_date && <DetailRow label="Due">{fmtYmd(t.due_date, { year: true })}</DetailRow>}
            {t.completed_at && <DetailRow label="Finished">{fmtDateTime(t.completed_at)}</DetailRow>}
          </dl>
          {t.description && <p className="line-clamp-[8] whitespace-pre-line break-words rounded-xl bg-surface px-3 py-2.5 text-[12.5px] text-ink ring-1 ring-line">{t.description}</p>}
        </div>
        {button}
      </div>
    );
  }
  const m = it.mt;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="min-w-0">
        <div className="truncate text-[15px] font-bold text-ink">{m.title}</div>
        <div className="truncate text-[12px] text-ink-muted">
          {fmtDateTime(m.held_at)}
          {m.series ? ` · ${m.series.name}` : " · One-time"}
          {m.status === "open" ? " · Open" : " · Closed"}
        </div>
      </div>
      <div className="scroll-quiet flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto">
        {m.points.map((p, i) => (
          <div key={i} className="rounded-xl bg-surface px-3 py-2 text-[12.5px] text-ink ring-1 ring-line">
            <span className="mr-1.5 text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-muted">{p.kind === "decision" ? "Decision" : "Action"}</span>
            <span className="break-words">{p.body}</span>
          </div>
        ))}
        {m.notes && <p className="line-clamp-[10] whitespace-pre-line break-words rounded-xl bg-surface px-3 py-2.5 text-[12.5px] text-ink ring-1 ring-line">{m.notes}</p>}
        {!m.points.length && !m.notes && <p className="text-[12.5px] text-ink-muted">No decisions or notes written down. The meeting page has its tasks and minutes.</p>}
      </div>
      {button}
    </div>
  );
}
