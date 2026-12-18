import { describe, expect, it } from "vitest";
import { fallbackNotes, joinBullets, liveAnnouncement, isMissingSchema, PLAY_NOTES_MAX, GENERIC_NOTE } from "@/lib/release-notes";
import { composeDigest, digestPush, digestPushFor, digestTaskNumbers, digestWindow, hasActivity, type AppWeek } from "@/lib/app-digest";

describe("release notes", () => {
  it("strips task numbers, bullets and full stops; drops duplicates", () => {
    expect(joinBullets(["- T-12: fix login crash.", "• Fix login crash", "(T-9) Add dark mode"])).toBe("• Fix login crash\n• Add dark mode");
  });

  it("keeps at most 8 bullets and fits the length cap with whole bullets", () => {
    const many = Array.from({ length: 12 }, (_, i) => `Item number ${i}`);
    expect(joinBullets(many).split("\n")).toHaveLength(8);
    const long = Array.from({ length: 8 }, (_, i) => `${"x".repeat(100)} ${i}`);
    const out = joinBullets(long, PLAY_NOTES_MAX);
    expect(out.length).toBeLessThanOrEqual(PLAY_NOTES_MAX);
    expect(out.split("\n").every((l) => l.startsWith("• "))).toBe(true);
  });

  it("falls back to titles, folding many bugs into one line", () => {
    const t = (n: number, title: string, type = "feature") => ({ number: n, title, description: null, type });
    expect(fallbackNotes([t(1, "Add dark mode"), t(2, "Fix crash", "bug")])).toBe("• Add dark mode\n• Fix crash");
    const bugs = [1, 2, 3, 4].map((n) => t(n + 10, `Bug ${n}`, "bug"));
    expect(fallbackNotes([t(1, "Add dark mode"), ...bugs])).toBe(`• Add dark mode\n• ${GENERIC_NOTE}`);
  });

  it("never shows internal work to users; features first", () => {
    const t = (n: number, title: string, type: string) => ({ number: n, title, description: null, type });
    expect(fallbackNotes([t(1, "Regression testing", "qa"), t(2, "Upload build to Play", "release"), t(3, "Store video", "marketing")])).toBe(`• ${GENERIC_NOTE}`);
    expect(fallbackNotes([t(1, "Faster reports", "improvement"), t(2, "QA pass", "qa"), t(3, "Leave from home screen", "feature")])).toBe("• Leave from home screen\n• Faster reports");
  });

  it("puts notes under the live line", () => {
    expect(liveAnnouncement("InOut", "3.4.1", "android", null)).toBe("🚀 InOut 3.4.1 is live on Android");
    expect(liveAnnouncement("InOut", "3.4.1", "ios", "• A")).toBe("🚀 InOut 3.4.1 is live on iOS\nWhat's new:\n• A");
  });

  it("recognises a missing migration", () => {
    expect(isMissingSchema({ code: "42703" })).toBe(true);
    expect(isMissingSchema({ code: "PGRST202" })).toBe(true);
    expect(isMissingSchema({ code: "23505" })).toBe(false);
  });
});

