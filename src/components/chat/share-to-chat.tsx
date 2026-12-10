"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/cn";
import { useCachedFetch } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { useSession } from "@/components/providers/session-provider";
import { closeForNavigation, useModalChrome } from "@/components/ui/use-modal-chrome";
import { useToast } from "@/components/ui/toast";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/misc";
import { IconChat, IconCheck, IconSearch, IconX } from "@/components/ui/icons";
import { refreshList, useChatStore } from "@/lib/chat/client";
import { chatTitle, CHAT_LIMITS } from "@/lib/chat/types";
import type { UserBrief } from "@/lib/types";
import { ChatAvatar } from "@/components/chat/chat-ui";

type Target = { key: string; label: string; hint: string; avatar: React.ReactNode; chatId?: string; userId?: string };

/** "Share in chat" on a task: pick a chat (or a person), add a note, send — the message shows the task's live card. */
export function ShareTaskButton({ taskId, number, title }: { taskId: string; number: number; title: string }) {
  const [open, setOpen] = useState(false);
  const { me } = useSession();
  if (me?.chat === false) return null;
  return (
    <>
      <Button variant="secondary" size="sm" onClick={() => setOpen(true)} title="Send this task to a chat">
        <IconChat size={14} /> <span className="hidden sm:inline">Share in chat</span>
      </Button>
      {open && <ShareDialog taskId={taskId} number={number} title={title} onClose={() => setOpen(false)} />}
    </>
  );
}

