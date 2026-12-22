"use client";

import { memo, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useModalChrome } from "@/components/ui/use-modal-chrome";
import { cn } from "@/lib/cn";
import { RichText } from "@/components/ui/rich-text";
import { ChatMoment } from "@/components/chat/moment-card";
import { flatBody, momentIn } from "@/lib/chat/moment";
import { useDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { IconAlert, IconChat, IconCopy, IconEdit, IconFile, IconInfo, IconPin, IconPlay, IconRefresh, IconReply, IconTasks, IconTrash, IconX, IconMore } from "@/components/ui/icons";
import { fmtBytes } from "@/lib/format";
import { istTime } from "@/lib/time";
import { deleteMessage, discardMessage, pinMessage, retryMessage, toggleReaction, type PendingMessage } from "@/lib/chat/client";
import { canEdit, taskNumbersIn, QUICK_REACTIONS, type ChatAttachment, type ChatMember, type ChatMessage } from "@/lib/chat/types";
import { clock, isOnlyEmoji, personName, agoText } from "@/components/chat/chat-ui";
import { TaskCards } from "@/components/chat/task-cards";
import { VoiceNote, isVoiceNote } from "@/components/chat/voice-note";
import { TaskSuggestChip } from "@/components/chat/task-suggest-chip";

/** Bubbles: mine a calm blue-grey with dark text, theirs a raised white card — both stand clear of the chat backdrop. */
const MINE_BUBBLE = "border border-chat-mine-line bg-chat-mine text-ink";
const THEIR_BUBBLE = "border border-line bg-chat-in text-ink shadow-[0_1px_2px_rgba(15,23,42,0.06)]";

export const MORE_EMOJI = [
  "👍", "👎", "❤️", "🔥", "😂", "🤣", "😊", "😍", "🥳", "🎉", "👏", "🙌", "🙏", "💯", "✅", "❌",
  "😮", "😢", "😡", "🤔", "👀", "😅", "😎", "🤝", "💪", "🚀", "⭐", "💡", "📌", "⚠️", "🐛", "🛠️",
  "📱", "🍎", "🤖", "☕", "🎯", "⏰", "📅", "👌",
];

export interface MessageActions {
  chatId: string;
  meId: string | null;
  members: Map<string, ChatMember>;
  /** Open (or not offer, inside a thread) the thread of this message. */
  onReply?: (m: ChatMessage) => void;
  onEdit: (m: ChatMessage) => void;
  onOpenFile: (m: ChatMessage, a: ChatAttachment) => void;
  /** "Make a task" from this message (task form filled from it). */
  onMakeTask?: (m: ChatMessage) => void;
  /** "Create task?" chip under a message that reads like work: asks the server, then opens the filled form. */
  onSuggestTask?: (m: ChatMessage) => Promise<void>;
  /** Reply quoting this message (the chat, not a thread). */
  onQuote?: (m: ChatMessage) => void;
  /** "Message info" for my message: sent / delivered / read times. */
  onInfo?: (m: ChatMessage) => void;
  /** Go to a message of this chat (tapping a quote). */
  onJumpTo?: (seq: number) => void;
}

/** The short line for a quoted message: its text, or what it carried. */
export function quoteText(q: { body: string; deleted: boolean; files: number; mime: string | null }): string {
  if (q.deleted) return "Message deleted";
  if (q.body.trim()) return flatBody(q.body);
  if (!q.files) return "Message";
  if (q.mime?.startsWith("audio/")) return "🎤 Voice note";
  if (q.mime?.startsWith("image/")) return q.files > 1 ? `📷 ${q.files} photos` : "📷 Photo";
  if (q.mime?.startsWith("video/")) return "🎬 Video";
  return q.files > 1 ? `📎 ${q.files} files` : "📎 File";
}

/** A quote inside a bubble (or above the composer): who wrote it and the start of it; tap to go there. */
export function QuoteBlock({ q, a, mine, onClick }: { q: NonNullable<ChatMessage["reply_to"]>; a: Pick<MessageActions, "members" | "meId">; mine: boolean; onClick?: () => void }) {
  const who = q.sender_id === a.meId ? "You" : q.sender_id && a.members.get(q.sender_id) ? personName(a.members.get(q.sender_id)) : "Former member";
  const color = q.sender_id && a.members.get(q.sender_id)?.color;
  const inner = (
    <>
      <span className="block truncate text-[12px] font-semibold" style={{ color: q.sender_id === a.meId ? undefined : color || undefined }}>
        {who}
      </span>
      <span className={cn("line-clamp-2 text-[12.5px] leading-snug text-ink-muted", q.deleted && "italic")}>{quoteText(q)}</span>
    </>
  );
  const cls = cn("mb-1.5 block w-full min-w-[8rem] rounded-lg border-l-[3px] px-2.5 py-1.5 text-left", mine ? "border-ink/40 bg-ink/[0.06]" : "border-ink/30 bg-ink/[0.045]");
  return onClick ? (
    <button type="button" onClick={onClick} className={cn(cls, "hover:bg-ink/[0.09]")} aria-label={`Go to the message from ${who}`}>
      {inner}
    </button>
  ) : (
    <span className={cls}>{inner}</span>
  );
}

const nameOf = (members: Map<string, ChatMember>, id: string | null, meId: string | null) => (id === meId ? "You" : id && members.get(id) ? personName(members.get(id)) : "Former member");

/** The @names in a message to highlight (mine stronger). */
function mentionMarks(m: ChatMessage, members: Map<string, ChatMember>, meId: string | null) {
  const marks: { token: string; me?: boolean }[] = [];
  for (const id of m.mentions) {
    const p = members.get(id);
    if (p) marks.push({ token: `@${p.first_name || personName(p)}`, me: id === meId });
  }
  if (/(^|\s)@all\b/i.test(m.body)) marks.push({ token: "@all", me: !!meId && m.mentions.includes(meId) });
  return marks;
}

/** sent = saved (one grey tick), delivered = reached them (two grey), read = two blue. */
export type Receipt = "sent" | "delivered" | "read";
export type SeenInfo = { label: string; title: string; readers?: { id: string; name: string; color: string; at: string | null }[]; waiting?: string[] };

/** WhatsApp-style ticks. */
export function Ticks({ state, className }: { state: Receipt | "sending"; className?: string }) {
  const label = state === "read" ? "Read" : state === "delivered" ? "Delivered" : state === "sent" ? "Sent" : "Sending";
  if (state === "sending")
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" className={cn("text-ink-subtle", className)} role="img" aria-label={label}>
        <circle cx="12" cy="12" r="8.5" />
        <path d="M12 7.5V12l3 2" />
      </svg>
    );
  return (
    <svg width="17" height="13" viewBox="0 0 24 16" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" className={cn(state === "read" ? "text-sky-500 dark:text-sky-400" : "text-ink-subtle", className)} role="img" aria-label={label}>
      <title>{label}</title>
      {state === "sent" ? <path d="M5 8.5l4 4 9-9" /> : <><path d="M1.5 8.5l4 4 9-9" /><path d="M10 12.5l9-9" /></>}
    </svg>
  );
}