describe("weekly digest", () => {
  it("is due Friday from 17:30 IST (and the weekend), not before", () => {
    // Fri 11 Dec 2026, 17:29 IST = 11:59 UTC
    expect(digestWindow(new Date("2026-12-11T11:59:00Z")).due).toBe(false);
    const w = digestWindow(new Date("2026-12-11T12:00:00Z"));
    expect(w.due).toBe(true);
    expect(w.week).toBe("2026-W50");
    expect(w.monday).toBe("2026-12-07");
    expect(w.weekStart).toBe("2026-12-06T18:30:00.000Z");
    expect(w.today).toBe("2026-12-11");
    expect([w.nextFrom, w.nextTo]).toEqual(["2026-12-14", "2026-12-20"]);
    expect(digestWindow(new Date("2026-12-12T10:00:00Z")).due).toBe(true); // Saturday catch-up
    expect(digestWindow(new Date("2026-12-14T03:00:00Z")).due).toBe(false); // Monday
  });

  it("uses the ISO week across a year end", () => {
    // Fri 1 Jan 2027 IST belongs to 2026-W53
    expect(digestWindow(new Date("2027-01-01T13:00:00Z")).week).toBe("2026-W53");
    expect(digestWindow(new Date("2027-01-08T13:00:00Z")).week).toBe("2027-W01");
  });

  const week: AppWeek = {
    app: "InOut",
    done: Array.from({ length: 7 }, (_, i) => ({ number: 100 + i, title: `Task ${i}` })),
    released: [{ platform: "android", version: "3.4.1" }],
    overdue: [{ number: 5, title: "Old one", due_date: "2026-12-01" }],
    onHold: [{ number: 6, title: "Waiting on SDK" }],
    dueNext: [],
    created: 2,
  };

  it("composes a scannable message: title, summary, a section per part, one task per line", () => {
    const body = composeDigest(week, { monday: "2026-12-07" }, "A busy week");
    expect(body.split("\n")).toEqual([
      "📊 InOut · Week of 7 Dec",
      "A busy week.",
      "",
      "✅ Done · 7",
      "• T-100 Task 0",
      "• T-101 Task 1",
      "• T-102 Task 2",
      "• T-103 Task 3",
      "• T-104 Task 4",
      "• T-105 Task 5",
      "• +1 more",
      "",
      "🚀 Released · 1",
      "• Android 3.4.1",
      "",
      "⏰ Overdue · 1",
      "• T-5 Old one · due 1 Dec",
      "",
      "⏸️ On hold · 1",
      "• T-6 Waiting on SDK",
    ]);
    expect(body).not.toContain("Due next week");
    expect(digestTaskNumbers(week).slice(0, 2)).toEqual([5, 6]);
  });

  it("pushes the summary with the counts (or just the counts)", () => {
    expect(digestPush(week, "A busy week.")).toEqual({ title: "📊 InOut · weekly digest", body: "A busy week. (7 done · 1 released · 1 overdue · 1 on hold)" });
    expect(digestPush({ ...week, released: [], overdue: [] }, null).body).toBe("7 done · 1 on hold");
  });

  it("cuts long titles at a word-safe length with an ellipsis", () => {
    const body = composeDigest({ ...week, done: [{ number: 1, title: "x".repeat(120) }], released: [], overdue: [], onHold: [] }, { monday: "2026-12-07" });
    expect(body.split("\n")[3]).toBe(`• T-1 ${"x".repeat(79)}…`);
  });

  it("skips an app with nothing done, released or created", () => {
    expect(hasActivity(week)).toBe(true);
    expect(hasActivity({ ...week, done: [], released: [], created: 0 })).toBe(false);
    // A new task but nothing to report: no post.
    expect(hasActivity({ ...week, done: [], released: [], overdue: [], onHold: [], dueNext: [], created: 3 })).toBe(false);
  });
});

describe("digestPushFor (one weekly push per person)", () => {
  const t = (n: number) => ({ number: n, title: `Task ${n}`, due_date: null });
  const week = (app: string, done: number, overdue = 0) => ({ app, done: Array.from({ length: done }, (_, i) => t(i + 1)), released: [], overdue: Array.from({ length: overdue }, (_, i) => t(100 + i)), onHold: [], dueNext: [], created: 0 });
  it("one app: that app's push, opening its group", () => {
    const p = digestPushFor([{ chatId: "c1", w: week("InOut", 3), summary: null }]);
    expect(p.title).toContain("InOut");
    expect(p.url).toBe("/chat/c1");
  });
  it("several apps: one summary, busiest first, opening the chat list", () => {
    const p = digestPushFor([
      { chatId: "c1", w: week("InOut", 2), summary: null },
      { chatId: "c2", w: week("NEW PF", 1, 2), summary: null },
    ]);
    expect(p.title).toBe("📊 Weekly digest · 2 apps · 3 done, 2 overdue");
    expect(p.body.startsWith("NEW PF: 1 done · 2 overdue; InOut: 2 done")).toBe(true);
    expect(p.url).toBe("/chat");
    expect(p.body.length).toBeLessThanOrEqual(180);
  });
});
