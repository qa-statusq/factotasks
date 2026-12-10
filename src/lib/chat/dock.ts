"use client";

/**
 * Quick chat (desktop): the dock in the bottom-right corner of every page except /chat. One chat open in
 * a small window, up to three more minimised beside it as tabs, and the chat list panel. Kept per browser
 * (localStorage), so a reload or another page brings back the same chats.
 */

import { useSyncExternalStore } from "react";

export interface DockState {
  /** The chat list panel is open. */
  panel: boolean;
  /** The chat in the window (null = none). */
  open: string | null;
  /** Minimised chats, newest first (never the open one). */
  tabs: string[];
  /** Open the window's chat at this message once (search result). */
  jump: { chatId: string; seq: number } | null;
}

const KEY = "ft_quick_chat";
const MAX_TABS = 3;
const EMPTY: DockState = { panel: false, open: null, tabs: [], jump: null };
const isId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v);

let state: DockState = EMPTY;
let loaded = false;
const listeners = new Set<() => void>();

function load() {
  if (loaded || typeof window === "undefined") return;
  loaded = true;
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<DockState> | null;
    if (raw) state = { panel: !!raw.panel, open: isId(raw.open) ? raw.open : null, tabs: Array.isArray(raw.tabs) ? raw.tabs.filter(isId).slice(0, MAX_TABS) : [], jump: null };
  } catch {
    /* a broken entry: start closed */
  }
}

function set(next: DockState) {
  state = next;
  try {
    localStorage.setItem(KEY, JSON.stringify({ panel: next.panel, open: next.open, tabs: next.tabs }));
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

/** Opens a chat in the window; the one that was there moves to the tabs. `seq`: at that message. */
export function openInDock(chatId: string, seq?: number) {
  load();
  const prev = state.open && state.open !== chatId ? [state.open] : [];
  set({ ...state, open: chatId, tabs: [...prev, ...state.tabs.filter((t) => t !== chatId && !prev.includes(t))].slice(0, MAX_TABS), jump: seq ? { chatId, seq } : null });
}

/** The window folds into a tab. */
export function minimiseDockChat() {
  load();
  if (!state.open) return;
  set({ ...state, open: null, tabs: [state.open, ...state.tabs.filter((t) => t !== state.open)].slice(0, MAX_TABS), jump: null });
}

/** A chat leaves the dock (its window or its tab). */
export function closeDockChat(chatId: string) {
  load();
  set({ ...state, open: state.open === chatId ? null : state.open, tabs: state.tabs.filter((t) => t !== chatId), jump: state.jump?.chatId === chatId ? null : state.jump });
}

export function setDockPanel(open: boolean) {
  load();
  if (state.panel !== open) set({ ...state, panel: open });
}

export const toggleDockPanel = () => setDockPanel(!snapshot().panel);

/** The jump was made: a later re-render doesn't jump again. */
export function clearDockJump() {
  if (state.jump) set({ ...state, jump: null });
}

/** Chats that no longer exist for me (left, removed) drop out. */
export function pruneDock(known: Set<string>) {
  load();
  const open = state.open && !known.has(state.open) ? null : state.open;
  const tabs = state.tabs.filter((t) => known.has(t));
  if (open !== state.open || tabs.length !== state.tabs.length) set({ ...state, open, tabs });
}