function ShareDialog({ taskId, number, title, onClose }: { taskId: string; number: number; title: string; onClose: () => void }) {
  const router = useRouter();
  const { me } = useSession();
  const { toast } = useToast();
  const list = useChatStore((s) => s.list);
  const { data } = useCachedFetch<{ users: UserBrief[] }>("/api/users");
  // Only people who can open this task are offered (anyone else would just see "T-n" with no card).
  const { data: access, error: accessError } = useCachedFetch<{ user_ids: string[]; app_ids: string[] }>(`/api/tasks/${taskId}/viewers`);
  const [q, setQ] = useState("");
  const [pick, setPick] = useState<Target | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const panel = useRef<HTMLDivElement | null>(null);
  useModalChrome(onClose, panel);
  useEffect(() => {
    if (!list) void refreshList();
  }, [list]);

  const targets = useMemo<Target[]>(() => {
    if (!access) return [];
    const needle = q.trim().toLowerCase();
    const viewers = new Set(access.user_ids);
    const taskApps = new Set(access.app_ids);
    const chats = (list ?? [])
      .filter((c) => !c.archived_at)
      .filter((c) => (c.kind === "dm" ? !!c.other && c.other.id !== me?.id && viewers.has(c.other.id) : c.kind === "app" ? !!c.app_id && taskApps.has(c.app_id) : true))
      .map((c) => ({ c, label: chatTitle(c, me?.id) }))
      // The task's own app group first (everyone there can open it), then the most recent chats.
      .sort((a, b) => Number(b.c.kind === "app") - Number(a.c.kind === "app") || (b.c.last_message_at ?? "").localeCompare(a.c.last_message_at ?? ""));
    const dmWith = new Set(chats.filter((x) => x.c.kind === "dm" && x.c.other).map((x) => x.c.other!.id));
    const out: Target[] = chats
      .filter((x) => !needle || x.label.toLowerCase().includes(needle))
      .slice(0, needle ? 30 : 12)
      .map(({ c, label }) => ({ key: c.id, chatId: c.id, label, hint: c.kind === "dm" ? "Person" : c.kind === "app" ? "App group" : "Group", avatar: <ChatAvatar chat={c} size={32} /> }));
    // People who can open it but have no chat with me yet: all of them when searching, a few otherwise.
    let extra = 0;
    for (const u of data?.users ?? []) {
      if (!u.is_active || u.id === me?.id || dmWith.has(u.id) || !viewers.has(u.id)) continue;
      if (needle ? !u.name.toLowerCase().includes(needle) : extra >= 6) continue;
      extra++;
      {
        out.push({
          key: `u-${u.id}`,
          userId: u.id,
          label: u.name,
          hint: "New chat",
          avatar: (
            <span className="grid h-8 w-8 place-items-center rounded-full text-[11px] font-semibold uppercase text-white" style={{ backgroundColor: u.color }}>
              {(u.first_name?.[0] ?? u.name[0]) + (u.last_name?.[0] ?? "")}
            </span>
          ),
        });
        if (out.length >= 40) break;
      }
    }
    return out;
  }, [q, list, data, me?.id, access]);

  const send = async () => {
    if (!pick || busy) return;
    setBusy(true);
    let chatId = pick.chatId;
    if (!chatId && pick.userId) {
      const r = await postJson<{ id?: string; error?: string }>("/api/chats", { kind: "dm", user_id: pick.userId });
      chatId = r.data?.id;
      if (!r.ok || !chatId) {
        setBusy(false);
        return toast(r.data?.error || "Couldn't open the chat", "error");
      }
    }
    const body = `${note.trim() ? `${note.trim()}\n` : ""}T-${number}`.slice(0, CHAT_LIMITS.body);
    const r = await postJson<{ error?: string }>(`/api/chats/${chatId}/messages`, { body, client_id: crypto.randomUUID(), files: [], mentions: [] });
    setBusy(false);
    if (!r.ok) return toast(r.data?.error || "Couldn't send — try again", "error");
    void refreshList();
    toast(`Shared in ${pick.label}`, "success");
    onClose();
  };

  return createPortal(
    <div className="fixed inset-0 z-[110] flex items-end justify-center bg-black/40 sm:items-start sm:px-4 sm:pt-[10vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panel} role="dialog" aria-modal="true" aria-label={`Share T-${number} in a chat`} className="flex max-h-[85dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl border border-line bg-surface shadow-pop sm:rounded-2xl">
        <div className="flex items-start gap-3 border-b border-line px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="text-[15px] font-semibold text-ink">Share in chat</p>
            <p className="truncate text-[12.5px] text-ink-muted">
              T-{number} · {title}
            </p>
          </div>
          <button type="button" onClick={onClose} className="tap grid h-8 w-8 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Close">
            <IconX size={16} />
          </button>
        </div>
        <label className="mx-4 mt-3 flex h-10 items-center gap-2 rounded-lg border border-line px-3 text-ink-subtle transition-[border-color,box-shadow] duration-150 focus-within:border-ink/25 focus-within:ring-[3px] focus-within:ring-ink/10">
          <IconSearch size={15} />
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search chats or people…" aria-label="Search chats or people" className="min-w-0 flex-1 bg-transparent text-[14px] text-ink outline-none placeholder:text-ink-subtle" />
        </label>
        <ul className="mt-2 min-h-[120px] flex-1 overflow-y-auto px-2 pb-2" role="listbox" aria-label="Chats">
          {accessError ? (
            <li className="py-8 text-center text-[13px] text-ink-muted">Couldn&apos;t check who can see this task — close and try again.</li>
          ) : !list || !access ? (
            <li className="flex justify-center py-8 text-ink-subtle">
              <Spinner />
            </li>
          ) : !targets.length ? (
            <li className="py-8 text-center text-[13px] text-ink-muted">{q.trim() ? "No one who can see this task matches." : "No chats with people who can see this task yet — search for a person."}</li>
          ) : (
            targets.map((t) => (
              <li key={t.key} role="option" aria-selected={pick?.key === t.key}>
                <button type="button" onClick={() => setPick(t)} className={cn("flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left transition-colors", pick?.key === t.key ? "bg-chat-mine" : "hover:bg-canvas")}>
                  {t.avatar}
                  <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-ink">{t.label}</span>
                  <span className="shrink-0 text-[12px] text-ink-subtle">{t.hint}</span>
                  {pick?.key === t.key && <IconCheck size={16} className="shrink-0 text-ink" />}
                </button>
              </li>
            ))
          )}
        </ul>
        <p className="px-4 pb-2 text-[11.5px] text-ink-subtle">Only people who can open T-{number} are listed.</p>
        <div className="flex flex-col gap-2 border-t border-line px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={1000} placeholder="Add a note (optional)" aria-label="Add a note" className="w-full resize-none rounded-lg border border-line bg-canvas px-3 py-2 text-[14px] text-ink outline-none transition-[border-color,box-shadow] placeholder:text-ink-subtle focus:border-ink/25 focus:bg-surface focus:ring-[3px] focus:ring-ink/10" />
          <div className="flex items-center justify-end gap-2">
            {pick?.chatId && (
              <button
                type="button"
                className="mr-auto text-[12.5px] font-semibold text-ink-muted underline underline-offset-2 hover:text-ink"
                onClick={() => {
                  closeForNavigation();
                  onClose();
                  router.push(`/chat/${pick.chatId}`);
                }}
              >
                Open the chat
              </button>
            )}
            <Button variant="secondary" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button size="sm" onClick={() => void send()} disabled={!pick || busy}>
              {busy ? <Spinner className="h-3.5 w-3.5" /> : null} Send
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
