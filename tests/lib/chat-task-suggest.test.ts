import { describe, expect, it } from "vitest";
import { addressedTo, cleanTitle, fallbackSuggestion, hasDue, looksLikeTask, parseDue } from "@/lib/chat/task-suggest";
import { cleanQuickReplies, DEFAULT_QUICK_REPLIES, QUICK_REPLY_LIMITS } from "@/lib/chat/quick-replies";

const people = [
  { id: "me", first_name: "Sanket" },
  { id: "riya", first_name: "Riya" },
  { id: "kunal", first_name: "Kunal" },
  { id: "al", first_name: "Al" },
];
const msg = (body: string, extra: Partial<{ mentions: string[]; sender_id: string | null; kind: string; deleted_at: string | null; task_numbers: number[] }> = {}) => ({
  body,
  mentions: [],
  sender_id: "kunal",
  kind: "text",
  deleted_at: null,
  task_numbers: [],
  ...extra,
});

// 2026-12-10 is a Thursday.
const TODAY = "2026-12-10";

describe("looksLikeTask", () => {
  it("offers it for work given to someone", () => {
    expect(looksLikeTask(msg("Riya please fix the login crash by Friday"), people, "me")).toBe(true);
    expect(looksLikeTask(msg("@Kunal can you update the store screenshots tomorrow", { mentions: ["kunal"], sender_id: "riya" }), people, "me")).toBe(true);
    expect(looksLikeTask(msg("Sanket check the iOS build"), people, "me")).toBe(true);
  });
  it("not for chatter, my own unaddressed messages, system or deleted ones, or task references", () => {
    expect(looksLikeTask(msg("Good morning everyone"), people, "me")).toBe(false);
    expect(looksLikeTask(msg("Riya thanks, looks great"), people, "me")).toBe(false);
    expect(looksLikeTask(msg("I will fix the crash tomorrow", { sender_id: "me" }), people, "me")).toBe(false);
    expect(looksLikeTask(msg("@Riya please fix the crash tomorrow", { sender_id: "me", mentions: ["riya"] }), people, "me")).toBe(true);
    expect(looksLikeTask(msg("Riya please fix the crash", { kind: "system" }), people, "me")).toBe(false);
    expect(looksLikeTask(msg("Riya please fix the crash", { deleted_at: "2026-12-10T00:00:00Z" }), people, "me")).toBe(false);
    expect(looksLikeTask(msg("Riya please fix T-12 today", { task_numbers: [12] }), people, "me")).toBe(false);
  });
  it("a short name inside a word doesn't count", () => {
    expect(addressedTo("Fix all the screens", [], people, null)).toEqual([]);
    expect(addressedTo("Kunal and riya, check it", [], people, null).sort()).toEqual(["kunal", "riya"]);
  });
  it("without a name: only a clear request with a deadline", () => {
    expect(looksLikeTask(msg("please fix the crash by Friday"), people, "me")).toBe(true);
    expect(looksLikeTask(msg("we should fix the crash"), people, "me")).toBe(false);
  });
});

describe("parseDue", () => {
  it("reads common deadline words in India's calendar", () => {
    expect(parseDue("by EOD", TODAY)).toBe("2026-12-10");
    expect(parseDue("tomorrow please", TODAY)).toBe("2026-12-11");
    expect(parseDue("day after tomorrow", TODAY)).toBe("2026-12-12");
    expect(parseDue("by Friday", TODAY)).toBe("2026-12-11");
    expect(parseDue("on Thursday", TODAY)).toBe("2026-12-17");
    expect(parseDue("by Monday", TODAY)).toBe("2026-12-14");
    expect(parseDue("this week", TODAY)).toBe("2026-12-11");
    expect(parseDue("next week", TODAY)).toBe("2026-12-14");
    expect(parseDue("by 15 Dec", TODAY)).toBe("2026-12-15");
    expect(parseDue("by Jan 5th", TODAY)).toBe("2027-01-05");
    expect(parseDue("before 20/12", TODAY)).toBe("2026-12-20");
    expect(parseDue("31/2", TODAY)).toBe(null);
    expect(parseDue("fix the crash", TODAY)).toBe(null);
  });
  it("a version number is not a date", () => {
    expect(parseDue("Riya please check the 3.4.1 build", TODAY)).toBe(null);
    expect(parseDue("upload 3.4 to the store", TODAY)).toBe(null);
    expect(parseDue("ship v1.20/12", TODAY)).toBe(null);
    expect(parseDue("see 20/12/5/6", TODAY)).toBe(null);
    expect(parseDue("before 20-12-2026", TODAY)).toBe("2026-12-20");
    expect(parseDue("by 20/12.", TODAY)).toBe("2026-12-20");
    expect(hasDue("Riya please check the 3.4.1 build")).toBe(false);
    expect(hasDue("check build 2.10")).toBe(false);
    expect(hasDue("before 20/12")).toBe(true);
  });
});

describe("fallback suggestion", () => {
  it("cleans the title and fills person and date", () => {
    expect(cleanTitle("Riya please fix the login crash by Friday", people)).toBe("Fix the login crash");
    expect(cleanTitle("@Kunal can you update the store screenshots tomorrow?", people)).toBe("Update the store screenshots");
    const s = fallbackSuggestion({ body: "@Kunal can you update the store screenshots tomorrow", mentions: ["kunal"], sender_id: "riya" }, people, TODAY, "app1");
    expect(s).toMatchObject({ title: "Update the store screenshots", assignee_ids: ["kunal"], due_date: "2026-12-11", app_id: "app1", ai: false });
  });
  it("keeps a version number in the title and gives no due date for it", () => {
    expect(cleanTitle("Riya please check the build 3.4.1", people)).toBe("Check the build 3.4.1");
    const s = fallbackSuggestion({ body: "Riya please check the 3.4.1 build", mentions: [], sender_id: "kunal" }, people, TODAY, null);
    expect(s.due_date).toBe(null);
  });
});

describe("quick replies", () => {
  it("keeps up to the limits, trims, drops blanks and repeats", () => {
    expect(cleanQuickReplies(["  On it ", "", "On it", 5, "x".repeat(300)])).toEqual(["On it", "x".repeat(QUICK_REPLY_LIMITS.chars)]);
    expect(cleanQuickReplies(Array.from({ length: 30 }, (_, i) => `r${i}`))).toHaveLength(QUICK_REPLY_LIMITS.count);
    expect(cleanQuickReplies("nope")).toBeNull();
    expect(DEFAULT_QUICK_REPLIES).toContain("On it");
  });
});
