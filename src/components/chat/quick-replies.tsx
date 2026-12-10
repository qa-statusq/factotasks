"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { IconChevronDown, IconChevronUp, IconEdit, IconPlus, IconTrash } from "@/components/ui/icons";
import { useToast } from "@/components/ui/toast";
import { saveQuickReplies, useQuickReplies } from "@/lib/chat/client";
import { DEFAULT_QUICK_REPLIES, QUICK_REPLY_LIMITS } from "@/lib/chat/quick-replies";

/**
 * The quick replies list above the composer (the button, or "/" in an empty box): pick one to put it in
 * the box. Arrows + Enter come from the box itself (the composer passes `index`); "Edit" turns the list
 * into my own editor — add, change, delete, reorder — saved for me on every device.
 */
export function QuickReplyMenu({
  items,
  index,
  query,
  onPick,
  onHover,
  onClose,
  ignore,
}: {
  /** The replies shown (already filtered by what follows "/"). */
  items: string[];
  index: number;
  query: string;
  onPick: (text: string) => void;
  onHover: (i: number) => void;
  onClose: () => void;
  /** Clicks here don't close it (the button that opened it). */
  ignore?: React.RefObject<HTMLElement | null>;
}) {
  const [managing, setManaging] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  const list = useRef<HTMLUListElement | null>(null);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (box.current?.contains(t) || ignore?.current?.contains(t)) return;
      onClose();
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [onClose, ignore]);

  // Keep the highlighted reply in view while the arrows move it.
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-i="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index]);

  return (
    <div ref={box} className="absolute bottom-full left-2 right-2 z-20 mb-1 max-w-[22rem] overflow-hidden rounded-xl border border-line bg-surface shadow-pop sm:left-5">
      {managing ? (
        <Manager onDone={() => setManaging(false)} onClose={onClose} />
      ) : (
        <>
          <div className="flex items-center gap-2 border-b border-line px-3 py-1.5">
            <span className="min-w-0 flex-1 truncate text-[11px] font-semibold uppercase tracking-wide text-ink-subtle">{query ? `Quick replies · “${query}”` : "Quick replies"}</span>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setManaging(true)}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] font-semibold text-ink-muted hover:bg-canvas hover:text-ink"
            >
              <IconEdit size={12} /> Edit
            </button>
          </div>
          {items.length ? (
            <ul ref={list} role="listbox" aria-label="Quick replies" className="max-h-64 overflow-y-auto py-1">
              {items.map((r, i) => (
                <li key={r} role="option" aria-selected={i === index} data-i={i}>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => onHover(i)}
                    onClick={() => onPick(r)}
                    className={cn("block w-full truncate px-3 py-1.5 text-left text-[13.5px] text-ink", i === index ? "bg-canvas" : "hover:bg-canvas")}
                    title={r}
                  >
                    {r}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-3 py-3 text-[13px] text-ink-muted">No quick replies yet — tap Edit to add one.</p>
          )}
          <p className="hidden border-t border-line px-3 py-1 text-[11px] text-ink-subtle [@media(pointer:fine)]:block">↑↓ to choose · Enter to use · Esc to close · type / in an empty box</p>
        </>
      )}
    </div>
  );
}

