"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "@/lib/cn";
import { useSession } from "@/components/providers/session-provider";
import { RichText } from "@/components/ui/rich-text";
import { Spinner } from "@/components/ui/misc";
import { AttachmentViewer } from "@/components/attachment-viewer-lazy";
import { IconBack, IconAlert, IconChevronDown, IconFile, IconMore, IconRefresh, IconX, IconPlay } from "@/components/ui/icons";
import { fmtBytes } from "@/lib/format";
import { istTime } from "@/lib/time";
import { discardMessage, loadChat, loadDetails, loadOlder, markRead, retryMessage, setOpenChat, useChatStore, type PendingMessage } from "@/lib/chat/client";
import { chatTitle, type ChatAttachment, type ChatMember, type ChatMessage } from "@/lib/chat/types";
import type { TaskAttachment } from "@/lib/types";
import { ChatAvatar, clock, dayLabel, firstName, isOnlyEmoji, istDay, personName, sameAuthorRun } from "@/components/chat/chat-ui";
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

/** One open chat: header, messages, composer. Mounted per chat (key = id), so every chat starts fresh. */
export function Conversation({ chatId, onBack, onDetails }: { chatId: string; onBack: () => void; onDetails: () => void }) {
  const { me } = useSession();
  const meId = me?.id ?? null;
  const summary = useChatStore((s) => s.list?.find((c) => c.id === chatId) ?? null);
  const thread = useChatStore((s) => s.threads[chatId]);
  const pending = useChatStore((s) => s.pending[chatId] ?? EMPTY_PENDING);
  const details = useChatStore((s) => s.details[chatId]);
  const inFront = useInFront();

  useEffect(() => {
    void loadChat(chatId);
    void loadDetails(chatId);
  }, [chatId]);
  // This chat is the one on screen while the tab is in front (read marks, no push for it).
  useEffect(() => {
    setOpenChat(inFront ? chatId : null);
  }, [chatId, inFront]);
  useEffect(() => () => setOpenChat(null), []);

  // Where "New messages" goes: what was unread when the chat opened (kept while it stays open).
  const [unreadFrom, setUnreadFrom] = useState<number | null>(() => (summary ? summary.last_read_seq : null));
  if (unreadFrom === null && summary) setUnreadFrom(summary.last_read_seq);

  const members = useMemo(() => new Map((details?.members ?? []).map((m) => [m.id, m])), [details]);
  const messages = useMemo(() => thread?.messages ?? [], [thread]);
  const lastSeq = messages.length ? messages[messages.length - 1].seq : 0;
  const firstSeq = messages.length ? messages[0].seq : 0;

  /* ---------- scrolling ---------- */
  const scroller = useRef<HTMLDivElement | null>(null);
  const topSentinel = useRef<HTMLDivElement | null>(null);
  const positioned = useRef(false);
  const stick = useRef(true);
  const prepend = useRef<{ height: number; top: number } | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [leftAt, setLeftAt] = useState(0);

  const toBottom = useCallback((smooth = false) => {
    const el = scroller.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  }, []);

  // First paint of the messages: at the first unread one, or the bottom.
  useLayoutEffect(() => {
    if (positioned.current || !thread || thread.loading || !scroller.current) return;
    positioned.current = true;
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
    if (!positioned.current) return;
    if (stick.current || lastMine || pending.length) toBottom();
  }, [lastSeq, pending.length, lastMine, toBottom]);

  // Images load after layout: stay at the bottom while they do.
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    const inner = el.firstElementChild;
    if (inner) ro.observe(inner);
    return () => ro.disconnect();
  }, []);

  // The top reached: load older messages.
  useEffect(() => {
    const el = topSentinel.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting) || !positioned.current || !scroller.current) return;
        prepend.current = { height: scroller.current.scrollHeight, top: scroller.current.scrollTop };
        void loadOlder(chatId);
      },
      { root: scroller.current, rootMargin: "400px 0px 0px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [chatId, thread?.hasMore]);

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
    if (atBottom && inFront && lastSeq && positioned.current) markRead(chatId, lastSeq);
  }, [atBottom, inFront, lastSeq, chatId]);

  const newBelow = atBottom ? 0 : messages.filter((m) => m.seq > leftAt && m.sender_id !== meId && m.kind === "text").length;

  /* ---------- files viewer ---------- */
  const [viewer, setViewer] = useState<{ items: TaskAttachment[]; start: string } | null>(null);
  const openFile = (m: ChatMessage, a: ChatAttachment) =>
    setViewer({ items: m.attachments.map((x) => ({ ...x, created_at: m.created_at, uploaded_by: null })), start: a.id });

  /* ---------- header ---------- */
  const title = summary ? chatTitle(summary, meId ?? undefined) : details ? chatTitle(details.chat, meId ?? undefined) : "Chat";
  const other = summary?.other ?? details?.chat.other ?? null;
  const subtitle = !summary
    ? ""
    : summary.kind === "dm"
      ? other?.is_active === false
        ? "Left the team"
        : other?.title || ""
      : `${summary.kind === "app" ? "App group · " : ""}${summary.member_count} member${summary.member_count === 1 ? "" : "s"}`;
  const readOnly = summary?.archived_at ? "This app is archived — its group is read-only." : summary?.kind === "dm" && other?.is_active === false && other.id !== meId ? `${personName(other)} has left the team — this chat is read-only.` : null;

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
      <header className="flex h-[60px] shrink-0 items-center gap-2 border-b border-line px-2 sm:gap-3 sm:px-4">
        <button type="button" onClick={onBack} className="tap grid h-10 w-10 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink lg:hidden" aria-label="Back to chats">
          <IconBack size={20} />
        </button>
        {summary && <ChatAvatar chat={summary} size={36} />}
        <button type="button" onClick={onDetails} className="min-w-0 flex-1 text-left" aria-label={`${title} — chat details`}>
          <span className="block truncate text-[15px] font-semibold text-ink">{title}</span>
          {subtitle && <span className="block truncate text-[12px] text-ink-muted">{subtitle}</span>}
        </button>
        <button type="button" onClick={onDetails} className="tap grid h-10 w-10 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Chat details" title="Members and settings">
          <IconMore size={18} />
        </button>
      </header>

      <div className="relative min-h-0 flex-1">
        <div ref={scroller} onScroll={onScroll} className="absolute inset-0 overflow-y-auto overscroll-contain" role="log" aria-live="polite" aria-relevant="additions" aria-label={`Messages in ${title}`}>
          <div className="mx-auto flex max-w-[860px] flex-col px-3 pb-3 pt-2 sm:px-6">
            <div ref={topSentinel} aria-hidden className="h-px" />
            {!thread || thread.loading ? (
              <div className="flex justify-center py-16 text-ink-subtle">
                <Spinner />
              </div>
            ) : thread.error ? (
              <div className="py-16 text-center text-[13px] text-ink-muted">
                {thread.error}.{" "}
                <button type="button" onClick={() => void loadChat(chatId)} className="font-semibold text-ink underline underline-offset-2">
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
                {!thread.hasMore && <ChatStart title={title} kind={summary?.kind ?? "group"} />}
                {messages.map((m, i) => {
                  const prev = messages[i - 1];
                  const newDay = !prev || istDay(prev.created_at) !== istDay(m.created_at);
                  const showUnread = unreadFrom !== null && m.seq > unreadFrom && (!prev || prev.seq <= unreadFrom) && m.sender_id !== meId && m.kind === "text";
                  return (
                    <Fragment key={m.id}>
                      {newDay && <DayDivider label={dayLabel(m.created_at)} />}
                      {showUnread && (
                        <div data-unread-divider className="my-2 flex items-center gap-3 text-[11.5px] font-semibold text-red-600">
                          <span className="h-px flex-1 bg-red-200" /> New messages <span className="h-px flex-1 bg-red-200" />
                        </div>
                      )}
                      <MessageRow m={m} grouped={!newDay && !showUnread && sameAuthorRun(prev, m)} meId={meId} member={m.sender_id ? members.get(m.sender_id) : undefined} chatId={chatId} onOpenFile={openFile} />
                    </Fragment>
                  );
                })}
                {pending.map((p) => (
                  <PendingRow key={p.client_id} p={p} chatId={chatId} />
                ))}
              </>
            )}
          </div>
        </div>
        {!atBottom && (
          <button
            type="button"
            onClick={() => toBottom(true)}
            className="absolute bottom-3 right-4 inline-flex h-9 items-center gap-1.5 rounded-full border border-line bg-surface px-3 text-[12.5px] font-semibold text-ink shadow-pop"
          >
            <IconChevronDown size={15} /> {newBelow ? `${newBelow} new` : "Latest"}
          </button>
        )}
      </div>

      {readOnly ? (
        <p className="shrink-0 border-t border-line bg-canvas px-4 py-3 text-center text-[13px] text-ink-muted">{readOnly}</p>
      ) : (
        <Composer chatId={chatId} chatName={title} members={details?.members ?? []} meId={meId} />
      )}

      {viewer && <AttachmentViewer items={viewer.items} startId={viewer.start} base={`/api/chats/${chatId}/attachments`} onClose={() => setViewer(null)} />}
    </div>
  );
}

