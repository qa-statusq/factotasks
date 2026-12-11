"use client";

import { useSyncExternalStore } from "react";
import { RealtimeClient, type RealtimeChannel } from "@supabase/realtime-js";
import { postJson, deleteJson } from "@/lib/http";
import type { ChatAttachment, ChatEvent, ChatExtras, ChatMember, ChatMessage, ChatSummary, ChatQuote } from "@/lib/chat/types";
import { reportClientError } from "@/components/error-reporter";
import type { TaskSuggestion } from "@/lib/chat/task-suggest";
import { cleanQuickReplies, DEFAULT_QUICK_REPLIES } from "@/lib/chat/quick-replies";

/**
 * Chat in the browser: one store per tab. The server is the source of truth; the live channel only makes
 * it instant. Every message carries its chat's number (seq), so a jump, a reconnect or a tab coming back
 * fetches exactly what is missing. Sends are queued per chat (they keep their order), shown at once, and
 * retried with the same client id — the server stores a message once however often it is sent.
 */

export type LiveStatus = "off" | "connecting" | "live" | "offline";
export type Presence = "online" | "away";

export interface PendingMessage {
  client_id: string;
  chat_id: string;
  body: string;
  files: ChatAttachment[];
  mentions: string[];
  mention_all?: boolean;
  /** A thread reply (and whether it is also shown in the chat). */
  parent_id?: string | null;
  also?: boolean;
  /** The message this one quotes. */
  reply_to?: ChatQuote | null;
  status: "sending" | "failed";
  error?: string;
  /** A network failure: retried when the connection is back. */
  retryable?: boolean;
  created_at: string;
}

export interface ChatThreadState {
  messages: ChatMessage[];
  hasMore: boolean;
  /** Opened at an older message (search, pin): newer ones are still to load. */
  hasNewer: boolean;
  loading: boolean;
  loadingOlder: boolean;
  loadingNewer: boolean;
  /** The chat's newest number the server reported (gap check). */
  lastSeq: number;
  /** A message to scroll to and flash (jump). */
  focus?: { seq: number; at: number };
  removed?: boolean;
  error?: string;
}

export interface ReplyThreadState {
  root: ChatMessage | null;
  replies: ChatMessage[];
  loading: boolean;
  error?: string;
}

interface State {
  me: string | null;
  list: ChatSummary[] | null;
  listError: boolean;
  threads: Record<string, ChatThreadState>;
  /** Thread replies by root message id. */
  replies: Record<string, ReplyThreadState>;
  pending: Record<string, PendingMessage[]>;
  details: Record<string, { chat: ChatSummary; members: ChatMember[]; extras?: ChatExtras }>;
  /** Who is typing where: chat → person → { until, thread root }. */
  typing: Record<string, Record<string, { until: number; parent: string | null }>>;
  /** People with the panel open (online) or in a background tab (away). */
  presence: Record<string, Presence>;
  status: LiveStatus;
  /** The chat open in front (visible tab), if any. */
  /** Chats on screen in front (the Chat page's, the quick chat windows'). */
  open: string[];
}

const EMPTY: State = { me: null, list: null, listError: false, threads: {}, replies: {}, pending: {}, details: {}, typing: {}, presence: {}, status: "off", open: [] };
let state: State = EMPTY;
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
export const chatState = () => state;

/* ---------------- list ---------------- */

const isMuted = (c: ChatSummary) => c.notify === "none" || (!!c.muted_until && Date.parse(c.muted_until) > Date.now());
/** Unread messages that count for the badge: muted chats only when they mention me. */
export const unreadTotal = (list: ChatSummary[] | null) => (list ?? []).reduce((n, c) => n + (isMuted(c) && !c.mentioned ? 0 : c.unread), 0);
export const chatIsMuted = isMuted;
/** Muted for a while (muted_until still ahead). */
export const mutedNow = (c: ChatSummary) => !!c.muted_until && Date.parse(c.muted_until) > Date.now();
/** In the chat's own list: top-level messages and thread replies also sent to the chat. */
export const inMainList = (m: Pick<ChatMessage, "parent_id" | "also_in_chat">) => !m.parent_id || !!m.also_in_chat;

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
      // A setting still being saved wins over a list fetched before the save landed (no flicker back).
      set({ list: sortList(data.chats.map((c) => (overrides[c.id] ? { ...c, ...overrides[c.id] } : c))), listError: false });
      // This device now has every chat up to its newest message: say so (the senders' ticks turn double).
      for (const c of data.chats) if (c.last_seq > 0) ackDelivered(c.id, c.last_seq);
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

const blankThread = (): ChatThreadState => ({ messages: [], hasMore: false, hasNewer: false, loading: true, loadingOlder: false, loadingNewer: false, lastSeq: 0 });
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
  for (const m of add) if (inMainList(m)) bySeq.set(m.seq, m);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}
const newest = (t: ChatThreadState) => (t.messages.length ? t.messages[t.messages.length - 1].seq : 0);

type Page = { messages: ChatMessage[]; has_more: boolean; has_newer?: boolean; last_seq: number };
async function getJson<T>(url: string): Promise<{ ok: true; data: T } | { ok: false; status: number }> {
  try {
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, data: (await res.json()) as T };
  } catch {
    return { ok: false, status: 0 };
  }
}
const getPage = (chatId: string, q: string) => getJson<Page>(`/api/chats/${chatId}/messages${q}`);

/**
 * A chat's window generation: a jump or a fresh open replaces the window, and any page asked for before
 * (open, catch-up, older, newer) is dropped when it lands — merged in, it would leave a silent gap.
 */
const gens = new Map<string, number>();
const genOf = (chatId: string) => gens.get(chatId) ?? 0;
const bumpGen = (chatId: string) => {
  const g = genOf(chatId) + 1;
  gens.set(chatId, g);
  return g;
};

