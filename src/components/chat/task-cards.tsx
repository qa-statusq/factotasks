"use client";

import { useEffect, useSyncExternalStore } from "react";
import Link from "next/link";
import { cn } from "@/lib/cn";
import { StatusBadge } from "@/components/ui/task-chips";
import { fmtYmd } from "@/lib/time";
import { istToday } from "@/lib/ist";
import type { ChatTaskCard } from "@/lib/chat/types";

/*
 * Live cards for the T-numbers written in messages. One shared cache for the whole chat: numbers asked
 * for in the same moment go in ONE request; a card is re-checked after a minute, so a status change
 * shows up the next time the message is on screen. null = no such task, or not one this person may see
 * (the message then just shows "T-12").
 */
const cache = new Map<number, { card: ChatTaskCard | null; at: number }>();
const want = new Set<number>();
const inflight = new Set<number>();
const listeners = new Set<() => void>();
let version = 0;
let timer: number | null = null;
const FRESH_MS = 60_000;

function emit() {
  version++;
  listeners.forEach((l) => l());
}

function schedule() {
  if (timer !== null) return;
  timer = window.setTimeout(flush, 30);
}

async function flush() {
  timer = null;
  const nums = [...want].filter((n) => !inflight.has(n)).slice(0, 60);
  // Only what goes now leaves the queue (numbers already on their way too); the rest go in the next request.
  for (const n of want) if (inflight.has(n)) want.delete(n);
  nums.forEach((n) => want.delete(n));
  if (want.size) schedule();
  if (!nums.length) return;
  nums.forEach((n) => inflight.add(n));
  try {
    const res = await fetch(`/api/chat/task-cards?n=${nums.join(",")}`, { cache: "no-store" });
    if (res.ok) {
      const { cards } = (await res.json()) as { cards: ChatTaskCard[] };
      const at = Date.now();
      const byNum = new Map(cards.map((c) => [c.number, c]));
      for (const n of nums) cache.set(n, { card: byNum.get(n) ?? null, at });
      emit();
    }
  } catch {
    /* tried again the next time the message renders */
  } finally {
    nums.forEach((n) => inflight.delete(n));
  }
}

/** Forget the cards (a task just changed here) and ask for them again — the effect won't re-run on its own. */
export function refreshTaskCards(numbers?: number[]) {
  const again = numbers ?? [...cache.keys()];
  again.forEach((n) => {
    cache.delete(n);
    want.add(n);
  });
  emit();
  if (again.length) schedule();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

function useCards(numbers: number[]): (ChatTaskCard | null | undefined)[] {
  useSyncExternalStore(subscribe, () => version, () => 0);
  const key = numbers.join(",");
  useEffect(() => {
    const now = Date.now();
    let any = false;
    for (const n of key ? key.split(",").map(Number) : []) {
      const c = cache.get(n);
      if (!c || now - c.at > FRESH_MS) {
        want.add(n);
        any = true;
      }
    }
    if (any) schedule();
  }, [key]);
  return numbers.map((n) => cache.get(n)?.card);
}

/** The cards under a message (at most 3; the rest as "+N more tasks"). */
export function TaskCards({ numbers, mine }: { numbers: number[]; mine: boolean }) {
  const cards = useCards(numbers.slice(0, 20));
  const shown = cards.filter((c): c is ChatTaskCard => !!c);
  if (!shown.length) return null;
  const today = istToday();
  return (
    <div className={cn("mt-1.5 flex w-full max-w-[420px] flex-col gap-1.5", mine && "items-end")}>
      {shown.slice(0, 3).map((t) => {
        const overdue = !!t.due_date && t.due_date < today && t.status !== "done" && t.status !== "cancelled";
        return (
          <Link
            key={t.id}
            href={`/tasks/${t.id}`}
            className="group/card block w-full rounded-xl border border-line bg-surface px-3 py-2.5 text-left shadow-[0_1px_2px_rgba(15,23,42,0.05)] transition-colors hover:border-ink/20 hover:bg-canvas"
            aria-label={`T-${t.number}: ${t.title}`}
          >
            <span className="flex items-start gap-2">
              <span className="shrink-0 pt-px font-mono text-[11.5px] font-semibold text-ink-subtle">T-{t.number}</span>
              <span className="line-clamp-2 min-w-0 flex-1 text-[13.5px] font-semibold leading-snug text-ink group-hover/card:underline group-hover/card:underline-offset-2">{t.title}</span>
            </span>
            <span className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[12px] text-ink-muted">
              <StatusBadge status={t.status} />
              {t.requested_status && <span className="font-medium text-amber-700">Awaiting approval</span>}
              {t.due_date && <span className={cn(overdue && "font-semibold text-red-600")}>{overdue ? "Overdue · " : "Due "}{fmtYmd(t.due_date)}</span>}
              {t.app && (
                <span className="inline-flex min-w-0 items-center gap-1">
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: t.app.color }} />
                  <span className="max-w-[140px] truncate">{t.app.name}</span>
                </span>
              )}
              {t.assignees.length > 0 && (
                <span className="ml-auto flex -space-x-1.5" title={t.assignees.map((a) => a.name).join(", ")}>
                  {t.assignees.slice(0, 4).map((a) => (
                    <span key={a.id} className="grid h-5 w-5 place-items-center rounded-full text-[8.5px] font-semibold uppercase text-white ring-2 ring-surface" style={{ backgroundColor: a.color }}>
                      {(a.first_name?.[0] ?? a.name[0] ?? "?") + (a.last_name?.[0] ?? "")}
                    </span>
                  ))}
                </span>
              )}
            </span>
          </Link>
        );
      })}
      {shown.length > 3 && <span className="text-[12px] text-ink-subtle">+{shown.length - 3} more {shown.length - 3 === 1 ? "task" : "tasks"}</span>}
    </div>
  );
}
