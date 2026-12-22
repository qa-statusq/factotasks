"use client";

import { anchorRect } from "@/lib/viewport";
import type { TaskCard } from "@/lib/types";

/** The task preview (components/task-peek.tsx): rest the mouse on a title and the card opens beside it. */
export interface Peek {
  task: TaskCard;
  canChange: boolean;
  left: number;
  /** One of the two: under the title, or above it when there is no room below. */
  top?: number;
  bottom?: number;
  /** The room it has there; a longer card scrolls inside. */
  room: number;
}

const OPEN_MS = 420;
const SWITCH_MS = 120;
const CLOSE_MS = 220;
export const PEEK_WIDTH = 400;

let peek: Peek | null = null;
let held = false;
let timer = 0;
const subs = new Set<() => void>();

const set = (p: Peek | null) => {
  if (peek === p) return;
  peek = p;
  if (!p) held = false;
  subs.forEach((f) => f());
};

export const peekStore = {
  subscribe: (f: () => void) => {
    subs.add(f);
    return () => {
      subs.delete(f);
    };
  },
  get: () => peek,
  server: () => null,
};

/** The pointer rests on a title (mouse only: a tap opens the task, as always). */
export function peekEnter(task: TaskCard, canChange: boolean, e: React.PointerEvent<HTMLElement>) {
  if (e.pointerType !== "mouse" || held) return;
  const el = e.currentTarget;
  window.clearTimeout(timer);
  if (peek?.task.id === task.id) return;
  timer = window.setTimeout(
    () => {
      // Not inside a dialog or sheet: those keep the focus to themselves.
      if (!el.isConnected || el.closest('[aria-modal="true"]')) return;
      const r = anchorRect(el);
      const up = r.vh - r.bottom < 420 && r.top > r.vh - r.bottom;
      set({ task, canChange, left: Math.max(12, Math.min(r.left, r.vw - PEEK_WIDTH - 12)), room: (up ? r.top : r.vh - r.bottom) - 20, ...(up ? { bottom: r.vh - r.top + 8 } : { top: r.bottom + 8 }) });
    },
    peek ? SWITCH_MS : OPEN_MS
  );
}

export function peekLeave() {
  window.clearTimeout(timer);
  if (peek && !held) timer = window.setTimeout(() => set(null), CLOSE_MS);
}

/** The pointer is on the card itself. */
export const peekStay = () => window.clearTimeout(timer);

/** Writing in it: it stays until sent, cancelled or closed. */
export function peekHold(on: boolean) {
  held = on;
}

export function closePeek() {
  window.clearTimeout(timer);
  set(null);
}
