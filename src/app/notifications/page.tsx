"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { PageHeader, EmptyState, LoadError, Spinner } from "@/components/ui/misc";
import { ListSkeleton } from "@/components/ui/skeleton";
import { Avatar } from "@/components/ui/avatar";
import { useCachedFetch, mutate, mutateWhere } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { closeSystemNotifications } from "@/lib/push-client";
import { timeoutSignal } from "@/lib/compat";
import { When } from "@/components/ui/live-time";
import { FoldLi } from "@/components/ui/motion";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/cn";
import { IconBell, IconCheck, IconUser, IconUserCheck, IconCheckCircle, IconXCircle, IconMessage, IconRefresh, IconPaperclip, IconTrash, IconClock, IconPresentation, IconRocket, IconSun } from "@/components/ui/icons";
import { useSession } from "@/components/providers/session-provider";
import type { Notification } from "@/lib/types";
import { NudgeActions } from "./nudge-actions";

interface Page {
  unread: number;
  notifications: Notification[];
  hasMore: boolean;
}

/** One icon + tint per kind; nothing emoji. */
const KIND_META: Record<string, { icon: React.ReactNode; cls: string }> = {
  "task.assigned": { icon: <IconUser size={15} />, cls: "bg-sky-50 text-sky-700 ring-sky-200" },
  "task.requested": { icon: <IconUserCheck size={15} />, cls: "bg-amber-50 text-amber-700 ring-amber-200" },
  "task.approved": { icon: <IconCheckCircle size={15} />, cls: "bg-emerald-50 text-emerald-700 ring-emerald-200" },
  "task.rejected": { icon: <IconXCircle size={15} />, cls: "bg-red-50 text-red-600 ring-red-200" },
  "task.comment": { icon: <IconMessage size={15} />, cls: "bg-canvas text-ink-muted ring-line" },
  "task.status": { icon: <IconRefresh size={15} />, cls: "bg-canvas text-ink-muted ring-line" },
  "task.attachment": { icon: <IconPaperclip size={15} />, cls: "bg-canvas text-ink-muted ring-line" },
  "task.deleted": { icon: <IconTrash size={15} />, cls: "bg-red-50 text-red-600 ring-red-200" },
  "task.due": { icon: <IconClock size={15} />, cls: "bg-amber-50 text-amber-700 ring-amber-200" },
  "task.mom": { icon: <IconPresentation size={15} />, cls: "bg-canvas text-ink-muted ring-line" },
  "meeting.note": { icon: <IconPresentation size={15} />, cls: "bg-canvas text-ink-muted ring-line" },
  "release.released": { icon: <IconRocket size={15} />, cls: "bg-emerald-50 text-emerald-700 ring-emerald-200" },
  "release.requested": { icon: <IconRocket size={15} />, cls: "bg-amber-50 text-amber-700 ring-amber-200" },
  "release.approved": { icon: <IconRocket size={15} />, cls: "bg-emerald-50 text-emerald-700 ring-emerald-200" },
  "release.rejected": { icon: <IconXCircle size={15} />, cls: "bg-red-50 text-red-600 ring-red-200" },
  "release.store_ahead": { icon: <IconRocket size={15} />, cls: "bg-sky-50 text-sky-700 ring-sky-200" },
  "meeting.schedule": { icon: <IconPresentation size={15} />, cls: "bg-amber-50 text-amber-700 ring-amber-200" },
  "task.stale": { icon: <IconClock size={15} />, cls: "bg-sky-50 text-sky-700 ring-sky-200" },
  "my.day": { icon: <IconSun size={15} />, cls: "bg-brand-50 text-brand-700 ring-brand-200" },
};
const FALLBACK_META = { icon: <IconBell size={15} />, cls: "bg-canvas text-ink-muted ring-line" };