/** Open a chat: the newest page (once), then only what is new. `fresh` drops a jumped-to window first. */
export async function loadChat(chatId: string, fresh = false): Promise<void> {
  const t = state.threads[chatId];
  if (t && !fresh && !t.loading && !t.error && !t.removed) return t.hasNewer ? undefined : catchUp(chatId);
  const g = fresh ? bumpGen(chatId) : genOf(chatId);
  patchThread(chatId, () => ({ loading: true, error: undefined, ...(fresh ? { loadingOlder: false, loadingNewer: false } : {}) }));
  const r = await getPage(chatId, "");
  if (genOf(chatId) !== g) return; // a jump (or another fresh open) replaced the window meanwhile
  if (!r.ok) {
    patchThread(chatId, () => ({ loading: false, error: r.status === 404 ? "gone" : "Couldn't load the messages", removed: r.status === 404 }));
    return;
  }
  // A fresh window: pages asked for before it (or while it loaded) no longer fit it.
  if (fresh) bumpGen(chatId);
  patchThread(chatId, (cur) => ({ loading: false, messages: fresh ? r.data.messages.filter(inMainList) : merge(cur.messages, r.data.messages), hasMore: r.data.has_more, hasNewer: false, lastSeq: r.data.last_seq, removed: false, focus: fresh ? undefined : cur.focus }));
}

/** Open a chat at one message (search result, pinned message), flashing it. */
/** Pointer resting on a chat in the list: fetch it now, so opening it shows the messages at once. */
export function prefetchChat(chatId: string): void {
  if (!state.threads[chatId]) void loadChat(chatId);
  if (!state.details[chatId]) void loadDetails(chatId);
}

export async function jumpTo(chatId: string, seq: number): Promise<void> {
  const t = state.threads[chatId];
  if (t && !t.loading && t.messages.some((m) => m.seq === seq)) {
    patchThread(chatId, () => ({ focus: { seq, at: Date.now() } }));
    return;
  }
  const g = bumpGen(chatId);
  patchThread(chatId, () => ({ loading: true, error: undefined, loadingOlder: false, loadingNewer: false }));
  const r = await getPage(chatId, `?around=${seq}`);
  if (genOf(chatId) !== g) return; // a later jump / fresh open wins
  if (!r.ok) {
    patchThread(chatId, () => ({ loading: false, error: r.status === 404 ? "gone" : "Couldn't load the messages", removed: r.status === 404 }));
    return;
  }
  bumpGen(chatId); // pages asked for while this loaded belong to the old window
  const messages = r.data.messages.filter(inMainList);
  // A thread-only reply isn't in the list: no focus then, or it would sit unconsumed and skip the next open's scroll.
  const focus = messages.some((m) => m.seq === seq) ? { seq, at: Date.now() } : undefined;
  patchThread(chatId, () => ({ loading: false, messages, hasMore: r.data.has_more, hasNewer: !!r.data.has_newer, lastSeq: r.data.last_seq, focus }));
}

export async function loadOlder(chatId: string): Promise<void> {
  const t = state.threads[chatId];
  if (!t || t.loading || t.loadingOlder || !t.hasMore || !t.messages.length) return;
  const g = genOf(chatId);
  patchThread(chatId, () => ({ loadingOlder: true }));
  const r = await getPage(chatId, `?before=${t.messages[0].seq}`);
  if (genOf(chatId) !== g) return; // the window was replaced (its flag was reset with it)
  if (!r.ok) return patchThread(chatId, () => ({ loadingOlder: false }));
  patchThread(chatId, (cur) => ({ loadingOlder: false, messages: merge(r.data.messages, cur.messages), hasMore: r.data.has_more }));
}

/**
 * A long chat keeps at most ~300 messages on the page: once it grows past that while you're at the newest
 * messages, the oldest are let go (they load again when you scroll up), so the page stays light all day.
 */
export const CHAT_KEEP = 300;
export function trimThread(chatId: string): void {
  const t = state.threads[chatId];
  if (!t || t.loadingOlder || t.hasNewer || t.messages.length <= CHAT_KEEP + 60) return;
  patchThread(chatId, (cur) => ({ messages: cur.messages.slice(-CHAT_KEEP), hasMore: true }));
}

/** A jump is shown once: the conversation clears it after scrolling there, so reopening the chat doesn't flash it again. */
export function consumeFocus(chatId: string): void {
  if (state.threads[chatId]?.focus) patchThread(chatId, () => ({ focus: undefined }));
}

/** After a jump: the next page of newer messages (until the newest is reached). */
export async function loadNewer(chatId: string): Promise<void> {
  const t = state.threads[chatId];
  if (!t || t.loading || t.loadingNewer || !t.hasNewer) return;
  const g = genOf(chatId);
  patchThread(chatId, () => ({ loadingNewer: true }));
  const r = await getPage(chatId, `?after=${newest(t)}&limit=50`);
  if (genOf(chatId) !== g) return;
  if (!r.ok) return patchThread(chatId, () => ({ loadingNewer: false }));
  patchThread(chatId, (cur) => ({ loadingNewer: false, messages: merge(cur.messages, r.data.messages), hasNewer: r.data.has_more, lastSeq: Math.max(cur.lastSeq, r.data.last_seq) }));
}

const catching = new Map<string, Promise<void>>();
/** Everything after the newest message held (several pages if needed). */
export function catchUp(chatId: string): Promise<void> {
  const busy = catching.get(chatId);
  if (busy) return busy;
  const run = (async () => {
    for (let i = 0; i < 10; i++) {
      const t = state.threads[chatId];
      if (!t || t.loading || t.hasNewer) return;
      const g = genOf(chatId);
      const r = await getPage(chatId, `?after=${newest(t)}&limit=200`);
      if (genOf(chatId) !== g) return;
      if (!r.ok) {
        if (r.status === 404) patchThread(chatId, () => ({ removed: true }));
        return;
      }
      patchThread(chatId, (cur) => ({ messages: merge(cur.messages, r.data.messages), lastSeq: Math.max(cur.lastSeq, r.data.last_seq) }));
      if (!r.data.has_more) return;
    }
  })().finally(() => catching.delete(chatId));
  catching.set(chatId, run);
  return run;
}

