"use client";

import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { cn } from "@/lib/cn";
import { isUuid } from "@/lib/validate";
import { ChatList } from "@/components/chat/chat-list";
import { Conversation } from "@/components/chat/conversation";
import { NewChat } from "@/components/chat/new-chat";
import { ChatDetails } from "@/components/chat/chat-details";
import { IconChat } from "@/components/ui/icons";

/** /chat (the list) and /chat/<id> (a conversation). Desktop: both side by side; phone: one at a time. */
export default function ChatPage() {
  const params = useParams<{ id?: string[] }>();
  const router = useRouter();
  const raw = params.id?.[0] ?? null;
  const chatId = raw && isUuid(raw) ? raw : null;
  const [newOpen, setNewOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);

  return (
    <div className="flex h-[calc(100dvh-var(--header-h,0px)-var(--offline-h,0px)-var(--bottom-bar-h,0px))] min-h-0 overflow-hidden">
      <aside className={cn("min-h-0 w-full shrink-0 border-r border-line bg-canvas lg:flex lg:w-[340px] lg:flex-col", chatId ? "hidden" : "flex flex-col")}>
        <ChatList selectedId={chatId} onNew={() => setNewOpen(true)} />
      </aside>
      <section className={cn("min-h-0 min-w-0 flex-1", chatId ? "flex flex-col" : "hidden lg:flex lg:flex-col")}>
        {chatId ? (
          <Conversation key={chatId} chatId={chatId} onBack={() => router.push("/chat")} onDetails={() => setDetailsOpen(true)} />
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
          </div>
        )}
      </section>
      {newOpen && <NewChat onClose={() => setNewOpen(false)} />}
      {detailsOpen && chatId && <ChatDetails chatId={chatId} onClose={() => setDetailsOpen(false)} />}
    </div>
  );
}