export default function InboxPage() {
  const url = "/api/notifications?limit=30";
  const { data, loading, error, refresh } = useCachedFetch<Page>(url);
  const { me } = useSession();
  const [more, setMore] = useState<Notification[]>([]);
  const [hasMore, setHasMore] = useState<boolean | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  // Merged once per change (a Set, not a scan of the first page for every loaded item).
  const items = useMemo(() => {
    const first = data?.notifications ?? [];
    const seen = new Set(first.map((n) => n.id));
    return [...first, ...more.filter((m) => !seen.has(m.id))];
  }, [data, more]);
  const unread = data?.unread ?? 0;
  // Quick answers only on the newest check-in per task (older ones are already superseded).
  const answerable = useMemo(() => {
    const seenTask = new Set<string>();
    const ids = new Set<string>();
    for (const n of items) {
      if (n.kind !== "task.stale" || !n.task_id || seenTask.has(n.task_id)) continue;
      // The task has moved on (done, on hold…): nothing left to answer.
      if (n.task?.status && n.task.status !== "in_progress") continue;
      seenTask.add(n.task_id);
      ids.add(n.id);
    }
    return ids;
  }, [items]);
  // Rows without a task that still lead somewhere.
  const hrefFor = (n: Notification): string | null =>
    // A task first; then where the server said the row leads ("My day": a meeting, approvals or my tasks).
    n.task_id ? `/tasks/${n.task_id}` : n.url ? n.url : n.kind === "my.day" ? (me?.meetings_only ? "/meetings" : "/tasks?scope=mine") : null;
  const { toast } = useToast();

  /** Paint rows as read here (one, or all when no id), in the list and in the badge. */
  function paintRead(id?: string) {
    const at = new Date().toISOString();
    const read = (n: Notification) => (!n.read_at && (!id || n.id === id) ? { ...n, read_at: at } : n);
    mutateWhere("/api/notifications?limit=", (cur) => {
      const d = cur as Page | undefined;
      if (!d || typeof d.unread !== "number") return undefined;
      return { ...d, unread: id ? Math.max(0, d.unread - 1) : 0, notifications: (d.notifications ?? []).map(read) };
    });
    setMore((m) => m.map(read));
  }

  /** One row: opened, answered or marked by its button. It stays unread until then. */
  async function markRead(n: Notification) {
    if (n.read_at) return;
    paintRead(n.id);
    if (n.task_id) void closeSystemNotifications(`task-${n.task_id}`);
    const { ok } = await postJson("/api/notifications/read", { id: n.id });
    if (!ok) toast("Couldn't mark it read", "error");
    mutate(url);
    mutate("/api/notifications?limit=1");
  }

  async function markAll() {
    paintRead();
    const { ok } = await postJson("/api/notifications/read", { all: true });
    if (ok) void closeSystemNotifications();
    else toast("Couldn't mark them read", "error");
    mutate(url);
    mutate("/api/notifications?limit=1");
  }

  // Rows that arrive while the Inbox is open slide in with a tint; what was there already doesn't.
  const [arrived, setArrived] = useState<{ top: string | null; ids: Set<string> } | null>(null);
  const top = data?.notifications[0]?.created_at ?? null;
  if (data && arrived?.top !== top) {
    const before = arrived?.top;
    setArrived({ top, ids: arrived ? new Set(data.notifications.filter((n) => !before || n.created_at > before).map((n) => n.id)) : new Set() });
  }

  // Page 1 changed under us (new rows arrived): the older tail no longer
  // joins up with it, so it is dropped and "Load older" starts again.
  const firstId = data?.notifications?.[0]?.id ?? null;
  const [seenFirst, setSeenFirst] = useState<string | null>(null);
  if (firstId !== seenFirst) {
    setSeenFirst(firstId);
    if (seenFirst !== null && more.length) {
      setMore([]);
      setHasMore(data?.hasMore ?? false);
    }
  }

  async function loadMore() {
    const last = items[items.length - 1];
    if (!last || loadingMore) return;
    setLoadingMore(true);
    try {
      const r = await fetch(`${url}&before=${encodeURIComponent(last.created_at)}&before_id=${encodeURIComponent(last.id)}`, { signal: timeoutSignal(15_000) });
      if (!r.ok) throw new Error();
      const page = (await r.json()) as Page;
      setMore((cur) => [...cur, ...page.notifications]);
      setHasMore(page.hasMore);
    } catch {
      /* button stays */
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="flex flex-col gap-5 animate-fade-in">
      <PageHeader
        title="Inbox"
        description="Your morning summary, assignments, approvals, comments and meeting notes, due-date reminders, check-ins on quiet tasks, status changes and releases that concern you."
        actions={
          <Button
            variant="secondary"
            size="sm"
            disabled={unread === 0}
            title={unread === 0 ? "Everything is read" : undefined}
            onClick={markAll}
          >
            <IconCheck size={14} /> {unread === 0 ? "All read" : "Mark all read"}
          </Button>
        }
      />
      {loading ? (
        <ListSkeleton rows={6} />
      ) : error && !data ? (
        <LoadError title="Couldn't load your inbox" onRetry={refresh} />
      ) : items.length === 0 ? (
        <EmptyState icon={<IconBell size={20} />} title="You're all caught up" description="When someone assigns you a task, comments, or an approval lands, it shows up here." />
      ) : (
        <Card className="overflow-hidden">
          <ul className="divide-y divide-line/80">
            {items.map((n) => {
              const inner = (
                <>
                  <span className={cn("mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full ring-1 ring-inset", (KIND_META[n.kind] ?? FALLBACK_META).cls)} aria-hidden>
                    {(KIND_META[n.kind] ?? FALLBACK_META).icon}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className={cn("break-words text-sm transition-colors duration-300", n.read_at ? "text-ink-muted" : "font-medium text-ink")}>{n.message}</p>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-ink-subtle">
                      {n.actor && (
                        <span className="inline-flex min-w-0 max-w-full items-center gap-1" title={n.actor.name}>
                          <Avatar user={n.actor} size="xs" /> <span className="min-w-0 truncate">{n.actor.name}</span>
                        </span>
                      )}
                      <When iso={n.created_at} />
                    </div>
                  </div>
                </>
              );
              const href = hrefFor(n);
              const nudge = n.task_id && answerable.has(n.id);
              const fresh = !!arrived?.ids.has(n.id);
              return (
                <FoldLi key={n.id} entering={fresh} className={cn("cv-card group transition-colors duration-300 hover:bg-canvas/70", !n.read_at && "bg-brand-50/30", fresh && "row-new")}>
                  <div className="flex items-start">
                    {href ? (
                      <Link href={href} onClick={() => void markRead(n)} className={cn("flex min-w-0 flex-1 items-start gap-3 py-3 pl-4 sm:pl-5", nudge && "pb-2")}>
                        {inner}
                      </Link>
                    ) : (
                      <div className="flex min-w-0 flex-1 items-start gap-3 py-3 pl-4 sm:pl-5">{inner}</div>
                    )}
                    {/* The same width read or unread, so the text never reflows when a row is marked. */}
                    <span className="flex w-20 shrink-0 items-center justify-end gap-2 py-3 pr-4 sm:w-40 sm:pr-5">
                      <button
                        type="button"
                        onClick={() => void markRead(n)}
                        disabled={!!n.read_at}
                        aria-label="Mark read"
                        title="Mark read"
                        className={cn(
                          "tap inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg border border-line bg-surface px-2 text-[12.5px] font-medium text-ink-muted transition-[opacity,transform,color] duration-200 hover:text-ink sm:px-2.5",
                          n.read_at ? "invisible opacity-0" : "focus-visible:translate-x-0 focus-visible:opacity-100 [@media(hover:hover)]:translate-x-1 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:translate-x-0 [@media(hover:hover)]:group-hover:opacity-100"
                        )}
                      >
                        <IconCheck size={14} />
                        <span className="hidden sm:inline">Mark read</span>
                      </button>
                      <span className={cn("h-2 w-2 shrink-0 rounded-full bg-brand-600 transition-[transform,opacity] duration-300", n.read_at && "scale-0 opacity-0")} />
                    </span>
                  </div>
                  {nudge && (
                    <div className="pb-3 pr-4 pl-15 sm:pr-5 sm:pl-16">
                      <NudgeActions notificationId={n.id} taskId={n.task_id!} onAnswered={() => void markRead(n)} />
                    </div>
                  )}
                </FoldLi>
              );
            })}
          </ul>
          {(hasMore ?? data?.hasMore) && (
            <div className="flex justify-center border-t border-line/80 p-3">
              <Button variant="secondary" size="sm" onClick={loadMore} disabled={loadingMore}>
                {loadingMore ? <Spinner /> : "Load older"}
              </Button>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