/** One message. Memoised: it redraws only when its own message, grouping, flash, ticks or "Seen" line changes. */
export const MessageRow = memo(
  MessageRowView,
  (p, n) => p.m === n.m && p.grouped === n.grouped && p.tail === n.tail && p.receipt === n.receipt && p.flash === n.flash && p.inThread === n.inThread && p.a === n.a && p.seen?.label === n.seen?.label && p.seen?.title === n.seen?.title && (p.seen?.waiting?.length ?? 0) === (n.seen?.waiting?.length ?? 0),
);

/** A panel post written as a list (weekly digest, "is live" with its notes): one "• " line or more. */
const isListPost = (body: string) => /(^|\n)• /.test(body);

/**
 * A panel post as a card: the first line is the title; a short line followed by "• " lines is a
 * section heading ("✅ Done · 5", "What's new:"); "• " lines are a list (T-numbers open the task);
 * blank lines are breathing room; anything else is a plain paragraph.
 */
function PanelPost({ body }: { body: string }) {
  const lines = body.split("\n");
  const [title, ...rest] = lines;
  const blocks: ({ kind: "head"; text: string } | { kind: "text"; text: string } | { kind: "list"; items: string[] })[] = [];
  for (let i = 0; i < rest.length; i++) {
    const line = rest[i].trim();
    if (!line) continue;
    if (line.startsWith("• ")) {
      const last = blocks[blocks.length - 1];
      if (last?.kind === "list") last.items.push(line.slice(2));
      else blocks.push({ kind: "list", items: [line.slice(2)] });
    } else if (line.length <= 60 && rest[i + 1]?.trim().startsWith("• ")) blocks.push({ kind: "head", text: line });
    else blocks.push({ kind: "text", text: line });
  }
  return (
    <div className="flex flex-col gap-1.5 break-words">
      <p className="text-[14px] font-semibold leading-snug text-ink">{title}</p>
      {blocks.map((b, i) =>
        b.kind === "head" ? (
          <p key={i} className="mt-1.5 text-[12.5px] font-semibold text-ink">{b.text}</p>
        ) : b.kind === "text" ? (
          <RichText key={i} text={b.text} className="text-[13px] leading-relaxed text-ink-muted" />
        ) : (
          <ul key={i} className="flex flex-col gap-1 border-l-2 border-line pl-3">
            {b.items.map((it, k) => (
              <li key={k} className="text-[13px] leading-snug text-ink">
                <RichText text={it} className={/^\+\d+ more$/.test(it) ? "text-[12px] text-ink-subtle" : "text-[13px] leading-snug"} />
              </li>
            ))}
          </ul>
        )
      )}
    </div>
  );
}

