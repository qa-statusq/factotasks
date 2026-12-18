import { describe, expect, it } from "vitest";
import { computeLoad, hoursLeftThisWeek, typicalHours, workWeek, type LoadTask } from "@/lib/workload";

const task = (p: Partial<LoadTask>): LoadTask => ({ id: Math.random().toString(36), number: 1, title: "x", status: "todo", priority: "medium", due_date: null, estimate_hours: null, assignee_ids: ["a"], ...p });

describe("workWeek", () => {
  it("is Monday to Friday of the day's week; weekends look ahead", () => {
    expect(workWeek("2026-12-16")).toEqual({ monday: "2026-12-14", friday: "2026-12-18" });
    expect(workWeek("2026-12-19")).toEqual({ monday: "2026-12-21", friday: "2026-12-25" });
    expect(workWeek("2026-12-20")).toEqual({ monday: "2026-12-21", friday: "2026-12-25" });
  });
});

describe("hoursLeftThisWeek", () => {
  it("counts office hours to Friday evening", () => {
    // Thursday 09:00 IST → two full days left.
    const thu = Date.parse("2026-12-17T03:30:00Z");
    expect(hoursLeftThisWeek(thu, "2026-12-18")).toBe(18);
  });
});

describe("typicalHours", () => {
  it("needs three finished tasks, then takes the median", () => {
    expect(typicalHours([3600, 7200])).toBeNull();
    expect(typicalHours([3600, 7200, 36000])).toBe(2);
  });
});

describe("computeLoad", () => {
  const now = Date.parse("2026-12-17T03:30:00Z"); // Thu 09:00 IST, 18 h left
  it("adds this week's work, splits shared tasks and leaves later work out", () => {
    const [a, b] = computeLoad(
      ["a", "b"],
      [
        task({ due_date: "2026-12-16", estimate_hours: 6 }), // overdue
        task({ due_date: "2026-12-18", estimate_hours: 10, assignee_ids: ["a", "b"] }), // this week, shared
        task({ due_date: "2027-01-10", estimate_hours: 20 }), // later
        task({ status: "in_progress" }), // doing, no date → typical
        task({ status: "on_hold", due_date: "2026-12-17" }),
      ],
      new Map([["a", 3]]),
      "2026-12-17",
      now,
    );
    expect(a.week_hours).toBe(6 + 5 + 3);
    expect(a).toMatchObject({ overdue: 1, due_week: 1, later: 1, no_date: 1, on_hold: 1, free_hours: 18 });
    expect(b.week_hours).toBe(5);
    expect(a.ratio).toBeCloseTo(14 / 18);
  });
});
