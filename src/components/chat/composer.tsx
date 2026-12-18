"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "@/lib/cn";
import { LIMITS } from "@/lib/domain";
import { fmtBytes } from "@/lib/format";
import { postWithProgress, uploadLarge, UploadCancelled } from "@/components/task-attachments";
import { editMessage, loadQuickReplies, sendMessage, sendTyping, useQuickReplies } from "@/lib/chat/client";
import { canEdit, CHAT_LIMITS, type ChatAttachment, type ChatMember, type ChatMessage, type ChatQuote } from "@/lib/chat/types";
import { IconEdit, IconFile, IconImage, IconMic, IconPaperclip, IconPlus, IconReply, IconSend, IconTrash, IconX } from "@/components/ui/icons";
import { QuoteBlock } from "@/components/chat/message";
import { canRecordVoice, useVoiceRecorder, VOICE_MAX_SECONDS, voiceTime } from "@/components/chat/voice-note";
import { useToast } from "@/components/ui/toast";
import { personName } from "@/components/chat/chat-ui";
import { IconQuickReply, QuickReplyMenu } from "@/components/chat/quick-replies";
import { EmojiPicker, IconSmile } from "@/components/chat/emoji-picker";

interface Upload {
  key: string;
  file: File;
  progress: number;
  done?: ChatAttachment;
  error?: string;
  abort: AbortController;
}

const noSubscribe = () => () => {};
let uploadSeq = 0;
const nextUploadKey = () => `up-${++uploadSeq}`;

const draftKey = (chatId: string) => `ft-chat-draft:${chatId}`;
function writeDraft(d: { id: string; text: string }) {
  try {
    if (d.text.trim()) localStorage.setItem(draftKey(d.id), d.text);
    else localStorage.removeItem(draftKey(d.id));
  } catch {
    /* private mode */
  }
}
/** "/" then a few words in an otherwise empty box: the quick replies, filtered by those words. */
const SLASH = /^\/([^\n/]{0,40})$/;
/** "@all" in the mention list. */
const ALL: ChatMember = { id: "__all__", first_name: "all", last_name: null, color: "#0f172a", is_active: true, role: "member", last_read_seq: 0 };
const readDraft = (chatId: string) => {
  try {
    return localStorage.getItem(draftKey(chatId)) ?? "";
  } catch {
    return "";
  }
};

