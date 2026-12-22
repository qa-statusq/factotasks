"use client";

import { LinkedText } from "@/components/ui/rich-text";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";
import { Avatar, AvatarStack } from "@/components/ui/avatar";
import { StatusBadge } from "@/components/ui/task-chips";
import { Button, buttonClass } from "@/components/ui/button";
import { Spinner } from "@/components/ui/misc";
import { When } from "@/components/ui/live-time";
import { useToast } from "@/components/ui/toast";
import { useSession } from "@/components/providers/session-provider";
import { mutate, useCachedFetch } from "@/lib/client-cache";
import { applyTaskCard, refreshTaskViews } from "@/lib/task-actions";
import { closePeek, peekHold, peekLeave, peekStay, peekStore, PEEK_WIDTH, type Peek } from "@/lib/task-peek";
import { postJson } from "@/lib/http";
import { LIMITS, taskRef } from "@/lib/domain";
import { istToday } from "@/lib/ist";
import { fmtYmd } from "@/lib/time";
import type { TaskCard, TaskComment } from "@/lib/types";

/** One per shell: the card for whichever title the mouse rests on. */
export function TaskPeekHost() {
  const peek = useSyncExternalStore(peekStore.subscribe, peekStore.get, peekStore.server);
  const pathname = usePathname();
  useEffect(() => closePeek, [pathname]);
  return peek ? createPortal(<PeekCard key={peek.task.id} peek={peek} />, document.body) : null;
}

const plusDays = (n: number) => new Date(Date.parse(istToday()) + n * 86_400_000).toISOString().slice(0, 10);

function PeekCard({ peek }: { peek: Peek }) {
  const { task, canChange } = peek;
  const url = `/api/tasks/${task.id}/comments`;
  const { data, error } = useCachedFetch<{ comments: TaskComment[] }>(task.comment_count > 0 ? url : null);
  const { toast } = useToast();
  const { isAdmin } = useSession();
  const [mode, setMode] = useState<"comment" | "due" | null>(null);
  const [text, setText] = useState("");
  const [due, setDue] = useState(task.due_date ?? "");
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const draft = mode === "comment" && !!text.trim();
  // The newest comment first; the arrows step to the older ones.
  const all = data?.comments ?? [];
  const [back, setBack] = useState(0);
  const at = Math.max(0, all.length - 1 - back);
  const shown = all[at];

  useEffect(() => {
    peekHold(mode !== null);
  }, [mode]);
  useEffect(() => {
    const inside = (e: Event) => e.target instanceof Node && !!ref.current?.contains(e.target);
    // A half-written comment is never lost to a click elsewhere.
    const away = (e: Event) => {
      if (!inside(e) && !draft) closePeek();
    };
    const onScroll = (e: Event) => {
      if (!inside(e) && mode === null) closePeek();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      closePeek();
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [draft, mode]);

  async function send() {
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    const r = await postJson(url, { body });
    setBusy(false);
    if (!r.ok) return toast(r.data?.error || "Couldn't add the comment", "error");
    toast(`Comment added to ${taskRef(task.number)}`);
    mutate(url);
    applyTaskCard({ ...task, comment_count: task.comment_count + 1 });
    refreshTaskViews();
    closePeek();
  }

  async function saveDue() {
    if (!due || due === task.due_date || busy) return;
    setBusy(true);
    const r = await postJson<{ task?: TaskCard; pending?: boolean; error?: string }>(`/api/tasks/${task.id}`, { due_date: due }, "PATCH");
    setBusy(false);
    if (!r.ok) return toast(r.data?.error || "Couldn't change the due date", "error");
    if (r.data?.pending) toast("Due date sent for approval", "info", "It changes once an admin approves.");
    else toast(`${taskRef(task.number)} is due ${fmtYmd(due)}`);
    if (r.data?.task) applyTaskCard(r.data.task);
    refreshTaskViews();
    closePeek();
  }

  // A member moving a date that is already set asks an admin (the server decides).
  const asks = !isAdmin && !!task.due_date;
  return (
    <div
      ref={ref}
      style={{ left: peek.left, top: peek.top, bottom: peek.bottom, width: PEEK_WIDTH, maxHeight: Math.min(peek.room, 520), transformOrigin: peek.bottom === undefined ? "15% 0" : "15% 100%" }}
      className="peek-in fixed z-[60] flex max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-2xl border border-line bg-surface text-left shadow-pop"
      onPointerEnter={peekStay}
      onPointerLeave={(e) => {
        // Selecting text to copy: the card stays until a click elsewhere.
        const s = window.getSelection();
        if (e.buttons || (s && !s.isCollapsed && ref.current?.contains(s.anchorNode))) return;
        peekLeave();
      }}
    >
      <div className="shrink-0 px-4 pb-3 pt-4">
        <p className="break-words text-[14.5px] font-semibold leading-snug text-ink">{task.title}</p>
        <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[12.5px] text-ink-muted">
          <StatusBadge status={task.status} />
          <span>{taskRef(task.number)}</span>
          <span>{task.due_date ? `Due ${fmtYmd(task.due_date)}` : "No due date"}</span>
          {task.assignees.length > 0 && (
            <span className="ml-auto flex">
              <AvatarStack users={task.assignees} size="xs" />
            </span>
          )}
        </div>
      </div>

      {/* The one place that scrolls: the title above and the buttons below always stay in view. */}
      <div className="scroll-quiet min-h-0 flex-1 overflow-y-auto overscroll-contain border-t border-line/70 px-4 py-3">
        {task.description?.trim() ? <Fold text={task.description.trim()} lines={3} className="text-ink-muted" /> : <p className="text-[13px] text-ink-subtle">No description yet.</p>}
        {task.comment_count > 0 && !error && (
          <div className="mt-3 min-h-[86px] border-t border-line/70 pt-3">
            {shown ? (
              <>
                <div className="mb-1.5 flex min-h-7 items-center gap-2 text-[12.5px]">
                  <Avatar user={shown.author} size="sm" />
                  <span className="min-w-0 flex-1 leading-tight">
                    <span className="block break-words font-semibold text-ink">{shown.author?.name ?? "Someone"}</span>
                    <span className="block text-[12px] text-ink-subtle">
                      <When iso={shown.created_at} />
                    </span>
                  </span>
                  {all.length > 1 && (
                    <span className="ml-auto flex shrink-0 items-center whitespace-nowrap text-[12px] tabular-nums text-ink-muted">
                      <Step title="Older comment" off={at === 0} onClick={() => setBack(all.length - at)}>
                        ‹
                      </Step>
                      {at + 1} of {all.length}
                      <Step title="Newer comment" off={at === all.length - 1} onClick={() => setBack(all.length - 2 - at)}>
                        ›
                      </Step>
                    </span>
                  )}
                </div>
                <Fold key={shown.id} text={shown.body} lines={4} className="text-ink" />
              </>
            ) : (
              <span className="block h-3 w-2/3 animate-pulse rounded bg-ink/[0.06]" />
            )}
          </div>
        )}
        {task.attachment_count > 0 && (
          <Link href={`/tasks/${task.id}`} onClick={closePeek} className="mt-3 block text-[12.5px] font-medium text-ink-muted hover:text-ink hover:underline">
            {task.attachment_count} file{task.attachment_count === 1 ? "" : "s"}
          </Link>
        )}
      </div>

      <div className="shrink-0 border-t border-line/70 px-4 py-3">
      {mode === "comment" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <textarea
            autoFocus
            rows={2}
            maxLength={LIMITS.comment}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
            placeholder="Write a comment"
            className="block w-full resize-none rounded-lg border border-line bg-surface px-3 py-2 text-[13px] text-ink outline-none focus:border-brand-400"
          />
          <Actions busy={busy} label="Send" off={!text.trim()} onCancel={() => setMode(null)} />
        </form>
      )}
      {mode === "due" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void saveDue();
          }}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {[
              ["Tomorrow", plusDays(1)],
              ["In 3 days", plusDays(3)],
              ["In a week", plusDays(7)],
            ].map(([label, d]) => (
              <button key={label} type="button" onClick={() => setDue(d)} className={`h-8 rounded-full border px-3 text-[12.5px] font-medium ${due === d ? "border-ink bg-ink text-on-ink" : "border-line text-ink-muted hover:bg-canvas hover:text-ink"}`}>
                {label}
              </button>
            ))}
          </div>
          <input type="date" value={due} onChange={(e) => setDue(e.target.value)} aria-label="Due date" className="mt-2 block h-9 w-full rounded-lg border border-line bg-surface px-3 text-[13px] text-ink outline-none focus:border-brand-400" />
          <Actions busy={busy} label={asks ? "Ask an admin" : "Save"} off={!due || due === task.due_date} onCancel={() => setMode(null)} />
        </form>
      )}
      {mode === null && (
        <div className="flex flex-wrap gap-2">
          <Link href={`/tasks/${task.id}`} onClick={closePeek} className={buttonClass("primary", "sm")}>
            Open task
          </Link>
          <Button size="sm" variant="secondary" onClick={() => setMode("comment")}>
            Comment
          </Button>
          {canChange && (
            <Button size="sm" variant="secondary" onClick={() => setMode("due")}>
              {task.due_date ? "Move due date" : "Add due date"}
            </Button>
          )}
        </div>
      )}
      </div>
    </div>
  );
}

