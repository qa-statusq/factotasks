"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { cn } from "@/lib/cn";
import { useCachedFetch } from "@/lib/client-cache";
import { useSession } from "@/components/providers/session-provider";
import { Spinner } from "@/components/ui/misc";
import { IconApps, IconBellOff, IconChat, IconChevronDown, IconCircleDot, IconExternal, IconPin, IconPlus, IconSearch, IconUser, IconUsers, IconX } from "@/components/ui/icons";
import { chatIsMuted, prefetchChat, refreshList, unreadTotal, useChatStore } from "@/lib/chat/client";
import { clearDockJump, closeDockChat, consumeDockFocus, openInDock, pruneDock, setDockMin, setDockPanel, useDock } from "@/lib/chat/dock";
import { chatTitle, type ChatSummary } from "@/lib/chat/types";
import type { UserBrief } from "@/lib/types";
import { ChatAvatar, listTime, previewText } from "@/components/chat/chat-ui";
import { Conversation } from "@/components/chat/conversation";
import { NewChat } from "@/components/chat/new-chat";
import { openChatSearch } from "@/components/chat/quick-switcher";

type Filter = "all" | "unread" | "dm" | "group" | "app";
const FILTERS: { value: Filter; label: string; icon: React.ReactNode }[] = [
  { value: "all", label: "All", icon: <IconChat size={17} /> },
  { value: "unread", label: "Unread", icon: <IconCircleDot size={17} /> },
  { value: "dm", label: "People", icon: <IconUser size={17} /> },
  { value: "group", label: "Groups", icon: <IconUsers size={17} /> },
  { value: "app", label: "Apps", icon: <IconApps size={17} /> },
];

const counts = (c: ChatSummary) => c.unread > 0 && (!chatIsMuted(c) || c.mentioned);
const shell = "pointer-events-auto rounded-t-2xl bg-surface shadow-[0_12px_40px_rgba(15,15,14,0.16)] ring-1 ring-ink/[0.08]";
const WIN_W = 340;
const MIN_W = 228;
const GAP = 10;
const OUT_MS = 130;
// Full-screen pages (the meeting deck, print views) never show the dock.
const NO_DOCK = /^\/chat(\/|$)|\/(present|print)(\/|$)/;

/**
 * Quick chat (desktop, every page but /chat): a bar in the bottom-right corner opens the chat list; chats
 * open side by side beside it (up to three — a fourth closes the one used least recently), each can fold
 * down to its title bar. What doesn't fit the screen folds (oldest first). Alt+Q opens / closes the list.
 */
