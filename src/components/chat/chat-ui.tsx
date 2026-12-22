"use client";

import { useState, useMemo } from "react";
import { cn } from "@/lib/cn";
import { IconApps, IconUsers } from "@/components/ui/icons";
import { iconSrc } from "@/components/ui/task-chips";
import { nameInitials } from "@/lib/name";
import { dateTimeParts } from "@/lib/time";
import type { ChatMember, ChatMessage, ChatSummary } from "@/lib/chat/types";
import { flatBody } from "@/lib/chat/moment";

/** India-time day key ("2026-12-07") — chat dividers and "Today" follow the panel's one clock. */
let dayFmt: Intl.DateTimeFormat | null = null;
export function istDay(iso: string): string {
  dayFmt ??= new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" });
  return dayFmt.format(new Date(iso));
}

/** "10:42 am" */
export const clock = (iso: string) => dateTimeParts(iso)?.time ?? "";

/** The list's time: today → time, this week → weekday, older → date. */
export function listTime(iso: string | null): string {
  if (!iso) return "";
  const d = istDay(iso);
  const today = istDay(new Date().toISOString());
  if (d === today) return clock(iso);
  const yesterday = istDay(new Date(Date.now() - 86_400_000).toISOString());
  if (d === yesterday) return "Yesterday";
  const age = Date.now() - Date.parse(iso);
  if (age < 6 * 86_400_000) return new Intl.DateTimeFormat("en-IN", { weekday: "short", timeZone: "Asia/Kolkata" }).format(new Date(iso));
  // "27 Oct" this year, "27 Oct 2025" before.
  return (dateTimeParts(iso)?.date ?? "").replace(` ${new Date().getFullYear()}`, "");
}

/** A day divider's words. */
export function dayLabel(iso: string): string {
  const d = istDay(iso);
  if (d === istDay(new Date().toISOString())) return "Today";
  if (d === istDay(new Date(Date.now() - 86_400_000).toISOString())) return "Yesterday";
  return new Intl.DateTimeFormat("en-IN", { weekday: "long", day: "numeric", month: "long", timeZone: "Asia/Kolkata" }).format(new Date(iso));
}

export const personName = (p: { first_name: string | null; last_name: string | null } | null | undefined) => (p ? [p.first_name, p.last_name].filter(Boolean).join(" ") || "Someone" : "Someone");
export const firstName = (p: { first_name: string | null; last_name: string | null } | null | undefined) => p?.first_name || personName(p).split(" ")[0];

/** A chat's picture: a person's initials (round) or a group's / app's (rounded square), on its colour. */
export function ChatAvatar({ chat, size = 40, online, className }: { chat: Pick<ChatSummary, "kind" | "title" | "color" | "other" | "icon_url">; size?: number; online?: boolean | "online" | "away"; className?: string }) {
  const isPerson = chat.kind === "dm";
  const inactive = isPerson && chat.other?.is_active === false;
  const label = isPerson ? nameInitials(chat.other?.first_name ?? null, chat.other?.last_name ?? null, "?") : initialsOf(chat.title || "G");
  const bg = isPerson ? chat.other?.color || "#64748b" : chat.color;
  const [broken, setBroken] = useState(false);
  return (
    <span className={cn("relative inline-flex shrink-0", className)} style={{ width: size, height: size }} aria-hidden>
      {chat.kind === "app" && chat.icon_url && !broken ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={iconSrc(chat.icon_url)} alt="" onError={() => setBroken(true)} className="h-full w-full rounded-[28%] object-cover ring-1 ring-line" />
      ) : (
        <span
          className={cn("flex h-full w-full select-none items-center justify-center font-semibold uppercase text-white", isPerson ? "rounded-full" : "rounded-[28%]", inactive && "opacity-45 grayscale")}
          style={{ backgroundColor: bg, fontSize: Math.round(size * 0.34) }}
        >
          {/* Groups: a people icon; an app group without its store icon: an app icon. People keep their initials. */}
          {isPerson ? label : chat.kind === "app" ? <IconApps size={Math.round(size * 0.48)} strokeWidth={1.9} /> : <IconUsers size={Math.round(size * 0.5)} strokeWidth={1.9} />}
        </span>
      )}
      {online && (
        <span
          className={cn("absolute -bottom-0.5 -right-0.5 rounded-full ring-2 ring-surface", size >= 36 ? "h-3 w-3" : "h-2.5 w-2.5", online === "away" ? "bg-amber-400" : "bg-emerald-500")}
          title={online === "away" ? "Away" : "Online"}
        />
      )}
    </span>
  );
}