/** Write a message: Enter sends, Shift+Enter a new line; @ mentions people in the chat; files by button, paste or drop. */
export function Composer({
  chatId,
  chatName,
  members,
  meId,
  parentId = null,
  allowAlso = false,
  canMentionAll = false,
  editRequest = null,
  lastOwn = null,
  typingLine = "",
  autoFocus = true,
  replyTo = null,
  onClearReply,
}: {
  chatId: string;
  chatName: string;
  members: ChatMember[];
  meId: string | null;
  /** Replying in this thread. */
  parentId?: string | null;
  /** Offer "Also send to the chat" (thread replies). */
  allowAlso?: boolean;
  canMentionAll?: boolean;
  /** Edit this message (from its menu); `at` makes a repeat request count. */
  editRequest?: { m: ChatMessage; at: number } | null;
  /** My newest message here: the Up arrow in an empty box edits it. */
  lastOwn?: ChatMessage | null;
  typingLine?: string;
  autoFocus?: boolean;
  /** Replying to (quoting) this message; `at` makes picking the same one again refocus. */
  replyTo?: { q: ChatQuote; at: number } | null;
  onClearReply?: () => void;
}) {
  const draftId = parentId ? `${chatId}:${parentId}` : chatId;
  const { toast } = useToast();
  const [text, setText] = useState(() => readDraft(draftId));
  const [editing, setEditing] = useState<ChatMessage | null>(null);
  const [also, setAlso] = useState(false);
  const [saving, setSaving] = useState(false);
  const [mentionAll, setMentionAll] = useState(false);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [mentionIds, setMentionIds] = useState<string[]>([]);
  const [picker, setPicker] = useState<{ q: string; start: number; index: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement | null>(null);
  /* ---------- quick replies ---------- */
  // Open from the button (the whole list) or by "/" in an empty box (filtered by what follows).
  const [quick, setQuick] = useState<{ via: "button" | "slash"; index: number } | null>(null);
  const quickBtn = useRef<HTMLButtonElement | null>(null);
  const { list: quickList } = useQuickReplies();
  useEffect(() => {
    void loadQuickReplies();
  }, []);
  const quickQuery = quick?.via === "slash" ? (SLASH.exec(text)?.[1] ?? "") : "";
  const quickItems = useMemo(() => {
    if (!quick) return [];
    const q = quickQuery.trim().toLowerCase();
    return q ? quickList.filter((r) => r.toLowerCase().includes(q)) : quickList;
  }, [quick, quickQuery, quickList]);
  const closeQuick = () => setQuick(null);
  /* ---------- emoji ---------- */
  const [emojiOpen, setEmojiOpen] = useState(false);
  const emojiBtn = useRef<HTMLButtonElement | null>(null);
  const closeEmoji = () => setEmojiOpen(false);
  /* ---------- "+" menu (narrow boxes: attach + quick replies behind one button) ---------- */
  const [plusOpen, setPlusOpen] = useState(false);
  const plusBox = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!plusOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!plusBox.current?.contains(e.target as Node)) setPlusOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setPlusOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [plusOpen]);
  const openQuickFromButton = () => {
    setEmojiOpen(false);
    setPlusOpen(false);
    setQuick((q) => (q?.via === "button" ? null : { via: "button", index: 0 }));
    area.current?.focus();
  };
  const openFiles = () => {
    setPlusOpen(false);
    fileInput.current?.click();
  };
  /** Puts the emoji at the cursor (replacing a selection) and keeps the cursor after it. */
  const insertEmoji = (emoji: string) => {
    const el = area.current;
    const from = el?.selectionStart ?? text.length;
    const to = el?.selectionEnd ?? from;
    const next = `${text.slice(0, from)}${emoji}${text.slice(to)}`;
    if (next.length > CHAT_LIMITS.body + 200) return;
    setText(next);
    const caret = from + emoji.length;
    requestAnimationFrame(() => {
      if (!area.current) return;
      // Phones: no focus, so the keyboard doesn't jump up over the panel between picks.
      if (window.matchMedia("(pointer: fine)").matches) area.current.focus();
      area.current.setSelectionRange(caret, caret);
    });
  };
  const pickQuick = (reply: string) => {
    const el = area.current;
    let next: string;
    let caret: number;
    if (quick?.via === "slash" || !text.trim()) {
      next = reply;
      caret = reply.length;
    } else {
      // Into the text at the cursor, with a space before it when needed.
      const at = el?.selectionStart ?? text.length;
      const head = text.slice(0, at);
      const gap = head && !/\s$/.test(head) ? " " : "";
      next = `${head}${gap}${reply}${text.slice(at)}`;
      caret = head.length + gap.length + reply.length;
    }
    setText(next);
    setQuick(null);
    requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(caret, caret);
    });
  };
  // Picking Reply puts the cursor in the box, ready to type.
  useEffect(() => {
    if (replyTo) area.current?.focus();
  }, [replyTo]);
  const memberMap = useMemo(() => new Map(members.map((x) => [x.id, x])), [members]);
  const fileInput = useRef<HTMLInputElement | null>(null);

  // The draft stays per chat (until sent). The save still waiting when the composer goes (chat switched,
  // panel closed) is written at once, so the last few letters typed aren't lost.
  const pendingDraft = useRef<{ id: string; text: string } | null>(null);
  useEffect(() => {
    if (editing) {
      pendingDraft.current = null;
      return;
    }
    pendingDraft.current = { id: draftId, text };
    const t = window.setTimeout(() => {
      if (pendingDraft.current) writeDraft(pendingDraft.current);
      pendingDraft.current = null;
    }, 300);
    return () => window.clearTimeout(t);
  }, [text, draftId, editing]);
  useEffect(
    () => () => {
      if (pendingDraft.current) writeDraft(pendingDraft.current);
      pendingDraft.current = null;
    },
    [],
  );

  // Grow with the text, up to about 8 lines. An empty box stays one line (a long placeholder never stretches it).
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    if (!text) return;
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  useEffect(() => {
    if (autoFocus && window.matchMedia("(pointer: fine)").matches) area.current?.focus();
  }, [chatId, parentId, autoFocus]);

  /* ---------- editing ---------- */
  const startEdit = (m: ChatMessage) => {
    setEditing(m);
    setText(m.body);
    setMentionIds(m.mentions);
    setMentionAll(/(^|\s)@all\b/i.test(m.body));
    requestAnimationFrame(() => {
      const el = area.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  };
  const cancelEdit = () => {
    setEditing(null);
    setText(readDraft(draftId));
    setMentionIds([]);
    setMentionAll(false);
  };
  const lastEditAt = useRef(0);
  useEffect(() => {
    if (!editRequest || editRequest.at === lastEditAt.current) return;
    lastEditAt.current = editRequest.at;
    startEdit(editRequest.m);
  }, [editRequest]);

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
    const people = members.filter((m) => m.id !== meId && m.is_active && personName(m).toLowerCase().split(" ").some((w) => w.startsWith(q))).slice(0, 6);
    return canMentionAll && "all".startsWith(q) ? [ALL, ...people] : people;
  }, [picker, members, meId, canMentionAll]);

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
    if (m.id === ALL.id) setMentionAll(true);
    else setMentionIds((ids) => (ids.includes(m.id) ? ids : [...ids, m.id]));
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
  const canSend = editing ? !saving && body.length <= CHAT_LIMITS.body && (body.length > 0 || editing.attachments.length > 0) : !uploading && (body.length > 0 || ready.length > 0) && body.length <= CHAT_LIMITS.body;

  /* ---------- voice note ---------- */
  const voiceOk = useSyncExternalStore(noSubscribe, canRecordVoice, () => false);
  const [voiceSending, setVoiceSending] = useState(false);
  const finishVoice = useRef<() => void>(() => {});
  const voice = useVoiceRecorder(() => finishVoice.current());
  const startVoice = async () => {
    const err = await voice.start();
    if (err) toast(err, "error");
  };
  const sendVoice = async () => {
    const file = await voice.stop();
    if (!file) return setNote("Hold on a little longer — that recording was too short.");
    setVoiceSending(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const r = await postWithProgress(`/api/chats/${chatId}/attachments`, fd, () => {});
      if (!r.ok || !r.data?.attachment) throw new Error(r.data?.error || "Couldn't send the voice note");
      sendMessage(chatId, { body: "", files: [r.data.attachment as ChatAttachment], mentions: [], parentId, also: allowAlso && also, replyTo: replyTo?.q ?? null });
      onClearReply?.();
      setAlso(false);
    } catch (e) {
      toast(e instanceof Error ? e.message : "Couldn't send the voice note", "error");
    } finally {
      setVoiceSending(false);
    }
  };
  useEffect(() => {
    finishVoice.current = () => void sendVoice();
  });
  const showMic = voiceOk && !editing && !text.trim() && !uploads.length;

  const send = async () => {
    if (!canSend) return;
    // Only mentions whose name is still in the text count.
    const mentions = mentionIds.filter((id) => {
      const m = members.find((x) => x.id === id);
      return m && body.includes(`@${m.first_name || personName(m)}`);
    });
    if (editing) {
      if (body === editing.body) return cancelEdit();
      setSaving(true);
      const done = await editMessage(chatId, editing.id, body, mentions);
      setSaving(false);
      if (!done.ok) return toast(done.error, "error");
      cancelEdit();
      area.current?.focus();
      return;
    }
    sendMessage(chatId, { body, files: ready, mentions, mentionAll: mentionAll && /(^|\s)@all\b/i.test(body), parentId, also: allowAlso && also, replyTo: replyTo?.q ?? null });
    onClearReply?.();
    setText("");
    setUploads((l) => l.filter((u) => !u.done));
    setMentionIds([]);
    setMentionAll(false);
    setAlso(false);
    setNote(null);
    try {
      localStorage.removeItem(draftKey(draftId));
    } catch {
      /* private mode */
    }
    area.current?.focus();
  };

  // The "/" menu is on screen (it can be armed with nothing to show): only then does it take the keys, so Esc
  // still closes the reply / edit / dock window behind a hidden one.
  const quickShown = !!quick && !editing && (quick.via === "button" || quickItems.length > 0);
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (quick && quickShown) {
      if (quickItems.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        const d = e.key === "ArrowDown" ? 1 : -1;
        setQuick({ ...quick, index: (Math.min(quick.index, quickItems.length - 1) + d + quickItems.length) % quickItems.length });
        return;
      }
      if (quickItems.length && (e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        pickQuick(quickItems[Math.min(quick.index, quickItems.length - 1)]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setQuick(null);
        return;
      }
    }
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
    if (e.key === "Escape" && replyTo && !editing) {
      e.preventDefault();
      e.stopPropagation();
      onClearReply?.();
      return;
    }
    if (e.key === "Escape" && editing) {
      e.preventDefault();
      e.stopPropagation();
      cancelEdit();
      return;
    }
    // The Up arrow in an empty box edits my last message (while it still can be).
    if (e.key === "ArrowUp" && !text && !editing && lastOwn && canEdit(lastOwn, meId)) {
      e.preventDefault();
      startEdit(lastOwn);
      return;
    }
    // Phones: Enter is a new line (the send button sends); keyboards: Enter sends.
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && window.matchMedia("(pointer: fine)").matches) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <div
      className={cn("@container relative shrink-0 border-t border-line bg-surface px-2.5 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-2 sm:px-5 sm:pb-3", dragging && "bg-brand-50")}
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
        if (!editing) addFiles([...e.dataTransfer.files]);
      }}
    >
      {typingLine && <p className="pointer-events-none absolute -top-6 left-4 right-4 truncate text-[12px] italic text-ink-muted sm:left-6" aria-live="polite">{typingLine}</p>}
      {emojiOpen && !editing && <EmojiPicker onPick={insertEmoji} onClose={closeEmoji} ignore={emojiBtn} />}
      {quick && quickShown && (
        <QuickReplyMenu items={quickItems} index={Math.min(quick.index, Math.max(0, quickItems.length - 1))} query={quickQuery.trim()} onPick={pickQuick} onHover={(i) => setQuick({ ...quick, index: i })} onClose={closeQuick} ignore={quickBtn} />
      )}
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
                  {m.id === ALL.id ? "@" : (m.first_name?.[0] ?? "") + (m.last_name?.[0] ?? "")}
                </span>
                {m.id === ALL.id ? (
                  <span className="truncate text-ink">
                    <span className="font-semibold">@all</span> <span className="text-ink-muted">— everyone in this chat</span>
                  </span>
                ) : (
                  <span className="truncate font-medium text-ink">{personName(m)}</span>
                )}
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

      {replyTo && !editing && (
        <div className="mb-1.5 flex items-start gap-2">
          <IconReply size={15} className="mt-2 text-ink-muted" />
          <div className="min-w-0 flex-1">
            <QuoteBlock q={replyTo.q} a={{ members: memberMap, meId }} mine={false} />
          </div>
          <button type="button" onClick={onClearReply} className="tap mt-1 grid h-7 w-7 shrink-0 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Cancel the reply" title="Cancel (Esc)">
            <IconX size={14} />
          </button>
        </div>
      )}
      {editing && (
        <p className="mb-1.5 flex items-center gap-2 text-[12.5px] font-medium text-ink-muted">
          <IconEdit size={13} /> Editing your message
          <span className="hidden text-ink-subtle sm:inline">· Esc to cancel</span>
          <button type="button" onClick={cancelEdit} className="ml-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[12px] font-semibold text-ink hover:bg-canvas">
            <IconX size={12} /> Cancel
          </button>
        </p>
      )}
      {voice.state !== "idle" || voiceSending ? (
        <div className="flex items-center gap-2 rounded-[22px] border border-red-200 bg-red-50/60 px-1.5 py-1 dark:border-red-900/60 dark:bg-red-950/30" role="status" aria-live="polite">
          <button type="button" onClick={voice.cancel} disabled={voiceSending} className="tap grid h-9 w-9 shrink-0 place-items-center rounded-full text-red-600 hover:bg-red-100 disabled:opacity-40 dark:hover:bg-red-900/40" aria-label="Discard the recording" title="Discard">
            <IconTrash size={17} />
          </button>
          <span className="relative flex h-2.5 w-2.5 shrink-0">
            {!voiceSending && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-500 opacity-60" />}
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-red-500" />
          </span>
          <span className="shrink-0 text-[13.5px] font-semibold tabular-nums text-ink">
            {voiceSending ? "Sending…" : voice.state === "starting" ? "Starting…" : `${voiceTime(voice.seconds)} / ${voiceTime(VOICE_MAX_SECONDS)}`}
          </span>
          <span className="flex h-6 min-w-0 flex-1 items-center gap-[3px] overflow-hidden" aria-hidden>
            {Array.from({ length: 28 }, (_, i) => (
              <span key={i} className="w-[3px] shrink-0 rounded-full bg-red-400/80 transition-[height] duration-100" style={{ height: `${Math.max(3, Math.round(voice.level * 22 * (0.45 + 0.55 * Math.abs(Math.sin(i * 1.7 + voice.seconds)))))}px` }} />
            ))}
          </span>
          <button type="button" onClick={() => void sendVoice()} disabled={voice.state !== "recording" || voiceSending} className="tap grid h-9 w-9 shrink-0 place-items-center rounded-full bg-ink text-on-ink transition-transform active:scale-95 disabled:opacity-40" aria-label="Send the voice note" title="Send">
            <IconSend size={16} />
          </button>
        </div>
      ) : (
      <div className={cn("flex items-end gap-1 rounded-[22px] border px-1.5 py-1 transition-[border-color,box-shadow,background-color] duration-150 focus-within:bg-surface", editing ? "border-amber-400 bg-surface ring-[3px] ring-amber-400/20" : "border-line bg-canvas focus-within:border-ink/25 focus-within:ring-[3px] focus-within:ring-ink/10")}>
        {/* Wide boxes: attach and quick replies side by side. Narrow ones (quick chat, phones): one "+" with both. */}
        <button type="button" disabled={!!editing} onClick={openFiles} className={cn("tap grid h-9 w-9 shrink-0 place-items-center rounded-full text-ink-muted transition-colors hover:bg-ink/[0.06] hover:text-ink disabled:opacity-30", "hidden @md:grid")} aria-label="Attach files" title="Attach files">
          <IconPaperclip size={18} />
        </button>
        <button
          ref={quickBtn}
          type="button"
          disabled={!!editing}
          onMouseDown={(e) => e.preventDefault()}
          onClick={openQuickFromButton}
          className={cn("tap grid h-9 w-9 shrink-0 place-items-center rounded-full text-ink-muted transition-colors hover:bg-ink/[0.06] hover:text-ink disabled:opacity-30", "hidden @md:grid", quick?.via === "button" && "bg-ink/[0.06] text-ink")}
          aria-label="Quick replies"
          aria-expanded={quick?.via === "button"}
          title="Quick replies (or type / in an empty box)"
        >
          <IconQuickReply size={18} />
        </button>
        <div ref={plusBox} className="relative shrink-0 @md:hidden">
          <button
            type="button"
            disabled={!!editing}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setEmojiOpen(false);
              setQuick(null);
              setPlusOpen((v) => !v);
            }}
            className={cn("tap grid h-9 w-9 shrink-0 place-items-center rounded-full text-ink-muted transition-colors hover:bg-ink/[0.06] hover:text-ink disabled:opacity-30", plusOpen && "bg-ink/[0.06] text-ink")}
            aria-label="Attach or quick reply"
            aria-expanded={plusOpen}
            title="Attach files · Quick replies"
          >
            <IconPlus size={19} className={cn("transition-transform duration-150", plusOpen && "rotate-45")} />
          </button>
          {plusOpen && (
            <div className="absolute bottom-full left-0 z-20 mb-2 w-48 overflow-hidden rounded-xl border border-line bg-surface py-1 shadow-pop">
              <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={openFiles} className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13.5px] text-ink hover:bg-canvas">
                <IconPaperclip size={16} className="text-ink-muted" /> Attach files
              </button>
              <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={openQuickFromButton} className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13.5px] text-ink hover:bg-canvas">
                <IconQuickReply size={16} /> Quick replies
              </button>
            </div>
          )}
        </div>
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
            const value = e.target.value;
            // "/" typed into an empty box opens the quick replies; leaving the "/word" form closes them.
            if (!editing && SLASH.test(value) && (!text || quick?.via === "slash")) setQuick((q) => (q?.via === "slash" ? { ...q, index: 0 } : { via: "slash", index: 0 }));
            else if (quick) setQuick(null);
            setText(value);
            syncPicker(value, e.target.selectionStart);
            if (!editing && e.target.value.trim()) sendTyping(chatId, parentId);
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
          placeholder={editing ? "Edit your message" : parentId ? "Reply in thread" : `Message ${chatName}`}
          aria-label={editing ? "Edit your message" : parentId ? "Reply in thread" : `Message ${chatName}`}
          className="max-h-[200px] min-h-9 min-w-0 flex-1 resize-none bg-transparent px-1 py-2 text-[14.5px] leading-[1.45] text-ink outline-none placeholder:overflow-hidden placeholder:text-ellipsis placeholder:whitespace-nowrap placeholder:text-ink-subtle"
        />
        <button
          ref={emojiBtn}
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            setQuick(null);
            setPlusOpen(false);
            setEmojiOpen((v) => !v);
          }}
          className={cn("tap grid h-9 w-9 shrink-0 place-items-center rounded-full text-ink-muted transition-colors hover:bg-ink/[0.06] hover:text-ink disabled:opacity-30", emojiOpen && "bg-ink/[0.06] text-ink")}
          aria-label="Emoji"
          aria-expanded={emojiOpen}
          title="Emoji"
        >
          <IconSmile size={18} />
        </button>
        {showMic ? (
          <button type="button" onClick={() => void startVoice()} className="tap grid h-9 w-9 shrink-0 place-items-center rounded-full text-ink-muted transition-colors hover:bg-ink/[0.06] hover:text-ink" aria-label="Record a voice note" title="Record a voice note (up to 2 minutes)">
            <IconMic size={18} />
          </button>
        ) : (
        <button
          type="button"
          onClick={() => void send()}
          disabled={!canSend}
          className="tap grid h-9 w-9 shrink-0 place-items-center rounded-full bg-ink text-on-ink transition-[opacity,transform] hover:bg-ink-hover active:scale-95 disabled:opacity-30 disabled:active:scale-100"
          aria-label={editing ? "Save the edit" : uploading ? "Waiting for files to finish uploading" : "Send"}
          title={editing ? "Save (Enter)" : uploading ? "Files still uploading" : "Send (Enter)"}
        >
          <IconSend size={16} />
        </button>
        )}
      </div>
      )}
      {allowAlso && !editing && (
        <label className="mt-1.5 inline-flex max-w-full cursor-pointer items-center gap-2 text-[12.5px] text-ink-muted">
          <input type="checkbox" checked={also} onChange={(e) => setAlso(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--color-ink)]" />
          <span className="min-w-0 truncate">Also send to {chatName}</span>
        </label>
      )}
      {body.length > CHAT_LIMITS.body - 200 && (
        <p className={cn("mt-1 text-right text-[11px] tabular-nums", body.length > CHAT_LIMITS.body ? "text-red-600" : "text-ink-subtle")}>
          {body.length} / {CHAT_LIMITS.body}
        </p>
      )}
    </div>
  );
}
