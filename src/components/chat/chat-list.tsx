"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import { useCachedFetch } from "@/lib/client-cache";
import { useSession } from "@/components/providers/session-provider";
import { chatIsMuted, refreshList, useChatStore } from "@/lib/chat/client";
import { chatTitle, type ChatSummary } from "@/lib/chat/types";
import type { UserBrief } from "@/lib/types";
import { ChatAvatar, listTime, previewText } from "@/components/chat/chat-ui";
import { IconBellOff, IconPin, IconPlus, IconSearch, IconX } from "@/components/ui/icons";
import { Spinner } from "@/components/ui/misc";

type Filter = "all" | "unread" | "dm" | "group" | "app";
const FILTERS: { value: Filter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "unread", label: "Unread" },
  { value: "dm", label: "People" },
  { value: "group", label: "Groups" },
  { value: "app", label: "Apps" },
];

/** The chat list: pinned first, then app groups, groups and people; filters and a name search. */
export function ChatList({ selectedId, onNew }: { selectedId: string | null; onNew: () => void }) {
  const { me } = useSession();
  const list = useChatStore((s) => s.list);
  const listError = useChatStore((s) => s.listError);
  const { data: usersData } = useCachedFetch<{ users: UserBrief[] }>("/api/users");
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");

  const names = useMemo(() => new Map((usersData?.users ?? []).map((u) => [u.id, u.first_name || u.name?.split(" ")[0] || "Someone"])), [usersData]);
  const nameOf = (id: string | null) => (id ? names.get(id) ?? "Someone" : "");
  const unreadCount = useMemo(() => (list ?? []).filter((c) => c.unread > 0 && (!chatIsMuted(c) || c.mentioned)).length, [list]);

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (list ?? []).filter((c) => {
      if (filter === "unread" && !(c.unread > 0 || c.mentioned)) return false;
      if ((filter === "dm" || filter === "group" || filter === "app") && c.kind !== filter) return false;
      return !needle || chatTitle(c, me?.id).toLowerCase().includes(needle);
    });
  }, [list, filter, q, me?.id]);

  const sections = useMemo(() => {
    if (filter !== "all" || q.trim()) return [{ key: "all", label: "", items: shown }];
    const pinned = shown.filter((c) => c.pinned_at);
    const rest = shown.filter((c) => !c.pinned_at);
    return [
      { key: "pinned", label: "Pinned", items: pinned },
      { key: "app", label: "App groups", items: rest.filter((c) => c.kind === "app") },
      { key: "group", label: "Groups", items: rest.filter((c) => c.kind === "group") },
      { key: "dm", label: "People", items: rest.filter((c) => c.kind === "dm") },
    ].filter((s) => s.items.length);
  }, [shown, filter, q]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-col gap-2.5 px-3 pb-2.5 pt-3 sm:px-3.5">
        <div className="flex items-center gap-2">
          <h1 className="min-w-0 flex-1 text-[19px] font-semibold tracking-tight text-ink">Chat</h1>
          <button type="button" onClick={onNew} className="tap inline-flex h-9 items-center gap-1.5 rounded-lg bg-ink px-3 text-[13px] font-semibold text-on-ink hover:bg-ink-hover">
            <IconPlus size={15} /> New chat
          </button>
        </div>
        <label className="flex h-9 items-center gap-2 rounded-lg border border-line bg-surface px-2.5 text-ink-subtle focus-within:border-ink">
          <IconSearch size={15} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search chats" aria-label="Search chats" className="min-w-0 flex-1 bg-transparent text-[13.5px] text-ink outline-none placeholder:text-ink-subtle" />
          {q && (
            <button type="button" onClick={() => setQ("")} aria-label="Clear search" className="rounded p-0.5 hover:text-ink">
              <IconX size={13} />
            </button>
          )}
        </label>
        <div className="no-scrollbar -mx-1 flex gap-1.5 overflow-x-auto px-1">
          {FILTERS.map((f) => (
            <button
              key={f.value}
              type="button"
              onClick={() => setFilter(f.value)}
              aria-pressed={filter === f.value}
              className={cn("h-7 shrink-0 rounded-full px-2.5 text-[12.5px] font-medium ring-1 ring-inset transition-colors", filter === f.value ? "bg-ink text-on-ink ring-ink" : "bg-surface text-ink-muted ring-line hover:text-ink")}
            >
              {f.label}
              {f.value === "unread" && unreadCount > 0 && <span className="ml-1 tabular-nums">{unreadCount}</span>}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-3 sm:px-2">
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
        ) : !shown.length ? (
          <div className="px-4 py-10 text-center text-[13px] text-ink-muted">
            {q.trim() ? "No chat by that name." : filter === "unread" ? "You're all caught up." : list.length ? "Nothing here." : "No chats yet — start one with New chat."}
          </div>
        ) : (
          sections.map((s) => (
            <div key={s.key}>
              {s.label && <div className="px-2.5 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-muted">{s.label}</div>}
              <ul className="flex flex-col gap-px">
                {s.items.map((c) => (
                  <li key={c.id}>
                    <ChatRow chat={c} active={c.id === selectedId} meId={me?.id ?? null} nameOf={nameOf} />
                  </li>
                ))}
              </ul>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function ChatRow({ chat, active, meId, nameOf }: { chat: ChatSummary; active: boolean; meId: string | null; nameOf: (id: string | null) => string }) {
  const muted = chatIsMuted(chat);
  const bold = chat.unread > 0 && (!muted || chat.mentioned);
  const title = chatTitle(chat, meId ?? undefined);
  return (
    <Link
      href={`/chat/${chat.id}`}
      scroll={false}
      aria-current={active ? "page" : undefined}
      aria-label={`${title}${chat.unread ? `, ${chat.unread} unread` : ""}`}
      className={cn("flex items-center gap-2.5 rounded-xl px-2.5 py-2 transition-colors", active ? "bg-surface shadow-[0_0_0_1px_var(--color-line)]" : "hover:bg-ink/[0.04] active:bg-ink/[0.07]")}
    >
      <ChatAvatar chat={chat} size={40} />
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
