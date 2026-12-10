import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase", () => ({ getSupabase: () => { throw new Error("no db in this test"); } }));

import { composeMyDay, type MyDayFacts } from "@/lib/my-day";
import { quietFor, nudgesDue, type StaleTask } from "@/lib/stale-nudge";
import { categoryOf } from "@/lib/notify-kinds";

const none: MyDayFacts = { dueToday: 0, overdue: 0, approvals: 0, meetings: [], mentionChats: 0 };
const member = { id: "m", role: "member", meetings_only: false };
const admin = { id: "a", role: "admin", meetings_only: false };
const team = { onHold: 2, overdue: 5, stale: 3, staleDays: 3 };
// 2026-12-10 is a Thursday; 05:30 UTC = 11:00 am IST.
const meeting = { id: "mt1", title: "Weekly sync", held_at: "2026-12-10T05:30:00Z" };

describe("composeMyDay", () => {
  it("skips people with nothing to report", () => {
    expect(composeMyDay(member, none, null)).toBeNull();
    expect(composeMyDay(admin, none, { onHold: 0, overdue: 0, stale: 0, staleDays: 3 })).toBeNull();
  });

  it("lists a member's tasks, meetings and mentions and opens their tasks", () => {
    const m = composeMyDay(member, { ...none, dueToday: 2, overdue: 1, meetings: [meeting], mentionChats: 1, approvals: 4 }, team)!;
    expect(m.message).toBe("Today: 2 tasks due today, 1 overdue, meeting “Weekly sync” at 11:00 am, mentioned in 1 chat.");
    expect(m.url).toBe("/tasks?scope=mine");
  });

  it("gives admins approvals and a team line", () => {
    const m = composeMyDay(admin, { ...none, approvals: 3 }, team)!;
    expect(m.message).toBe("Today: 3 approvals waiting. Team: 2 on hold, 5 overdue, 3 in progress with no update for 3+ working days.");
    expect(composeMyDay(admin, none, team)!.message).toMatch(/^Nothing due for you today\. Team:/);
  });

  it("meetings-only people get just the meetings line, opening the meeting", () => {
    const u = { id: "x", role: "member", meetings_only: true };
    expect(composeMyDay(u, { ...none, dueToday: 3, mentionChats: 2 }, null)).toBeNull();
    const m = composeMyDay(u, { ...none, dueToday: 3, meetings: [meeting] }, null)!;
    expect(m.message).toBe("Today: meeting “Weekly sync” at 11:00 am.");
    expect(m.url).toBe("/meetings/mt1");
  });

  it("new kinds sit in their own switchable categories", () => {
    expect(categoryOf("my.day").key).toBe("my_day");
    expect(categoryOf("task.stale").key).toBe("nudges");
  });
});

describe("stale nudges", () => {
  // Thursday 09:00 IST.
  const now = Date.parse("2026-12-10T03:30:00Z");
  const monday9 = Date.parse("2026-12-07T03:30:00Z");
  const tuesday9 = Date.parse("2026-12-08T03:30:00Z");

  it("counts working days, with a little slack for the cron's minute", () => {
    expect(quietFor(monday9, now, 3)).toBe(true);
    expect(quietFor(monday9 + 10 * 60_000, now, 3)).toBe(true);
    expect(quietFor(tuesday9, now, 3)).toBe(false);
    // Friday 09:00 -> Wednesday 09:00 spans a weekend: only 3 working days.
    expect(quietFor(Date.parse("2026-12-04T03:30:00Z"), Date.parse("2026-12-09T03:30:00Z"), 3)).toBe(true);
    expect(quietFor(Date.parse("2026-12-04T03:30:00Z"), Date.parse("2026-12-08T03:30:00Z"), 3)).toBe(false);
  });

  it("nudges once per N working days, never a task waiting on approval or without an active assignee", () => {
    const base: StaleTask = { id: "t", number: 1, title: "x", assignee_ids: ["u"], requested: false, last: monday9, nudged_at: null };
    const active = new Set(["u"]);
    expect(nudgesDue([base], 3, active, now)).toHaveLength(1);
    expect(nudgesDue([{ ...base, nudged_at: tuesday9 }], 3, active, now)).toHaveLength(0);
    expect(nudgesDue([{ ...base, nudged_at: monday9 }], 3, active, now)).toHaveLength(1);
    expect(nudgesDue([{ ...base, requested: true }], 3, active, now)).toHaveLength(0);
    expect(nudgesDue([base], 3, new Set(["other"]), now)).toHaveLength(0);
  });
});