function MessageRowView({ m, grouped, tail, receipt, flash, seen, inThread, a }: { m: ChatMessage; grouped: boolean; tail?: boolean; receipt?: Receipt; flash?: boolean; seen?: SeenInfo | null; inThread?: boolean; a: MessageActions }) {
  const [menu, setMenu] = useState<null | "more" | "emoji" | "sheet">(null);
  const press = useRef<number | null>(null);
  // Swipe right to reply (phones): the message follows the finger; past ~60 px it replies on release.
  const swipe = useRef<{ x: number; y: number; dx: number; locked: boolean | null } | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const hintRef = useRef<HTMLSpanElement | null>(null);
  if (m.kind === "system") {
    return (
      // Long panel posts (weekly digest, release notes) read as a card with their lines and task cards.
      m.body.includes(String.fromCharCode(10)) || m.body.length > 140 ? (
        <div data-seq={m.seq} className="mx-auto my-3 w-full max-w-[560px] rounded-xl border border-line bg-surface/90 px-4 py-3 text-[13px] leading-relaxed text-ink shadow-xs">
          {isListPost(m.body) ? (
            // Lists name every task already (linked): no cards under it.
            <PanelPost body={m.body} />
          ) : (
            <>
              <p className="whitespace-pre-line break-words">{m.body}</p>
              {m.task_numbers.length > 0 && <TaskCards numbers={m.task_numbers} mine={false} />}
            </>
          )}
          <p className="mt-1.5 text-right text-[11px] text-ink-subtle">{clock(m.created_at)}</p>
        </div>
      ) : (
        <p data-seq={m.seq} className="my-2 text-center text-[12px] text-ink-muted">
          {m.body} · {clock(m.created_at)}
        </p>
      )
    );
  }
  const mine = m.sender_id === a.meId;
  const deleted = !!m.deleted_at;
  const emoji = !deleted && isOnlyEmoji(m.body) && !m.attachments.length;
  const member = m.sender_id ? a.members.get(m.sender_id) : undefined;
  const marks = mentionMarks(m, a.members, a.meId);
  const moment = deleted ? null : momentIn(m.body);

  const body = deleted ? (
    <p className="text-[13.5px] italic text-ink-subtle">Message deleted</p>
  ) : moment ? (
    // A shared recording fills the bubble like a sent video; the note goes under it.
    <>
      {m.reply_to && (
        <div className="px-3.5 pt-2">
          <QuoteBlock q={m.reply_to} a={a} mine={mine} onClick={a.onJumpTo ? () => a.onJumpTo?.(m.reply_to!.seq) : undefined} />
        </div>
      )}
      <ChatMoment m={moment} />
      {moment.note && (
        <div className="mx-3.5 w-[272px] max-w-[calc(100%-1.75rem)] border-t border-ink/10 pb-2.5 pt-2">
          <RichText text={moment.note} highlight={marks} className="text-[14.5px] leading-[1.5]" />
        </div>
      )}
      {m.attachments.length > 0 && (
        <div className="px-3.5 pb-2">
          <Files chatId={a.chatId} m={m} onOpen={a.onOpenFile} mine={mine} />
        </div>
      )}
    </>
  ) : (
    <>
      {m.reply_to && <QuoteBlock q={m.reply_to} a={a} mine={mine} onClick={a.onJumpTo ? () => a.onJumpTo?.(m.reply_to!.seq) : undefined} />}
      {m.body &&
        (emoji ? (
          <p className="text-[34px] leading-tight">{m.body}</p>
        ) : (
          <RichText text={m.body} highlight={marks} className="text-[14.5px] leading-[1.5]" />
        ))}
      {m.attachments.length > 0 && <Files chatId={a.chatId} m={m} onOpen={a.onOpenFile} mine={mine} />}
    </>
  );

  const meta = (
    <>
      <span title={istTime(m.created_at)}>{clock(m.created_at)}</span>
      {m.edited_at && !deleted && <span title={`Edited ${istTime(m.edited_at)}`}> · edited</span>}
    </>
  );

  // Phones: hold a message for the actions.
  const SWIPE_AT = 60;
  const paint = (dx: number, animate: boolean) => {
    const row = rowRef.current;
    if (row) {
      row.style.transition = animate ? "transform 180ms ease-out" : "none";
      row.style.transform = dx ? `translateX(${dx}px)` : "";
    }
    if (hintRef.current) {
      hintRef.current.style.opacity = String(Math.min(1, dx / SWIPE_AT));
      hintRef.current.style.transform = `translateY(-50%) scale(${dx >= SWIPE_AT ? 1.15 : 0.8 + (0.2 * dx) / SWIPE_AT})`;
    }
  };
  const touch = {
    onTouchStart: (e: React.TouchEvent) => {
      if (deleted) return;
      press.current = window.setTimeout(() => setMenu("sheet"), 450);
      const t = e.touches[0];
      swipe.current = a.onQuote && t ? { x: t.clientX, y: t.clientY, dx: 0, locked: null } : null;
    },
    onTouchMove: (e: React.TouchEvent) => {
      if (press.current) window.clearTimeout(press.current);
      const sw = swipe.current;
      const t = e.touches[0];
      if (!sw || !t) return;
      const dx = t.clientX - sw.x;
      const dy = t.clientY - sw.y;
      // Decide once: a sideways pull to the right is a reply; anything else is scrolling.
      if (sw.locked === null && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) sw.locked = dx > 0 && Math.abs(dx) > Math.abs(dy) * 1.4;
      if (!sw.locked) return;
      const was = sw.dx;
      sw.dx = Math.max(0, Math.min(90, dx));
      if (was < SWIPE_AT && sw.dx >= SWIPE_AT) navigator.vibrate?.(8);
      paint(sw.dx, false);
    },
    onTouchEnd: () => {
      if (press.current) window.clearTimeout(press.current);
      const sw = swipe.current;
      swipe.current = null;
      if (!sw?.locked) return;
      if (sw.dx >= SWIPE_AT) a.onQuote?.(m);
      paint(0, true);
    },
    // Android's long-press menu would open on top of ours.
    onContextMenu: (e: React.MouseEvent) => {
      if (window.matchMedia("(pointer: coarse)").matches) e.preventDefault();
    },
  };

  const extras = (
    <>
      {m.parent_id && m.also_in_chat && !inThread && <p className="mb-0.5 text-[11.5px] text-ink-subtle">Replied in a thread</p>}
      {m.pinned_at && !deleted && (
        <p className={cn("mb-0.5 inline-flex items-center gap-1 text-[11.5px] font-medium text-amber-700", mine && "justify-end")}>
          <IconPin size={11} /> Pinned{m.pinned_by ? ` by ${nameOf(a.members, m.pinned_by, a.meId)}` : ""}
        </p>
      )}
    </>
  );

  const after = (
    <>
      {!deleted && m.task_numbers.length > 0 && <TaskCards numbers={m.task_numbers} mine={mine} />}
      {!deleted && !moment && !inThread && a.onSuggestTask && <TaskSuggestChip m={m} members={a.members} meId={a.meId} mine={mine} onSuggest={a.onSuggestTask} />}
      {m.reactions.length > 0 && <Reactions m={m} a={a} mine={mine} />}
      {!inThread && m.reply_count > 0 && a.onReply && (
        <button type="button" onClick={() => a.onReply?.(m)} className={cn("mt-1 inline-flex items-center gap-2 rounded-lg px-1.5 py-1 text-[12.5px] font-semibold text-brand-700 hover:bg-surface", mine && "self-end")}>
          <span className="flex -space-x-1.5">
            {m.repliers.slice(0, 3).map((id) => {
              const p = a.members.get(id);
              return (
                <span key={id} className="grid h-5 w-5 place-items-center rounded-full text-[8.5px] font-semibold uppercase text-white ring-2 ring-chat-bg" style={{ backgroundColor: p?.color || "#64748b" }}>
                  {(p?.first_name?.[0] ?? "?") + (p?.last_name?.[0] ?? "")}
                </span>
              );
            })}
          </span>
          {m.reply_count} {m.reply_count === 1 ? "reply" : "replies"}
          {m.last_reply_at && <span className="font-normal text-ink-subtle">· last {clock(m.last_reply_at)}</span>}
        </button>
      )}
      {seen && <SeenLine seen={seen} />}
    </>
  );

  // Sits on the message itself: over the right edge of my messages, the left edge of others'.
  const toolbar = !deleted && <Toolbar m={m} a={a} inThread={inThread} menu={menu} setMenu={setMenu} side={mine ? "right" : "left"} />;

  return (
    <div ref={rowRef} data-seq={m.seq} className={cn("relative -mx-2 rounded-lg px-2 transition-colors duration-700 [@media(pointer:coarse)]:select-none [@media(pointer:coarse)]:[-webkit-touch-callout:none]", grouped ? "mt-0.5" : "mt-3", flash && "bg-amber-100/80", menu && menu !== "sheet" && "bg-ink/[0.04]")} {...touch}>
      {a.onQuote && (
        <span ref={hintRef} aria-hidden className="pointer-events-none absolute -left-9 top-1/2 grid h-7 w-7 -translate-y-1/2 place-items-center rounded-full bg-surface text-ink-muted opacity-0 shadow-sm ring-1 ring-line">
          <IconReply size={15} />
        </span>
      )}
      {mine ? (
        <div className="flex justify-end">
          <div className="group/msg relative flex max-w-[85%] flex-col items-end sm:max-w-[70%]">
            {toolbar}
            {extras}
            {emoji ? body : <div className={cn("max-w-full", moment ? "overflow-hidden" : "px-3.5 py-2", grouped ? "rounded-[18px]" : "rounded-[18px_18px_6px_18px]", deleted ? "border border-dashed border-line bg-chat-in" : MINE_BUBBLE)}>{body}</div>}
            {(tail ?? !grouped) ? (
              <span className="mt-0.5 inline-flex items-center gap-1 text-[11px] text-ink-subtle">
                {meta}
                {receipt && <Ticks state={receipt} />}
              </span>
            ) : (
              m.edited_at && !deleted && <span className="mt-0.5 text-[11px] text-ink-subtle" title={`Edited ${istTime(m.edited_at)}`}>edited</span>
            )}
            {after}
          </div>
        </div>
      ) : (
        <div className="flex gap-2.5">
          <span className="w-8 shrink-0">
            {!grouped && (
              <span className="grid h-8 w-8 place-items-center rounded-full text-[11px] font-semibold uppercase text-white" style={{ backgroundColor: member?.color || "#64748b" }} aria-hidden>
                {(member?.first_name?.[0] ?? "?") + (member?.last_name?.[0] ?? "")}
              </span>
            )}
          </span>
          <div className="group/msg relative flex min-w-0 max-w-[85%] flex-col items-start sm:max-w-[75%]">
            {toolbar}
            {!grouped && (
              <p className="mb-0.5 text-[12.5px]">
                <span className="font-semibold text-ink">{member ? personName(member) : "Former member"}</span> <span className="text-ink-subtle">{meta}</span>
              </p>
            )}
            {extras}
            {emoji ? body : <div className={cn("inline-block max-w-full", moment ? "overflow-hidden" : "px-3.5 py-2", grouped ? "rounded-[18px]" : "rounded-[6px_18px_18px_18px]", deleted ? "border border-dashed border-line bg-chat-in" : THEIR_BUBBLE)}>{body}</div>}
            {grouped && m.edited_at && !deleted && <span className="mt-0.5 text-[11px] text-ink-subtle" title={`Edited ${istTime(m.edited_at)}`}>edited</span>}
            {after}
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------------- seen ---------------- */

/** Under my last message: "Seen 5 min ago" / "Seen by Krisha, Kavy +2 · 3 min ago"; in a group it opens who saw it, when, and who hasn't yet. */
function SeenLine({ seen }: { seen: SeenInfo }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  if (!seen.readers)
    return (
      <span className="mt-0.5 inline-flex items-center gap-1 text-[11px] font-medium text-ink-subtle" title={seen.title}>
        <Ticks state="read" /> {seen.label}
      </span>
    );
  return (
    <span ref={box} className="relative mt-0.5">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="inline-flex items-center gap-1 rounded-md px-1 text-[11px] font-medium text-ink-subtle hover:bg-surface hover:text-ink" title={seen.title}>
        <span className="flex -space-x-1">
          {seen.readers.slice(0, 3).map((r) => (
            <span key={r.id} className="grid h-4 w-4 place-items-center rounded-full text-[7.5px] font-semibold uppercase text-white ring-1 ring-chat-bg" style={{ backgroundColor: r.color }} aria-hidden>
              {r.name.split(" ").map((w) => w[0]).slice(0, 2).join("")}
            </span>
          ))}
        </span>
        {seen.label}
      </button>
      {open && (
        <span role="dialog" aria-label="Seen by" className="absolute bottom-full right-0 z-30 mb-1 block max-h-72 w-64 overflow-y-auto rounded-xl border border-line bg-surface py-1.5 text-left shadow-pop">
          <span className="block px-3 pb-1 pt-0.5 text-[11px] font-semibold uppercase tracking-wide text-ink-subtle">Seen by {seen.readers.length}</span>
          {seen.readers.map((r) => (
            <span key={r.id} className="flex items-center gap-2 px-3 py-1.5">
              <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full text-[9px] font-semibold uppercase text-white" style={{ backgroundColor: r.color }} aria-hidden>
                {r.name.split(" ").map((w) => w[0]).slice(0, 2).join("")}
              </span>
              <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{r.name}</span>
              {r.at && <span className="shrink-0 text-[11.5px] text-ink-muted">{agoText(r.at)}</span>}
            </span>
          ))}
          {!!seen.waiting?.length && (
            <>
              <span className="mt-1 block border-t border-line px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-ink-subtle">Not seen yet · {seen.waiting.length}</span>
              {seen.waiting.map((n, i) => (
                <span key={i} className="block truncate px-3 py-1 text-[13px] text-ink-muted">
                  {n}
                </span>
              ))}
            </>
          )}
        </span>
      )}
    </span>
  );
}

/* ---------------- reactions ---------------- */

function Reactions({ m, a, mine }: { m: ChatMessage; a: MessageActions; mine: boolean }) {
  const { toast } = useToast();
  return (
    <div className={cn("mt-1 flex flex-wrap gap-1", mine && "justify-end")}>
      {m.reactions.map((r) => {
        const minePicked = !!a.meId && r.user_ids.includes(a.meId);
        const who = r.user_ids.map((id) => nameOf(a.members, id, a.meId)).join(", ");
        return (
          <button
            key={r.emoji}
            type="button"
            title={who}
            aria-label={`${r.emoji} ${r.user_ids.length}: ${who}${minePicked ? " — tap to take back" : ""}`}
            aria-pressed={minePicked}
            onClick={async () => {
              const done = await toggleReaction(a.chatId, m, r.emoji);
              if (!done.ok) toast(done.error, "error");
            }}
            className={cn("inline-flex h-6 items-center gap-1 rounded-full px-2 text-[12.5px] ring-1 ring-inset transition-colors", minePicked ? "bg-chat-mine ring-chat-mine-line" : "bg-surface ring-line hover:bg-canvas")}
          >
            <span>{r.emoji}</span>
            <span className="text-[11.5px] font-semibold tabular-nums text-ink-muted">{r.user_ids.length}</span>
          </button>
        );
      })}
    </div>
  );
}

/* ---------------- actions ---------------- */

function useActions(m: ChatMessage, a: MessageActions, close: () => void) {
  const { confirm } = useDialog();
  const { toast } = useToast();
  const mine = m.sender_id === a.meId;
  const react = async (e: string) => {
    close();
    const done = await toggleReaction(a.chatId, m, e);
    if (!done.ok) toast(done.error, "error");
  };
  const items: { key: string; label: string; icon: React.ReactNode; danger?: boolean; run: () => void }[] = [];
  if (a.onQuote) items.push({ key: "quote", label: "Reply", icon: <IconReply size={15} />, run: () => (close(), a.onQuote?.(m)) });
  if (a.onReply) items.push({ key: "thread", label: "Reply in thread", icon: <IconChat size={15} />, run: () => (close(), a.onReply?.(m)) });
  if (mine && a.onInfo && m.kind === "text") items.push({ key: "info", label: "Info", icon: <IconInfo size={15} />, run: () => (close(), a.onInfo?.(m)) });
  if (canEdit(m, a.meId)) items.push({ key: "edit", label: "Edit", icon: <IconEdit size={15} />, run: () => (close(), a.onEdit(m)) });
  items.push({
    key: "pin",
    label: m.pinned_at ? "Unpin" : "Pin to this chat",
    icon: <IconPin size={15} />,
    run: async () => {
      close();
      const done = await pinMessage(a.chatId, m.id, !m.pinned_at);
      if (!done.ok) toast(done.error, "error");
      else toast(m.pinned_at ? "Unpinned" : "Pinned — find it in the chat's details", "success");
    },
  });
  if (a.onMakeTask && m.kind === "text" && (m.body.trim() || m.attachments.length))
    items.push({ key: "task", label: "Make a task", icon: <IconTasks size={15} />, run: () => (close(), a.onMakeTask?.(m)) });
  if (m.body)
    items.push({
      key: "copy",
      label: "Copy text",
      icon: <IconCopy size={15} />,
      run: async () => {
        close();
        try {
          await navigator.clipboard.writeText(m.body);
          toast("Copied", "success");
        } catch {
          toast("Couldn't copy", "error");
        }
      },
    });
  if (mine)
    items.push({
      key: "delete",
      label: "Delete",
      icon: <IconTrash size={15} />,
      danger: true,
      run: async () => {
        close();
        const ok = await confirm({ title: "Delete this message?", message: "It's removed for everyone, with its files. This can't be undone.", confirmLabel: "Delete", tone: "danger" });
        if (!ok) return;
        const done = await deleteMessage(a.chatId, m.id);
        if (!done.ok) toast(done.error, "error");
      },
    });
  return { react, items };
}

function Toolbar({ m, a, inThread, menu, setMenu, side }: { m: ChatMessage; a: MessageActions; inThread?: boolean; menu: null | "more" | "emoji" | "sheet"; setMenu: (v: null | "more" | "emoji" | "sheet") => void; side: "left" | "right" }) {
  const close = () => setMenu(null);
  // Near the bottom of the list, menus open upwards (below would be cut off by the composer).
  const [up, setUp] = useState(false);
  const open = (which: "more" | "emoji") => {
    if (menu === which) return close();
    const el = box.current;
    if (el) {
      const r = el.getBoundingClientRect();
      const limit = el.closest("[role=log]")?.getBoundingClientRect().bottom ?? window.innerHeight;
      setUp(r.bottom + (which === "emoji" ? 220 : 180) > limit);
    }
    setMenu(which);
  };
  const { react, items } = useActions(m, a, close);
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!menu || menu === "sheet") return;
    const onDown = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  });
  return (
    <>
      <div
        ref={box}
        className={cn(
          "absolute -top-4 z-10 hidden items-center gap-0.5 rounded-xl border border-line bg-surface p-0.5 shadow-pop [@media(hover:hover)]:flex",
          side === "right" ? "right-0" : "left-0",
          // Transparent rather than hidden: keyboard users can Tab to it (it shows while focused).
          menu && menu !== "sheet" ? "opacity-100" : "pointer-events-none opacity-0 group-hover/msg:pointer-events-auto group-hover/msg:opacity-100 group-focus-within/msg:pointer-events-auto group-focus-within/msg:opacity-100",
        )}
      >
        {QUICK_REACTIONS.slice(0, 4).map((e) => (
          <button key={e} type="button" onClick={() => void react(e)} className="grid h-7 w-7 place-items-center rounded-lg text-[15px] hover:bg-canvas" aria-label={`React ${e}`}>
            {e}
          </button>
        ))}
        <button type="button" onClick={() => open("emoji")} className="grid h-7 w-7 place-items-center rounded-lg text-[13px] text-ink-muted hover:bg-canvas" aria-label="More reactions" title="More reactions">
          ＋
        </button>
        {a.onQuote ? (
          <button type="button" onClick={() => a.onQuote?.(m)} className="grid h-7 w-7 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Reply" title="Reply">
            <IconReply size={15} />
          </button>
        ) : (
          !inThread &&
          a.onReply && (
            <button type="button" onClick={() => a.onReply?.(m)} className="grid h-7 w-7 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Reply in thread" title="Reply in thread">
              <IconChat size={15} />
            </button>
          )
        )}
        <button type="button" onClick={() => open("more")} className="grid h-7 w-7 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="More actions" aria-expanded={menu === "more"}>
          <IconMore size={15} />
        </button>
        {menu === "emoji" && (
          <div className={cn("absolute z-20 grid w-[272px] grid-cols-8 gap-0.5 rounded-xl border border-line bg-surface p-1.5 shadow-pop", side === "right" ? "right-0" : "left-0", up ? "bottom-full mb-1" : "top-full mt-1")}>
            {MORE_EMOJI.map((e) => (
              <button key={e} type="button" onClick={() => void react(e)} className="grid h-8 w-8 place-items-center rounded-lg text-[17px] hover:bg-canvas" aria-label={`React ${e}`}>
                {e}
              </button>
            ))}
          </div>
        )}
        {menu === "more" && (
          <div role="menu" className={cn("absolute z-20 w-48 overflow-hidden rounded-xl border border-line bg-surface py-1 shadow-pop", side === "right" ? "right-0" : "left-0", up ? "bottom-full mb-1" : "top-full mt-1")}>
            {items.map((it) => (
              <button key={it.key} role="menuitem" type="button" onClick={it.run} className={cn("flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13px] hover:bg-canvas", it.danger ? "text-red-600" : "text-ink")}>
                {it.icon} {it.label}
              </button>
            ))}
          </div>
        )}
      </div>
      {menu === "sheet" && <ActionSheet react={react} items={items} onClose={close} />}
    </>
  );
}

/** Phones: the actions as a sheet from the bottom. */
function ActionSheet({ react, items, onClose }: { react: (e: string) => void; items: ReturnType<typeof useActions>["items"]; onClose: () => void }) {
  const [more, setMore] = useState(false);
  // Back (gesture / button) closes the sheet instead of leaving the chat; Esc too.
  useModalChrome(onClose);
  return createPortal(
    <div className="fixed inset-0 z-[120] flex items-end bg-black/40" onClick={onClose} role="dialog" aria-modal="true" aria-label="Message actions">
      <div className="w-full rounded-t-2xl bg-surface p-3 pb-[max(1rem,env(safe-area-inset-bottom))]" onClick={(e) => e.stopPropagation()}>
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-line" />
        <div className="flex justify-between gap-1 pb-2">
          {QUICK_REACTIONS.map((e) => (
            <button key={e} type="button" onClick={() => react(e)} className="grid h-11 w-11 place-items-center rounded-full bg-canvas text-[21px]" aria-label={`React ${e}`}>
              {e}
            </button>
          ))}
          <button type="button" onClick={() => setMore((v) => !v)} className="grid h-11 w-11 place-items-center rounded-full bg-canvas text-[18px] text-ink-muted" aria-label="More reactions">
            ＋
          </button>
        </div>
        {more && (
          <div className="grid grid-cols-8 gap-1 pb-2">
            {MORE_EMOJI.map((e) => (
              <button key={e} type="button" onClick={() => react(e)} className="grid h-10 place-items-center rounded-lg text-[19px] active:bg-canvas" aria-label={`React ${e}`}>
                {e}
              </button>
            ))}
          </div>
        )}
        <div className="flex flex-col border-t border-line pt-1">
          {items.map((it) => (
            <button key={it.key} type="button" onClick={it.run} className={cn("flex items-center gap-3 px-2 py-3 text-left text-[15px]", it.danger ? "text-red-600" : "text-ink")}>
              {it.icon} {it.label}
            </button>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ---------------- files ---------------- */

function Files({ chatId, m, onOpen, mine }: { chatId: string; m: ChatMessage; onOpen: (m: ChatMessage, a: ChatAttachment) => void; mine: boolean }) {
  const base = `/api/chats/${chatId}/attachments`;
  const images = m.attachments.filter((x) => /^image\/(png|jpeg|webp|gif)$/.test(x.mime));
  const voices = m.attachments.filter(isVoiceNote);
  const videos = m.attachments.filter((x) => x.mime.startsWith("video/") && !voices.includes(x));
  const others = m.attachments.filter((x) => !images.includes(x) && !videos.includes(x) && !voices.includes(x));
  return (
    <div className={cn("flex flex-col gap-1.5", m.body && "mt-2")}>
      {images.length > 0 && (
        <div className={cn("grid gap-1.5", images.length === 1 ? "grid-cols-1" : "grid-cols-2")}>
          {images.map((x) => (
            <button key={x.id} type="button" onClick={() => onOpen(m, x)} className="overflow-hidden rounded-lg bg-canvas ring-1 ring-line" aria-label={`Open ${x.file_name}`}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={`${base}/${x.id}`}
                alt={x.file_name}
                loading="lazy"
                className={cn("block w-full object-cover", images.length === 1 ? "max-h-80" : "h-36")}
                style={images.length === 1 && x.width && x.height ? { aspectRatio: `${x.width} / ${x.height}` } : undefined}
              />
            </button>
          ))}
        </div>
      )}
      {voices.map((x) => (
        <VoiceNote key={x.id} src={`${base}/${x.id}`} name={x.file_name} mine={mine} />
      ))}
      {videos.map((x) => (
        <div key={x.id} className="overflow-hidden rounded-lg bg-black">
          <video src={`${base}/${x.id}`} controls preload="metadata" playsInline className="max-h-80 w-full" aria-label={x.file_name} />
        </div>
      ))}
      {others.map((x) => (
        <button key={x.id} type="button" onClick={() => onOpen(m, x)} className={cn("flex min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left ring-1", mine ? "bg-surface/70 ring-chat-mine-line" : "bg-canvas ring-line")}>
          <span className={cn("grid h-9 w-8 shrink-0 place-items-center rounded-md", mine ? "bg-chat-mine" : "bg-surface")}>{x.mime.startsWith("video/") ? <IconPlay size={15} /> : <IconFile size={15} />}</span>
          <span className="min-w-0">
            <span className="block truncate text-[13px] font-semibold">{x.file_name}</span>
            <span className={cn("block text-[11.5px]", "text-ink-subtle")}>{fmtBytes(x.size_bytes)}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

/* ---------------- my message on its way ---------------- */

export function PendingRow({ p, chatId, members, meId }: { p: PendingMessage; chatId: string; members?: Map<string, ChatMember>; meId?: string | null }) {
  const failed = p.status === "failed";
  return (
    <div className="mt-3 flex justify-end">
      <div className="flex max-w-[85%] flex-col items-end sm:max-w-[70%]">
        <div className={cn("rounded-[18px_18px_6px_18px] px-3.5 py-2", MINE_BUBBLE, !failed && "opacity-70", failed && "ring-2 ring-red-400")}>
          {p.reply_to && <QuoteBlock q={p.reply_to} a={{ members: members ?? new Map(), meId: meId ?? null }} mine />}
          {p.body && <RichText text={momentIn(p.body) ? flatBody(p.body) : p.body} className="text-[14.5px] leading-[1.5]" />}
          {p.files.length > 0 && <p className={cn("text-[12.5px] text-ink-muted", p.body && "mt-1")}>{p.files.length === 1 ? p.files[0].file_name : `${p.files.length} files`}</p>}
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
          <span className="mt-0.5 inline-flex items-center gap-1 text-[11px] text-ink-subtle">
            Sending <Ticks state="sending" />
          </span>
        )}
        {!failed && p.body && <TaskCards numbers={taskNumbersIn(p.body)} mine />}
      </div>
    </div>
  );
}

/** "Riya is typing…", "Riya and Yash are typing…", "4 people are typing…". */
export function typingText(ids: string[], members: Map<string, ChatMember>): string {
  const names = ids.map((id) => members.get(id)?.first_name || "Someone");
  if (!names.length) return "";
  if (names.length === 1) return `${names[0]} is typing…`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing…`;
  return `${names.length} people are typing…`;
}
