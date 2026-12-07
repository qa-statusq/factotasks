/** Chat shapes shared by the server and the browser (049). */

import type { Priority, TaskStatus } from "@/lib/domain";

export type ChatKind = "dm" | "group" | "app";
export type ChatRole = "owner" | "admin" | "member";
export type ChatNotify = "all" | "mentions" | "none";

export interface ChatPerson {
  id: string;
  first_name: string | null;
  last_name: string | null;
  color: string;
  is_active: boolean;
  title?: string | null;
  /** When they last had the panel open (any page). */
  last_seen_at?: string | null;
}

export interface ChatSummary {
  id: string;
  kind: ChatKind;
  app_id: string | null;
  /** Group name, or the app's name; null for a one-to-one chat (use `other`). */
  title: string | null;
  color: string;
  icon_url: string | null;
  last_seq: number;
  last_message_at: string | null;
  sort_at: string;
  archived_at: string | null;
  role: ChatRole;
  last_read_seq: number;
  notify: ChatNotify;
  muted_until: string | null;
  pinned_at: string | null;
  /** Others' unread messages (at most 99). */
  unread: number;
  /** An unread message mentions me. */
  mentioned: boolean;
  member_count: number;
  /** One-to-one: the other person (yourself in your own notes chat). */
  other: ChatPerson | null;
  last_message: { body: string; sender_id: string | null; kind: "text" | "system"; deleted: boolean; files: number; created_at: string } | null;
}

export interface ChatAttachment {
  id: string;
  file_name: string;
  mime: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
}

/** A quoted message, as a reply shows it. */
export interface ChatQuote {
  id: string;
  seq: number;
  sender_id: string | null;
  body: string;
  deleted: boolean;
  /** How many files it had, and the first one's type (for "Photo" / "Voice note" / "File"). */
  files: number;
  mime: string | null;
}

/** "Message info": one person's delivered / read state for my message (times from 054 on). */
export interface ChatReceipt {
  user_id: string;
  delivered: boolean;
  read: boolean;
  delivered_at: string | null;
  read_at: string | null;
}

export interface ChatMessage {
  id: string;
  chat_id: string;
  seq: number;
  sender_id: string | null;
  kind: "text" | "system";
  body: string;
  parent_id: string | null;
  /** A thread reply also shown in the chat. */
  also_in_chat: boolean;
  reply_count: number;
  /** Up to 3 people who replied in the thread, newest first. */
  repliers: string[];
  last_reply_at: string | null;
  mentions: string[];
  task_numbers: number[];
  client_id: string | null;
  edited_at: string | null;
  deleted_at: string | null;
  created_at: string;
  pinned_at: string | null;
  pinned_by: string | null;
  /** (054) The message this one quotes (a short preview), or null. */
  reply_to?: ChatQuote | null;
  attachments: ChatAttachment[];
  reactions: { emoji: string; user_ids: string[] }[];
}

export interface ChatMember extends ChatPerson {
  role: ChatRole;
  last_read_seq: number;
  /** (053) When they last read further in this chat; null before 053 or if never. */
  last_read_at?: string | null;
  /** (054) How far their devices have received the chat; absent before 054. */
  last_delivered_seq?: number;
}

/** Events on a person's live channel `user:<id>`. */
export type ChatEvent =
  | { type: "message"; chat_id: string; seq: number; message: ChatMessage }
  | { type: "read"; chat_id: string; seq: number; user_id?: string; at?: string }
  /** (054) Someone's device received the chat up to seq (sent to the people whose messages arrived). */
  | { type: "delivered"; chat_id: string; seq: number; user_id: string; at: string }
  /** A message changed: edited, deleted, reacted to, pinned, or its thread grew. */
  | { type: "update"; chat_id: string; seq: number; message: ChatMessage }
  | { type: "typing"; chat_id: string; seq: number; user_id: string; parent_id?: string | null }
  | { type: "chat"; chat_id: string; seq: number }
  | { type: "removed"; chat_id: string; seq: number };

export const CHAT_LIMITS = {
  body: 4000,
  files: 10,
  groupMembers: 200,
  title: 80,
  page: 50,
  retentionDays: 90,
  editHours: 24,
  /** @all in a group this big or bigger: owners and admins only. */
  mentionAllOpenTo: 20,
  pinned: 50,
} as const;

/** Quick reactions on every message. */
export const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "😮", "🙏"] as const;

/** A message can still be edited (own, text, not deleted, within the edit window). */
export function canEdit(m: Pick<ChatMessage, "sender_id" | "kind" | "deleted_at" | "created_at">, meId: string | null, now = Date.now()): boolean {
  return !!meId && m.sender_id === meId && m.kind === "text" && !m.deleted_at && now - Date.parse(m.created_at) < CHAT_LIMITS.editHours * 3_600_000;
}

/** The name a chat shows. */
export function chatTitle(c: Pick<ChatSummary, "kind" | "title" | "other">, meId?: string): string {
  if (c.kind !== "dm") return c.title || "Group";
  const o = c.other;
  if (!o) return "Chat";
  const name = [o.first_name, o.last_name].filter(Boolean).join(" ") || "Someone";
  return meId && o.id === meId ? `${name} (you)` : name;
}

/** A task named in a message (T-123), as the chat shows it — only to people who may see that task. */
export interface ChatTaskCard {
  id: string;
  number: number;
  title: string;
  status: TaskStatus;
  requested_status: TaskStatus | null;
  priority: Priority;
  due_date: string | null;
  app: { name: string; color: string; icon_url: string | null } | null;
  assignees: { id: string; name: string; first_name: string | null; last_name: string | null; color: string }[];
}

/** What a chat is about, beyond its members: the app (and its next versions) or the meeting. */
export interface ChatExtras {
  app?: { id: string; name: string; next: { platform: "android" | "ios"; version_name: string; planned_date: string | null; status: string }[] } | null;
  meeting?: { id: string; title: string; held_at: string } | null;
}

/** T-123 references in a message (at most 20, each once). */
export function taskNumbersIn(body: string): number[] {
  const out = new Set<number>();
  for (const m of body.matchAll(/(?<![\w-])T-(\d{1,7})(?!\w)/gi)) {
    out.add(Number(m[1]));
    if (out.size >= 20) break;
  }
  return [...out];
}
