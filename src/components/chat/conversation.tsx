"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { cn } from "@/lib/cn";
import { PlatformGlyph } from "@/components/ui/task-chips";
import { fmtYmd } from "@/lib/time";
import { useSession } from "@/components/providers/session-provider";
import { Spinner } from "@/components/ui/misc";
import { AttachmentViewer } from "@/components/attachment-viewer-lazy";
import { IconBack, IconCalendar, IconChevronDown, IconChevronRight, IconDash, IconExternal, IconMore, IconSearch, IconX } from "@/components/ui/icons";
import { CHAT_KEEP, chatState, consumeFocus, jumpTo, trimThread, loadChat, loadDetails, loadNewer, loadOlder, markRead, searchMessages, holdOpenChat, suggestTask, useChatStore, type PendingMessage } from "@/lib/chat/client";
import { fallbackSuggestion } from "@/lib/chat/task-suggest";
import { istToday } from "@/lib/ist";
import { chatTitle, CHAT_LIMITS, type ChatAttachment, type ChatExtras, type ChatMember, type ChatMessage, type ChatQuote } from "@/lib/chat/types";
import type { TaskAttachment } from "@/lib/types";
import { ChatAvatar, agoText, dayLabel, isRunTail, istDay, lastSeenText, personName, sameAuthorRun, whenText, useMemberMap } from "@/components/chat/chat-ui";
import { MessageRow, PendingRow, typingText, type MessageActions, type Receipt, type SeenInfo } from "@/components/chat/message";
import { MessageInfo } from "@/components/chat/message-info";
import { useMakeTask } from "@/components/chat/make-task";
import { Composer } from "@/components/chat/composer";

const subscribeVisibility = (cb: () => void) => {
  document.addEventListener("visibilitychange", cb);
  window.addEventListener("focus", cb);
  window.addEventListener("blur", cb);
  return () => {
    document.removeEventListener("visibilitychange", cb);
    window.removeEventListener("focus", cb);
    window.removeEventListener("blur", cb);
  };
};
const useInFront = () => useSyncExternalStore(subscribeVisibility, () => document.visibilityState === "visible" && document.hasFocus(), () => false);

const EMPTY_PENDING: PendingMessage[] = [];
const NO_TYPING: Record<string, { until: number; parent: string | null }> = {};

