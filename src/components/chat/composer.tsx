"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { LIMITS } from "@/lib/domain";
import { fmtBytes } from "@/lib/format";
import { postWithProgress, uploadLarge, UploadCancelled } from "@/components/task-attachments";
import { sendMessage } from "@/lib/chat/client";
import { CHAT_LIMITS, type ChatAttachment, type ChatMember } from "@/lib/chat/types";
import { IconFile, IconImage, IconPaperclip, IconSend, IconX } from "@/components/ui/icons";
import { personName } from "@/components/chat/chat-ui";

interface Upload {
  key: string;
  file: File;
  progress: number;
  done?: ChatAttachment;
  error?: string;
  abort: AbortController;
}

let uploadSeq = 0;
const nextUploadKey = () => `up-${++uploadSeq}`;

const draftKey = (chatId: string) => `ft-chat-draft:${chatId}`;
const readDraft = (chatId: string) => {
  try {
    return localStorage.getItem(draftKey(chatId)) ?? "";
  } catch {
    return "";
  }
};

/** Write a message: Enter sends, Shift+Enter a new line; @ mentions people in the chat; files by button, paste or drop. */
export function Composer({ chatId, chatName, members, meId }: { chatId: string; chatName: string; members: ChatMember[]; meId: string | null }) {
  const [text, setText] = useState(() => readDraft(chatId));
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [mentionIds, setMentionIds] = useState<string[]>([]);
  const [picker, setPicker] = useState<{ q: string; start: number; index: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);

  // The draft stays per chat (until sent).
  useEffect(() => {
    const t = window.setTimeout(() => {
      try {
        if (text.trim()) localStorage.setItem(draftKey(chatId), text);
        else localStorage.removeItem(draftKey(chatId));
      } catch {
        /* private mode */
      }
    }, 300);
    return () => window.clearTimeout(t);
  }, [text, chatId]);

  // Grow with the text, up to about 8 lines.
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  useEffect(() => {
    if (window.matchMedia("(pointer: fine)").matches) area.current?.focus();
  }, [chatId]);

  // Cancel uploads still running when the chat closes.
  const uploadsRef = useRef(uploads);
  useEffect(() => {
    uploadsRef.current = uploads;
  }, [uploads]);
  useEffect(() => () => uploadsRef.current.forEach((u) => !u.done && u.abort.abort()), []);

  /* ---------- mentions ---------- */
  const candidates = useMemo(() => {
    if (!picker) return [];
    const q = picker.q.toLowerCase();
    return members.filter((m) => m.id !== meId && m.is_active && personName(m).toLowerCase().split(" ").some((w) => w.startsWith(q))).slice(0, 6);
  }, [picker, members, meId]);

  const syncPicker = (value: string, caret: number) => {
    const before = value.slice(0, caret);
    const m = /(^|\s)@([\p{L}]{0,20})$/u.exec(before);
    setPicker(m ? { q: m[2], start: caret - m[2].length - 1, index: 0 } : null);
  };

  const pickMention = (m: ChatMember) => {
    if (!picker || !area.current) return;
    const name = m.first_name || personName(m);
    const caret = area.current.selectionStart;
    const next = `${text.slice(0, picker.start)}@${name} ${text.slice(caret)}`;
    setText(next);
    setMentionIds((ids) => (ids.includes(m.id) ? ids : [...ids, m.id]));
    setPicker(null);
    const pos = picker.start + name.length + 2;
    requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(pos, pos);
    });
  };

  /* ---------- files ---------- */
  const addFiles = (files: File[]) => {
    if (!files.length) return;
    const room = CHAT_LIMITS.files - uploads.length;
    if (room <= 0) return setNote(`Up to ${CHAT_LIMITS.files} files per message.`);
    const take = files.slice(0, room);
    if (files.length > room) setNote(`Up to ${CHAT_LIMITS.files} files per message — the rest were left out.`);
    const tooBig = take.filter((f) => f.size > LIMITS.attachmentBytes);
    if (tooBig.length) setNote(`${tooBig[0].name} is over ${fmtBytes(LIMITS.attachmentBytes)}.`);
    for (const file of take.filter((f) => f.size <= LIMITS.attachmentBytes && f.size > 0)) {
      const u: Upload = { key: nextUploadKey(), file, progress: 0, abort: new AbortController() };
      setUploads((l) => [...l, u]);
      void runUpload(u);
    }
  };

  const patchUpload = (key: string, patch: Partial<Upload>) => setUploads((l) => l.map((x) => (x.key === key ? { ...x, ...patch } : x)));

  const runUpload = async (u: Upload) => {
    const base = `/api/chats/${chatId}/attachments`;
    const onProgress = (r: number) => patchUpload(u.key, { progress: r });
    try {
      let att: ChatAttachment;
      if (u.file.size > LIMITS.attachmentInlineBytes) {
        att = await uploadLarge(base, u.file, {}, onProgress, () => patchUpload(u.key, { progress: 1 }), u.abort.signal);
      } else {
        const fd = new FormData();
        fd.append("file", u.file);
        const r = await postWithProgress(base, fd, onProgress, u.abort.signal);
        if (!r.ok || !r.data?.attachment) throw new Error(r.data?.error || "Upload failed");
        att = r.data.attachment;
      }
      patchUpload(u.key, { done: att, progress: 1 });
    } catch (e) {
      if (e instanceof UploadCancelled || u.abort.signal.aborted) return;
      patchUpload(u.key, { error: e instanceof Error ? e.message : "Upload failed" });
    }
  };

  const removeUpload = (key: string) => {
    setUploads((l) => {
      const u = l.find((x) => x.key === key);
      if (u && !u.done) u.abort.abort();
      return l.filter((x) => x.key !== key);
    });
  };

  /* ---------- send ---------- */
  const uploading = uploads.some((u) => !u.done && !u.error);
  const ready = uploads.filter((u) => u.done).map((u) => u.done as ChatAttachment);
  const body = text.trim();
  const canSend = !uploading && (body.length > 0 || ready.length > 0) && body.length <= CHAT_LIMITS.body;

  const send = () => {
    if (!canSend) return;
    // Only mentions whose name is still in the text count.
    const mentions = mentionIds.filter((id) => {
      const m = members.find((x) => x.id === id);
      return m && body.includes(`@${m.first_name || personName(m)}`);
    });
    sendMessage(chatId, { body, files: ready, mentions });
    setText("");
    setUploads((l) => l.filter((u) => !u.done));
    setMentionIds([]);
    setNote(null);
    try {
      localStorage.removeItem(draftKey(chatId));
    } catch {
      /* private mode */
    }
    area.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (picker && candidates.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const d = e.key === "ArrowDown" ? 1 : -1;
        setPicker({ ...picker, index: (picker.index + d + candidates.length) % candidates.length });
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pickMention(candidates[picker.index] ?? candidates[0]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setPicker(null);
        return;
      }
    }
    // Phones: Enter is a new line (the send button sends); keyboards: Enter sends.
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && window.matchMedia("(pointer: fine)").matches) {
      e.preventDefault();
      send();
    }
  };

  return (
    <div
      className={cn("relative shrink-0 border-t border-line bg-surface px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2.5 sm:px-5", dragging && "bg-brand-50")}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        setDragging(false);
        addFiles([...e.dataTransfer.files]);
      }}
    >
      {picker && candidates.length > 0 && (
        <ul role="listbox" aria-label="Mention someone" className="absolute bottom-full left-3 z-10 mb-1 w-64 overflow-hidden rounded-xl border border-line bg-surface py-1 shadow-pop sm:left-5">
          {candidates.map((m, i) => (
            <li key={m.id} role="option" aria-selected={i === picker.index}>
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  pickMention(m);
                }}
                className={cn("flex w-full items-center gap-2 px-3 py-1.5 text-left text-[13.5px]", i === picker.index ? "bg-canvas" : "hover:bg-canvas")}
              >
                <span className="grid h-6 w-6 place-items-center rounded-full text-[10px] font-semibold uppercase text-white" style={{ backgroundColor: m.color }}>
                  {(m.first_name?.[0] ?? "") + (m.last_name?.[0] ?? "")}
                </span>
                <span className="truncate font-medium text-ink">{personName(m)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {uploads.length > 0 && (
        <ul className="mb-2 flex flex-wrap gap-1.5">
          {uploads.map((u) => (
            <li key={u.key} className={cn("relative flex max-w-[240px] items-center gap-2 overflow-hidden rounded-lg border bg-canvas py-1.5 pl-2 pr-1 text-[12.5px]", u.error ? "border-red-300" : "border-line")}>
              {u.file.type.startsWith("image/") ? <IconImage size={14} className="shrink-0 text-ink-subtle" /> : <IconFile size={14} className="shrink-0 text-ink-subtle" />}
              <span className="min-w-0">
                <span className="block truncate font-medium text-ink">{u.file.name}</span>
                <span className={cn("block text-[11px]", u.error ? "text-red-600" : "text-ink-subtle")}>{u.error ?? (u.done ? fmtBytes(u.file.size) : `${Math.round(u.progress * 100)}%`)}</span>
              </span>
              <button type="button" onClick={() => removeUpload(u.key)} aria-label={`Remove ${u.file.name}`} className="rounded p-1 text-ink-subtle hover:bg-surface hover:text-ink">
                <IconX size={12} />
              </button>
              {!u.done && !u.error && <span className="absolute bottom-0 left-0 h-0.5 bg-ink transition-[width]" style={{ width: `${Math.round(u.progress * 100)}%` }} />}
            </li>
          ))}
        </ul>
      )}

      {note && (
        <p className="mb-1.5 flex items-center gap-2 text-[12px] text-amber-700">
          {note}
          <button type="button" onClick={() => setNote(null)} aria-label="Dismiss" className="text-ink-subtle hover:text-ink">
            <IconX size={11} />
          </button>
        </p>
      )}

      <div className="flex items-end gap-2 rounded-2xl border border-line bg-surface px-2 py-1.5 focus-within:border-ink">
        <button type="button" onClick={() => fileInput.current?.click()} className="tap grid h-9 w-9 shrink-0 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Attach files" title="Attach files">
          <IconPaperclip size={18} />
        </button>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            addFiles([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
        <textarea
          ref={area}
          value={text}
          rows={1}
          maxLength={CHAT_LIMITS.body + 200}
          onChange={(e) => {
            setText(e.target.value);
            syncPicker(e.target.value, e.target.selectionStart);
          }}
          onKeyDown={onKeyDown}
          onClick={(e) => syncPicker(text, e.currentTarget.selectionStart)}
          onBlur={() => window.setTimeout(() => setPicker(null), 150)}
          onPaste={(e) => {
            const files = [...e.clipboardData.files];
            if (files.length) {
              e.preventDefault();
              addFiles(files);
            }
          }}
          placeholder={`Message ${chatName}`}
          aria-label={`Message ${chatName}`}
          className="max-h-[200px] min-h-9 min-w-0 flex-1 resize-none bg-transparent py-2 text-[14.5px] leading-[1.45] text-ink outline-none placeholder:text-ink-subtle"
        />
        <button
          type="button"
          onClick={send}
          disabled={!canSend}
          className="tap grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-ink text-on-ink transition-opacity hover:bg-ink-hover disabled:opacity-35"
          aria-label={uploading ? "Waiting for files to finish uploading" : "Send"}
          title={uploading ? "Files still uploading" : "Send (Enter)"}
        >
          <IconSend size={16} />
        </button>
      </div>
      {body.length > CHAT_LIMITS.body - 200 && (
        <p className={cn("mt-1 text-right text-[11px] tabular-nums", body.length > CHAT_LIMITS.body ? "text-red-600" : "text-ink-subtle")}>
          {body.length} / {CHAT_LIMITS.body}
        </p>
      )}
    </div>
  );
}
