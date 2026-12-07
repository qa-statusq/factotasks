"use client";

import { useParams, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { cn } from "@/lib/cn";
import { useSession } from "@/components/providers/session-provider";
import { isUuid } from "@/lib/validate";
import { ChatList } from "@/components/chat/chat-list";
import { Conversation } from "@/components/chat/conversation";
import { NewChat } from "@/components/chat/new-chat";
import { ChatDetails } from "@/components/chat/chat-details";
import { ThreadPanel } from "@/components/chat/thread-panel";
import { QuickSwitcher } from "@/components/chat/quick-switcher";
import { chatIsMuted, chatState, jumpTo } from "@/lib/chat/client";
import { IconChat } from "@/components/ui/icons";

/**
 * /chat (the list) and /chat/<id> (a conversation); ?thread=<message id> opens a thread beside it,
 * ?m=<seq> opens the chat at a message. Desktop: list, chat and thread side by side; phone: one at a time.
 */
export default function ChatPage() {
  const { me } = useSession();
  if (me?.chat === false) return <ChatOff />;
  return (
    <Suspense fallback={null}>
      <ChatScreen />
    </Suspense>
  );
}

/** Settings → Chat has it switched off for this person. */
function ChatOff() {
  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-3 px-6 py-24 text-center">
      <span className="grid h-12 w-12 place-items-center rounded-2xl bg-canvas text-ink-muted ring-1 ring-line">
        <IconChat size={22} />
      </span>
      <p className="text-[16px] font-semibold text-ink">Chat isn&apos;t switched on for you yet</p>
      <p className="text-[13.5px] text-ink-muted">An admin turns it on in Settings → Chat.</p>
      <Link href="/" className="text-[13.5px] font-semibold text-ink underline underline-offset-2">
        Back to the dashboard
      </Link>
    </div>
  );
}

function ChatScreen() {
  const params = useParams<{ id?: string[] }>();
  const search = useSearchParams();
  const router = useRouter();
  const raw = params.id?.[0] ?? null;
  const chatId = raw && isUuid(raw) ? raw : null;
  const threadParam = search.get("thread");
  const threadId = chatId && threadParam && isUuid(threadParam) ? threadParam : null;
  const m = Number(search.get("m"));
  const jumpSeq = chatId && Number.isInteger(m) && m > 0 ? m : null;
  const [newOpen, setNewOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [switcher, setSwitcher] = useState(false);

  const openThread = useCallback((rootId: string) => chatId && router.replace(`/chat/${chatId}?thread=${rootId}`, { scroll: false }), [chatId, router]);
  const closeThread = useCallback(() => chatId && router.replace(`/chat/${chatId}`, { scroll: false }), [chatId, router]);

  // iOS: with the keyboard up, Safari slides the page up (hiding the chat's header) — keep it pinned; the
  // chat is already shortened by the keyboard's height (--kb-h), so nothing is hidden.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const pin = () => {
      if (document.documentElement.classList.contains("kb-open") && (window.scrollY > 0 || vv.offsetTop > 0)) window.scrollTo(0, 0);
    };
    vv.addEventListener("resize", pin);
    vv.addEventListener("scroll", pin);
    return () => {
      vv.removeEventListener("resize", pin);
      vv.removeEventListener("scroll", pin);
    };
  }, []);

  // Ctrl/⌘+K: jump to any chat or person. Alt+↑/↓: the previous / next chat with unread messages.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSwitcher(true);
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        const list = chatState().list ?? [];
        const unread = list.filter((c) => c.unread > 0 && (!chatIsMuted(c) || c.mentioned));
        if (!unread.length) return;
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        const order = list.filter((c) => unread.includes(c) || c.id === chatId);
        let at = order.findIndex((c) => c.id === chatId);
        if (at < 0) at = step > 0 ? -1 : order.length;
        const next = order[(at + step + order.length) % order.length];
        if (next && next.id !== chatId) router.push(`/chat/${next.id}`);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [chatId, router]);

  return (
    <div className="flex h-[calc(100dvh-var(--header-h,0px)-var(--offline-h,0px)-var(--bottom-bar-h,0px)-var(--kb-h,0px))] min-h-0 overflow-hidden">
      <aside className={cn("min-h-0 w-full shrink-0 border-r border-line bg-canvas lg:flex lg:w-[320px] lg:flex-col xl:w-[340px]", chatId ? "hidden" : "flex flex-col")}>
        <ChatList selectedId={chatId} onNew={() => setNewOpen(true)} />
      </aside>
      <section className={cn("min-h-0 min-w-0 flex-1", chatId ? "flex flex-col" : "hidden lg:flex lg:flex-col")}>
        {chatId ? (
          <Conversation key={chatId} chatId={chatId} jumpSeq={jumpSeq} onJumped={() => router.replace(`/chat/${chatId}${threadId ? `?thread=${threadId}` : ""}`, { scroll: false })} onBack={() => router.push("/chat")} onDetails={() => setDetailsOpen(true)} onOpenThread={openThread} />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-3 bg-surface px-6 text-center">
            <span className="grid h-14 w-14 place-items-center rounded-2xl bg-canvas text-ink-muted ring-1 ring-line">
              <IconChat size={26} />
            </span>
            <p className="text-[15px] font-semibold text-ink">Pick a chat, or start a new one</p>
            <p className="max-w-sm text-[13px] text-ink-muted">Message anyone on the team, make a group, or talk in your apps&apos; groups. Only the people in a chat can read it.</p>
            <button type="button" onClick={() => setNewOpen(true)} className="mt-1 h-9 rounded-lg bg-ink px-4 text-[13px] font-semibold text-on-ink hover:bg-ink-hover">
              New chat
            </button>
            <p className="hidden text-[12px] text-ink-subtle lg:block">
              Tip: <kbd className="rounded border border-line bg-canvas px-1">Ctrl</kbd> + <kbd className="rounded border border-line bg-canvas px-1">K</kbd> jumps to any chat or person.
            </p>
          </div>
        )}
      </section>
      {chatId && threadId && <ThreadPanel key={threadId} chatId={chatId} rootId={threadId} onClose={closeThread} />}
      {newOpen && <NewChat onClose={() => setNewOpen(false)} />}
      {detailsOpen && chatId && <ChatDetails chatId={chatId} onClose={() => setDetailsOpen(false)} onJump={(seq) => void jumpTo(chatId, seq)} />}
      {switcher && <QuickSwitcher onClose={() => setSwitcher(false)} />}
    </div>
  );
}
