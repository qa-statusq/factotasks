import { describe, expect, it } from "vitest";
import { actionItemDrafts, guessType, spokenDue, titleKey, type DraftContext } from "@/lib/task-drafts";

const ctx: DraftContext = { people: ["Yash Parmar", "Kishan Vekariya"], apps: ["InOut", "factoHR ESS"], today: "2026-12-03", meetingTitle: "Weekly" };

describe("spokenDue", () => {
  // 2026-12-02 is a Wednesday.
  const base = "2026-12-02";
  it("reads weekdays, relative days and dates from the meeting's day", () => {
    expect(spokenDue("Friday", base)).toBe("2026-12-04");
    expect(spokenDue("by Friday", base)).toBe("2026-12-04");
    expect(spokenDue("Wednesday", base)).toBe("2026-12-09"); // the same weekday = next week's
    expect(spokenDue("Monday sudhi", base)).toBe("2026-12-07");
    expect(spokenDue("tomorrow", base)).toBe("2026-12-03");
    expect(spokenDue("kale", base)).toBe("2026-12-03");
    expect(spokenDue("next week", base)).toBe("2026-12-07");
    expect(spokenDue("end of the week", base)).toBe("2026-12-04");
    expect(spokenDue("end of month", base)).toBe("2026-12-31");
    expect(spokenDue("in 3 days", base)).toBe("2026-12-05");
    expect(spokenDue("18 Dec", base)).toBe("2026-12-18");
    expect(spokenDue("18th December 2026", base)).toBe("2026-12-18");
    expect(spokenDue("Jan 5", base)).toBe("2027-01-05"); // already past this year: next year's
    expect(spokenDue("5/1", base)).toBe("2027-01-05"); // day / month
    expect(spokenDue("2026-12-20", base)).toBe("2026-12-20");
  });
  it("leaves vague or broken deadlines empty", () => {
    expect(spokenDue("next meeting", base)).toBeNull();
    expect(spokenDue("soon", base)).toBeNull();
    expect(spokenDue("31 Feb", base)).toBeNull();
    expect(spokenDue("", base)).toBeNull();
    expect(spokenDue(null, base)).toBeNull();
    expect(spokenDue("Friday", "not a date")).toBeNull();
  });
});

describe("guessType", () => {
  it("guesses from the words", () => {
    expect(guessType("Fix the crash on the login screen")).toBe("bug");
    expect(guessType("Test offline punching")).toBe("qa");
    expect(guessType("Compare KBY and MiniFASNet liveness")).toBe("research");
    expect(guessType("Add offline punching")).toBe("feature");
    expect(guessType("Lunch")).toBe("other");
  });
});

describe("actionItemDrafts", () => {
  const items = [
    { recording_id: "r1", index: 0, kind: "task", text: "Yash will add offline punching in InOut by Friday.", title: "Add offline punching", description: "Punches sync when the phone is online.", type: "feature", scope: "app", app: "InOut", owner: "Yash Parmar", due: "Friday" },
    { recording_id: "r1", index: 1, kind: "decision", text: "Rotational shift will not be added for now.", owner: null, due: null },
    // An older item: text only.
    { recording_id: "r1", index: 2, text: "Fix the crash on the ESS login screen", owner: "kishan vekariya", due: "next meeting", app: "Unknown app" },
    // Already a task of the meeting.
    { recording_id: "r2", index: 0, kind: "task", text: "Share the store listing", title: "Share the store listing text", owner: null, due: null },
    // A repeat of the first one.
    { recording_id: "r2", index: 1, kind: "task", text: "Offline punching", title: "Add offline punching.", owner: null, due: null },
  ];

  it("maps tasks to checked drafts, skips decisions, made tasks and repeats", () => {
    const out = actionItemDrafts(items, ctx, "2026-12-02", ["Share the store listing text"]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ title: "Add offline punching", description: "Punches sync when the phone is online.", owners: ["Yash Parmar"], app: "InOut", due: "2026-12-04", type: "feature", kind: "app" });
    expect(out[0].heard).toContain("Yash will add offline punching");
    expect(out[0].heard).toContain("due: Friday");
    expect(out[0].ref).toMatch(/^r1:0:/);
    // Old item: title falls back to the text, description empty, type guessed, general, owner matched, vague due dropped.
    expect(out[1]).toMatchObject({ title: "Fix the crash on the ESS login screen", description: "", owners: ["Kishan Vekariya"], app: null, due: null, type: "bug", kind: "general" });
    expect(out[1].heard).toBe("due: next meeting");
  });

  it("gives every item a stable, distinct ref", () => {
    const a = actionItemDrafts(items, ctx, "2026-12-02", []);
    const b = actionItemDrafts(items, ctx, "2026-12-02", []);
    expect(a.map((d) => d.ref)).toEqual(b.map((d) => d.ref));
    expect(new Set(a.map((d) => d.ref)).size).toBe(a.length);
  });

  it("compares titles loosely", () => {
    expect(titleKey("Add offline  punching.")).toBe(titleKey("add offline punching"));
  });
});