export function QuickChatDock() {
  const pathname = usePathname();
  const router = useRouter();
  const { me } = useSession();
  const dock = useDock();
  const list = useChatStore((s) => s.list);
  const [newOpen, setNewOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [vw, setVw] = useState(1440);
  const rightRef = useRef<HTMLDivElement | null>(null);
  const hidden = !me || me.chat === false || NO_DOCK.test(pathname);

  useEffect(() => {
    if (list) pruneDock(new Set(list.map((c) => c.id)));
  }, [list]);
  useEffect(() => {
    const on = () => setVw(window.innerWidth);
    on();
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);

  // The list sinks away before it goes (the bar then rises in its place).
  const closePanel = useCallback(() => {
    setClosing(true);
    window.setTimeout(() => {
      setDockPanel(false);
      setClosing(false);
    }, OUT_MS);
  }, []);

  useEffect(() => {
    if (hidden) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyQ") {
        e.preventDefault();
        if (dockPanelOpen()) closePanel();
        else setDockPanel(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hidden, closePanel]);

  // The page's floating buttons (scroll to top) sit above whatever is in the corner.
  useEffect(() => {
    const root = document.documentElement;
    const el = rightRef.current;
    if (hidden || !el) {
      root.style.removeProperty("--dock-h");
      return;
    }
    const ro = new ResizeObserver(() => root.style.setProperty("--dock-h", `${Math.round(el.getBoundingClientRect().height) + 8}px`));
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty("--dock-h");
    };
  }, [hidden, dock.panel]);

  // Room beside the list: newest windows stay open, older ones fold to their title bar, the rest wait off screen.
  const layout = useMemo(() => {
    let room = vw - 256 - 40 - (dock.panel ? 380 : 264);
    const out = new Map<string, "open" | "min" | "off">();
    for (const w of [...dock.wins].reverse()) {
      if (!w.min && room >= WIN_W + GAP) {
        out.set(w.id, "open");
        room -= WIN_W + GAP;
      } else if (room >= MIN_W + GAP) {
        out.set(w.id, "min");
        room -= MIN_W + GAP;
      } else out.set(w.id, "off");
    }
    return out;
  }, [dock.wins, dock.panel, vw]);

  if (hidden) return null;
  const openFull = (id: string, q = "") => {
    closeDockChat(id);
    router.push(`/chat/${id}${q}`);
  };

  return (
    <div className="pointer-events-none fixed bottom-0 right-5 z-40 hidden items-end gap-2.5 print:hidden lg:flex">
      {dock.wins.map((w) => {
        const shown = layout.get(w.id);
        if (shown === "off") return null;
        const chat = list?.find((c) => c.id === w.id) ?? null;
        return (
          <DockWindowFrame
            key={w.id}
            id={w.id}
            chat={chat}
            folded={shown === "min"}
            focusAt={dock.focus?.chatId === w.id ? dock.focus.at : 0}
            jumpSeq={dock.jump?.chatId === w.id ? dock.jump.seq : null}
            onOpenFull={(q) => openFull(w.id, q)}
          />
        );
      })}
      <div ref={rightRef} className="pointer-events-auto">
        {dock.panel ? <DockPanel onNew={() => setNewOpen(true)} onClose={closePanel} closing={closing} /> : <DockBar />}
      </div>
      {newOpen && (
        <div className="pointer-events-auto">
          <NewChat onClose={() => setNewOpen(false)} onOpened={(id) => openInDock(id)} />
        </div>
      )}
    </div>
  );
}

const dockPanelOpen = () => document.querySelector('section[aria-label="Quick chat"]') !== null;

/** Closed: one quiet bar with who's online and the unread count. */
function DockBar() {
  const { me } = useSession();
  const list = useChatStore((s) => s.list);
  const presence = useChatStore((s) => s.presence);
  const unread = unreadTotal(list);
  const online = useMemo(
    () => (list ?? []).filter((c) => c.kind === "dm" && c.other && c.other.id !== me?.id && presence[c.other.id] === "online").slice(0, 3),
    [list, presence, me?.id],
  );
  return (
    <button
      type="button"
      onClick={() => setDockPanel(true)}
      title="Quick chat (Alt+Q)"
      aria-label={unread ? `Quick chat, ${unread} unread` : "Quick chat"}
      className={cn(shell, "flex h-12 w-[264px] animate-dock-in items-center gap-2.5 px-3.5 text-ink group transition-[background-color,box-shadow] duration-150 hover:bg-canvas hover:shadow-[0_10px_32px_rgba(15,15,14,0.16)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ink/30 motion-reduce:animate-none")}
    >
      <span className="grid h-7 w-7 place-items-center rounded-full bg-ink/[0.06] text-ink-muted transition-colors group-hover:bg-ink/[0.1] group-hover:text-ink">
        <IconChat size={16} />
      </span>
      <span className="flex-1 text-left text-[13.5px] font-semibold">Quick chat</span>
      {online.length > 0 && (
        <span className="flex" aria-label={`${online.length} online`}>
          {online.map((c, i) => (
            <span key={c.id} className={cn("rounded-full ring-2 ring-surface", i > 0 && "-ml-2")}>
              <ChatAvatar chat={c} size={22} />
            </span>
          ))}
        </span>
      )}
      {unread > 0 && (
        <span key={unread} className="grid h-5 min-w-5 animate-bump place-items-center rounded-full bg-red-600 px-1.5 text-[11px] font-bold tabular-nums text-white">
          {unread > 99 ? "99+" : unread}
        </span>
      )}
    </button>
  );
}

/** One chat beside the list: the whole conversation, or folded down to its title bar. */
function DockWindowFrame({ id, chat, folded, focusAt, jumpSeq, onOpenFull }: { id: string; chat: ChatSummary | null; folded: boolean; focusAt: number; jumpSeq: number | null; onOpenFull: (q?: string) => void }) {
  const { me } = useSession();
  const [leaving, setLeaving] = useState(false);
  const box = useRef<HTMLElement | null>(null);
  const close = () => {
    setLeaving(true);
    window.setTimeout(() => closeDockChat(id), OUT_MS);
  };
  // Opened (or picked again from the list): its message box takes the focus, and an already open one glows once.
  useEffect(() => {
    if (!focusAt || folded) return;
    const t = window.setTimeout(() => {
      box.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: true });
      // Used once: a later remount (another page) leaves the focus where the person put it.
      consumeDockFocus(id);
    }, 60);
    // A short glow (Web Animations: no re-render, transform-free, ends by itself).
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches)
      box.current?.animate([{ outline: "3px solid color-mix(in srgb, var(--color-ink) 22%, transparent)" }, { outline: "3px solid transparent" }], { duration: 700, easing: "ease-out" });
    return () => window.clearTimeout(t);
  }, [focusAt, folded, id]);
  const title = chat ? chatTitle(chat, me?.id) : "Chat";

  if (folded) {
    return (
      <div className={cn(shell, "group flex h-12 w-[228px] items-center rounded-t-xl", leaving ? "animate-dock-out" : "animate-dock-in", "motion-reduce:animate-none")}>
        <button type="button" onClick={() => setDockMin(id, false)} className="flex h-full min-w-0 flex-1 items-center gap-2 pl-2 pr-1 text-left" title={`Open ${title}`}>
          {chat && <ChatAvatar chat={chat} size={28} />}
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink">{title}</span>
          {chat && counts(chat) && (
            <span key={chat.unread} className="grid h-[18px] min-w-[18px] animate-bump place-items-center rounded-full bg-red-600 px-1 text-[10.5px] font-bold text-white">
              {chat.unread > 99 ? "99+" : chat.unread}
            </span>
          )}
        </button>
        <button type="button" onClick={close} aria-label={`Close ${title}`} className="mr-1.5 grid h-7 w-7 place-items-center rounded-md text-ink-subtle hover:bg-canvas hover:text-ink">
          <IconX size={13} />
        </button>
      </div>
    );
  }
  return (
    <section
      ref={box}
      aria-label={`Chat with ${title}`}
      className={cn(
        shell,
        "flex h-[min(520px,calc(100dvh-96px))] w-[340px] flex-col overflow-hidden",
        leaving ? "animate-dock-out" : "animate-dock-in",
        "motion-reduce:animate-none",
      )}
    >
      <Conversation
        chatId={id}
        jumpSeq={jumpSeq}
        onJumped={clearDockJump}
        onBack={() => setDockMin(id, true)}
        onDetails={() => onOpenFull()}
        onOpenThread={(root) => onOpenFull(`?thread=${root}`)}
        dock={{ onOpenFull: () => onOpenFull(), onMinimise: () => setDockMin(id, true), onClose: close }}
      />
    </section>
  );
}