function initialsOf(s: string): string {
  const words = s.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "G";
  return (words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[1][0]).toUpperCase();
}

/** The list's one-line preview of the last message. */
export function previewText(c: ChatSummary, meId: string | null, nameOf: (id: string | null) => string): string {
  const m = c.last_message;
  if (!m) return c.kind === "app" ? "App group — say hello" : c.kind === "group" ? "Group created" : "Say hello";
  if (m.kind === "system") return m.body;
  if (m.deleted) return "Message deleted";
  const text = flatBody(m.body) || (m.files === 1 ? "Sent a file" : m.files > 1 ? `Sent ${m.files} files` : "");
  const who = m.sender_id === meId ? "You" : c.kind === "dm" ? "" : nameOf(m.sender_id);
  return who ? `${who}: ${text}` : text;
}

export function isOnlyEmoji(body: string): boolean {
  const t = body.trim();
  return !!t && t.length <= 12 && /^(\p{Extended_Pictographic}|\p{Emoji_Component}|‍|️|\s)+$/u.test(t) && !/^[\d#*\s]+$/.test(t);
}

export const sameAuthorRun = (a: ChatMessage | undefined, b: ChatMessage) =>
  !!a && a.kind === "text" && b.kind === "text" && a.sender_id === b.sender_id && Date.parse(b.created_at) - Date.parse(a.created_at) < 5 * 60_000 && istDay(a.created_at) === istDay(b.created_at);

/** "just now" / "5 min ago" / "2 h ago" / "yesterday, 4:07 pm" / "27 Oct". */
export function agoText(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "";
  const ago = now - Date.parse(iso);
  if (Number.isNaN(ago)) return "";
  if (ago < 90_000) return "just now";
  if (ago < 3_600_000) return `${Math.round(ago / 60_000)} min ago`;
  if (ago < 86_400_000 && istDay(iso) === istDay(new Date(now).toISOString())) return `${Math.round(ago / 3_600_000)} h ago`;
  if (istDay(iso) === istDay(new Date(now - 86_400_000).toISOString())) return `yesterday, ${clock(iso)}`;
  return (dateTimeParts(iso)?.date ?? "").replace(` ${new Date(now).getFullYear()}`, "");
}

/** "Last seen 5 min ago" / "Last seen yesterday, 4:07 pm" / "Last seen 27 Oct". */
export function lastSeenText(iso: string | null | undefined, now = Date.now()): string {
  const t = agoText(iso, now);
  return t ? `Last seen ${t}` : "";
}

/** The last of a run of messages from one person (where its time and ticks go). */
export const isRunTail = (m: ChatMessage, next: ChatMessage | undefined) =>
  !next || !sameAuthorRun(m, next) || !!next.pinned_at || !!(next.parent_id && next.also_in_chat);

/** "4:07 pm" today, else "27 Oct 4:07 pm" (search results, pinned messages). */
export function whenText(iso: string): string {
  return istDay(iso) === istDay(new Date().toISOString()) ? clock(iso) : `${listTime(iso)} ${clock(iso)}`;
}

/**
 * The chat's members by id, for message rows (names, colours). It stays the same object while only read
 * marks or last-seen times move, so the memoised rows don't all redraw each time someone reads the chat.
 */
export function useMemberMap(list: ChatMember[] | undefined): Map<string, ChatMember> {
  const key = (list ?? []).map((m) => `${m.id}|${m.first_name}|${m.last_name}|${m.color}|${m.is_active}|${m.title ?? ""}|${m.role}`).join(",");
  // eslint-disable-next-line react-hooks/exhaustive-deps -- rebuilt only when what rows show changes (key)
  return useMemo(() => new Map((list ?? []).map((m) => [m.id, m])), [key]);
}
