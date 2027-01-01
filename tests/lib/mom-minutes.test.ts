import { describe, expect, it } from "vitest";
import { cleanMinutes, withoutTeam, type MinutesInput } from "@/lib/mom-minutes";
import { renderMom } from "@/components/meeting-mom";
import type { MomDraft } from "@/lib/mom";

const input = (discussed = false): MinutesInput => ({
  items: [
    { kind: "task", text: "Add an API", app: "Alpha", owner: null, due: null },
    { kind: "decision", text: "No free plan for now", app: null, owner: null, due: null },
  ],
  topics: [],
  apps: ["Alpha", "Beta"],
  tasks: [],
  discussed,
});

describe("withoutTeam", () => {
  it("a sentence says what to do, not that the team will", () => {
    expect(withoutTeam("The team will calculate the cost. The team needs to share it.")).toBe("Calculate the cost. Share it.");
    expect(withoutTeam("We will now check the report.")).toBe("Check the report.");
  });
  it("a named group, or a sentence that would break, stays", () => {
    for (const t of ["The QA team will check it.", "The team will not add it.", "The team will be informed.", "Asha will share it with the team."]) expect(withoutTeam(t)).toBe(t);
  });
});

describe("cleanMinutes", () => {
  it("the recording's app wins, unknown apps go to General, left-out points come back", () => {
    const p = cleanMinutes({ points: [{ from: [1], app: "Beta", topic: "API", text: "An API is required" }] }, input());
    expect(p).toEqual([
      { kind: "task", due: [], app: "Alpha", topic: "API", text: "An API is required." },
      { kind: "decision", due: [], app: null, topic: "", text: "No free plan for now." },
    ]);
  });
  it("one entry for everything is refused: its points come back one by one", () => {
    const many = { ...input(), items: Array.from({ length: 9 }, (_, i) => ({ kind: "task" as const, text: `Point ${i}`, app: null, owner: null, due: null })) };
    const p = cleanMinutes({ points: [{ from: [1, 2, 3, 4, 5, 6, 7, 8, 9], app: "Alpha", topic: "Tasks", text: "Various tasks." }] }, many);
    expect(p.map((x) => x.text)).toEqual(many.items.map((x) => `${x.text}.`));
  });
  it("only-discussed subjects are kept when asked for; an unreadable answer loses nothing", () => {
    const raw = { points: [], discussed: [{ app: "beta", topic: "Release", text: "Planned for Monday." }] };
    expect(cleanMinutes(raw, input(true)).at(-1)).toMatchObject({ app: "Beta", topic: "Release" });
    expect(cleanMinutes(raw, input(false))).toHaveLength(2);
    expect(cleanMinutes("nonsense", input())).toHaveLength(2);
  });
});

it("the mail: numbered apps, numbered parts, Best Regards", () => {
  const sec = (topic: string, subs?: { topic: string; text: string }[]) => [{ key: "points" as const, heading: "", lines: [{ task_id: topic, number: 0, topic, text: "Text.", ...(subs ? { subs } : {}) }] }];
  const d = { template: "points", greeting: "Dear Team,", intro: "Intro.", groups: [{ app: "Alpha", sections: sec("A", [{ topic: "P", text: "One." }, { topic: "Q", text: "Two." }]) }, { app: "Beta", sections: sec("B") }] } as unknown as MomDraft;
  const { text, html } = renderMom(d, { name: "Asha" });
  expect(text).toBe("Dear Team,\n\nIntro.\n\n1. Alpha\n\n• A: Text.\n   1. P: One.\n   2. Q: Two.\n\n\n2. Beta\n\n• B: Text.\n\n\nBest Regards,\nAsha");
  expect(html).toContain("<ol");
});

it("the mail: a heading over its lines, labels in bold", () => {
  const line = (topic: string) => ({ task_id: topic, number: 0, topic, text: "Text." });
  const d = { template: "points", greeting: "Dear Team,", intro: "Intro.", groups: [{ app: "Alpha", sections: [{ key: "decisions", heading: "Decisions:", lines: [line("Price")] }, { key: "points", heading: "Action items:", lines: [line("Button")] }] }] } as unknown as MomDraft;
  const { text, html } = renderMom(d, { name: "Asha" });
  expect(text).toContain("Decisions:\n• Price: Text.\n\nAction items:\n• Button: Text.");
  expect(html).toContain("<b>Price:</b> Text.");
});