function ChatStart({ title, kind }: { title: string; kind: "dm" | "group" | "app" }) {
  return (
    <div className="py-8 text-center">
      <p className="text-[14px] font-semibold text-ink">{kind === "dm" ? `This is the start of your chat with ${title}` : `Welcome to ${title}`}</p>
      <p className="mt-1 text-[12.5px] text-ink-muted">Only the people in this chat can read it. Messages are kept for 3 months.</p>
    </div>
  );
}

function DayDivider({ label }: { label: string }) {
  return (
    <div className="my-3 flex items-center gap-3 text-[11.5px] font-medium text-ink-muted" role="separator">
      <span className="h-px flex-1 bg-line" />
      {label}
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}

function MessageRow({ m, grouped, meId, member, chatId, onOpenFile }: { m: ChatMessage; grouped: boolean; meId: string | null; member?: ChatMember; chatId: string; onOpenFile: (m: ChatMessage, a: ChatAttachment) => void }) {
  if (m.kind === "system") {
    return <p className="my-2 text-center text-[12px] text-ink-muted">{m.body} · {clock(m.created_at)}</p>;
  }
  const mine = m.sender_id === meId;
  const emoji = isOnlyEmoji(m.body) && !m.attachments.length;
  const body = m.deleted_at ? (
    <p className="text-[13.5px] italic text-ink-subtle">Message deleted</p>
  ) : (
    <>
      {m.body && (emoji ? <p className="text-[34px] leading-tight">{m.body}</p> : <RichText text={m.body} className={cn("text-[14.5px] leading-[1.5]", mine && "text-on-ink [&_a]:text-on-ink [&_a]:decoration-white/50")} />)}
      {m.attachments.length > 0 && <Files chatId={chatId} m={m} onOpen={onOpenFile} mine={mine} />}
    </>
  );
  if (mine) {
    return (
      <div className={cn("flex justify-end", grouped ? "mt-0.5" : "mt-3")}>
        <div className="flex max-w-[85%] flex-col items-end sm:max-w-[70%]">
          {emoji ? body : <div className="rounded-[16px_16px_4px_16px] bg-ink px-3.5 py-2 text-on-ink">{body}</div>}
          {!grouped && <span className="mt-0.5 text-[11px] text-ink-subtle" title={istTime(m.created_at)}>{clock(m.created_at)}{m.edited_at ? " · edited" : ""}</span>}
        </div>
      </div>
    );
  }
  return (
    <div className={cn("flex gap-2.5", grouped ? "mt-0.5" : "mt-3")}>
      <span className="w-8 shrink-0">
        {!grouped && (
          <span className="grid h-8 w-8 place-items-center rounded-full text-[11px] font-semibold uppercase text-white" style={{ backgroundColor: member?.color || "#64748b" }} aria-hidden>
            {(member?.first_name?.[0] ?? "?") + (member?.last_name?.[0] ?? "")}
          </span>
        )}
      </span>
      <div className="min-w-0 max-w-[85%] sm:max-w-[75%]">
        {!grouped && (
          <p className="mb-0.5 text-[12.5px]">
            <span className="font-semibold text-ink">{member ? personName(member) : "Former member"}</span>{" "}
            <span className="text-ink-subtle" title={istTime(m.created_at)}>{clock(m.created_at)}</span>
            {m.edited_at && <span className="text-ink-subtle"> · edited</span>}
          </p>
        )}
        {emoji ? body : <div className={cn("inline-block max-w-full rounded-[4px_16px_16px_16px] border border-line bg-canvas/60 px-3.5 py-2", grouped && "rounded-[16px]")}>{body}</div>}
      </div>
    </div>
  );
}

function Files({ chatId, m, onOpen, mine }: { chatId: string; m: ChatMessage; onOpen: (m: ChatMessage, a: ChatAttachment) => void; mine: boolean }) {
  const base = `/api/chats/${chatId}/attachments`;
  const images = m.attachments.filter((a) => /^image\/(png|jpeg|webp|gif)$/.test(a.mime));
  const videos = m.attachments.filter((a) => a.mime.startsWith("video/"));
  const others = m.attachments.filter((a) => !images.includes(a) && !videos.includes(a));
  return (
    <div className={cn("flex flex-col gap-1.5", m.body && "mt-2")}>
      {images.length > 0 && (
        <div className={cn("grid gap-1.5", images.length === 1 ? "grid-cols-1" : "grid-cols-2")}>
          {images.map((a) => (
            <button key={a.id} type="button" onClick={() => onOpen(m, a)} className="overflow-hidden rounded-lg bg-canvas ring-1 ring-line" aria-label={`Open ${a.file_name}`}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={`${base}/${a.id}`}
                alt={a.file_name}
                loading="lazy"
                className={cn("block w-full object-cover", images.length === 1 ? "max-h-80" : "h-36")}
                style={images.length === 1 && a.width && a.height ? { aspectRatio: `${a.width} / ${a.height}` } : undefined}
              />
            </button>
          ))}
        </div>
      )}
      {videos.map((a) => (
        <div key={a.id} className="overflow-hidden rounded-lg bg-black">
          <video src={`${base}/${a.id}`} controls preload="metadata" playsInline className="max-h-80 w-full" aria-label={a.file_name} />
        </div>
      ))}
      {others.map((a) => (
        <button key={a.id} type="button" onClick={() => onOpen(m, a)} className={cn("flex min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left ring-1", mine ? "bg-white/10 ring-white/20" : "bg-surface ring-line")}>
          <span className={cn("grid h-9 w-8 shrink-0 place-items-center rounded-md", mine ? "bg-white/15" : "bg-canvas")}>
            {a.mime.startsWith("video/") ? <IconPlay size={15} /> : <IconFile size={15} />}
          </span>
          <span className="min-w-0">
            <span className="block truncate text-[13px] font-semibold">{a.file_name}</span>
            <span className={cn("block text-[11.5px]", mine ? "text-white/70" : "text-ink-subtle")}>{fmtBytes(a.size_bytes)}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

function PendingRow({ p, chatId }: { p: PendingMessage; chatId: string }) {
  const failed = p.status === "failed";
  return (
    <div className="mt-3 flex justify-end">
      <div className="flex max-w-[85%] flex-col items-end sm:max-w-[70%]">
        <div className={cn("rounded-[16px_16px_4px_16px] bg-ink px-3.5 py-2 text-on-ink", !failed && "opacity-60", failed && "ring-2 ring-red-400")}>
          {p.body && <RichText text={p.body} className="text-[14.5px] leading-[1.5] text-on-ink [&_a]:text-on-ink" />}
          {p.files.length > 0 && <p className={cn("text-[12.5px] text-white/80", p.body && "mt-1")}>{p.files.length === 1 ? p.files[0].file_name : `${p.files.length} files`}</p>}
        </div>
        {failed ? (
          <span className="mt-1 flex flex-wrap items-center justify-end gap-x-2 text-[11.5px] text-red-600">
            <IconAlert size={12} /> {p.error || "Not sent"}
            <button type="button" onClick={() => retryMessage(chatId, p.client_id)} className="inline-flex items-center gap-1 font-semibold underline underline-offset-2">
              <IconRefresh size={11} /> Retry
            </button>
            <button type="button" onClick={() => discardMessage(chatId, p.client_id)} className="inline-flex items-center gap-1 font-semibold text-ink-muted underline underline-offset-2">
              <IconX size={11} /> Delete
            </button>
          </span>
        ) : (
          <span className="mt-0.5 text-[11px] text-ink-subtle">Sending…</span>
        )}
      </div>
    </div>
  );
}

export { firstName };
