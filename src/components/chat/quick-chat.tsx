"use client";

import { useEffect, useMemo, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { cn } from "@/lib/cn";
import { useCachedFetch } from "@/lib/client-cache";
import { useSession } from "@/components/providers/session-provider";
import { Spinner } from "@/components/ui/misc";
import { IconApps, IconBellOff, IconChat, IconChevronDown, IconCircleDot, IconExternal, IconPin, IconPlus, IconSearch, IconUser, IconUsers, IconX } from "@/components/ui/icons";
import { chatIsMuted, prefetchChat, refreshList, unreadTotal, useChatStore } from "@/lib/chat/client";
import { clearDockJump, closeDockChat, minimiseDockChat, openInDock, pruneDock, setDockPanel, toggleDockPanel, useDock } from "@/lib/chat/dock";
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
const shell = "pointer-events-auto rounded-t-2xl bg-surface shadow-[0_10px_40px_rgba(15,15,14,0.18)] ring-1 ring-ink/[0.08]";

/**
 * Quick chat (desktop, every page but /chat): a bar in the bottom-right corner that opens the chat list,
 * one chat in a small window beside it and minimised chats as tabs. Alt+Q opens / closes the list.
 */
export function QuickChatDock() {
  const pathname = usePathname();
  const router = useRouter();
  const { me } = useSession();
  const dock = useDock();
  const list = useChatStore((s) => s.list);
  const [newOpen, setNewOpen] = useState(false);
  const hidden = !me || me.chat === false || pathname === "/chat" || pathname.startsWith("/chat/");

  // Chats I left or that were removed drop out of the dock.
  useEffect(() => {
    if (list) pruneDock(new Set(list.map((c) => c.id)));
  }, [list]);

  useEffect(() => {
    if (hidden) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyQ") {
        e.preventDefault();
        toggleDockPanel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hidden]);

  if (hidden) return null;
  const openFull = (id: string) => {
    closeDockChat(id);
    router.push(`/chat/${id}`);
  };

  return (
    <div className="pointer-events-none fixed bottom-0 right-5 z-40 hidden items-end gap-2.5 lg:flex">
      {dock.open && (
        <section aria-label="Quick chat window" className={cn(shell, "flex h-[min(520px,calc(100dvh-96px))] w-[360px] flex-col overflow-hidden")}>
          <Conversation
            key={dock.open}
            chatId={dock.open}
            jumpSeq={dock.jump?.chatId === dock.open ? dock.jump.seq : null}
            onJumped={clearDockJump}
            onBack={minimiseDockChat}
            onDetails={() => openFull(dock.open!)}
            onOpenThread={(root) => {
              const id = dock.open!;
              closeDockChat(id);
              router.push(`/chat/${id}?thread=${root}`);
            }}
            dock={{ onOpenFull: () => openFull(dock.open!), onMinimise: minimiseDockChat, onClose: () => closeDockChat(dock.open!) }}
          />
        </section>
      )}
      {dock.tabs.map((id) => (
        <DockTab key={id} chat={list?.find((c) => c.id === id) ?? null} id={id} />
      ))}
      {dock.panel ? <DockPanel onNew={() => setNewOpen(true)} activeId={dock.open} /> : <DockBar />}
      {newOpen && (
        <div className="pointer-events-auto">
          <NewChat onClose={() => setNewOpen(false)} onOpened={(id) => openInDock(id)} />
        </div>
      )}
    </div>
  );
}

/** Closed: one slim bar with who's online and the unread count. */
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
      className="pointer-events-auto flex h-[50px] w-[300px] items-center gap-2.5 rounded-t-2xl bg-ink px-4 text-on-ink shadow-[0_10px_30px_rgba(15,15,14,0.25)] transition-transform hover:-translate-y-0.5"
    >
      <IconChat size={19} />
      <span className="flex-1 text-left text-[14px] font-semibold">Quick chat</span>
      {online.length > 0 && (
        <span className="flex" aria-label={`${online.length} online`}>
          {online.map((c, i) => (
            <span key={c.id} className={cn("rounded-full ring-2 ring-ink", i > 0 && "-ml-2")}>
              <ChatAvatar chat={c} size={24} />
            </span>
          ))}
        </span>
      )}
      {unread > 0 && <span className="grid h-5 min-w-5 place-items-center rounded-full bg-red-600 px-1.5 text-[11px] font-bold tabular-nums text-white">{unread > 99 ? "99+" : unread}</span>}
    </button>
  );
}