/** One open chat: header, messages, composer. Mounted per chat (key = id), so every chat starts fresh. */
export function Conversation({
  chatId,
  jumpSeq,
  onJumped,
  onBack,
  onDetails,
  onOpenThread,
  dock,
}: {
  chatId: string;
  /** Open at this message (search result / pinned message). */
  jumpSeq: number | null;
  /** The jump is done: the page drops ?m= from the address. */
  onJumped?: () => void;
  onBack: () => void;
  onDetails: () => void;
  onOpenThread: (rootId: string) => void;
  /** Shown in the quick chat window (desktop dock): a compact header with open full page / minimise / close. */
  dock?: { onOpenFull: () => void; onMinimise: () => void; onClose: () => void };
}) {
  const { me, isAdmin } = useSession();
  const meId = me?.id ?? null;
  const summary = useChatStore((s) => s.list?.find((c) => c.id === chatId) ?? null);
  const thread = useChatStore((s) => s.threads[chatId]);
  const pending = useChatStore((s) => s.pending[chatId] ?? EMPTY_PENDING);
  const details = useChatStore((s) => s.details[chatId]);
  const typing = useChatStore((s) => s.typing[chatId] ?? NO_TYPING);
  const presence = useChatStore((s) => s.presence);
  const inFront = useInFront();

  // ?m=<seq> opens the chat at that message once; then the address drops it (a reload, Back or coming back
  // to this chat opens it normally, not at the old message again).
  const jumped = useRef(false);
  const onJumpedRef = useRef(onJumped);
  useEffect(() => {
    onJumpedRef.current = onJumped;
  });
  useEffect(() => {
    if (jumpSeq) {
      jumped.current = true;
      void jumpTo(chatId, jumpSeq).then(() => onJumpedRef.current?.());
    } else if (!jumped.current) void loadChat(chatId);
  }, [chatId, jumpSeq]);
  useEffect(() => {
    void loadDetails(chatId);
  }, [chatId]);
  // This chat is the one on screen while the tab is in front (read marks, no push for it).
  useEffect(() => (inFront ? holdOpenChat(chatId) : undefined), [chatId, inFront]);

  // Where "New messages" goes: what was unread when the chat opened (kept while it stays open).
  const [unreadFrom, setUnreadFrom] = useState<number | null>(() => (summary ? summary.last_read_seq : null));
  if (unreadFrom === null && summary) setUnreadFrom(summary.last_read_seq);

  const members = useMemberMap(details?.members);
  const messages = useMemo(() => thread?.messages ?? [], [thread]);
  const mainPending = useMemo(() => pending.filter((p) => !p.parent_id || p.also), [pending]);
  const lastSeq = messages.length ? messages[messages.length - 1].seq : 0;
  const firstSeq = messages.length ? messages[0].seq : 0;
  const hasNewer = !!thread?.hasNewer;

  /* ---------- scrolling ---------- */
  const scroller = useRef<HTMLDivElement | null>(null);
  const topSentinel = useRef<HTMLDivElement | null>(null);
  const bottomSentinel = useRef<HTMLDivElement | null>(null);
  const positioned = useRef(false);
  const stick = useRef(true);
  const prepend = useRef<{ height: number; top: number } | null>(null);
  const focusAt = useRef(0);
  const [atBottom, setAtBottom] = useState(true);
  const [leftAt, setLeftAt] = useState(0);
  const [flashSeq, setFlashSeq] = useState<number | null>(null);

  const toBottom = useCallback((smooth = false) => {
    const el = scroller.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  }, []);

  // First paint of the messages: at the first unread one, or the bottom (a jump positions itself below).
  useLayoutEffect(() => {
    if (positioned.current || !thread || thread.loading || !scroller.current) return;
    positioned.current = true;
    if (thread.focus) return;
    const divider = scroller.current.querySelector<HTMLElement>("[data-unread-divider]");
    if (divider) {
      scroller.current.scrollTop = Math.max(0, divider.offsetTop - 80);
      stick.current = false;
    } else toBottom();
  }, [thread, toBottom]);

  // Older messages added above: keep what was on screen exactly where it was.
  useLayoutEffect(() => {
    const el = scroller.current;
    const p = prepend.current;
    if (!el || !p) return;
    el.scrollTop = el.scrollHeight - p.height + p.top;
    prepend.current = null;
  }, [firstSeq]);

  // New messages (or my own being sent): follow them when already at the bottom.
  const lastMine = messages.length ? messages[messages.length - 1].sender_id === meId : false;
  useLayoutEffect(() => {
    if (!positioned.current || hasNewer || Date.now() - focusAt.current < 1500) return;
    if (stick.current || lastMine || mainPending.length) toBottom();
  }, [lastSeq, mainPending.length, lastMine, toBottom, hasNewer]);

  // A jump: the message in the middle of the screen, flashed for a moment.
  const focus = thread?.focus;
  const focusLoading = !!thread?.loading;
  const flashTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(flashTimer.current), []);
  useLayoutEffect(() => {
    if (!focus || !scroller.current || focusLoading) return;
    const el = scroller.current.querySelector<HTMLElement>(`[data-seq="${focus.seq}"]`);
    if (!el) return;
    focusAt.current = Date.now();
    stick.current = false;
    el.scrollIntoView({ block: "center" });
    setFlashSeq(focus.seq);
    window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlashSeq(null), 2200);
    // Shown once: coming back to this chat later opens it normally.
    consumeFocus(chatId);
  }, [focus, focusLoading, chatId]);

  // Images load after layout: stay at the bottom while they do.
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (stick.current && !hasNewer) el.scrollTop = el.scrollHeight;
    });
    const inner = el.firstElementChild;
    if (inner) ro.observe(inner);
    // The list itself got shorter (keyboard opened, composer grew): stay on the newest message.
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasNewer]);

  // The top reached: load older messages. The bottom reached after a jump: load newer ones.
  const hasMore = !!thread?.hasMore;
  useEffect(() => {
    const top = topSentinel.current;
    const bottom = bottomSentinel.current;
    if (typeof IntersectionObserver === "undefined" || !scroller.current) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (!positioned.current || !scroller.current) return;
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          if (e.target === top) {
            prepend.current = { height: scroller.current.scrollHeight, top: scroller.current.scrollTop };
            void loadOlder(chatId);
          } else if (e.target === bottom) void loadNewer(chatId);
        }
      },
      { root: scroller.current, rootMargin: "400px 0px 400px 0px" },
    );
    if (top) io.observe(top);
    if (bottom) io.observe(bottom);
    return () => io.disconnect();
  }, [chatId, hasMore, hasNewer, lastSeq]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    stick.current = bottom;
    if (bottom !== atBottom) {
      setAtBottom(bottom);
      if (!bottom) setLeftAt(lastSeq);
    }
  };

  // Read while the newest message is on screen and the tab is in front.
  useEffect(() => {
    if (atBottom && inFront && lastSeq && positioned.current && !hasNewer) markRead(chatId, lastSeq);
  }, [atBottom, inFront, lastSeq, chatId, hasNewer]);

  // Screen readers: only NEW messages from others are announced (not older pages loading, not my own sends).
  const [announce, setAnnounce] = useState("");
  const announcedSeq = useRef<number | null>(null);
  useEffect(() => {
    announcedSeq.current = null;
  }, [chatId]);
  useEffect(() => {
    const newest = messages.at(-1);
    if (!newest) return;
    if (announcedSeq.current === null || hasNewer) {
      announcedSeq.current = newest.seq;
      return;
    }
    const fresh = messages.filter((m) => m.seq > (announcedSeq.current ?? 0) && m.sender_id !== meId && m.kind === "text" && !m.deleted_at);
    announcedSeq.current = Math.max(announcedSeq.current, newest.seq);
    const last = fresh.at(-1);
    if (!last) return;
    const who = last.sender_id && members.get(last.sender_id) ? personName(members.get(last.sender_id)) : "Someone";
    const what = last.body ? last.body.slice(0, 140) : last.attachments.length ? `${last.attachments.length} file${last.attachments.length === 1 ? "" : "s"}` : "";
    const text = `${fresh.length > 1 ? `${fresh.length} new messages. ` : ""}${who}: ${what}`;
    const t = window.setTimeout(() => setAnnounce(text), 0);
    return () => window.clearTimeout(t);
  }, [messages, hasNewer, meId, members]);

  // Long-running chats stay light: at the newest messages, keep only the last ~300 on the page.
  useEffect(() => {
    if (atBottom && !hasNewer && messages.length > CHAT_KEEP + 60) trimThread(chatId);
  }, [atBottom, hasNewer, messages.length, chatId]);
  const newBelow = atBottom ? 0 : messages.filter((m) => m.seq > leftAt && m.sender_id !== meId && m.kind === "text").length;
  const goLatest = async () => {
    if (hasNewer) {
      await loadChat(chatId, true);
      positioned.current = true;
      stick.current = true;
      requestAnimationFrame(() => toBottom());
    } else toBottom(true);
  };

  /* ---------- seen, typing, editing ---------- */
  const others = useMemo(() => (details?.members ?? []).filter((m) => m.id !== meId), [details, meId]);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setTick((n) => n + 1), 60_000);
    return () => window.clearInterval(t);
  }, []);
  const myLast = useMemo(() => [...messages].reverse().find((m) => m.sender_id === meId && m.kind === "text" && !m.deleted_at) ?? null, [messages, meId]);
  // Who has seen my last message, and when: "Seen 5 min ago" (one-to-one), "Seen by Krisha, Kavy +2" (groups;
  // the line opens the full list with times and who hasn't seen it yet).
  const seen = useMemo<SeenInfo | null>(() => {
    if (!myLast || !others.length || mainPending.length) return null;
    const active = others.filter((m) => m.is_active !== false);
    const readers = active.filter((m) => m.last_read_seq >= myLast.seq).sort((x, y) => Date.parse(y.last_read_at ?? "") - Date.parse(x.last_read_at ?? "") || 0);
    if (!readers.length) return null;
    const latest = readers.find((r) => r.last_read_at)?.last_read_at ?? null;
    // One-to-one: the blue ticks say it (times are in Message info), no extra line.
    if (summary?.kind === "dm") return null;
    const firsts = readers.map((m) => m.first_name || personName(m));
    const label =
      readers.length === active.length && active.length > 1
        ? "Seen by everyone"
        : `Seen by ${firsts.slice(0, 2).join(", ")}${readers.length > 2 ? ` +${readers.length - 2}` : ""}`;
    return {
      label: latest ? `${label} · ${agoText(latest)}` : label,
      title: readers.map((r) => personName(r)).join(", "),
      readers: readers.map((r) => ({ id: r.id, name: personName(r), color: r.color, at: r.last_read_at ?? null })),
      waiting: active.filter((m) => m.last_read_seq < myLast.seq).map((m) => personName(m)),
    };
    // `tick` re-words "5 min ago" every minute.
  }, [myLast, others, summary?.kind, mainPending.length, tick]); // eslint-disable-line react-hooks/exhaustive-deps

  // Ticks on my messages: one grey = saved, two grey = reached them (they had the panel open since), two blue = read.
  // In a group it's everyone (the "Seen by" line says who).
  const receiptOf = useMemo(() => {
    const active = others.filter((m) => m.is_active !== false);
    return (m: ChatMessage): Receipt => {
      if (!active.length) return "sent";
      if (active.every((o) => o.last_read_seq >= m.seq)) return "read";
      // 054: their devices confirm what reached them. Before it: a fair guess (online now, or seen since).
      const reached = (o: (typeof active)[number]) =>
        o.last_read_seq >= m.seq || (o.last_delivered_seq !== undefined ? o.last_delivered_seq >= m.seq : !!presence[o.id] || (!!o.last_seen_at && o.last_seen_at >= m.created_at));
      return active.every(reached) ? "delivered" : "sent";
    };
  }, [others, presence]);
  const typingIds = Object.entries(typing)
    .filter(([id, v]) => id !== meId && !v.parent)
    .map(([id]) => id);
  const [editRequest, setEditRequest] = useState<{ m: ChatMessage; at: number } | null>(null);

  /* ---------- files viewer ---------- */
  const [viewer, setViewer] = useState<{ items: TaskAttachment[]; start: string } | null>(null);
  // One actions object for every row, kept the same between renders: rows are memoised, so typing,
  // presence and new messages elsewhere don't redraw the whole list.
  const openThreadRef = useRef(onOpenThread);
  useEffect(() => {
    openThreadRef.current = onOpenThread;
  });
  const makeTask = useMakeTask(chatId);
  // Reply quoting a message (mine or theirs), and "Message info" for one of mine.
  const [replyTo, setReplyTo] = useState<{ q: ChatQuote; at: number } | null>(null);
  const [infoFor, setInfoFor] = useState<ChatMessage | null>(null);
  const actions = useMemo<MessageActions>(
    () => ({
      chatId,
      meId,
      members,
      onReply: (m) => openThreadRef.current(m.parent_id ?? m.id),
      onEdit: (m) => setEditRequest({ m, at: Date.now() }),
      onOpenFile: (m: ChatMessage, a: ChatAttachment) => setViewer({ items: m.attachments.map((x) => ({ ...x, created_at: m.created_at, uploaded_by: null })), start: a.id }),
      onMakeTask: makeTask,
      // "Create task?": the server reads the message (AI); offline or refused, the plain reading of it.
      onSuggestTask: async (m) => {
        const s = await suggestTask(chatId, m.id);
        if (s) return makeTask(m, s);
        const d = chatState().details[chatId];
        const people = (d?.members ?? []).filter((x) => x.is_active !== false).map((x) => ({ id: x.id, first_name: x.first_name }));
        makeTask(m, fallbackSuggestion(m, people, istToday(), d?.extras?.app?.id ?? null));
      },
      onQuote: (m) => setReplyTo({ q: { id: m.id, seq: m.seq, sender_id: m.sender_id, body: m.body.slice(0, 160), deleted: !!m.deleted_at, files: m.attachments.length, mime: m.attachments[0]?.mime ?? null }, at: Date.now() }),
      onInfo: (m) => setInfoFor(m),
      onJumpTo: (seq) => void jumpTo(chatId, seq),
    }),
    [chatId, meId, members, makeTask, setViewer, setEditRequest, setReplyTo, setInfoFor]
  );

  const [searching, setSearching] = useState(false);

  /* ---------- header ---------- */
  const title = summary ? chatTitle(summary, meId ?? undefined) : details ? chatTitle(details.chat, meId ?? undefined) : "Chat";
  const other = summary?.other ?? details?.chat.other ?? null;
  const otherIsMe = !!other && other.id === meId;
  const otherLive = other && !otherIsMe ? presence[other.id] : undefined;
  const otherSeenAt = others.find((o) => o.id === other?.id)?.last_seen_at ?? other?.last_seen_at;
  const onlineCount = others.filter((m) => presence[m.id] === "online").length;
  const subtitle = !summary
    ? ""
    : summary.kind === "dm"
      ? other?.is_active === false
        ? "Left the team"
        : otherIsMe
          ? "Notes to yourself"
          : otherLive === "online"
            ? "Online"
            : otherLive === "away"
              ? ["Away", lastSeenText(otherSeenAt)].filter(Boolean).join(" · ")
              : lastSeenText(otherSeenAt) || other?.title || ""
      : `${summary.kind === "app" ? "App group · " : ""}${summary.member_count} member${summary.member_count === 1 ? "" : "s"}${onlineCount ? ` · ${onlineCount} online` : ""}`;
  const readOnly = summary?.archived_at ? "This app is archived — its group is read-only." : summary?.kind === "dm" && other?.is_active === false && !otherIsMe ? `${personName(other)} has left the team — this chat is read-only.` : null;
  const canMentionAll = !!summary && summary.kind !== "dm" && (summary.member_count < CHAT_LIMITS.mentionAllOpenTo || summary.role === "owner" || summary.role === "admin" || isAdmin);

  if (thread?.removed) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <p className="text-[15px] font-semibold text-ink">This chat isn&apos;t available</p>
        <p className="max-w-sm text-[13px] text-ink-muted">You&apos;re no longer in it, or it was removed.</p>
        <button type="button" onClick={onBack} className="text-[13px] font-semibold text-ink underline underline-offset-2">
          Back to chats
        </button>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      {dock ? (
        <header className="flex h-[54px] shrink-0 items-center gap-2.5 border-b border-line bg-surface pl-3 pr-1.5">
          {summary && <ChatAvatar chat={summary} size={32} online={otherLive} />}
          <button type="button" onClick={dock.onOpenFull} className="min-w-0 flex-1 text-left" aria-label={`${title} — open in Chat`} title="Open in Chat">
            <span className="block truncate text-[13.5px] font-semibold text-ink">{title}</span>
            {typingIds.length ? (
              <span className="block truncate text-[11.5px] font-medium text-emerald-700">typing…</span>
            ) : (
              subtitle && <span className={cn("block truncate text-[11.5px]", otherLive === "online" ? "font-medium text-emerald-700" : "text-ink-muted")}>{subtitle}</span>
            )}
          </button>
          <button type="button" onClick={dock.onOpenFull} className="grid h-8 w-8 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Open in Chat" title="Open in Chat">
            <IconExternal size={15} />
          </button>
          <button type="button" onClick={dock.onMinimise} className="grid h-8 w-8 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Minimise" title="Minimise">
            <IconDash size={16} />
          </button>
          <button type="button" onClick={dock.onClose} className="grid h-8 w-8 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Close" title="Close">
            <IconX size={15} />
          </button>
        </header>
      ) : (
      <header className="flex h-[60px] shrink-0 items-center gap-2 border-b border-line px-2 sm:gap-3 sm:px-4">
        <button type="button" onClick={onBack} className="tap grid h-10 w-10 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink lg:hidden" aria-label="Back to chats">
          <IconBack size={20} />
        </button>
        {summary && <ChatAvatar chat={summary} size={36} online={otherLive} />}
        <button type="button" onClick={onDetails} className="min-w-0 flex-1 text-left" aria-label={`${title} — chat details`}>
          <span className="block truncate text-[15px] font-semibold text-ink">{title}</span>
          {subtitle && <span className={cn("block truncate text-[12px]", otherLive === "online" ? "font-medium text-emerald-700" : "text-ink-muted")}>{subtitle}</span>}
        </button>
        <button type="button" onClick={() => setSearching((v) => !v)} aria-pressed={searching} className={cn("tap grid h-10 w-10 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink", searching && "bg-canvas text-ink")} aria-label="Search in this chat" title="Search in this chat">
          <IconSearch size={18} />
        </button>
        <button type="button" onClick={onDetails} className="tap grid h-10 w-10 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Chat details" title="Members, files, links, pinned messages">
          <IconMore size={18} />
        </button>
      </header>
      )}

      {!dock && <ContextStrip extras={details?.extras} />}
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {announce}
      </p>

      {searching && <ChatSearch chatId={chatId} members={members} meId={meId} onClose={() => setSearching(false)} onPick={(m) => (m.parent_id && !m.also_in_chat ? onOpenThread(m.parent_id) : void jumpTo(chatId, m.seq))} />}

      <div className="chat-doodles relative min-h-0 flex-1">
        <div ref={scroller} onScroll={onScroll} className="absolute inset-0 overflow-y-auto overscroll-contain" role="log" aria-live="off" aria-label={`Messages in ${title}`}>
          <div className="mx-auto flex max-w-[860px] flex-col px-3 pb-6 pt-2 sm:px-6">
            <div ref={topSentinel} aria-hidden className="h-px" />
            {!thread || thread.loading ? (
              <div className="flex justify-center py-16 text-ink-subtle">
                <Spinner />
              </div>
            ) : thread.error ? (
              <div className="py-16 text-center text-[13px] text-ink-muted">
                {thread.error}.{" "}
                <button type="button" onClick={() => void loadChat(chatId, true)} className="font-semibold text-ink underline underline-offset-2">
                  Try again
                </button>
              </div>
            ) : (
              <>
                {thread.loadingOlder && (
                  <div className="flex justify-center py-3 text-ink-subtle">
                    <Spinner />
                  </div>
                )}
                {!thread.hasMore && <ChatStart title={title} kind={summary?.kind ?? "group"} self={otherIsMe} />}
                {messages.map((m, i) => {
                  const prev = messages[i - 1];
                  const newDay = !prev || istDay(prev.created_at) !== istDay(m.created_at);
                  const showUnread = unreadFrom !== null && m.seq > unreadFrom && (!prev || prev.seq <= unreadFrom) && m.sender_id !== meId && m.kind === "text";
                  return (
                    <Fragment key={m.id}>
                      {newDay && <DayDivider label={dayLabel(m.created_at)} />}
                      {showUnread && (
                        <div data-unread-divider className="my-3 flex items-center gap-3 text-[11.5px] font-semibold text-red-600">
                          <span className="h-px flex-1 bg-red-200" /> New messages <span className="h-px flex-1 bg-red-200" />
                        </div>
                      )}
                      <MessageRow
                        m={m}
                        grouped={!newDay && !showUnread && sameAuthorRun(prev, m) && !m.pinned_at && !(m.parent_id && m.also_in_chat)}
                        flash={flashSeq === m.seq}
                        seen={m.id === myLast?.id && !hasNewer ? seen : null}
                        tail={isRunTail(m, messages[i + 1])}
                        receipt={m.sender_id === meId && m.kind === "text" && !m.deleted_at ? receiptOf(m) : undefined}
                        a={actions}
                      />
                    </Fragment>
                  );
                })}
                {thread.loadingNewer && (
                  <div className="flex justify-center py-3 text-ink-subtle">
                    <Spinner />
                  </div>
                )}
                {!hasNewer && mainPending.map((p) => <PendingRow key={p.client_id} p={p} chatId={chatId} members={members} meId={meId} />)}
              </>
            )}
            <div ref={bottomSentinel} aria-hidden className="h-px" />
          </div>
        </div>
        {(!atBottom || hasNewer) && (
          <button type="button" onClick={() => void goLatest()} className="absolute bottom-3 right-4 inline-flex h-9 items-center gap-1.5 rounded-full border border-line bg-surface px-3 text-[12.5px] font-semibold text-ink shadow-pop">
            <IconChevronDown size={15} /> {newBelow && !hasNewer ? `${newBelow} new` : "Latest"}
          </button>
        )}
      </div>

      {readOnly ? (
        <p className="shrink-0 border-t border-line bg-canvas px-4 py-3 text-center text-[13px] text-ink-muted">{readOnly}</p>
      ) : (
        <Composer chatId={chatId} chatName={title} members={details?.members ?? []} meId={meId} canMentionAll={canMentionAll} editRequest={editRequest} lastOwn={myLast} typingLine={typingText(typingIds, members)} replyTo={replyTo} onClearReply={() => setReplyTo(null)} />
      )}

      {infoFor && summary && <MessageInfo chatId={chatId} m={messages.find((x) => x.id === infoFor.id) ?? infoFor} members={members} kind={summary.kind} onClose={() => setInfoFor(null)} />}
      {viewer && <AttachmentViewer items={viewer.items} startId={viewer.start} base={`/api/chats/${chatId}/attachments`} onClose={() => setViewer(null)} />}
    </div>
  );
}