/** My own list: change a reply in place, move it up or down, delete it, add a new one, or go back to the defaults. */
function Manager({ onDone, onClose }: { onDone: () => void; onClose: () => void }) {
  const { list } = useQuickReplies();
  const { toast } = useToast();
  const [adding, setAdding] = useState("");
  const save = async (next: string[]) => {
    const done = await saveQuickReplies(next);
    if (!done.ok) toast(done.error, "error");
  };
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= list.length) return;
    const next = [...list];
    [next[i], next[j]] = [next[j], next[i]];
    void save(next);
  };
  const add = () => {
    const s = adding.trim();
    if (!s) return;
    if (list.includes(s)) return toast("That reply is already in your list", "error");
    setAdding("");
    void save([...list, s]);
  };
  const full = list.length >= QUICK_REPLY_LIMITS.count;
  const isDefault = list.length === DEFAULT_QUICK_REPLIES.length && list.every((r, i) => r === DEFAULT_QUICK_REPLIES[i]);
  return (
    <div
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <div className="flex items-center gap-2 border-b border-line px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate text-[11px] font-semibold uppercase tracking-wide text-ink-subtle">
          My quick replies · {list.length}/{QUICK_REPLY_LIMITS.count}
        </span>
        <button type="button" onClick={onDone} className="rounded-md bg-ink px-2 py-0.5 text-[12px] font-semibold text-on-ink hover:bg-ink-hover">
          Done
        </button>
      </div>
      <ul className="max-h-64 overflow-y-auto py-1">
        {list.map((r, i) => (
          <ReplyRow key={`${i}:${r}`} text={r} first={i === 0} last={i === list.length - 1} onSave={(v) => void save(list.map((x, k) => (k === i ? v : x)))} onDelete={() => void save(list.filter((_, k) => k !== i))} onMove={(d) => move(i, d)} />
        ))}
        {!list.length && <li className="px-3 py-2 text-[13px] text-ink-muted">Your list is empty.</li>}
      </ul>
      <div className="flex items-center gap-1.5 border-t border-line px-2 py-2">
        <input
          value={adding}
          onChange={(e) => setAdding(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            add();
          }}
          maxLength={QUICK_REPLY_LIMITS.chars}
          disabled={full}
          placeholder={full ? `Up to ${QUICK_REPLY_LIMITS.count} replies` : "Add a reply"}
          aria-label="New quick reply"
          className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-canvas px-2 text-[13px] text-ink outline-none placeholder:text-ink-subtle focus:border-ink/25 disabled:opacity-60"
        />
        <button type="button" onClick={add} disabled={full || !adding.trim()} className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-ink text-on-ink hover:bg-ink-hover disabled:opacity-30" aria-label="Add the reply" title="Add">
          <IconPlus size={15} />
        </button>
      </div>
      {!isDefault && (
        <button type="button" onClick={() => void save([...DEFAULT_QUICK_REPLIES])} className="block w-full border-t border-line px-3 py-1.5 text-left text-[12px] font-medium text-ink-muted hover:bg-canvas hover:text-ink">
          Reset to the default replies
        </button>
      )}
    </div>
  );
}

function ReplyRow({ text, first, last, onSave, onDelete, onMove }: { text: string; first: boolean; last: boolean; onSave: (v: string) => void; onDelete: () => void; onMove: (d: -1 | 1) => void }) {
  const [value, setValue] = useState(text);
  const commit = () => {
    const v = value.trim();
    if (!v) return setValue(text);
    if (v !== text) onSave(v);
  };
  const icon = "grid h-7 w-6 shrink-0 place-items-center rounded-md text-ink-subtle hover:bg-canvas hover:text-ink disabled:opacity-25 disabled:hover:bg-transparent";
  return (
    <li className="flex items-center gap-0.5 px-2 py-0.5">
      <input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
        maxLength={QUICK_REPLY_LIMITS.chars}
        aria-label="Quick reply"
        className="h-8 min-w-0 flex-1 rounded-lg border border-transparent bg-transparent px-1.5 text-[13px] text-ink outline-none hover:border-line focus:border-ink/25 focus:bg-canvas"
      />
      <button type="button" onClick={() => onMove(-1)} disabled={first} className={icon} aria-label={`Move “${text}” up`} title="Move up">
        <IconChevronUp size={14} />
      </button>
      <button type="button" onClick={() => onMove(1)} disabled={last} className={icon} aria-label={`Move “${text}” down`} title="Move down">
        <IconChevronDown size={14} />
      </button>
      <button type="button" onClick={onDelete} className={cn(icon, "hover:text-red-600")} aria-label={`Delete “${text}”`} title="Delete">
        <IconTrash size={13} />
      </button>
    </li>
  );
}

/** The composer's quick-replies button: a speech bubble with a spark. */
export function IconQuickReply({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21 14.5a2 2 0 0 1-2 2H8l-4 4V5.5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z" />
      <path d="M13 6.5l-3 4.5h4l-3 4" />
    </svg>
  );
}
