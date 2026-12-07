"use client";

import { useSyncExternalStore } from "react";
import { RealtimeClient, type RealtimeChannel } from "@supabase/realtime-js";
import { postJson } from "@/lib/http";
import type { ChatAttachment, ChatEvent, ChatMember, ChatMessage, ChatSummary } from "@/lib/chat/types";

/**
 * Chat in the browser: one store per tab. The server is the source of truth; the live channel only makes
 * it instant. Every message carries its chat's number (seq), so a jump, a reconnect or a tab coming back
 * fetches exactly what is missing. Sends are queued per chat (they keep their order), shown at once, and
 * retried with the same client id — the server stores a message once however often it is sent.
 */

export type LiveStatus = "off" | "connecting" | "live" | "offline";

export interface PendingMessage {
  client_id: string;
  chat_id: string;
  body: string;
  files: ChatAttachment[];
  mentions: string[];
  status: "sending" | "failed";
  error?: string;
  /** A network failure: retried when the connection is back. */
  retryable?: boolean;
  created_at: string;
}

export interface ChatThreadState {
  messages: ChatMessage[];
  hasMore: boolean;
  loading: boolean;
  loadingOlder: boolean;
  /** The chat's newest number the server reported (gap check). */
  lastSeq: number;
  removed?: boolean;
  error?: string;
}

interface State {
  me: string | null;
  list: ChatSummary[] | null;
  listError: boolean;
  threads: Record<string, ChatThreadState>;
  pending: Record<string, PendingMessage[]>;
  details: Record<string, { chat: ChatSummary; members: ChatMember[] }>;
  status: LiveStatus;
  /** The chat open in front (visible tab), if any. */
  open: string | null;
}

let state: State = { me: null, list: null, listError: false, threads: {}, pending: {}, details: {}, status: "off", open: null };
const listeners = new Set<() => void>();
function set(patch: Partial<State> | ((s: State) => Partial<State>)) {
  state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  listeners.forEach((l) => l());
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export function useChatStore<T>(pick: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => pick(state), () => pick(EMPTY));
}
const EMPTY: State = { me: null, list: null, listError: false, threads: {}, pending: {}, details: {}, status: "off", open: null };
export const chatState = () => state;

/* ---------------- list ---------------- */

const isMuted = (c: ChatSummary) => c.notify === "none" || (!!c.muted_until && Date.parse(c.muted_until) > Date.now());
/** Unread messages that count for the badge: muted chats only when they mention me. */
export const unreadTotal = (list: ChatSummary[] | null) => (list ?? []).reduce((n, c) => n + (isMuted(c) && !c.mentioned ? 0 : c.unread), 0);
export const chatIsMuted = isMuted;
/** Muted for a while (muted_until still ahead). */
export const mutedNow = (c: ChatSummary) => !!c.muted_until && Date.parse(c.muted_until) > Date.now();

function sortList(list: ChatSummary[]): ChatSummary[] {
  return [...list].sort((a, b) => {
    if (!!a.pinned_at !== !!b.pinned_at) return a.pinned_at ? -1 : 1;
    if (a.pinned_at && b.pinned_at) return b.pinned_at.localeCompare(a.pinned_at);
    return b.sort_at.localeCompare(a.sort_at);
  });
}

let listLoad: Promise<void> | null = null;
export function refreshList(): Promise<void> {
  if (listLoad) return listLoad;
  listLoad = (async () => {
    try {
      const res = await fetch("/api/chats", { cache: "no-store" });
      if (res.status === 401) return;
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as { chats: ChatSummary[] };
      set({ list: sortList(data.chats), listError: false });
    } catch {
      set((s) => ({ listError: !s.list }));
    } finally {
      listLoad = null;
    }
  })();
  return listLoad;
}

function patchSummary(chatId: string, fn: (c: ChatSummary) => ChatSummary) {
  set((s) => (s.list ? { list: sortList(s.list.map((c) => (c.id === chatId ? fn(c) : c))) } : {}));
}

/* ---------------- one chat's messages ---------------- */

const blankThread = (): ChatThreadState => ({ messages: [], hasMore: false, loading: true, loadingOlder: false, lastSeq: 0 });
function patchThread(chatId: string, fn: (t: ChatThreadState) => Partial<ChatThreadState>) {
  set((s) => {
    const t = s.threads[chatId] ?? blankThread();
    return { threads: { ...s.threads, [chatId]: { ...t, ...fn(t) } } };
  });
}
/** Messages merged in by number; a newer copy of the same message replaces the old one. */
function merge(into: ChatMessage[], add: ChatMessage[]): ChatMessage[] {
  if (!add.length) return into;
  const bySeq = new Map(into.map((m) => [m.seq, m]));
  for (const m of add) if (!m.parent_id) bySeq.set(m.seq, m);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}