/* ---------------- threads ---------------- */

function patchReplies(rootId: string, fn: (t: ReplyThreadState) => Partial<ReplyThreadState>) {
  set((s) => {
    const t = s.replies[rootId] ?? { root: null, replies: [], loading: true };
    return { replies: { ...s.replies, [rootId]: { ...t, ...fn(t) } } };
  });
}
const mergeReplies = (into: ChatMessage[], add: ChatMessage[]) => {
  const bySeq = new Map(into.map((m) => [m.seq, m]));
  for (const m of add) bySeq.set(m.seq, m);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
};

/** Open a thread: its root and replies (then only what is new). */
export async function loadThread(chatId: string, rootId: string): Promise<void> {
  const t = state.replies[rootId];
  const after = t && !t.loading && !t.error && t.replies.length ? `&after=${t.replies[t.replies.length - 1].seq}` : "";
  if (!t || t.error) patchReplies(rootId, () => ({ loading: true, error: undefined }));
  const r = await getJson<{ root: ChatMessage; replies: ChatMessage[] }>(`/api/chats/${chatId}/messages?thread=${rootId}${after}`);
  if (!r.ok) return patchReplies(rootId, () => ({ loading: false, error: r.status === 404 || r.status === 410 ? "This message was removed" : "Couldn't load the thread" }));
  patchReplies(rootId, (cur) => ({ loading: false, root: r.data.root, replies: mergeReplies(cur.replies, r.data.replies) }));
}

/* ---------------- read marks ---------------- */

const readTimers = new Map<string, number>();
/** Read up to `seq` — the newest message in the open chat is on screen (debounced; only forward). */
export function markRead(chatId: string, seq: number) {
  const c = state.list?.find((x) => x.id === chatId);
  if (c && seq <= c.last_read_seq && !c.unread && !c.mentioned) return;
  patchSummary(chatId, (x) => ({ ...x, last_read_seq: Math.max(x.last_read_seq, seq), unread: 0, mentioned: false }));
  window.clearTimeout(readTimers.get(chatId));
  readTimers.set(chatId, window.setTimeout(() => void postJson(`/api/chats/${chatId}/read`, { seq }), 400));
}

/* ---------------- delivered (054) ---------------- */

/**
 * "This device received chat X up to seq": batched (one request per ~1.5 s at most), each mark sent once per
 * tab. The server answers {off: true} before 054 is run: then nothing more is sent this session.
 */
const acked = new Map<string, number>();
const ackQueue = new Map<string, number>();
let ackTimer = 0;
let ackOff = false;
function ackDelivered(chatId: string, seq: number) {
  if (ackOff || !state.me || seq <= (acked.get(chatId) ?? 0)) return;
  acked.set(chatId, seq);
  ackQueue.set(chatId, seq);
  if (!ackTimer) ackTimer = window.setTimeout(flushAcks, 1500);
}
async function flushAcks() {
  ackTimer = 0;
  if (!ackQueue.size) return;
  const marks = [...ackQueue].map(([chat_id, seq]) => ({ chat_id, seq }));
  ackQueue.clear();
  const r = await postJson<{ off?: boolean }>("/api/chat/delivered", { marks }, "POST", 10_000);
  if (r.data?.off) ackOff = true;
  else if (!r.ok && r.status !== 403) for (const m of marks) if ((acked.get(m.chat_id) ?? 0) === m.seq) acked.delete(m.chat_id); // try again next time
}

/* ---------------- monitoring ---------------- */

/** Live connection drops in the last 5 minutes; 5 or more = a reconnect storm, reported once per 10 minutes. */
const drops: number[] = [];
let stormReportedAt = 0;
function noteDrop() {
  const now = Date.now();
  drops.push(now);
  while (drops.length && now - drops[0] > 300_000) drops.shift();
  if (drops.length >= 5 && now - stormReportedAt > 600_000) {
    stormReportedAt = now;
    reportClientError(new Error(`Chat live connection dropped ${drops.length} times in 5 minutes`), "chat.reconnect-storm");
  }
}

/* ---------------- my settings for a chat (instant) ---------------- */

type ChatSettings = Partial<Pick<ChatSummary, "notify" | "muted_until" | "pinned_at">>;
type SettingsPatch = { notify?: ChatSummary["notify"]; muted_until?: string | null; pinned?: boolean };
/** Settings shown before the server has them: kept until every save for that chat has landed. */
const overrides: Record<string, ChatSettings> = {};
/** One save at a time per chat; taps made meanwhile are merged and sent next (the last choice wins, in order). */
const saving: Record<string, { queued: SettingsPatch | null; waiters: ((d: Done) => void)[] } | undefined> = {};

function applySettings(chatId: string, p: ChatSettings) {
  set((s) => ({
    list: s.list ? sortList(s.list.map((c) => (c.id === chatId ? { ...c, ...p } : c))) : s.list,
    details: s.details[chatId] ? { ...s.details, [chatId]: { ...s.details[chatId], chat: { ...s.details[chatId].chat, ...p } } } : s.details,
  }));
}

