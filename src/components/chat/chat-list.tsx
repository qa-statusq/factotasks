"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import { useCachedFetch } from "@/lib/client-cache";
import { useSession } from "@/components/providers/session-provider";
import { chatIsMuted, prefetchChat, refreshList, searchMessages, useChatStore } from "@/lib/chat/client";
import { chatTitle, type ChatMessage, type ChatSummary } from "@/lib/chat/types";
import { Snippet } from "@/components/chat/conversation";
import type { UserBrief } from "@/lib/types";
import { ChatAvatar, listTime, previewText } from "@/components/chat/chat-ui";
import { IconApps, IconBellOff, IconChevronDown, IconEdit, IconPin, IconSearch, IconX } from "@/components/ui/icons";
import { Spinner } from "@/components/ui/misc";

type Filter = "all" | "unread" | "dm" | "group" | "app";
const FILTERS: { value: Filter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "unread", label: "Unread" },
  { value: "dm", label: "People" },
  { value: "group", label: "Groups" },
  { value: "app", label: "Apps" },
];

/** The chat list: pinned, then the newest conversations; app groups nobody has written in fold into one row. Filters and a name search. */
export function ChatList({ selectedId, onNew }: { selectedId: string | null; onNew: () => void }) {
  const { me } = useSession();
  const list = useChatStore((s) => s.list);
  const listError = useChatStore((s) => s.listError);
  const { data: usersData } = useCachedFetch<{ users: UserBrief[] }>("/api/users");
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");

  const names = useMemo(() => new Map((usersData?.users ?? []).map((u) => [u.id, u.first_name || u.name?.split(" ")[0] || "Someone"])), [usersData]);
  const nameOf = (id: string | null) => (id ? names.get(id) ?? "Someone" : "");
  // Messages matching the search, across every chat (2+ letters, after a short pause).
  const [found, setFound] = useState<{ q: string; items: ChatMessage[] | null } | null>(null);
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) return;
    // A late answer for an older term mustn't overwrite the newer one (the results would spin forever).
    let live = true;
    const t = window.setTimeout(async () => {
      const items = await searchMessages(term);
      if (live) setFound({ q: term, items });
    }, 320);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [q]);
  const term = q.trim();
  const msgHits = term.length >= 2 && found?.q === term ? found.items : undefined;
  const unreadCount = useMemo(() => (list ?? []).filter((c) => c.unread > 0 && (!chatIsMuted(c) || c.mentioned)).length, [list]);

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (list ?? []).filter((c) => {
      if (filter === "unread" && !(c.unread > 0 || c.mentioned)) return false;
      if ((filter === "dm" || filter === "group" || filter === "app") && c.kind !== filter) return false;
      return !needle || chatTitle(c, me?.id).toLowerCase().includes(needle);
    });
  }, [list, filter, q, me?.id]);

  // Newest conversation first, whatever its kind (pinned ones above). Chats nobody has written in yet
  // (most app groups at the start) wait underneath, so they never push real conversations down.
  const sections = useMemo(() => {
    const talked = (c: ChatSummary) => c.last_seq > 0 && !!c.last_message_at;
    const byLatest = (a: ChatSummary, b: ChatSummary) => (b.last_message_at ?? "").localeCompare(a.last_message_at ?? "");
    const KIND = { dm: 0, group: 1, app: 2 } as const;
    const quiet = (items: ChatSummary[]) => items.sort((a, b) => KIND[a.kind] - KIND[b.kind] || chatTitle(a, me?.id).localeCompare(chatTitle(b, me?.id)));
    if (filter !== "all" || q.trim()) return { lists: [{ key: "all", label: "", items: [...shown.filter(talked).sort(byLatest), ...quiet(shown.filter((c) => !talked(c)))] }], apps: [] as ChatSummary[] };
    const pinned = shown.filter((c) => c.pinned_at);
    const rest = shown.filter((c) => !c.pinned_at);
    const silent = quiet(rest.filter((c) => !talked(c)));
    return {
      lists: [
        { key: "pinned", label: "Pinned", items: pinned },
        { key: "recent", label: pinned.length ? "Recent" : "", items: [...rest.filter(talked).sort(byLatest), ...silent.filter((c) => c.kind !== "app")] },
      ].filter((s) => s.items.length),
      // App groups nobody has written in yet fold into one row ("Quiet app groups") instead of a long list.
      apps: silent.filter((c) => c.kind === "app"),
    };
  }, [shown, filter, q, me?.id]);
  const [appsOpen, setAppsOpen] = useState(false);
  const appsShown = appsOpen || sections.apps.some((c) => c.id === selectedId);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-col gap-2.5 px-3 pb-2.5 pt-3 sm:px-3.5">
        <div className="flex items-center gap-2">
          <h1 className="min-w-0 flex-1 text-[19px] font-semibold tracking-tight text-ink">Chat</h1>
          <button type="button" onClick={onNew} aria-label="New chat" title="New chat" className="tap grid h-9 w-9 place-items-center rounded-[10px] border border-line bg-surface text-ink transition-colors hover:bg-canvas">
            <IconEdit size={16} />
          </button>
        </div>
        <label className="flex h-9 items-center gap-2 rounded-[10px] bg-ink/[0.05] px-2.5 text-ink-subtle ring-inset transition-[background-color,box-shadow] duration-150 focus-within:bg-surface focus-within:ring-1 focus-within:ring-ink/20">
          <IconSearch size={15} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search chats" aria-label="Search chats" className="min-w-0 flex-1 bg-transparent text-[13.5px] text-ink outline-none placeholder:text-ink-subtle" />
          {q && (
            <button type="button" onClick={() => setQ("")} aria-label="Clear search" className="rounded p-0.5 hover:text-ink">
              <IconX size={13} />
            </button>
          )}
        </label>
        <div className="no-scrollbar flex gap-4 overflow-x-auto border-b border-line px-0.5">
          {FILTERS.map((f) => (
            <button
              key={f.value}
              type="button"
              onClick={() => setFilter(f.value)}
              aria-pressed={filter === f.value}
              className={cn(
                "-mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 pb-2 pt-1 text-[13px] transition-colors",
                filter === f.value ? "border-ink font-semibold text-ink" : "border-transparent font-medium text-ink-muted hover:text-ink",
              )}
            >
              {f.label}
              {f.value === "unread" && unreadCount > 0 && <span className="grid h-4 min-w-4 place-items-center rounded-full bg-ink px-1 text-[10.5px] font-bold tabular-nums text-on-ink">{unreadCount}</span>}
            </button>
          ))}
        </div>
      </div>

      <div className="scroll-quiet min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-3 sm:px-2">
        {list === null ? (
          listError ? (
            <div className="px-3 py-8 text-center text-[13px] text-ink-muted">
              Couldn&apos;t load your chats.{" "}
              <button type="button" onClick={() => void refreshList()} className="font-semibold text-ink underline underline-offset-2">
                Try again
              </button>
            </div>
          ) : (
            <div className="flex justify-center py-10 text-ink-subtle">
              <Spinner />
            </div>
          )
        ) : !shown.length && !term ? (
          <div className="px-4 py-10 text-center text-[13px] text-ink-muted">
            { filter === "unread" ? "You're all caught up." : list.length ? "Nothing here." : "No chats yet — start one with New chat."}
          </div>
        ) : (
          <>
            {sections.lists.map((s) => (
              <div key={s.key}>
                {s.label && <div className="px-2.5 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-muted">{s.label}</div>}
                <ul className="flex flex-col gap-px pt-1">
                  {s.items.map((c) => (
                    <li key={c.id}>
                      <ChatRow chat={c} active={c.id === selectedId} meId={me?.id ?? null} nameOf={nameOf} />
                    </li>
                  ))}
                </ul>
              </div>
            ))}
            {sections.apps.length > 0 && (
              <div className="mt-1">
                <button
                  type="button"
                  onClick={() => setAppsOpen((o) => !o)}
                  aria-expanded={appsShown}
                  className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-ink/[0.04]"
                >
                  <span className="grid h-10 w-10 shrink-0 place-items-center rounded-[28%] bg-ink/[0.06] text-ink-muted" aria-hidden>
                    <IconApps size={19} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[14px] font-medium text-ink">Quiet app groups</span>
                    <span className="block truncate text-[12.5px] text-ink-muted">
                      {sections.apps.length} {sections.apps.length === 1 ? "group" : "groups"} with no messages yet
                    </span>
                  </span>
                  <IconChevronDown size={16} className={cn("text-ink-subtle transition-transform", appsShown ? "rotate-180" : "")} />
                </button>
                {appsShown && (
                  <ul className="flex flex-col gap-px">
                    {sections.apps.map((c) => (
                      <li key={c.id}>
                        <ChatRow chat={c} active={c.id === selectedId} meId={me?.id ?? null} nameOf={nameOf} />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </>
        )}
        {list && term && !shown.length && <p className="px-3 pb-1 pt-3 text-[12.5px] text-ink-muted">No chat by that name.</p>}
        {list && term.length >= 2 && (
          <div>
            <div className="px-2.5 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-muted">Messages</div>
            {msgHits === undefined ? (
              <div className="flex justify-center py-4 text-ink-subtle">
                <Spinner />
              </div>
            ) : msgHits === null ? (
              <p className="px-3 py-2 text-[12.5px] text-ink-muted">Couldn&apos;t search messages — try again.</p>
            ) : !msgHits.length ? (
              <p className="px-3 py-2 text-[12.5px] text-ink-muted">No messages with &ldquo;{term}&rdquo;.</p>
            ) : (
              <ul className="flex flex-col gap-px">
                {msgHits.map((m) => {
                  const chat = list.find((c) => c.id === m.chat_id);
                  const href = m.parent_id && !m.also_in_chat ? `/chat/${m.chat_id}?thread=${m.parent_id}` : `/chat/${m.chat_id}?m=${m.seq}`;
                  return (
                    <li key={m.id}>
                      <Link href={href} className="flex flex-col gap-0.5 rounded-lg px-2.5 py-2 hover:bg-surface">
                        <span className="flex items-baseline gap-2 text-[12px]">
                          <span className="min-w-0 truncate font-semibold text-ink">{chat ? chatTitle(chat, me?.id) : "Chat"}</span>
                          <span className="shrink-0 text-ink-subtle">{listTime(m.created_at)}</span>
                        </span>
                        <span className="text-[12px] text-ink-subtle">{nameOf(m.sender_id)}{m.parent_id ? " · in a thread" : ""}</span>
                        <Snippet text={m.body} term={term} />
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

let hoverTimer = 0;

function ChatRow({ chat, active, meId, nameOf }: { chat: ChatSummary; active: boolean; meId: string | null; nameOf: (id: string | null) => string }) {
  const muted = chatIsMuted(chat);
  const bold = chat.unread > 0 && (!muted || chat.mentioned);
  const title = chatTitle(chat, meId ?? undefined);
  // One-to-one chats: the person's dot (green online, amber away). Only this row redraws when it changes.
  const otherId = chat.kind === "dm" && chat.other && chat.other.id !== meId && chat.other.is_active !== false ? chat.other.id : null;
  const live = useChatStore((s) => (otherId ? s.presence[otherId] : undefined));
  return (
    <Link
      href={`/chat/${chat.id}`}
      scroll={false}
      aria-current={active ? "page" : undefined}
      aria-label={`${title}${live === "online" ? ", online" : ""}${chat.unread ? `, ${chat.unread} unread` : ""}`}
      onMouseEnter={() => {
        hoverTimer = window.setTimeout(() => prefetchChat(chat.id), 120);
      }}
      onMouseLeave={() => window.clearTimeout(hoverTimer)}
      onTouchStart={() => prefetchChat(chat.id)}
      onFocus={() => prefetchChat(chat.id)}
      className={cn("flex items-center gap-2.5 rounded-xl px-2.5 py-2 transition-colors", active ? "bg-ink/[0.075]" : "hover:bg-ink/[0.04] active:bg-ink/[0.07]")}
    >
      {/* The list marks only people who are online now (green); away people get no dot here. */}
      <ChatAvatar chat={chat} size={40} online={live === "online" ? "online" : undefined} />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className={cn("min-w-0 flex-1 truncate text-[14px]", bold ? "font-semibold text-ink" : "font-medium text-ink")}>{title}</span>
          <span className={cn("shrink-0 text-[11.5px] tabular-nums", bold ? "font-semibold text-ink" : "text-ink-subtle")}>{listTime(chat.last_message_at)}</span>
        </span>
        <span className="mt-0.5 flex items-center gap-1.5">
          <span className={cn("min-w-0 flex-1 truncate text-[12.5px]", bold ? "font-medium text-ink" : "text-ink-muted")}>
            {chat.archived_at ? "Read-only · app archived" : previewText(chat, meId, nameOf)}
          </span>
          {chat.pinned_at && <IconPin size={12} className="text-ink-subtle" aria-label="Pinned" />}
          {muted && <IconBellOff size={12} className="text-ink-subtle" aria-label="Muted" />}
          {chat.mentioned && <span className="grid h-[18px] min-w-[18px] place-items-center rounded-full bg-amber-500 px-1 text-[11px] font-bold text-white" aria-label="Mentions you">@</span>}
          {chat.unread > 0 && (
            <span className={cn("grid h-[18px] min-w-[18px] place-items-center rounded-full px-1.5 text-[10.5px] font-bold tabular-nums", muted && !chat.mentioned ? "bg-brand-200 text-ink-muted" : "bg-ink text-on-ink")}>
              {chat.unread >= 99 ? "99+" : chat.unread}
            </span>
          )}
        </span>
      </span>
    </Link>
  );
}
