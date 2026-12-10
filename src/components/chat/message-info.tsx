"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";
import { useModalChrome } from "@/components/ui/use-modal-chrome";
import { Spinner } from "@/components/ui/misc";
import { IconX } from "@/components/ui/icons";
import { RichText } from "@/components/ui/rich-text";
import { useChatStore } from "@/lib/chat/client";
import type { ChatMember, ChatMessage, ChatReceipt } from "@/lib/chat/types";
import { personName, whenText } from "@/components/chat/chat-ui";
import { Ticks, quoteText } from "@/components/chat/message";

type Info = { sent_at: string; receipts: ChatReceipt[] };

/**
 * "Message info" for my message, like WhatsApp: when it was sent, and when it was delivered and read —
 * for the other person in a one-to-one chat, for each member in a group ("Read by", "Delivered to",
 * "Not delivered yet"). Refreshes by itself when someone's ticks move while it is open.
 */
export function MessageInfo({ chatId, m, members, kind, onClose }: { chatId: string; m: ChatMessage; members: Map<string, ChatMember>; kind: "dm" | "group" | "app"; onClose: () => void }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState(false);
  const panel = useRef<HTMLDivElement | null>(null);
  useModalChrome(onClose, panel);
  // Any member's read / delivered mark moving past this message: ask again.
  const marks = useChatStore((s) =>
    (s.details[chatId]?.members ?? [])
      .map((x) => `${x.last_read_seq >= m.seq ? 1 : 0}${(x.last_delivered_seq ?? 0) >= m.seq ? 1 : 0}`)
      .join(""),
  );
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const r = await fetch(`/api/chats/${chatId}/messages/${m.id}/info`, { cache: "no-store" });
        if (!r.ok) throw new Error(String(r.status));
        const data = (await r.json()) as Info;
        if (live) {
          setInfo(data);
          setError(false);
        }
      } catch {
        if (live) setError(true);
      }
    })();
    return () => {
      live = false;
    };
  }, [chatId, m.id, marks]);

  const people = (info?.receipts ?? []).filter((r) => members.get(r.user_id)?.is_active !== false);
  const read = people.filter((r) => r.read).sort((a, b) => (b.read_at ?? "").localeCompare(a.read_at ?? ""));
  const delivered = people.filter((r) => r.delivered && !r.read).sort((a, b) => (b.delivered_at ?? "").localeCompare(a.delivered_at ?? ""));
  const waiting = people.filter((r) => !r.delivered);
  const one = kind === "dm" ? people[0] : undefined;

  const row = (r: ChatReceipt, at: string | null, sub?: string) => {
    const p = members.get(r.user_id);
    return (
      <li key={r.user_id} className="flex items-center gap-3 px-4 py-2">
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[11px] font-semibold uppercase text-white" style={{ backgroundColor: p?.color || "#64748b" }} aria-hidden>
          {(p?.first_name?.[0] ?? "?") + (p?.last_name?.[0] ?? "")}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[14px] font-medium text-ink">{p ? personName(p) : "Former member"}</span>
          {sub && <span className="block truncate text-[12px] text-ink-muted">{sub}</span>}
        </span>
        <span className="shrink-0 text-[12.5px] text-ink-muted">{at ? whenText(at) : "—"}</span>
      </li>
    );
  };
  const section = (title: string, state: "read" | "delivered" | "sent", list: ChatReceipt[], at: (r: ChatReceipt) => string | null, sub?: (r: ChatReceipt) => string | undefined) =>
    list.length > 0 && (
      <section className="border-t border-line py-1.5">
        <h3 className="flex items-center gap-2 px-4 pb-1 pt-1.5 text-[12px] font-semibold uppercase tracking-wide text-ink-subtle">
          <Ticks state={state} /> {title} · {list.length}
        </h3>
        <ul>{list.map((r) => row(r, at(r), sub?.(r)))}</ul>
      </section>
    );

  return createPortal(
    <div className="fixed inset-0 z-[115] flex items-end justify-center bg-black/40 sm:items-center sm:px-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panel} role="dialog" aria-modal="true" aria-label="Message info" className="flex max-h-[85dvh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl border border-line bg-surface shadow-pop sm:rounded-2xl">
        <div className="flex items-center gap-3 border-b border-line px-4 py-3">
          <p className="min-w-0 flex-1 text-[15px] font-semibold text-ink">Message info</p>
          <button type="button" onClick={onClose} className="tap grid h-8 w-8 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Close">
            <IconX size={16} />
          </button>
        </div>
        <div className="overflow-y-auto pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          <div className="bg-chat-bg px-4 py-4">
            <div className="ml-auto w-fit max-w-[90%] rounded-[18px_18px_6px_18px] bg-chat-mine px-3.5 py-2 text-ink ring-1 ring-chat-mine-line">
              {m.body ? <RichText text={m.body} className="line-clamp-6 text-[14px] leading-[1.5]" /> : <p className="text-[13.5px] text-ink-muted">{quoteText({ body: "", deleted: false, files: m.attachments.length, mime: m.attachments[0]?.mime ?? null })}</p>}
            </div>
          </div>
          {error && !info ? (
            <p className="px-4 py-6 text-center text-[13px] text-ink-muted">Couldn&apos;t load the details — close and try again.</p>
          ) : !info ? (
            <div className="flex justify-center py-8 text-ink-subtle">
              <Spinner />
            </div>
          ) : kind === "dm" ? (
            <dl className="divide-y divide-line border-t border-line">
              {[
                { label: "Read", state: "read" as const, at: one?.read ? one.read_at : null, done: !!one?.read },
                { label: "Delivered", state: "delivered" as const, at: one?.delivered ? one.delivered_at : null, done: !!one?.delivered },
                { label: "Sent", state: "sent" as const, at: info.sent_at, done: true },
              ].map((x) => (
                <div key={x.label} className="flex items-center gap-3 px-4 py-3">
                  <Ticks state={x.state} />
                  <dt className="flex-1 text-[14px] font-medium text-ink">{x.label}</dt>
                  <dd className={cn("text-[13px]", x.done ? "text-ink" : "text-ink-subtle")}>{x.done ? (x.at ? whenText(x.at) : "Yes") : "Not yet"}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <>
              {section("Read by", "read", read, (r) => r.read_at, (r) => (r.delivered_at ? `Delivered ${whenText(r.delivered_at)}` : undefined))}
              {section("Delivered to", "delivered", delivered, (r) => r.delivered_at)}
              {section("Not delivered yet", "sent", waiting, () => null)}
              <p className="border-t border-line px-4 py-3 text-[12.5px] text-ink-muted">Sent {whenText(info.sent_at)}</p>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
