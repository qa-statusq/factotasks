"use client";

import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/cn";
import { useCachedFetch } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { useSession } from "@/components/providers/session-provider";
import { closeForNavigation, useModalChrome } from "@/components/ui/use-modal-chrome";
import { useToast } from "@/components/ui/toast";
import { IconSearch } from "@/components/ui/icons";
import { refreshList, useChatStore } from "@/lib/chat/client";
import { chatTitle } from "@/lib/chat/types";
import type { UserBrief } from "@/lib/types";
import { ChatAvatar } from "@/components/chat/chat-ui";

type Item = { key: string; label: string; hint: string; go: () => void | Promise<void>; avatar: React.ReactNode };

/** Ctrl/⌘+K: type a few letters of a chat or a person, Enter opens it. */
export function QuickSwitcher({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const { me } = useSession();
  const { toast } = useToast();
  const list = useChatStore((s) => s.list);
  const { data } = useCachedFetch<{ users: (UserBrief & { title?: string | null })[] }>("/api/users");
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const panel = useRef<HTMLDivElement | null>(null);
  useModalChrome(onClose, panel);

  const items = useMemo<Item[]>(() => {
    const needle = q.trim().toLowerCase();
    const chats = (list ?? []).map((c) => ({ c, title: chatTitle(c, me?.id) }));
    const dmWith = new Set(chats.filter((x) => x.c.kind === "dm" && x.c.other).map((x) => x.c.other!.id));
    const out: Item[] = chats
      .filter((x) => !needle || x.title.toLowerCase().includes(needle))
      .slice(0, needle ? 12 : 8)
      .map(({ c, title }) => ({
        key: c.id,
        label: title,
        hint: c.kind === "dm" ? "Person" : c.kind === "app" ? "App group" : "Group",
        avatar: <ChatAvatar chat={c} size={28} />,
        go: () => router.push(`/chat/${c.id}`),
      }));
    if (needle) {
      for (const u of data?.users ?? []) {
        if (!u.is_active || u.id === me?.id || dmWith.has(u.id) || !u.name.toLowerCase().includes(needle)) continue;
        out.push({
          key: `u-${u.id}`,
          label: u.name,
          hint: "Start a chat",
          avatar: (
            <span className="grid h-7 w-7 place-items-center rounded-full text-[10px] font-semibold uppercase text-white" style={{ backgroundColor: u.color }}>
              {(u.first_name?.[0] ?? u.name[0]) + (u.last_name?.[0] ?? "")}
            </span>
          ),
          go: async () => {
            const r = await postJson<{ id?: string; error?: string }>("/api/chats", { kind: "dm", user_id: u.id });
            if (!r.ok || !r.data?.id) return toast(r.data?.error || "Couldn't open the chat", "error");
            await refreshList();
            router.push(`/chat/${r.data.id}`);
          },
        });
        if (out.length >= 16) break;
      }
    }
    return out;
  }, [q, list, data, me?.id, router, toast]);

  const pick = async (i: number) => {
    const it = items[i];
    if (!it) return;
    closeForNavigation(); // the dialog's closing must not cancel the navigation
    onClose();
    await it.go();
  };

  return createPortal(
    <div className="fixed inset-0 z-[110] flex items-start justify-center bg-ink/40 px-4 pt-[12vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panel} role="dialog" aria-modal="true" aria-label="Go to a chat" className="w-full max-w-lg overflow-hidden rounded-2xl border border-line bg-surface shadow-pop">
        <label className="flex items-center gap-2.5 border-b border-line px-4 py-3 text-ink-subtle">
          <IconSearch size={17} />
          <input
            autoFocus
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setActive(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const d = e.key === "ArrowDown" ? 1 : -1;
                setActive((a) => (items.length ? (a + d + items.length) % items.length : 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                void pick(active);
              }
            }}
            placeholder="Go to a chat or a person…"
            aria-label="Go to a chat or a person"
            className="min-w-0 flex-1 bg-transparent text-[15px] text-ink outline-none placeholder:text-ink-subtle"
          />
          <kbd className="rounded border border-line bg-canvas px-1.5 text-[11px] text-ink-subtle">Esc</kbd>
        </label>
        <ul role="listbox" className="max-h-[50vh] overflow-y-auto py-1">
          {!items.length ? (
            <li className="px-4 py-6 text-center text-[13px] text-ink-muted">Nothing matches.</li>
          ) : (
            items.map((it, i) => (
              <li key={it.key} role="option" aria-selected={i === active}>
                <button type="button" onMouseEnter={() => setActive(i)} onClick={() => void pick(i)} className={cn("flex w-full items-center gap-3 px-4 py-2 text-left", i === active && "bg-canvas")}>
                  {it.avatar}
                  <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-ink">{it.label}</span>
                  <span className="shrink-0 text-[12px] text-ink-subtle">{it.hint}</span>
                </button>
              </li>
            ))
          )}
        </ul>
      </div>
    </div>,
    document.body,
  );
}