function ChatStart({ title, kind, self }: { title: string; kind: "dm" | "group" | "app"; self?: boolean }) {
  return (
    <div className="py-8 text-center">
      <p className="text-[14px] font-semibold text-ink">{self ? "Your own notes — only you can see them" : kind === "dm" ? `This is the start of your chat with ${title}` : `Welcome to ${title}`}</p>
      <p className="mt-1 text-[12.5px] text-ink-muted">Only the people in this chat can read it. Messages are kept for 3 months.</p>
    </div>
  );
}

function DayDivider({ label }: { label: string }) {
  return (
    <div className="my-3 flex justify-center" role="separator" aria-label={label}>
      <span className="rounded-full border border-line bg-surface/95 px-3 py-0.5 text-[11.5px] font-medium text-ink-muted shadow-[0_1px_2px_rgba(15,23,42,0.06)] backdrop-blur">{label}</span>
    </div>
  );
}

/** Search inside one chat: results as you type; a pick jumps to the message (or opens its thread). */
function ChatSearch({ chatId, members, meId, onClose, onPick }: { chatId: string; members: Map<string, ChatMember>; meId: string | null; onClose: () => void; onPick: (m: ChatMessage) => void }) {
  const [q, setQ] = useState("");
  const [res, setRes] = useState<{ q: string; items: ChatMessage[] | null } | null>(null);
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) return;
    // A late answer for an older term mustn't overwrite the newer one (the box would spin forever).
    let live = true;
    const t = window.setTimeout(async () => {
      const items = await searchMessages(term, chatId);
      if (live) setRes({ q: term, items });
    }, 280);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [q, chatId]);
  const term = q.trim();
  const items = res && res.q === term ? res.items : undefined;
  return (
    <div className="relative z-10 shrink-0 border-b border-line bg-surface px-3 py-2 sm:px-4">
      <label className="flex h-9 items-center gap-2 rounded-lg border border-line px-2.5 text-ink-subtle transition-[border-color,box-shadow] duration-150 focus-within:border-ink/25 focus-within:ring-[3px] focus-within:ring-ink/10">
        <IconSearch size={15} />
        <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.preventDefault();
            onClose();
          }} placeholder="Search this chat" aria-label="Search this chat" className="min-w-0 flex-1 bg-transparent text-[13.5px] text-ink outline-none placeholder:text-ink-subtle" />
        <button type="button" onClick={onClose} aria-label="Close search" className="rounded p-0.5 hover:text-ink">
          <IconX size={14} />
        </button>
      </label>
      {term.length >= 2 && (
        <div className="absolute inset-x-3 top-full mt-1 max-h-[50vh] overflow-y-auto rounded-xl border border-line bg-surface py-1 shadow-pop sm:inset-x-4">
          {items === undefined ? (
            <div className="flex justify-center py-4 text-ink-subtle">
              <Spinner />
            </div>
          ) : items === null ? (
            <p className="px-3 py-3 text-[13px] text-ink-muted">Couldn&apos;t search — try again.</p>
          ) : !items.length ? (
            <p className="px-3 py-3 text-[13px] text-ink-muted">No messages with &ldquo;{term}&rdquo;.</p>
          ) : (
            items.map((m) => (
              <button key={m.id} type="button" onClick={() => onPick(m)} className="flex w-full flex-col gap-0.5 px-3 py-2 text-left hover:bg-canvas">
                <span className="flex items-baseline gap-2 text-[12px]">
                  <span className="font-semibold text-ink">{m.sender_id === meId ? "You" : m.sender_id && members.get(m.sender_id) ? personName(members.get(m.sender_id)) : "Former member"}</span>
                  <span className="text-ink-subtle">
                    {whenText(m.created_at)}
                  </span>
                  {m.parent_id && <span className="text-ink-subtle">· in a thread</span>}
                </span>
                <Snippet text={m.body} term={term} />
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

/** A result's text around the first word searched for, the words marked. */
export function Snippet({ text, term }: { text: string; term: string }) {
  const words = term.split(/\s+/).filter(Boolean);
  const flat = text.replace(/\s+/g, " ");
  const at = Math.max(0, flat.toLowerCase().indexOf(words[0]?.toLowerCase() ?? ""));
  const start = Math.max(0, at - 40);
  const piece = (start ? "…" : "") + flat.slice(start, start + 160) + (flat.length > start + 160 ? "…" : "");
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "giu");
  return (
    <span className="line-clamp-2 text-[13px] text-ink-muted">
      {piece.split(re).map((part, i) =>
        i % 2 ? (
          <mark key={i} className="rounded bg-amber-200/70 px-0.5 text-ink">
            {part}
          </mark>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </span>
  );
}

/** Under an app group's header: its next version per platform and a way to the app; under a meeting's group: the meeting. */
function ContextStrip({ extras }: { extras?: ChatExtras }) {
  if (extras?.app) {
    const a = extras.app;
    return (
      <div className="flex h-9 shrink-0 items-center gap-3 overflow-x-auto border-b border-line bg-surface px-3 text-[12.5px] [scrollbar-width:none] sm:px-4">
        <span className="shrink-0 font-medium text-ink-muted">{a.next.length ? "Next" : "No version planned"}</span>
        {a.next.map((r) => (
          <span key={r.platform} className="inline-flex shrink-0 items-center gap-1.5 text-ink">
            <PlatformGlyph platform={r.platform} size={12} className="text-ink-muted" />
            <span className="font-semibold tabular-nums">{r.version_name}</span>
            {r.planned_date && <span className="text-ink-subtle">· {fmtYmd(r.planned_date)}</span>}
          </span>
        ))}
        <Link href={`/apps/${a.id}`} className="ml-auto inline-flex shrink-0 items-center gap-0.5 font-semibold text-ink-muted hover:text-ink">
          Open app <IconChevronRight size={13} />
        </Link>
      </div>
    );
  }
  if (extras?.meeting) {
    const m = extras.meeting;
    return (
      <Link href={`/meetings/${m.id}`} className="flex h-9 shrink-0 items-center gap-2 border-b border-line bg-surface px-3 text-[12.5px] text-ink-muted hover:text-ink sm:px-4">
        <IconCalendar size={14} />
        <span className="min-w-0 flex-1 truncate">
          Chat for the meeting <span className="font-semibold text-ink">{m.title}</span> · {whenText(m.held_at)}
        </span>
        <span className="inline-flex shrink-0 items-center gap-0.5 font-semibold">
          Open meeting <IconChevronRight size={13} />
        </span>
      </Link>
    );
  }
  return null;
}