const newest = (t: ChatThreadState) => (t.messages.length ? t.messages[t.messages.length - 1].seq : 0);

type Page = { messages: ChatMessage[]; has_more: boolean; last_seq: number };
async function getPage(chatId: string, q: string): Promise<{ ok: true; page: Page } | { ok: false; status: number }> {
  try {
    const res = await fetch(`/api/chats/${chatId}/messages${q}`, { cache: "no-store" });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, page: (await res.json()) as Page };
  } catch {
    return { ok: false, status: 0 };
  }
}

/** Open a chat: the newest page (once), then only what is new. */
export async function loadChat(chatId: string): Promise<void> {
  const t = state.threads[chatId];
  if (t && !t.loading && !t.error && !t.removed) return catchUp(chatId);
  patchThread(chatId, () => ({ loading: true, error: undefined }));
  const r = await getPage(chatId, "");
  if (!r.ok) {
    patchThread(chatId, () => ({ loading: false, error: r.status === 404 ? "gone" : "Couldn't load the messages", removed: r.status === 404 }));
    return;
  }
  patchThread(chatId, (cur) => ({ loading: false, messages: merge(cur.messages, r.page.messages), hasMore: r.page.has_more, lastSeq: r.page.last_seq, removed: false }));
}

export async function loadOlder(chatId: string): Promise<void> {
  const t = state.threads[chatId];
  if (!t || t.loadingOlder || !t.hasMore || !t.messages.length) return;
  patchThread(chatId, () => ({ loadingOlder: true }));
  const r = await getPage(chatId, `?before=${t.messages[0].seq}`);
  if (!r.ok) return patchThread(chatId, () => ({ loadingOlder: false }));
  patchThread(chatId, (cur) => ({ loadingOlder: false, messages: merge(r.page.messages, cur.messages), hasMore: r.page.has_more }));
}

const catching = new Map<string, Promise<void>>();
/** Everything after the newest message held (several pages if needed). */
export function catchUp(chatId: string): Promise<void> {
  const busy = catching.get(chatId);
  if (busy) return busy;
  const run = (async () => {
    for (let i = 0; i < 10; i++) {
      const t = state.threads[chatId];
      if (!t || t.loading) return;
      const r = await getPage(chatId, `?after=${newest(t)}&limit=200`);
      if (!r.ok) {
        if (r.status === 404) patchThread(chatId, () => ({ removed: true }));
        return;
      }
      patchThread(chatId, (cur) => ({ messages: merge(cur.messages, r.page.messages), lastSeq: Math.max(cur.lastSeq, r.page.last_seq) }));
      if (!r.page.has_more) return;
    }
  })().finally(() => catching.delete(chatId));
  catching.set(chatId, run);
  return run;
}

/* ---------------- read marks ---------------- */

const readTimers = new Map<string, number>();
/** Read up to `seq` (debounced; only forward). */
export function markRead(chatId: string, seq: number) {
  const c = state.list?.find((x) => x.id === chatId);
  if (c && seq <= c.last_read_seq) return;
  patchSummary(chatId, (x) => ({ ...x, last_read_seq: Math.max(x.last_read_seq, seq), unread: seq >= x.last_seq ? 0 : x.unread, mentioned: seq >= x.last_seq ? false : x.mentioned }));
  window.clearTimeout(readTimers.get(chatId));
  readTimers.set(chatId, window.setTimeout(() => void postJson(`/api/chats/${chatId}/read`, { seq }), 400));
}

/* ---------------- details (members) ---------------- */

export async function loadDetails(chatId: string): Promise<void> {
  try {
    const res = await fetch(`/api/chats/${chatId}`, { cache: "no-store" });
    if (res.status === 404) return patchThread(chatId, () => ({ removed: true }));
    if (!res.ok) return;
    const d = (await res.json()) as { chat: ChatSummary; members: ChatMember[] };
    set((s) => ({ details: { ...s.details, [chatId]: d }, list: s.list && !s.list.some((c) => c.id === chatId) ? sortList([...s.list, d.chat]) : s.list }));
  } catch {
    /* the open chat keeps what it has */
  }
}

/* ---------------- sending ---------------- */

const pendingKey = () => `ft-chat-pending:${state.me ?? ""}`;
function savePending() {
  try {
    const all = Object.values(state.pending).flat();
    if (all.length) localStorage.setItem(pendingKey(), JSON.stringify(all));
    else localStorage.removeItem(pendingKey());
  } catch {
    /* private mode */
  }
}
function setPending(chatId: string, fn: (list: PendingMessage[]) => PendingMessage[]) {
  set((s) => ({ pending: { ...s.pending, [chatId]: fn(s.pending[chatId] ?? []) } }));
  savePending();
}

