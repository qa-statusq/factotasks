"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSession } from "@/components/providers/session-provider";
import { Spinner } from "@/components/ui/misc";
import { AttachmentViewer } from "@/components/attachment-viewer-lazy";
import { IconBack, IconX } from "@/components/ui/icons";
import { loadThread, useChatStore, type PendingMessage } from "@/lib/chat/client";
import { chatTitle, CHAT_LIMITS, type ChatAttachment, type ChatMessage } from "@/lib/chat/types";
import type { TaskAttachment } from "@/lib/types";
import { sameAuthorRun, useMemberMap } from "@/components/chat/chat-ui";
import { MessageRow, PendingRow, typingText, type MessageActions } from "@/components/chat/message";
import { useMakeTask } from "@/components/chat/make-task";
import { Composer } from "@/components/chat/composer";

const EMPTY_PENDING: PendingMessage[] = [];
const NO_TYPING: Record<string, { until: number; parent: string | null }> = {};

/** A thread beside the chat (full screen on phones): the message, its replies, a reply box. */
export function ThreadPanel({ chatId, rootId, onClose }: { chatId: string; rootId: string; onClose: () => void }) {
  const { me, isAdmin } = useSession();
  const meId = me?.id ?? null;
  const t = useChatStore((s) => s.replies[rootId]);
  const details = useChatStore((s) => s.details[chatId]);
  const summary = useChatStore((s) => s.list?.find((c) => c.id === chatId) ?? null);
  const allPending = useChatStore((s) => s.pending[chatId] ?? EMPTY_PENDING);
  const typing = useChatStore((s) => s.typing[chatId] ?? NO_TYPING);
  const members = useMemberMap(details?.members);
  const pending = useMemo(() => allPending.filter((p) => p.parent_id === rootId), [allPending, rootId]);
  const replies = useMemo(() => t?.replies ?? [], [t]);

  useEffect(() => {
    void loadThread(chatId, rootId);
  }, [chatId, rootId]);

  // Esc closes the thread (unless a menu / dialog / the composer's edit has it).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Follow new replies to the bottom.
  const scroller = useRef<HTMLDivElement | null>(null);
  const count = replies.length + pending.length;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [count, t?.loading]);

  const [editRequest, setEditRequest] = useState<{ m: ChatMessage; at: number } | null>(null);
  const [viewer, setViewer] = useState<{ items: TaskAttachment[]; start: string } | null>(null);
  const makeTask = useMakeTask(chatId);
  const actions = useMemo<MessageActions>(
    () => ({
      chatId,
      meId,
      members,
      onEdit: (m) => setEditRequest({ m, at: Date.now() }),
      onOpenFile: (m: ChatMessage, a: ChatAttachment) => setViewer({ items: m.attachments.map((x) => ({ ...x, created_at: m.created_at, uploaded_by: null })), start: a.id }),
      onMakeTask: makeTask,
    }),
    [chatId, meId, members, makeTask, setViewer, setEditRequest]
  );

  const title = summary ? chatTitle(summary, meId ?? undefined) : "the chat";
  const lastOwn = [...replies].reverse().find((m) => m.sender_id === meId && !m.deleted_at) ?? null;
  const typingIds = Object.entries(typing)
    .filter(([id, v]) => id !== meId && v.parent === rootId)
    .map(([id]) => id);
  const readOnly = !!summary?.archived_at;
  const canMentionAll = !!summary && summary.kind !== "dm" && (summary.member_count < CHAT_LIMITS.mentionAllOpenTo || summary.role === "owner" || summary.role === "admin" || isAdmin);

  return (
    <aside className="fixed inset-x-0 top-0 bottom-[var(--kb-h,0px)] z-40 flex flex-col bg-surface lg:static lg:z-auto lg:w-[380px] lg:shrink-0 lg:border-l lg:border-line xl:w-[420px]" aria-label="Thread">
      <header className="flex h-[60px] shrink-0 items-center gap-2 border-b border-line px-2 sm:px-4">
        <button type="button" onClick={onClose} className="tap grid h-10 w-10 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink lg:hidden" aria-label="Back to the chat">
          <IconBack size={20} />
        </button>
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-semibold text-ink">Thread</p>
          <p className="truncate text-[12px] text-ink-muted">{title}</p>
        </div>
        <button type="button" onClick={onClose} className="tap hidden h-10 w-10 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink lg:grid" aria-label="Close thread" title="Close (Esc)">
          <IconX size={18} />
        </button>
      </header>
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-chat-bg px-3 pb-6 pt-2 sm:px-4">
        {!t || t.loading ? (
          <div className="flex justify-center py-12 text-ink-subtle">
            <Spinner />
          </div>
        ) : t.error || !t.root ? (
          <p className="py-12 text-center text-[13px] text-ink-muted">{t.error ?? "This message was removed"}</p>
        ) : (
          <>
            <MessageRow m={t.root} grouped={false} inThread a={actions} />
            <div className="my-3 flex items-center gap-3 text-[11.5px] font-medium text-ink-muted">
              <span>
                {t.root.reply_count} {t.root.reply_count === 1 ? "reply" : "replies"}
              </span>
              <span className="h-px flex-1 bg-line" />
            </div>
            {replies.map((m, i) => (
              <MessageRow key={m.id} m={m} grouped={sameAuthorRun(replies[i - 1], m)} inThread a={actions} />
            ))}
            {pending.map((p) => (
              <PendingRow key={p.client_id} p={p} chatId={chatId} />
            ))}
          </>
        )}
      </div>
      {readOnly ? (
        <p className="shrink-0 border-t border-line bg-canvas px-4 py-3 text-center text-[13px] text-ink-muted">This chat is read-only.</p>
      ) : (
        t?.root &&
        !t.root.deleted_at && (
          <Composer
            key={rootId}
            chatId={chatId}
            chatName={title}
            members={details?.members ?? []}
            meId={meId}
            parentId={rootId}
            allowAlso
            canMentionAll={canMentionAll}
            editRequest={editRequest}
            lastOwn={lastOwn}
            typingLine={typingText(typingIds, members)}
          />
        )
      )}
      {viewer && <AttachmentViewer items={viewer.items} startId={viewer.start} base={`/api/chats/${chatId}/attachments`} onClose={() => setViewer(null)} />}
    </aside>
  );
}