/** A minimised chat: click to open it again, × to drop it. */
function DockTab({ id, chat }: { id: string; chat: ChatSummary | null }) {
  const { me } = useSession();
  if (!chat) return null;
  const title = chatTitle(chat, me?.id);
  return (
    <div className={cn(shell, "group flex h-[42px] max-w-[200px] items-center rounded-t-xl")}>
      <button type="button" onClick={() => openInDock(id)} className="flex h-full min-w-0 flex-1 items-center gap-2 pl-1.5 pr-1 text-left" title={title}>
        <ChatAvatar chat={chat} size={28} />
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink">{title}</span>
        {counts(chat) && <span className="grid h-[18px] min-w-[18px] place-items-center rounded-full bg-brand-600 px-1 text-[10.5px] font-bold text-white">{chat.unread > 99 ? "99+" : chat.unread}</span>}
      </button>
      <button type="button" onClick={() => closeDockChat(id)} aria-label={`Close ${title}`} className="mr-1 grid h-7 w-7 place-items-center rounded-md text-ink-subtle opacity-0 hover:bg-canvas hover:text-ink focus-visible:opacity-100 group-hover:opacity-100">
        <IconX size={13} />
      </button>
    </div>
  );
}

/** Open: the chat list with a search box and one filter (All / Unread / People / Groups / Apps). */
function DockPanel({ onNew, activeId }: { onNew: () => void; activeId: string | null }) {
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
          setDockPanel(false);
        }
      }}
      className={cn(shell, "flex h-[min(600px,calc(100dvh-80px))] w-[380px] flex-col overflow-hidden")}
    >
      <header className="flex items-center gap-1 pb-2.5 pl-4 pr-2 pt-3">
        <h2 className="flex-1 text-[16.5px] font-bold text-ink">Quick chat</h2>
        <button type="button" onClick={onNew} className="grid h-8 w-8 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="New chat" title="New chat">
          <IconPlus size={17} />
        </button>
        <button type="button" onClick={() => router.push("/chat")} className="grid h-8 w-8 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Open Chat" title="Open Chat">
          <IconExternal size={15} />
        </button>
        <button type="button" onClick={() => setDockPanel(false)} className="grid h-8 w-8 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Close quick chat" title="Close (Alt+Q)">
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
                    <span className={cn("absolute -top-1.5 left-2.5 grid h-4 min-w-4 place-items-center rounded-full bg-brand-600 px-1 text-[9.5px] font-bold text-white ring-2", on ? "ring-surface" : "ring-[color-mix(in_srgb,var(--color-surface)_95%,var(--color-ink))]")}>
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
              <DockRow key={c.id} chat={c} active={c.id === activeId} meId={me?.id ?? null} nameOf={nameOf} />
            ))}
            {pinned.length > 0 && recent.length > 0 && <Heading>Recent</Heading>}
            {recent.map((c) => (
              <DockRow key={c.id} chat={c} active={c.id === activeId} meId={me?.id ?? null} nameOf={nameOf} />
            ))}
          </>
        )}
      </div>
    </section>
  );
}

const Heading = ({ children }: { children: React.ReactNode }) => <div className="px-2.5 pb-1 pt-2.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-muted">{children}</div>;

let hoverTimer = 0;

function DockRow({ chat, active, meId, nameOf }: { chat: ChatSummary; active: boolean; meId: string | null; nameOf: (id: string | null) => string }) {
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
      className={cn("flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors", active ? "bg-brand-50 dark:bg-ink/[0.08]" : "hover:bg-ink/[0.04]")}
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
            <span className={cn("grid h-[18px] min-w-[18px] place-items-center rounded-full px-1.5 text-[10.5px] font-bold tabular-nums", bold ? "bg-brand-600 text-white" : "bg-brand-200 text-ink-muted")}>{chat.unread >= 99 ? "99+" : chat.unread}</span>
          )}
        </span>
      </span>
    </button>
  );
}