const queues = new Map<string, Promise<void>>();
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16)));

export function sendMessage(chatId: string, input: { body: string; files: ChatAttachment[]; mentions: string[] }) {
  const p: PendingMessage = { client_id: uuid(), chat_id: chatId, body: input.body, files: input.files, mentions: input.mentions, status: "sending", created_at: new Date().toISOString() };
  setPending(chatId, (l) => [...l, p]);
  enqueue(p);
}

export function retryMessage(chatId: string, clientId: string) {
  const p = state.pending[chatId]?.find((x) => x.client_id === clientId);
  if (!p) return;
  const again = { ...p, status: "sending" as const, error: undefined, retryable: false };
  setPending(chatId, (l) => l.map((x) => (x.client_id === clientId ? again : x)));
  enqueue(again);
}

export function discardMessage(chatId: string, clientId: string) {
  setPending(chatId, (l) => l.filter((x) => x.client_id !== clientId));
}

function enqueue(p: PendingMessage) {
  const prev = queues.get(p.chat_id) ?? Promise.resolve();
  const next = prev.then(() => deliver(p));
  queues.set(p.chat_id, next.catch(() => undefined));
}

async function deliver(p: PendingMessage): Promise<void> {
  const r = await postJson<{ message?: ChatMessage; error?: string }>(
    `/api/chats/${p.chat_id}/messages`,
    { body: p.body, client_id: p.client_id, files: p.files.map((f) => f.id), mentions: p.mentions },
    "POST",
    30_000,
  );
  if (r.ok && r.data?.message) {
    const m = r.data.message;
    received(m);
    setPending(p.chat_id, (l) => l.filter((x) => x.client_id !== p.client_id));
    return;
  }
  const network = r.status === 0 || r.status >= 500 || r.status === 429;
  setPending(p.chat_id, (l) =>
    l.map((x) => (x.client_id === p.client_id ? { ...x, status: "failed", retryable: network, error: network ? "Not sent — will retry when the connection is back" : r.data?.error || "Couldn't send" } : x)),
  );
}

/** Network back: messages that failed for a passing reason go again, in order. */
function retryNetworkFailures() {
  for (const [chatId, list] of Object.entries(state.pending)) for (const p of list) if (p.status === "failed" && p.retryable) retryMessage(chatId, p.client_id);
}

/* ---------------- incoming ---------------- */

/** A message arrived (live, or as the answer to my own send). */
function received(m: ChatMessage) {
  const t = state.threads[m.chat_id];
  if (t && !t.loading) {
    const gap = m.seq > Math.max(newest(t), 0) + 1 && newest(t) > 0;
    patchThread(m.chat_id, (cur) => ({ messages: merge(cur.messages, [m]), lastSeq: Math.max(cur.lastSeq, m.seq) }));
    if (gap) void catchUp(m.chat_id);
  }
  const mine = m.sender_id === state.me;
  // My own message from another tab or device: drop its "sending" copy here too.
  if (mine && m.client_id && state.pending[m.chat_id]?.some((x) => x.client_id === m.client_id)) setPending(m.chat_id, (l) => l.filter((x) => x.client_id !== m.client_id));
  const known = state.list?.some((c) => c.id === m.chat_id);
  if (!known) return void refreshList();
  const reading = state.open === m.chat_id && document.visibilityState === "visible";
  patchSummary(m.chat_id, (c) => ({
    ...c,
    last_seq: Math.max(c.last_seq, m.seq),
    last_message_at: m.created_at,
    sort_at: m.created_at,
    last_message: { body: m.body.slice(0, 160), sender_id: m.sender_id, kind: m.kind, deleted: !!m.deleted_at, files: m.attachments.length, created_at: m.created_at },
    unread: mine || reading || m.kind === "system" ? c.unread : Math.min(99, c.unread + 1),
    mentioned: c.mentioned || (!mine && !reading && !!state.me && m.mentions.includes(state.me)),
    last_read_seq: mine ? Math.max(c.last_read_seq, m.seq) : c.last_read_seq,
  }));
  if (reading && !mine) markRead(m.chat_id, m.seq);
}

function onEvent(e: ChatEvent) {
  switch (e.type) {
    case "message":
      return received(e.message);
    case "read":
      patchSummary(e.chat_id, (c) => ({ ...c, last_read_seq: Math.max(c.last_read_seq, e.seq), unread: e.seq >= c.last_seq ? 0 : c.unread, mentioned: e.seq >= c.last_seq ? false : c.mentioned }));
      return;
    case "chat":
      void refreshList();
      if (state.details[e.chat_id] || state.open === e.chat_id) void loadDetails(e.chat_id);
      if (state.threads[e.chat_id]) void catchUp(e.chat_id);
      return;
    case "removed":
      set((s) => ({ list: s.list?.filter((c) => c.id !== e.chat_id) ?? null }));
      patchThread(e.chat_id, () => ({ removed: true }));
      return;
  }
}

