import { describe, expect, it } from "vitest";
import { canEdit, chatTitle, taskNumbersIn, type ChatSummary } from "@/lib/chat/types";
import { chatIsMuted, unreadTotal } from "@/lib/chat/client";

const base: ChatSummary = {
  id: "c1",
  kind: "group",
  app_id: null,
  title: "Release crew",
  color: "#334155",
  icon_url: null,
  last_seq: 10,
  last_message_at: null,
  sort_at: "2026-12-01T00:00:00Z",
  archived_at: null,
  role: "member",
  last_read_seq: 4,
  notify: "all",
  muted_until: null,
  pinned_at: null,
  unread: 6,
  mentioned: false,
  member_count: 3,
  other: null,
  last_message: null,
} as ChatSummary;

describe("taskNumbersIn", () => {
  it("finds T-numbers once each, not inside words or other ids", () => {
    expect(taskNumbersIn("Fix T-12 and t-7, see T-12 again")).toEqual([12, 7]);
    expect(taskNumbersIn("ABT-5 X-T-9 T-3x T-44.")).toEqual([44]);
  });
  it("stops at 20", () => {
    const body = Array.from({ length: 30 }, (_, i) => `T-${i + 1}`).join(" ");
    expect(taskNumbersIn(body)).toHaveLength(20);
  });
});

describe("chatTitle", () => {
  it("names groups by title and one-to-one chats by the other person", () => {
    expect(chatTitle(base)).toBe("Release crew");
    const dm = { ...base, kind: "dm" as const, title: null, other: { id: "u2", first_name: "Asha", last_name: "Rao", color: "#000", is_active: true } };
    expect(chatTitle(dm, "u1")).toBe("Asha Rao");
    expect(chatTitle(dm, "u2")).toBe("Asha Rao (you)");
  });
});

describe("unread badge", () => {
  it("adds unread messages, skipping muted chats unless they mention me", () => {
    const muted = { ...base, id: "c2", notify: "none" as const, unread: 5 };
    const mutedMention = { ...base, id: "c3", muted_until: "2999-01-01T00:00:00Z", unread: 2, mentioned: true };
    expect(chatIsMuted(muted)).toBe(true);
    expect(chatIsMuted({ ...base, muted_until: "2000-01-01T00:00:00Z" })).toBe(false);
    expect(unreadTotal([base, muted, mutedMention])).toBe(8);
    expect(unreadTotal(null)).toBe(0);
  });
});

describe("canEdit", () => {
  const now = Date.parse("2026-12-07T10:00:00Z");
  const msg = { sender_id: "me", kind: "text" as const, deleted_at: null, created_at: "2026-12-07T09:00:00Z" };
  it("lets me edit my own text for 24 hours", () => {
    expect(canEdit(msg, "me", now)).toBe(true);
    expect(canEdit({ ...msg, created_at: "2026-12-06T09:59:00Z" }, "me", now)).toBe(false);
  });
  it("never someone else's, a deleted or a system message", () => {
    expect(canEdit(msg, "other", now)).toBe(false);
    expect(canEdit(msg, null, now)).toBe(false);
    expect(canEdit({ ...msg, deleted_at: "2026-12-07T09:30:00Z" }, "me", now)).toBe(false);
    expect(canEdit({ ...msg, kind: "system" as never }, "me", now)).toBe(false);
  });
});
