import { describe, expect, it } from "vitest";
import { composeStandup, istClock, type StandupRow } from "@/lib/standup";

const app = { id: "app-1", name: "InOut" };
const tasks = new Map([
  ["t1", { id: "t1", number: 12, title: "Fix login crash", app_ids: ["app-1"] }],
  ["t2", { id: "t2", number: 13, title: "Other app work", app_ids: ["app-2"] }],
  ["t3", { id: "t3", number: 14, title: "Release notes", app_ids: ["app-1"] }],
]);
const row = (p: Partial<StandupRow> & { user_id: string }): StandupRow => ({ today_task_ids: [], today_note: null, done_task_ids: [], done_note: null, blocker: null, ...p });

describe("composeStandup", () => {
  it("lists this app's tasks per person, blockers, done work and who hasn't answered", () => {
    const post = composeStandup({
      app,
      day: "2026-12-17",
      people: [
        { id: "a", name: "Krisha" },
        { id: "b", name: "Kashish" },
        { id: "c", name: "Sanket" },
      ],
      rows: [row({ user_id: "a", today_task_ids: ["t1", "t2"], done_task_ids: ["t3"] }), row({ user_id: "b", today_note: "Reviewing PRs", blocker: "Waiting for API docs" })],
      tasks,
    })!;
    expect(post.body).toContain("🌅 InOut · Standup");
    expect(post.body).toContain("• Krisha — T-12 Fix login crash");
    expect(post.body).not.toContain("T-13");
    expect(post.body).toContain("• Kashish — Reviewing PRs");
    expect(post.body).toContain("⛔ Blocked · 1\n• Kashish — Waiting for API docs");
    expect(post.body).toContain("• Krisha — T-14 Release notes");
    expect(post.body).toContain("Not answered yet: Sanket");
    expect(post.tasks.sort()).toEqual([12, 14]);
  });
  it("posts nothing when none of the group answered", () => {
    expect(composeStandup({ app, day: "2026-12-17", people: [{ id: "x", name: "X" }], rows: [row({ user_id: "a", today_note: "hi" })], tasks })).toBeNull();
  });
});

describe("istClock", () => {
  it("reads the IST day, minute and weekday", () => {
    expect(istClock(Date.parse("2026-12-17T04:30:00Z"))).toEqual({ day: "2026-12-17", minute: 600, weekday: true });
    expect(istClock(Date.parse("2026-12-19T04:30:00Z")).weekday).toBe(false);
  });
});
