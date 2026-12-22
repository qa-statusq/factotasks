"use client";

import { useEffect, useState } from "react";

/**
 * Rows that fold away instead of blinking out. A write marks its item (`markMoved`); when the
 * refreshed list no longer holds it, `useLeaving` keeps it on screen for one more moment, flagged
 * `leaving`, and the row folds (components/ui/motion.tsx). Items that leave for any other reason
 * (a filter, a teammate's change) just go: nothing moves that the person didn't cause.
 */
export const FOLD_DELAY_MS = 380;
export const FOLD_MS = 340;
const MOVED_FOR_MS = 6000;

const moved = new Map<string, number>();

export const reducedMotion = () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** This item was just finished / approved / sent back by the person here. */
export function markMoved(id: string) {
  if (reducedMotion()) return;
  const now = Date.now();
  for (const [k, at] of moved) if (now - at > MOVED_FOR_MS) moved.delete(k);
  moved.set(id, now);
}
const justMoved = (id: string) => Date.now() - (moved.get(id) ?? 0) < MOVED_FOR_MS;

export interface Ghost<T> {
  item: T;
  id: string;
  /** The row it sat under, so it folds where it was. */
  after: string | null;
}
export interface LeavingRow<T> {
  item: T;
  id: string;
  leaving: boolean;
}

/** The list as shown: the current items with the leaving ones back in their places. */
export function withGhosts<T>(items: T[], ghosts: Ghost<T>[], idOf: (t: T) => string): LeavingRow<T>[] {
  const rows: LeavingRow<T>[] = items.map((item) => ({ item, id: idOf(item), leaving: false }));
  for (const g of ghosts) rows.splice(g.after === null ? 0 : rows.findIndex((r) => r.id === g.after) + 1, 0, { item: g.item, id: g.id, leaving: true });
  return rows;
}

/** Which rows leave between two versions of a list. */
export function nextGhosts<T>(before: { items: T[]; ghosts: Ghost<T>[] }, items: T[], idOf: (t: T) => string, isMoved: (id: string) => boolean): Ghost<T>[] {
  const now = new Set(items.map(idOf));
  // A different list altogether (another filter or page): nothing to fold.
  if (before.items.length > 1 && !before.items.some((t) => now.has(idOf(t)))) {
    if (items.length || !before.items.every((t) => isMoved(idOf(t)))) return [];
  }
  const out: Ghost<T>[] = [];
  let after: string | null = null;
  for (const r of withGhosts(before.items, before.ghosts, idOf)) {
    if (!now.has(r.id) && (r.leaving || isMoved(r.id))) out.push({ item: r.item, id: r.id, after });
    else if (!now.has(r.id)) continue;
    after = r.id;
  }
  return out;
}

const same = <T,>(a: T[], b: T[]) => a === b || (a.length === b.length && a.every((x, i) => Object.is(x, b[i])));

/** `linger`: how long a folded row stays after its fold (a wrapper around a list uses less, so it goes first). */
export function useLeaving<T>(items: T[], idOf: (t: T) => string, linger = 40): LeavingRow<T>[] {
  const [state, setState] = useState<{ items: T[]; ghosts: Ghost<T>[] }>({ items, ghosts: [] });
  let cur = state;
  if (!same(state.items, items)) {
    cur = { items, ghosts: nextGhosts(state, items, idOf, justMoved) };
    setState(cur);
  }
  const { ghosts } = cur;
  useEffect(() => {
    if (!ghosts.length) return;
    const t = window.setTimeout(() => setState((s) => ({ ...s, ghosts: [] })), FOLD_DELAY_MS + FOLD_MS + linger);
    return () => window.clearTimeout(t);
  }, [ghosts, linger]);
  return withGhosts(items, ghosts, idOf);
}