/** Open: the chat list with a search box and one filter (All / Unread / People / Groups / Apps). */
function DockPanel({ onNew, onClose, closing }: { onNew: () => void; onClose: () => void; closing: boolean }) {
  const router = useRouter();
  const { me } = useSession();
  const list = useChatStore((s) => s.list);
  const listError = useChatStore((s) => s.listError);
  const { data: usersData } = useCachedFetch<{ users: UserBrief[] }>("/api/users");
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const names = useMemo(() => new Map((usersData?.users ?? []).map((u) => [u.id, u.first_name || u.name?.split(" ")[0] || "Someone"])), [usersData]);
  const nameOf = (id: string | null) => (id ? names.get(id) ?? "Someone" : "");
  useEffect(() => {
    if (!list) void refreshList();
  }, [list]);

  const unreadChats = useMemo(() => (list ?? []).filter(counts).length, [list]);
  const { pinned, recent } = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const shown = (list ?? []).filter((c) => {
      if (filter === "unread" && !counts(c)) return false;
      if ((filter === "dm" || filter === "group" || filter === "app") && c.kind !== filter) return false;
      // App groups nobody has written in only show under Apps or when searched for.
      if (filter !== "app" && !needle && c.kind === "app" && !c.last_seq) return false;
      return !needle || chatTitle(c, me?.id).toLowerCase().includes(needle);
    });
    const byNew = (a: ChatSummary, b: ChatSummary) => (b.last_message_at ?? "").localeCompare(a.last_message_at ?? "");
    return { pinned: shown.filter((c) => c.pinned_at).sort(byNew), recent: shown.filter((c) => !c.pinned_at).sort(byNew) };
  }, [list, filter, q, me?.id]);
  const nothing = !pinned.length && !recent.length;

  return (
    <section
      aria-label="Quick chat"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented) {
          e.preventDefault();
          onClose();
        }
      }}
      className={cn(shell, "flex h-[min(600px,calc(100dvh-80px))] w-[380px] flex-col overflow-hidden motion-reduce:animate-none", closing ? "animate-dock-out" : "animate-dock-in")}
    >
      <header className="flex items-center gap-1 pb-2.5 pl-4 pr-2 pt-3">
        <h2 className="flex-1 text-[16.5px] font-bold text-ink">Quick chat</h2>
        <button type="button" onClick={onNew} className="grid h-8 w-8 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="New chat" title="New chat">
          <IconPlus size={17} />
        </button>
        <button type="button" onClick={() => router.push("/chat")} className="grid h-8 w-8 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Open Chat" title="Open Chat">
          <IconExternal size={15} />
        </button>
        <button type="button" onClick={onClose} className="grid h-8 w-8 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Close quick chat" title="Close (Alt+Q)">
          <IconChevronDown size={17} />
        </button>
      </header>
      <div className="px-3.5 pb-2.5">
        <label className="flex h-9 items-center gap-2 rounded-[10px] bg-ink/[0.045] px-3 text-ink-subtle transition-shadow focus-within:bg-surface focus-within:ring-2 focus-within:ring-ink/15">
          <IconSearch size={14} />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && q) {
                e.preventDefault();
                setQ("");
              }
            }}
            placeholder="Search chats"
            aria-label="Search chats"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-subtle"
          />
          <button type="button" onClick={() => openChatSearch(q)} className="shrink-0 rounded-md border border-line bg-surface px-1.5 text-[10.5px] font-medium text-ink-muted hover:text-ink" title="Search messages and files too (Ctrl+K)">
            Ctrl K
          </button>
        </label>
      </div>
      <div className="border-b border-line px-3.5 pb-3">
        <div role="tablist" aria-label="Filter chats" className="grid grid-cols-5 gap-0.5 rounded-xl bg-ink/[0.05] p-[3px]">
          {FILTERS.map((f) => {
            const on = filter === f.value;
            return (
              <button
                key={f.value}
                type="button"
                role="tab"
                aria-selected={on}
                onClick={() => setFilter(f.value)}
                className={cn(
                  "flex h-[50px] flex-col items-center justify-center gap-1 rounded-[9px] text-[11.5px] font-semibold transition-colors",
                  on ? "bg-surface text-ink shadow-[0_1px_3px_rgba(15,15,14,0.12),0_0_0_1px_rgba(15,15,14,0.04)]" : "text-ink-muted hover:text-ink",
                )}
              >
                <span className="relative flex">
                  {f.icon}
                  {f.value === "unread" && unreadChats > 0 && (
                    <span className={cn("absolute -top-1.5 left-2.5 grid h-4 min-w-4 place-items-center rounded-full bg-ink px-1 text-[9.5px] font-bold text-on-ink ring-2", on ? "ring-surface" : "ring-[color-mix(in_srgb,var(--color-surface)_95%,var(--color-ink))]")}>
                      {unreadChats > 99 ? "99+" : unreadChats}
                    </span>
                  )}
                </span>
                {f.label}
              </button>
            );
          })}
        </div>
      </div>
      <div className="scroll-quiet min-h-0 flex-1 overflow-y-auto px-2 py-1.5">
        {!list ? (
          listError ? (
            <p className="px-3 py-8 text-center text-[13px] text-ink-muted">Couldn&apos;t load your chats — check the connection.</p>
          ) : (
            <div className="flex justify-center py-10 text-ink-subtle">
              <Spinner />
            </div>
          )
        ) : nothing ? (
          <div className="px-6 py-10 text-center text-[13px] text-ink-muted">
            {q.trim() ? (
              <>
                No chat by that name.{" "}
                <button type="button" onClick={() => openChatSearch(q)} className="font-semibold text-ink underline underline-offset-2">
                  Search messages and files
                </button>
              </>
            ) : filter === "unread" ? (
              "Nothing unread. You're all caught up."
            ) : (
              "No chats here yet."
            )}
          </div>
        ) : (
          <>
            {pinned.length > 0 && <Heading>Pinned</Heading>}
            {pinned.map((c) => (
              <DockRow key={c.id} chat={c} meId={me?.id ?? null} nameOf={nameOf} />
            ))}
            {pinned.length > 0 && recent.length > 0 && <Heading>Recent</Heading>}
            {recent.map((c) => (
              <DockRow key={c.id} chat={c} meId={me?.id ?? null} nameOf={nameOf} />
            ))}
          </>
        )}
      </div>
    </section>
  );
}

