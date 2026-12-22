import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase, type Call } from "../helpers/fake-supabase";
import type { SessionUser } from "@/lib/auth";

const db = vi.hoisted(() => ({ sb: null as null | ReturnType<typeof import("../helpers/fake-supabase").fakeSupabase> }));
const ai = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => db.sb!.client }));
vi.mock("@/lib/chat/server", () => ({ chatGate: async () => null }));
vi.mock("@/lib/gemini", () => ({ geminiConfigured: () => true, generateJson: vi.fn(), modelOrder: () => ["m"], GeminiError: class GeminiError extends Error {} }));
vi.mock("@/lib/gemini-quick", () => ({ quickJson: (...a: unknown[]) => ai.run(...a) }));

import { answerQuestion, cleanHistory, knownNumbersOnly } from "@/lib/ask-answer";
import { cleanPlan, localPlan, type AskContext } from "@/lib/ask";
import { GeminiError } from "@/lib/gemini";

const ctx: AskContext = { today: "2026-12-10", meId: "me", people: [{ id: "me", name: "Asha Patel" }, { id: "r", name: "Ravi Shah" }], apps: [{ id: "a1", name: "InOut" }], series: [] };
const admin: SessionUser = { uid: "me", role: "admin", email: "a@x", tv: 0, mc: false };
const member: SessionUser = { ...admin, role: "member" };
const plan = (raw: Record<string, unknown>) => cleanPlan({ limit: 20, mode: "explain", ...raw }, ctx);
const sent = () => (ai.run.mock.calls[0][0] as { text: string }[])[0].text;
let calls: Call[] = [];
beforeEach(() => {
  ai.run.mockReset();
  calls = [];
  db.sb = fakeSupabase((c) => {
    calls.push(c);
    if (c.rpc === "team_overview") return { data: [{ id: "r", name: "Ravi Shah", department: "Android", title: null, role: "member", is_active: true, open: 7, in_progress: 2, overdue: 1, done_week: 3, apps: [{ id: "a1", name: "InOut" }, { id: "zz", name: "Secret app" }] }] };
    return { data: [] };
  });
});

describe("what kind of question", () => {
  it("reads the new kinds without the AI too", () => {
    expect(localPlan("how do I record a meeting", ctx).target).toBe("help");
    expect(localPlan("hello", ctx).target).toBe("talk");
    expect(localPlan("when was the last version released", ctx).target).toBe("releases");
    expect(localPlan("why did we pick clarity", ctx).target).toBe("search");
    expect(localPlan("overdue tasks", ctx).target).toBe("tasks");
  });
  it("a meetings-only person is never sent to apps or releases", () => {
    expect(cleanPlan({ target: "apps", limit: 5 }, { ...ctx, meetingsOnly: true }).target).toBe("search");
  });
});

describe("answers", () => {
  it("a help question gets the panel's facts, and no database rows", async () => {
    ai.run.mockResolvedValue({ found: true, answer: "Open the meeting and press Record meeting.", used: [] });
    const r = await answerQuestion(admin, "how do I record?", plan({ target: "help", text: "record" }), ctx);
    expect(r.answer).toContain("Record meeting");
    expect(sent()).toContain("HOW THE PANEL WORKS");
    expect(calls).toHaveLength(0);
  });
  it("workload figures reach only admins, and only shared apps are named", async () => {
    ai.run.mockResolvedValue({ found: true, answer: "ok", used: [] });
    await answerQuestion(admin, "how busy is Ravi", plan({ target: "people", people: ["Ravi"] }), ctx);
    expect(sent()).toContain("open tasks 7");
    ai.run.mockClear();
    await answerQuestion(member, "how busy is Ravi", plan({ target: "people", people: ["Ravi"] }), ctx);
    expect(sent()).not.toContain("open tasks 7");
    expect(sent()).not.toContain("Secret app");
  });
  it("looks everywhere before saying there is nothing", async () => {
    ai.run.mockResolvedValue({ found: false, answer: "I couldn't find it in tasks or meetings.", used: [] });
    await answerQuestion(admin, "status of freshdesk rule", plan({ target: "tasks", text: "freshdesk rule" }), ctx);
    const tables = new Set(calls.map((c) => c.table));
    for (const t of ["tasks", "meeting_recordings", "releases"]) expect(tables.has(t)).toBe(true);
  });
  it("a made-up task number is never shown", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    ai.run.mockResolvedValue({ found: true, answer: "It is T-999.", used: ["T-999"] });
    const r = await answerQuestion(admin, "status of freshdesk rule", plan({ target: "search", text: "freshdesk rule" }), ctx);
    expect(r.answer).not.toContain("T-999");
    expect(knownNumbersOnly("See T-12 and T-13", "T-12 | a\nT-13 | b")).toBe(true);
  });
  it("AI busy: still an answer", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    ai.run.mockRejectedValue(new (GeminiError as unknown as new (m: string) => Error)("busy"));
    expect((await answerQuestion(admin, "how to record a meeting", plan({ target: "help", text: "record a meeting" }), ctx)).answer).toContain("Record meeting");
    expect((await answerQuestion(admin, "hi", plan({ target: "talk" }), ctx)).answer).toContain("Ask me");
  });
  it("a moment found by both searches is listed once", async () => {
    db.sb = fakeSupabase((c) => {
      if (c.table === "meeting_recordings") return { data: [{ id: "rec1", name: "Rec", meeting_id: "m1", created_at: "2026-12-03T05:00:00Z", meeting: { id: "m1", title: "Admin meeting", held_at: "2026-12-03T05:00:00Z", series_id: null } }] };
      if (c.table === "recording_transcripts") return { data: [{ recording_id: "rec1", topics: [{ at: 594, topic: "Script for data migration", said: "A script moves the demo data.", who: null }], action_items: [] }] };
      return { data: [] };
    });
    ai.run.mockResolvedValue({ found: true, answer: "It was discussed on 3 December.", used: ["R1", "R2"] });
    const r = await answerQuestion(admin, "when was the migration discussed", plan({ target: "discussions", text: "migration" }), ctx);
    expect(r.moments).toHaveLength(1);
    expect(sent().match(/Script for data migration/g)).toHaveLength(1);
  });
  it("bounds the conversation it is sent", () => {
    expect(cleanHistory([{ q: "a", a: "b" }, { q: "", a: "x" }, null, { q: "c".repeat(900), a: "d" }])).toEqual([{ q: "c".repeat(300), a: "d" }]);
    expect(cleanHistory("x")).toEqual([]);
  });
});