async function saveSettings(chatId: string, p: SettingsPatch): Promise<Done> {
  try {
    const res = await fetch(`/api/chats/${chatId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(p) });
    if (res.ok) return { ok: true };
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    return { ok: false, error: body?.error || "Couldn't save — try again" };
  } catch {
    return { ok: false, error: "No connection — the setting wasn't saved" };
  }
}

/**
 * Notifications / mute / pin: shown at once, saved behind it. Quick taps in a row are saved one after
 * another (merged), so the server ends on the last choice; if a save fails the chat goes back to what
 * the server has and the caller hears why.
 */
export function updateChatSettings(chatId: string, p: SettingsPatch): Promise<Done> {
  const local: ChatSettings = {};
  if (p.notify !== undefined) local.notify = p.notify;
  if (p.muted_until !== undefined) local.muted_until = p.muted_until;
  if (p.pinned !== undefined) local.pinned_at = p.pinned ? new Date().toISOString() : null;
  overrides[chatId] = { ...overrides[chatId], ...local };
  applySettings(chatId, local);
  return new Promise<Done>((resolve) => {
    const q = saving[chatId];
    if (q) {
      q.queued = { ...q.queued, ...p };
      q.waiters.push(resolve);
      return;
    }
    const slot = { queued: null as SettingsPatch | null, waiters: [resolve] };
    saving[chatId] = slot;
    void (async () => {
      let next: SettingsPatch | null = p;
      let done: Done = { ok: true };
      while (next) {
        const waiters = slot.waiters.splice(0);
        done = await saveSettings(chatId, next);
        waiters.forEach((w) => w(done));
        if (!done.ok) {
          slot.waiters.splice(0).forEach((w) => w(done));
          break;
        }
        next = slot.queued;
        slot.queued = null;
      }
      saving[chatId] = undefined;
      delete overrides[chatId];
      if (!done.ok) {
        void refreshList();
        void loadDetails(chatId);
      }
    })();
  });
}

/* ---------------- details (members) ---------------- */

export async function loadDetails(chatId: string): Promise<void> {
  try {
    const res = await fetch(`/api/chats/${chatId}`, { cache: "no-store" });
    if (res.status === 404) return patchThread(chatId, () => ({ removed: true }));
    if (!res.ok) return;
    const d = (await res.json()) as { chat: ChatSummary; members: ChatMember[]; extras?: ChatExtras };
    if (overrides[chatId]) d.chat = { ...d.chat, ...overrides[chatId] };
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

export function sendMessage(chatId: string, input: { body: string; files: ChatAttachment[]; mentions: string[]; mentionAll?: boolean; parentId?: string | null; also?: boolean; replyTo?: ChatQuote | null }) {
  const p: PendingMessage = {
    client_id: uuid(),
    chat_id: chatId,
    body: input.body,
    files: input.files,
    mentions: input.mentions,
    mention_all: input.mentionAll,
    parent_id: input.parentId ?? null,
    also: !!input.parentId && !!input.also,
    reply_to: input.replyTo ?? null,
    status: "sending",
    created_at: new Date().toISOString(),
  };
  setPending(chatId, (l) => [...l, p]);
  enqueue(p);
  clearTyping(chatId, state.me);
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
    { body: p.body, client_id: p.client_id, files: p.files.map((f) => f.id), mentions: p.mentions, mention_all: !!p.mention_all, parent_id: p.parent_id ?? null, also: !!p.also, reply_to: p.reply_to?.id ?? null },
    "POST",
    30_000,
  );
  if (r.ok && r.data?.message) {
    received(r.data.message);
    setPending(p.chat_id, (l) => l.filter((x) => x.client_id !== p.client_id));
    return;
  }
  const network = r.status === 0 || r.status >= 500 || r.status === 429;
  // The server failing a send (not a dropped connection, not a refusal like "too long") reaches the error log.
  if (r.status >= 500) reportClientError(new Error(`Chat send failed (${r.status})`), "chat.send");
  setPending(p.chat_id, (l) =>
    l.map((x) => (x.client_id === p.client_id ? { ...x, status: "failed", retryable: network, error: network ? "Not sent — will retry when the connection is back" : r.data?.error || "Couldn't send" } : x)),
  );
}

/** Network back: messages that failed for a passing reason go again, in order. */
function retryNetworkFailures() {
  for (const [chatId, list] of Object.entries(state.pending)) for (const p of list) if (p.status === "failed" && p.retryable) retryMessage(chatId, p.client_id);
}

/* ---------------- changing a message ---------------- */

type Done = { ok: true } | { ok: false; error: string };
async function change(url: string, body: unknown, method: "POST" | "PATCH" | "DELETE"): Promise<Done> {
  const r = method === "DELETE" ? await deleteJson<{ message?: ChatMessage; error?: string }>(url) : await postJson<{ message?: ChatMessage; error?: string }>(url, body, method);
  if (r.ok && r.data?.message) {
    applyMessage(r.data.message);
    return { ok: true };
  }
  return { ok: false, error: r.data?.error || (r.status === 0 ? "You're offline — try again" : "Couldn't save — try again") };
}

/** The message as this tab holds it (chat page or an open thread). */
function findMessage(chatId: string, msgId: string): ChatMessage | null {
  const inChat = state.threads[chatId]?.messages.find((x) => x.id === msgId);
  if (inChat) return inChat;
  for (const r of Object.values(state.replies)) {
    if (r.root?.id === msgId) return r.root;
    const hit = r.replies.find((x) => x.id === msgId);
    if (hit) return hit;
  }
  return null;
}

/**
 * Edit / delete / pin show at once; the server's copy replaces it when it answers, and a refusal puts
 * the message back as it was. (Files of a deleted message are removed on the server afterwards.)
 */
async function optimistic(chatId: string, msgId: string, next: (m: ChatMessage) => ChatMessage, url: string, body: unknown, method: "POST" | "PATCH" | "DELETE"): Promise<Done> {
  const before = findMessage(chatId, msgId);
  if (before) applyMessage(next(before));
  const done = await change(url, body, method);
  if (!done.ok && before) applyMessage(before);
  return done;
}

export const editMessage = (chatId: string, msgId: string, body: string, mentions: string[]) =>
  optimistic(chatId, msgId, (m) => ({ ...m, body, mentions, edited_at: new Date().toISOString() }), `/api/chats/${chatId}/messages/${msgId}`, { body, mentions }, "PATCH");
export const deleteMessage = (chatId: string, msgId: string) =>
  optimistic(chatId, msgId, (m) => ({ ...m, body: "", attachments: [], reactions: [], mentions: [], task_numbers: [], pinned_at: null, pinned_by: null, deleted_at: new Date().toISOString() }), `/api/chats/${chatId}/messages/${msgId}`, null, "DELETE");
export const pinMessage = (chatId: string, msgId: string, on: boolean) =>
  optimistic(chatId, msgId, (m) => ({ ...m, pinned_at: on ? new Date().toISOString() : null, pinned_by: on ? state.me : null }), `/api/chats/${chatId}/messages/${msgId}/pin`, { on }, "POST");

/** Toggle a reaction: shown at once, then the server's answer. */
export async function toggleReaction(chatId: string, m: ChatMessage, emoji: string): Promise<Done> {
  const me = state.me;
  if (!me) return { ok: false, error: "Not signed in" };
  const has = m.reactions.some((r) => r.emoji === emoji && r.user_ids.includes(me));
  const reactions = has
    ? m.reactions.map((r) => (r.emoji === emoji ? { ...r, user_ids: r.user_ids.filter((u) => u !== me) } : r)).filter((r) => r.user_ids.length)
    : m.reactions.some((r) => r.emoji === emoji)
      ? m.reactions.map((r) => (r.emoji === emoji ? { ...r, user_ids: [...r.user_ids, me] } : r))
      : [...m.reactions, { emoji, user_ids: [me] }];
  applyMessage({ ...m, reactions });
  const done = await change(`/api/chats/${chatId}/messages/${m.id}/reactions`, { emoji }, "POST");
  if (!done.ok) applyMessage(m);
  return done;
}

/* ---------------- typing ---------------- */

let typingSentAt = 0;
let typingChat = "";
/** I'm typing (sent at most every 3 s). */
export function sendTyping(chatId: string, parentId: string | null) {
  const now = Date.now();
  if (typingChat === chatId && now - typingSentAt < 3000) return;
  typingSentAt = now;
  typingChat = chatId;
  void postJson(`/api/chats/${chatId}/typing`, { parent_id: parentId }, "POST", 5000);
}
function clearTyping(chatId: string, userId: string | null) {
  if (!userId) return;
  if (userId === state.me) typingSentAt = 0;
  if (!state.typing[chatId]?.[userId]) return;
  set((s) => {
    const rest = { ...(s.typing[chatId] ?? {}) };
    delete rest[userId];
    return { typing: { ...s.typing, [chatId]: rest } };
  });
}
function sweepTyping() {
  const now = Date.now();
  let changed = false;
  const next: State["typing"] = {};
  for (const [chat, people] of Object.entries(state.typing)) {
    const keep = Object.fromEntries(Object.entries(people).filter(([, v]) => v.until > now));
    if (Object.keys(keep).length !== Object.keys(people).length) changed = true;
    next[chat] = keep;
  }
  if (changed) set({ typing: next });
}

/* ---------------- incoming ---------------- */

/** A changed message (edit, delete, reaction, pin, thread count) replaces its copies wherever they are. */
function applyMessage(m: ChatMessage) {
  set((s) => {
    const patch: Partial<State> = {};
    const t = s.threads[m.chat_id];
    if (t && t.messages.some((x) => x.id === m.id)) {
      // Replies quoting this message follow its edit / delete too.
      const q = { body: m.deleted_at ? "" : m.body.slice(0, 160), deleted: !!m.deleted_at, files: m.deleted_at ? 0 : m.attachments.length, mime: m.deleted_at ? null : (m.attachments[0]?.mime ?? null) };
      patch.threads = {
        ...s.threads,
        [m.chat_id]: { ...t, messages: t.messages.map((x) => (x.id === m.id ? m : x.reply_to?.id === m.id ? { ...x, reply_to: { ...x.reply_to, ...q } } : x)) },
      };
    }
    const asRoot = s.replies[m.id];
    const asReply = m.parent_id ? s.replies[m.parent_id] : undefined;
    if (asRoot || asReply) {
      const replies = { ...s.replies };
      if (asRoot) replies[m.id] = { ...asRoot, root: m };
      if (asReply && m.parent_id) replies[m.parent_id] = { ...asReply, replies: asReply.replies.map((x) => (x.id === m.id ? m : x)) };
      patch.replies = replies;
    }
    // The list's preview follows the chat's newest message.
    if (s.list && inMainList(m)) {
      const c = s.list.find((x) => x.id === m.chat_id);
      if (c?.last_message && c.last_message.created_at === m.created_at && c.last_message.sender_id === m.sender_id) {
        patch.list = s.list.map((x) => (x.id === m.chat_id ? { ...x, last_message: { ...c.last_message!, body: m.body.slice(0, 160), deleted: !!m.deleted_at, files: m.attachments.length } } : x));
      }
    }
    return patch;
  });
}

/** A message arrived (live, or as the answer to my own send). */
function received(m: ChatMessage) {
  const mine = m.sender_id === state.me;
  // My own message from another tab or device: drop its "sending" copy here too.
  if (mine && m.client_id && state.pending[m.chat_id]?.some((x) => x.client_id === m.client_id)) setPending(m.chat_id, (l) => l.filter((x) => x.client_id !== m.client_id));
  if (m.sender_id) clearTyping(m.chat_id, m.sender_id);
  // A thread reply goes to its thread (if open); the root's count comes as an update.
  if (m.parent_id && state.replies[m.parent_id]) patchReplies(m.parent_id, (cur) => ({ replies: mergeReplies(cur.replies, [m]) }));
  if (!inMainList(m)) return;

  const t = state.threads[m.chat_id];
  if (t && !t.loading && !t.hasNewer) {
    const gap = newest(t) > 0 && m.seq > newest(t) + 1;
    patchThread(m.chat_id, (cur) => ({ messages: merge(cur.messages, [m]), lastSeq: Math.max(cur.lastSeq, m.seq) }));
    if (gap) void catchUp(m.chat_id);
  } else if (t) patchThread(m.chat_id, (cur) => ({ lastSeq: Math.max(cur.lastSeq, m.seq) }));
  const known = state.list?.some((c) => c.id === m.chat_id);
  if (!known) return void refreshList();
  const reading = state.open.includes(m.chat_id) && document.visibilityState === "visible" && !t?.hasNewer;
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
}

function onEvent(e: ChatEvent) {
  switch (e.type) {
    case "message":
      if (e.message.sender_id && e.message.sender_id !== state.me) ackDelivered(e.chat_id, e.seq);
      return received(e.message);
    case "delivered":
      if (e.user_id !== state.me)
        set((s) => {
          const d = s.details[e.chat_id];
          if (!d) return {};
          return { details: { ...s.details, [e.chat_id]: { ...d, members: d.members.map((m) => (m.id === e.user_id ? { ...m, last_delivered_seq: Math.max(m.last_delivered_seq ?? 0, e.seq) } : m)) } } };
        });
      return;
    case "update":
      return applyMessage(e.message);
    case "read":
      if (e.user_id && e.user_id !== state.me) {
        // Someone else read: their "Seen" moves.
        set((s) => {
          const d = s.details[e.chat_id];
          if (!d) return {};
          return { details: { ...s.details, [e.chat_id]: { ...d, members: d.members.map((m) => (m.id === e.user_id ? { ...m, last_read_seq: Math.max(m.last_read_seq, e.seq), last_read_at: e.seq > m.last_read_seq ? (e.at ?? new Date().toISOString()) : m.last_read_at } : m)) } } };
        });
        return;
      }
      patchSummary(e.chat_id, (c) => (e.seq >= c.last_read_seq ? { ...c, last_read_seq: e.seq, unread: e.seq >= c.last_seq ? 0 : c.unread, mentioned: e.seq >= c.last_seq ? false : c.mentioned } : c));
      if (e.seq < (state.list?.find((c) => c.id === e.chat_id)?.last_seq ?? 0)) void refreshList();
      return;
    case "typing":
      set((s) => ({ typing: { ...s.typing, [e.chat_id]: { ...(s.typing[e.chat_id] ?? {}), [e.user_id]: { until: Date.now() + 6000, parent: e.parent_id ?? null } } } }));
      return;
    case "chat":
      void refreshList();
      if (state.details[e.chat_id] || state.open.includes(e.chat_id)) void loadDetails(e.chat_id);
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
let presenceChannel: RealtimeChannel | null = null;
let token: { value: string; exp: number } | null = null;
let pollTimer: number | null = null;
let seenTimer: number | null = null;
let downSince = 0;
let started = false;

type RealtimePass = { url: string; key: string; token: string; expires_at: number };
/** The pass; null = live delivery isn't set up (or chat is closed to me); "failed" = a passing error (tried again). */
async function freshToken(): Promise<RealtimePass | null | "failed"> {
  try {
    const res = await fetch("/api/chat/realtime-token", { cache: "no-store" });
    if (res.status === 401 || res.status === 403) return null;
    if (!res.ok) return "failed";
    return ((await res.json()) as { realtime: RealtimePass | null }).realtime;
  } catch {
    return "failed";
  }
}

/** Live delivery: "none" = not set up (the poll is all there is); a failed pass is retried with backoff. */
let liveSetup: "unknown" | "none" | "yes" = "unknown";
let connecting = false;
let retryAt = 0;
let retryDelay = 20_000;
function scheduleRetry() {
  retryAt = Date.now() + retryDelay;
  retryDelay = Math.min(retryDelay * 2, 5 * 60_000);
}
/** Off because a pass failed (not because live delivery isn't set up): try again once the backoff is over. */
function maybeReconnect(now = false) {
  if (!started || client || connecting || liveSetup === "none" || state.status !== "off") return;
  if (now) retryDelay = 20_000;
  else if (Date.now() < retryAt) return;
  void connect();
}

const myPresence = (): Presence => (document.visibilityState === "visible" ? "online" : "away");

async function connect() {
  if (!state.me || client || connecting) return;
  connecting = true;
  set({ status: "connecting" });
  const rt = await freshToken();
  connecting = false;
  if (!started) return set({ status: "off" }); // stopped meanwhile
  if (rt === "failed") {
    scheduleRetry();
    return set({ status: "off" });
  }
  if (!rt) {
    liveSetup = "none";
    return set({ status: "off" });
  }
  liveSetup = "yes";
  retryDelay = 20_000;
  token = { value: rt.token, exp: rt.expires_at };
  client = new RealtimeClient(`${rt.url.replace(/^http/, "ws")}/realtime/v1`, {
    params: { apikey: rt.key },
    heartbeatIntervalMs: 25_000,
    reconnectAfterMs: (tries: number) => [1000, 2000, 5000, 10_000][tries - 1] ?? 15_000,
    // Asked again on every (re)connect and heartbeat: a pass close to expiry is replaced first.
    accessToken: async () => {
      if (!token || token.exp - Date.now() < 5 * 60_000) {
        const next = await freshToken();
        if (next && next !== "failed") token = { value: next.token, exp: next.expires_at };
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
      // Back after a break: fetch what happened meanwhile, and who is online now.
      if (wasDown) {
        resync(true);
        if (Date.now() - presenceJoinedAt > 5_000) joinPresence();
      }
    } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
      if (state.status === "live") {
        downSince = Date.now();
        noteDrop();
      }
      set({ status: "offline" });
    }
  });

  joinPresence();
}

/**
 * Who's online: everyone with the panel open shares one presence channel (status only, nothing else).
 * Joined again (a fresh list from the server) when this tab comes back to the front after a while or the
 * live connection recovers: a background tab can miss "left" updates, which showed people online long after
 * they had closed the panel, until a reload.
 */
function joinPresence() {
  if (!client || !state.me) return;
  if (presenceChannel) {
    const old = presenceChannel;
    presenceChannel = null;
    void client.removeChannel(old);
  }
  presenceJoinedAt = Date.now();
  presenceChannel = client.channel("presence:team", { config: { private: true, presence: { key: state.me } } });
  presenceChannel.on("presence", { event: "sync" }, () => {
    const all = (presenceChannel?.presenceState() ?? {}) as Record<string, { status?: Presence }[]>;
    const next: Record<string, Presence> = {};
    for (const [id, metas] of Object.entries(all)) next[id] = metas.some((m) => m.status === "online") ? "online" : "away";
    // Someone just went away or closed the panel: their "last seen" is now (the server's copy only arrives on the next load).
    const now = new Date().toISOString();
    const left = Object.keys(state.presence).filter((id) => state.presence[id] === "online" && next[id] !== "online");
    if (left.length) {
      const gone = new Set(left);
      const details: State["details"] = {};
      for (const [cid, d] of Object.entries(state.details)) details[cid] = d.members.some((m) => gone.has(m.id)) ? { ...d, members: d.members.map((m) => (gone.has(m.id) ? { ...m, last_seen_at: now } : m)) } : d;
      set({ presence: next, details });
    } else set({ presence: next });
  });
  presenceChannel.subscribe((status: string) => {
    if (status === "SUBSCRIBED") void presenceChannel?.track({ status: myPresence() });
  });
}
let presenceJoinedAt = 0;
let hiddenSince = 0;

/**
 * The list and the open chat, caught up from the server. `full` (after the live channel was down): also the newest
 * messages again — edits, deletes, reactions and pins sent meanwhile were missed — and the members' read marks.
 */
function resync(full = false) {
  void refreshList();
  for (const open of state.open) void catchUpOpen(open, full);
}

function catchUpOpen(open: string, full: boolean) {
  void catchUp(open).then(async () => {
    if (!full) return;
    const t = state.threads[open];
    if (!t || t.loading || t.hasNewer) return;
    const g = genOf(open);
    const r = await getPage(open, "?limit=50");
    if (r.ok && genOf(open) === g) patchThread(open, (cur) => ({ messages: merge(cur.messages, r.data.messages), lastSeq: Math.max(cur.lastSeq, r.data.last_seq) }));
    void loadDetails(open);
  });
}

const heartbeat = () => {
  if (document.visibilityState === "visible") void postJson("/api/chat/presence", {}, "POST", 8000);
};

// Page listeners at module level, so stopChat can take them off (a restart would add them twice otherwise).
const onOnline = () => {
  retryNetworkFailures();
  resync(true);
  maybeReconnect(true);
};
const onVisibility = () => {
  if (document.visibilityState === "visible") {
    // Back after 30 s+ in the background: take a fresh "who's online" list (joining tracks me as online).
    if (hiddenSince && Date.now() - hiddenSince > 30_000) joinPresence();
    else void presenceChannel?.track({ status: myPresence() });
    hiddenSince = 0;
    resync();
    heartbeat();
  } else {
    hiddenSince = Date.now();
    void presenceChannel?.track({ status: myPresence() });
  }
};
// Closing the tab (or leaving the site): say so at once instead of leaving the server to notice later.
const onPageHide = (e: PageTransitionEvent) => {
  // The chat on screen stops counting as "open" (no push for 45 s otherwise): sent even as the tab goes.
  for (const id of state.open) navigator.sendBeacon?.(`/api/chats/${id}/viewing`, new Blob([JSON.stringify({ on: false })], { type: "application/json" }));
  if (e.persisted) return;
  void presenceChannel?.untrack();
  client?.disconnect();
};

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
  heartbeat();
  // Messages left unsent by a closed tab go again (the server stores each once).
  window.setTimeout(retryNetworkFailures, 1500);
  window.addEventListener("online", onOnline);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onPageHide);
  // While the live channel is down (or not set up), poll: the list every 20 s, the open chat with it.
  pollTimer = window.setInterval(() => {
    sweepTyping();
    if (document.visibilityState !== "visible") return;
    if (state.status === "live") return;
    maybeReconnect(); // a failed pass at start mustn't leave live delivery off for the tab's life
    if (state.status === "offline" && downSince && Date.now() - downSince < 15_000) return;
    resync();
  }, 20_000);
  // Typing hints fade after 6 s; "last seen" is refreshed every 2 minutes while the panel is in front.
  let ticks = 0;
  seenTimer = window.setInterval(() => {
    sweepTyping();
    if (++ticks % 60 === 0) heartbeat();
  }, 2_000);
}

export function stopChat() {
  if (pollTimer) window.clearInterval(pollTimer);
  if (seenTimer) window.clearInterval(seenTimer);
  pollTimer = seenTimer = null;
  window.removeEventListener("online", onOnline);
  document.removeEventListener("visibilitychange", onVisibility);
  window.removeEventListener("pagehide", onPageHide);
  void channel?.unsubscribe();
  void presenceChannel?.unsubscribe();
  client?.disconnect();
  client = channel = presenceChannel = null;
  token = null;
  liveSetup = "unknown";
  retryAt = 0;
  retryDelay = 20_000;
  started = false;
  // Nothing of the old session stays on screen (badge, "open" chats, who's online) until a restart loads it again.
  set({ list: null, listError: false, open: [], typing: {}, presence: {}, status: "off" });
}

/* ---------------- the chat open in front ---------------- */

const openHolds = new Map<string, { n: number; timer: number }>();
/**
 * A chat is on screen in front (the Chat page, a quick chat window): read marks, no push for it while it
 * is. Several can be at once; each holder calls the returned release when it closes or goes to the back.
 */
export function holdOpenChat(chatId: string): () => void {
  const held = openHolds.get(chatId);
  if (held) held.n += 1;
  else {
    const ping = () => {
      if (document.visibilityState === "visible" && document.hasFocus()) void postJson(`/api/chats/${chatId}/viewing`, { on: true });
    };
    ping();
    openHolds.set(chatId, { n: 1, timer: window.setInterval(ping, 30_000) });
    set({ open: [...state.open, chatId] });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const h = openHolds.get(chatId);
    if (!h) return;
    if (--h.n > 0) return;
    window.clearInterval(h.timer);
    openHolds.delete(chatId);
    set({ open: state.open.filter((id) => id !== chatId) });
    void postJson(`/api/chats/${chatId}/viewing`, { on: false });
  };
}

/* ---------------- search ---------------- */

export async function searchMessages(q: string, chatId?: string): Promise<ChatMessage[] | null> {
  const r = await getJson<{ results: ChatMessage[] }>(`/api/chats/search?q=${encodeURIComponent(q)}${chatId ? `&chat=${chatId}` : ""}`);
  return r.ok ? r.data.results : null;
}

export interface ChatFileHit {
  id: string;
  chat_id: string;
  file_name: string;
  mime: string;
  size_bytes: number;
  created_at: string;
  uploaded_by: string | null;
  /** The message it came with (null if that is gone). */
  seq: number | null;
  parent_id: string | null;
  also_in_chat: boolean;
}

/** Files sent in my chats whose name has every word typed. */
export async function searchFiles(q: string): Promise<ChatFileHit[] | null> {
  const r = await getJson<{ files: ChatFileHit[] }>(`/api/chats/search?files=1&q=${encodeURIComponent(q)}`);
  return r.ok ? r.data.files : null;
}

/* ---------------- "Create task?" suggestions ---------------- */

/** The AI's (or the plain) reading of a message as a task: one server call when the chip is clicked. null = couldn't ask. */
export async function suggestTask(chatId: string, messageId: string): Promise<TaskSuggestion | null> {
  const r = await postJson<TaskSuggestion & { error?: string }>("/api/chat/suggest-task", { chat_id: chatId, message_id: messageId }, "POST", 25_000);
  return r.ok && r.data && typeof r.data.title === "string" ? r.data : null;
}

/** Messages whose chip is gone on this device: dismissed, or a task was made from them. Newest kept. */
const SUGGEST_KEY = "ft-chat-task-chips";
const SUGGEST_MAX = 500;
let chipsOff: Set<string> | null = null;
const chipListeners = new Set<() => void>();
function readChipsOff(): Set<string> {
  if (chipsOff) return chipsOff;
  try {
    const raw = JSON.parse(localStorage.getItem(SUGGEST_KEY) ?? "[]");
    chipsOff = new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : []);
  } catch {
    chipsOff = new Set();
  }
  return chipsOff;
}
export function hideTaskChip(messageId: string) {
  const next = new Set(readChipsOff());
  next.add(messageId);
  chipsOff = new Set([...next].slice(-SUGGEST_MAX));
  try {
    localStorage.setItem(SUGGEST_KEY, JSON.stringify([...chipsOff]));
  } catch {
    /* private mode */
  }
  chipListeners.forEach((l) => l());
}
const subscribeChips = (l: () => void) => {
  chipListeners.add(l);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== SUGGEST_KEY) return;
    chipsOff = null;
    l();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    chipListeners.delete(l);
    window.removeEventListener("storage", onStorage);
  };
};
/** Is the chip under this message hidden (dismissed / already made into a task)? */
export function useTaskChipHidden(messageId: string): boolean {
  return useSyncExternalStore(subscribeChips, () => readChipsOff().has(messageId), () => true);
}

/* ---------------- quick replies ---------------- */

/**
 * My quick replies, shared by every composer of the tab. Loaded once from the server (059); without it
 * (or offline) they live in this browser. Saves are the whole list, last one wins.
 */
type QuickState = { list: string[]; loaded: boolean; local: boolean };
const QUICK_KEY = () => `ft-chat-quick-replies:${state.me ?? ""}`;
let quick: QuickState = { list: [...DEFAULT_QUICK_REPLIES], loaded: false, local: false };
let quickLoad: Promise<void> | null = null;
// Counts saves: a load that started before a save mustn't put the older server list back, and a failed save
// rolls back only when no newer save has started since (that one's result decides).
let quickSaveSeq = 0;
const quickListeners = new Set<() => void>();
function setQuick(next: QuickState) {
  quick = next;
  quickListeners.forEach((l) => l());
}
function readLocalQuick(): string[] | null {
  try {
    const raw = localStorage.getItem(QUICK_KEY());
    return raw ? cleanQuickReplies(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}
function writeLocalQuick(list: string[]) {
  try {
    localStorage.setItem(QUICK_KEY(), JSON.stringify(list));
  } catch {
    /* private mode */
  }
}
export function loadQuickReplies(): Promise<void> {
  if (quick.loaded) return Promise.resolve();
  if (quickLoad) return quickLoad;
  const seq = quickSaveSeq;
  quickLoad = (async () => {
    const r = await getJson<{ replies?: string[]; off?: boolean }>("/api/chat/quick-replies");
    const local = readLocalQuick();
    if (seq !== quickSaveSeq) {
      // Saved while this was loading: the saved list is newer than what the server just sent.
      if (r.ok) setQuick({ ...quick, loaded: true, local: quick.local || !!r.data.off });
      return;
    }
    if (r.ok && !r.data.off) {
      const list = cleanQuickReplies(r.data.replies) ?? [...DEFAULT_QUICK_REPLIES];
      setQuick({ list, loaded: true, local: false });
      writeLocalQuick(list);
    } else setQuick({ list: local ?? [...DEFAULT_QUICK_REPLIES], loaded: r.ok, local: r.ok });
  })().finally(() => {
    quickLoad = null;
  });
  return quickLoad;
}
/** Save the whole list (add / edit / delete / reorder). The screen changes at once; a refusal rolls back. */
export async function saveQuickReplies(list: string[]): Promise<Done> {
  const clean = cleanQuickReplies(list) ?? [];
  const before = quick;
  const seq = ++quickSaveSeq;
  setQuick({ ...quick, list: clean });
  writeLocalQuick(clean);
  if (quick.local) return { ok: true };
  const r = await postJson<{ replies?: string[]; off?: boolean; error?: string }>("/api/chat/quick-replies", { replies: clean }, "PUT", 10_000);
  if (r.ok) {
    if (r.data?.off) setQuick({ ...quick, local: true });
    return { ok: true };
  }
  if (seq === quickSaveSeq) {
    setQuick({ ...quick, list: before.list });
    writeLocalQuick(before.list);
  }
  return { ok: false, error: r.data?.error || "Couldn't save your quick replies — try again" };
}
const subscribeQuick = (l: () => void) => {
  quickListeners.add(l);
  return () => void quickListeners.delete(l);
};
export function useQuickReplies(): QuickState {
  return useSyncExternalStore(subscribeQuick, () => quick, () => quick);
}