function Step({ title, off, onClick, children }: { title: string; off: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" title={title} disabled={off} onClick={onClick} className="grid h-7 w-7 place-items-center rounded-md text-[17px] leading-none text-ink-muted hover:bg-canvas hover:text-ink disabled:opacity-30">
      {children}
    </button>
  );
}

/** Long text: its first lines, softly faded, with "Read more"; it opens in the same card. */
function Fold({ text, lines, className }: { text: string; lines: number; className: string }) {
  const inner = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(0);
  const [open, setOpen] = useState(false);
  const room = lines * 20;
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setFull(el.scrollHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const long = full > room + 24;
  return (
    <div>
      <div className={cn("fold", long && !open && "fold-more")} style={{ maxHeight: long ? (open ? full : room) : undefined }}>
        <div ref={inner} className={cn("whitespace-pre-wrap text-[13px] leading-5 [overflow-wrap:anywhere]", className)}>
          {/* Folded: no empty lines, so the few lines shown say something. */}
          <LinkedText text={long && !open ? text.replace(/\n\s*\n/g, "\n") : text} shortLinks />
        </div>
      </div>
      {long && (
        <button type="button" onClick={() => setOpen(!open)} className="mt-1 text-[12.5px] font-semibold text-ink hover:underline">
          {open ? "Show less" : "Read more"}
        </button>
      )}
    </div>
  );
}

function Actions({ busy, label, off, onCancel }: { busy: boolean; label: string; off: boolean; onCancel: () => void }) {
  return (
    <div className="mt-2 flex justify-end gap-2">
      <Button type="button" size="sm" variant="secondary" onClick={onCancel} disabled={busy}>
        Cancel
      </Button>
      <Button type="submit" size="sm" disabled={busy || off}>
        {busy ? <Spinner /> : label}
      </Button>
    </div>
  );
}
