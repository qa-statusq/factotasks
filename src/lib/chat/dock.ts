"use client";

/**
 * Quick chat (desktop): the dock in the bottom-right corner of every page except /chat. Up to three chats
 * open side by side (newest next to the list); opening a fourth closes the one used least recently. A window
 * can fold down to its title bar; opened again, it moves next to the list. Kept per browser (localStorage), so
 * a reload or another page brings back the same chats.
 */

import { useSyncExternalStore } from "react";

export interface DockWindow {
  id: string;
  /** Folded down to its title bar. */
  min: boolean;
  /** Last opened / unfolded (ms): the least recent one makes room for a fourth. */
  used: number;
}

export interface DockState {
  /** The chat list panel is open. */
  panel: boolean;
  /** Open chats, the least recently picked first (left), the newest last (next to the list). */
  wins: DockWindow[];
  /** Open this window's chat at a message once (a search result). */
  jump: { chatId: string; seq: number } | null;
  /** The window to bring to attention (its message box takes the focus); `at` makes each request new. */
  focus: { chatId: string; at: number } | null;
}

export const DOCK_MAX = 3;
const KEY = "ft_quick_chat";
const EMPTY: DockState = { panel: false, wins: [], jump: null, focus: null };
const isId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v);

let state: DockState = EMPTY;
let loaded = false;
const listeners = new Set<() => void>();

function load() {
  if (loaded || typeof window === "undefined") return;
  loaded = true;
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as { panel?: unknown; wins?: unknown } | null;
    if (raw && Array.isArray(raw.wins)) {
      const wins = (raw.wins as { id?: unknown; min?: unknown }[]).filter((w) => isId(w?.id)).map((w, i) => ({ id: w.id as string, min: !!w.min, used: Number((w as { used?: unknown }).used) || i }));
      state = { ...EMPTY, panel: !!raw.panel, wins: wins.slice(-DOCK_MAX) };
    }
  } catch {
    /* a broken entry: start closed */
  }
}

function set(patch: Partial<DockState>) {
  state = { ...state, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify({ panel: state.panel, wins: state.wins }));
  } catch {
    /* private mode: still works for this page */
  }
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const snapshot = () => {
  load();
  return state;
};

export function useDock(): DockState {
  return useSyncExternalStore(subscribe, snapshot, () => EMPTY);
}

/**
 * Opens a chat in its own window beside the others (next to the list). Already open: unfolded, moved next to the
 * list and brought to attention. A fourth closes the one used least recently. `seq`: open it at that message.
 */
export function openInDock(chatId: string, seq?: number) {
  load();
  const now = Date.now();
  // Picked (new or already docked) goes last: the dock lays out open windows from the newest end, so a picked
  // window always gets an open slot even when the screen has room for only one or two.
  let wins = [...state.wins.filter((w) => w.id !== chatId), { id: chatId, min: false, used: now }];
  if (wins.length > DOCK_MAX) {
    const oldest = wins.reduce((a, b) => (b.used < a.used ? b : a));
    wins = wins.filter((w) => w !== oldest);
  }
  set({ wins, jump: seq ? { chatId, seq } : state.jump?.chatId === chatId ? null : state.jump, focus: { chatId, at: Date.now() } });
}

/** Folds a window down to its title bar, or opens it again. */
export function setDockMin(chatId: string, min: boolean) {
  load();
  const win = state.wins.find((w) => w.id === chatId);
  if (!win) return;
  // Opened again: it moves last (newest end) so the layout gives it an open slot rather than leaving it folded.
  const wins = min ? state.wins.map((w) => (w.id === chatId ? { ...w, min } : w)) : [...state.wins.filter((w) => w.id !== chatId), { ...win, min, used: Date.now() }];
  set({ wins, focus: min ? state.focus : { chatId, at: Date.now() } });
}

/** A chat's window closes. */
export function closeDockChat(chatId: string) {
  load();
  set({ wins: state.wins.filter((w) => w.id !== chatId), jump: state.jump?.chatId === chatId ? null : state.jump });
}

export function setDockPanel(open: boolean) {
  load();
  if (state.panel !== open) set({ panel: open });
}

export const toggleDockPanel = () => setDockPanel(!snapshot().panel);

/** The jump was made: a later re-render doesn't jump again. */
export function clearDockJump() {
  if (state.jump) set({ jump: null });
}

/** The window took the focus: a remount (another page, a re-layout) doesn't take it again. */
export function consumeDockFocus(chatId: string) {
  if (state.focus?.chatId === chatId) set({ focus: null });
}

// A chat made a moment ago may not be in the list yet (the list refresh is still on its way).
const PRUNE_GRACE_MS = 15_000;

/** Chats that no longer exist for me (left, removed) drop out; windows opened in the last few seconds stay. */
export function pruneDock(known: Set<string>) {
  load();
  const now = Date.now();
  const wins = state.wins.filter((w) => known.has(w.id) || now - w.used < PRUNE_GRACE_MS);
  if (wins.length !== state.wins.length) set({ wins });
}