/* ---------------- live connection ---------------- */

let client: RealtimeClient | null = null;
let channel: RealtimeChannel | null = null;
let token: { value: string; exp: number } | null = null;
let pollTimer: number | null = null;
let downSince = 0;
let started = false;

async function freshToken(): Promise<{ url: string; key: string; token: string; expires_at: number } | null> {
  try {
    const res = await fetch("/api/chat/realtime-token", { cache: "no-store" });
    if (!res.ok) return null;
    return ((await res.json()) as { realtime: { url: string; key: string; token: string; expires_at: number } | null }).realtime;
  } catch {
    return null;
  }
}

async function connect() {
  if (!state.me) return;
  set({ status: "connecting" });
  const rt = await freshToken();
  if (!rt) return set({ status: "off" });
  token = { value: rt.token, exp: rt.expires_at };
  client = new RealtimeClient(`${rt.url.replace(/^http/, "ws")}/realtime/v1`, {
    params: { apikey: rt.key },
    heartbeatIntervalMs: 25_000,
    reconnectAfterMs: (tries: number) => [1000, 2000, 5000, 10_000][tries - 1] ?? 15_000,
    // Asked again on every (re)connect and heartbeat: a pass close to expiry is replaced first.
    accessToken: async () => {
      if (!token || token.exp - Date.now() < 5 * 60_000) {
        const next = await freshToken();
        if (next) token = { value: next.token, exp: next.expires_at };
      }
      return token?.value ?? null;
    },
  });
  // The pass goes on BEFORE joining: otherwise the first join goes with the public key alone and is refused.
  await client.setAuth();
  channel = client.channel(`user:${state.me}`, { config: { private: true, broadcast: { self: false, ack: false } } });
  channel.on("broadcast", { event: "chat" }, (msg: { payload?: unknown }) => {
    if (msg?.payload && typeof msg.payload === "object") onEvent(msg.payload as ChatEvent);
  });
  channel.subscribe((status: string) => {
    if (status === "SUBSCRIBED") {
      const wasDown = state.status !== "live";
      set({ status: "live" });
      downSince = 0;
      // Back after a break: fetch what happened meanwhile.
      if (wasDown) resync();
    } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
      if (state.status === "live") downSince = Date.now();
      set({ status: "offline" });
    }
  });
}

/** The list and the open chat, caught up from the server. */
function resync() {
  void refreshList();
  if (state.open) void catchUp(state.open);
}

/** Start chat for the signed-in person (once per tab): the list (for the badge), the live channel, the safety poll. */
export function startChat(me: string) {
  if (started && state.me === me) return;
  started = true;
  let restored: Record<string, PendingMessage[]> = {};
  try {
    const raw = JSON.parse(localStorage.getItem(`ft-chat-pending:${me}`) || "[]") as PendingMessage[];
    for (const p of Array.isArray(raw) ? raw : []) (restored[p.chat_id] ??= []).push({ ...p, status: "failed", retryable: true, error: "Not sent yet — sending…" });
  } catch {
    restored = {};
  }
  set({ me, pending: restored });
  void refreshList();
  void connect();
  // Messages left unsent by a closed tab go again (the server stores each once).
  window.setTimeout(retryNetworkFailures, 1500);
  window.addEventListener("online", () => {
    retryNetworkFailures();
    resync();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") resync();
  });
  // While the live channel is down (or not set up), poll: the list every 20 s, the open chat with it.
  pollTimer = window.setInterval(() => {
    if (document.visibilityState !== "visible") return;
    if (state.status === "live") return;
    if (state.status === "offline" && downSince && Date.now() - downSince < 15_000) return;
    resync();
  }, 20_000);
}

export function stopChat() {
  if (pollTimer) window.clearInterval(pollTimer);
  void channel?.unsubscribe();
  client?.disconnect();
  client = channel = null;
  started = false;
}

/* ---------------- the chat open in front ---------------- */

let viewingTimer: number | null = null;
/** The chat on screen (null when none): read marks, no push for it while it's in front. */
export function setOpenChat(chatId: string | null) {
  if (state.open === chatId) return;
  const prev = state.open;
  set({ open: chatId });
  if (viewingTimer) window.clearInterval(viewingTimer);
  viewingTimer = null;
  if (prev) void postJson(`/api/chats/${prev}/viewing`, { on: false });
  if (!chatId) return;
  const ping = () => {
    if (document.visibilityState === "visible" && document.hasFocus()) void postJson(`/api/chats/${chatId}/viewing`, { on: true });
  };
  ping();
  viewingTimer = window.setInterval(ping, 30_000);
}