const Heading = ({ children }: { children: React.ReactNode }) => <div className="px-2.5 pb-1 pt-2.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-muted">{children}</div>;

let hoverTimer = 0;

function DockRow({ chat, meId, nameOf }: { chat: ChatSummary; meId: string | null; nameOf: (id: string | null) => string }) {
  const muted = chatIsMuted(chat);
  const bold = counts(chat);
  const title = chatTitle(chat, meId ?? undefined);
  const otherId = chat.kind === "dm" && chat.other && chat.other.id !== meId && chat.other.is_active !== false ? chat.other.id : null;
  const live = useChatStore((s) => (otherId ? s.presence[otherId] : undefined));
  const typing = useChatStore((s) => Object.values(s.typing[chat.id] ?? {}).some((t) => !t.parent && t.until > Date.now()));
  return (
    <button
      type="button"
      onClick={() => openInDock(chat.id)}
      onMouseEnter={() => {
        hoverTimer = window.setTimeout(() => prefetchChat(chat.id), 120);
      }}
      onMouseLeave={() => window.clearTimeout(hoverTimer)}
      onFocus={() => prefetchChat(chat.id)}
      aria-label={`${title}${live === "online" ? ", online" : ""}${chat.unread ? `, ${chat.unread} unread` : ""}`}
      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-ink/[0.04] active:bg-ink/[0.07]"
    >
      <ChatAvatar chat={chat} size={38} online={live === "online" ? "online" : undefined} />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className={cn("min-w-0 flex-1 truncate text-[13.5px] text-ink", bold ? "font-semibold" : "font-medium")}>{title}</span>
          <span className={cn("shrink-0 text-[11px] tabular-nums", bold ? "font-semibold text-brand-700 dark:text-ink" : "text-ink-subtle")}>{listTime(chat.last_message_at)}</span>
        </span>
        <span className="mt-0.5 flex items-center gap-1.5">
          <span className={cn("min-w-0 flex-1 truncate text-[12.5px]", typing ? "italic text-emerald-700" : bold ? "text-ink" : "text-ink-muted")}>
            {typing ? "typing…" : chat.archived_at ? "Read-only · app archived" : previewText(chat, meId, nameOf)}
          </span>
          {chat.pinned_at && <IconPin size={12} className="text-ink-subtle" aria-hidden />}
          {muted && <IconBellOff size={12} className="text-ink-subtle" aria-label="Muted" />}
          {chat.mentioned && <span className="grid h-[18px] min-w-[18px] place-items-center rounded-full bg-amber-500 px-1 text-[11px] font-bold text-white" aria-label="Mentions you">@</span>}
          {chat.unread > 0 && (
            <span className={cn("grid h-[18px] min-w-[18px] place-items-center rounded-full px-1.5 text-[10.5px] font-bold tabular-nums", bold ? "bg-ink text-on-ink" : "bg-brand-200 text-ink-muted")}>{chat.unread >= 99 ? "99+" : chat.unread}</span>
          )}
        </span>
      </span>
    </button>
  );
}
