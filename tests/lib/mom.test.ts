import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase, has, type Call, type Handler } from "../helpers/fake-supabase";
import { app, target, task } from "../helpers/fixtures";
import type { TaskCard } from "@/lib/types";

const env = vi.hoisted(() => ({ sb: null as null | { client: unknown; calls: unknown[] } }));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => env.sb!.client }));
vi.mock("@/lib/gemini", async (orig) => {
  const real = await orig<typeof import("@/lib/gemini")>();
  return { ...real, geminiConfigured: vi.fn(() => true), generateJson: vi.fn() };
});

const rec = vi.hoisted(() => ({ items: [] as Record<string, unknown>[] }));
vi.mock("@/lib/transcript/actions", () => ({ meetingActionState: async () => ({ final: true, items: rec.items }) }));

import { GeminiError, generateJson, geminiConfigured } from "@/lib/gemini";
import { buildMom, defaultDeadline, discardDraft, longDate, meetingBaseName, momEditorIds, readMom, saveDraft, setFinal, slashDate, type MomDraft, type MomView } from "@/lib/mom";

describe("date words", () => {
  it("longDate: 10-December-2025", () => {
    expect(longDate("2025-12-10")).toBe("10-December-2025");
    expect(longDate("2026-01-01")).toBe("1-January-2026");
  });
  it("slashDate: 18/12/2025 (Thursday)", () => {
    expect(slashDate("2025-12-18")).toBe("18/12/2025 (Thursday)");
    expect(slashDate("2026-03-01")).toBe("01/03/2026 (Sunday)");
  });
});

describe("defaultDeadline", () => {
  // 2026-11-26 is a Thursday.
  it("the series' next meeting weekday after this meeting", () => {
    expect(defaultDeadline("2026-11-26", 4)).toBe("2026-12-03"); // next Thursday, never the same day
    expect(defaultDeadline("2026-11-26", 1)).toBe("2026-11-30"); // Monday
    expect(defaultDeadline("2026-11-26", 5)).toBe("2026-11-27"); // Friday
    expect(defaultDeadline("2026-11-26", 7)).toBe("2026-11-29"); // Sunday
  });
  it("a week later without a schedule", () => {
    expect(defaultDeadline("2026-11-26", null)).toBe("2026-12-03");
    expect(defaultDeadline("2026-12-28", 0)).toBe("2027-01-04");
  });
});

describe("meetingBaseName", () => {
  it("the series name wins", () => {
    expect(meetingBaseName("Weekly sync · 10 Dec 2025", "Mobile Weekly")).toBe("Mobile Weekly");
  });
  it("else the title without its ' · date' tail", () => {
    expect(meetingBaseName("Weekly sync · 10 Dec 2025", null)).toBe("Weekly sync");
    expect(meetingBaseName("A · B · 10 Dec 2025", null)).toBe("A · B");
    expect(meetingBaseName("Plain title", null)).toBe("Plain title");
  });
  it("never empty", () => {
    expect(meetingBaseName(" · 10 Dec", null)).toBe(" · 10 Dec");
  });
});

/* ------------------------------ buildMom ------------------------------ */

const MID = "meeting-1";
const DEADLINE = "2026-12-10";
const WINDOW_FROM = "2026-11-19T05:30:00Z";
const A = app("app-a", "Alpha");
const B = app("app-b", "Beta");

type Db = { mom: unknown; cards: TaskCard[]; given: string[]; pending: string[]; carried?: string[]; template?: "timeline" | "points"; series: { name: string; recur_weekday: number | null } | null; packError?: boolean; links?: Record<string, string | null> };
let state: Db;
let saved: unknown;

const handler: Handler = (c: Call) => {
  if (c.rpc === "meeting_pack")
    return state.packError
      ? { error: { message: "x" } }
      : { data: { ...(state.links ? { meeting: { id: MID, series_id: "s1" } } : {}), pending: state.pending.map((id) => ({ id })), carried: state.carried ?? [], window: { from: WINDOW_FROM } } };
  // lib/meeting-split: which series each task is attached to.
  if (c.table === "tasks" && String(c.ops[0][1][0]).includes("origin_meeting_id")) {
    const ids = c.ops.find((o) => o[0] === "in")![1][1] as string[];
    return { data: ids.map((id) => ({ id, series_id: state.links?.[id] ?? null, origin_meeting_id: null, app_ids: [], assignee_ids: [] })) };
  }
  if (c.table === "meeting_series" && c.ops[0][0] === "select" && String(c.ops[0][1][0]).includes("mom_template")) return { data: { mom_template: state.template ?? "timeline" } };
  if (c.table === "meetings" && c.ops[0][0] === "select" && String(c.ops[0][1][0]).includes("mom_editor_ids")) return { data: { mom_editor_ids: ["e1", "", "e2"] } };
  if (c.table === "meetings" && c.ops[0][0] === "select") {
    return { data: { id: MID, title: "Weekly sync · 26 Nov 2026", held_at: "2026-11-26T05:30:00Z", series_id: state.series ? "s1" : null, mom: state.mom, series: state.series } };
  }
  if (c.table === "meetings" && c.ops[0][0] === "update") {
    // Compare-and-set like the real query: only when the saved stamp is still the one read.
    const cur = (state.mom as { updated_at?: string } | null)?.updated_at ?? null;
    const f = c.ops.find((o) => o[0] === "filter");
    const expect = f ? (f[1][2] as string) : null;
    if (cur !== expect) return { data: [] };
    saved = (c.ops[0][1][0] as { mom: unknown }).mom;
    state.mom = saved;
    return { data: [{ id: MID }] };
  }
  if (c.table === "meeting_series" && c.ops[0][0] === "select") return { data: { mom_editor_ids: ["s-editor"] } };
  if (c.table === "tasks" && c.ops[0][1][0] === "id") return { data: state.given.map((id) => ({ id })) };
  if (c.table === "tasks") {
    const ids = c.ops.find((o) => o[0] === "in")![1][1] as string[];
    return { data: state.cards.filter((t) => ids.includes(t.id)).map((t) => ({ task_card: t })) };
  }
  if (c.table === "meeting_series_members" || c.table === "meeting_members") {
    return {
      data: [
        { user: { first_name: "Ravi", last_name: "Shah", email: "ravi@x.test", is_active: true } },
        { user: [{ first_name: "Asha", last_name: null, email: "asha@x.test", is_active: true }] },
        { user: { first_name: "Gone", last_name: null, email: "gone@x.test", is_active: false } },
        { user: { first_name: "NoMail", last_name: null, email: "", is_active: true } },
        { user: null },
      ],
    };
  }
  return undefined;
};

const ok = (r: MomView | { error: string; status: number }) => {
  if ("error" in r) throw new Error(`unexpected failure: ${r.error}`);
  return r;
};
const sectionKeys = (d: MomDraft) => d.groups.map((g) => [g.app, g.sections.map((s) => [s.key, s.lines.map((l) => l.number)])]);

beforeEach(() => {
  rec.items = [];
  saved = undefined;
  state = { mom: null, cards: [], given: [], pending: [], series: { name: "Mobile Weekly", recur_weekday: 4 } };
  env.sb = fakeSupabase(handler);
  vi.mocked(geminiConfigured).mockReturnValue(true);
  vi.mocked(generateJson).mockReset();
  vi.mocked(generateJson).mockImplementation(async (parts) => {
    // Echo: "<title> (worded)." for each numbered task in the prompt.
    const text = (parts[0] as { text: string }).text;
    const lines = [...text.matchAll(/^(\d+)\. Title: (.*)$/gm)].map((m) => ({ i: Number(m[1]), t: `${m[2]} (worded).` }));
    return { lines } as never;
  });
});

describe("buildMom", () => {
  const mk = (number: number, extra: Partial<TaskCard>) => task({ id: `k${number}`, number, title: `T${number}`, targets: [target(A)], ...extra });

  it("places every task by its real state", async () => {
    const released = { id: "r", version_name: "1.0", status: "released" } as never;
    const planned = { id: "r2", version_name: "1.1", status: "testing" } as never;
    const cards = [
      mk(1, { status: "done", completed_at: "2026-11-20T00:00:00Z" }), // completed
      mk(2, { status: "done", completed_at: "2026-11-01T00:00:00Z" }), // done before the window -> out
      mk(3, { status: "cancelled" }), // out
      mk(4, { status: "on_hold", due_date: "2026-12-01" }), // hold beats due
      mk(5, { status: "todo", due_date: "2026-12-10" }), // due (on the deadline)
      mk(6, { status: "in_progress", due_date: "2026-12-20" }), // progress
      mk(7, { status: "in_review" }), // progress
      mk(8, { status: "todo", targets: [target(A, "android", { release: planned })] }), // release
      mk(9, { status: "todo", targets: [target(A, "android", { release: released })] }), // unknown (release already out)
      mk(10, { status: "todo", due_date: "2026-12-11" }), // pending
      mk(11, { status: "todo" }), // unknown
      mk(12, { status: "partial", due_date: "2026-11-01" }), // due (overdue)
    ];
    state.cards = cards;
    state.given = cards.map((t) => t.id);
    const v = ok(await buildMom(MID, { deadline: DEADLINE, includeDone: true, signer: "Admin" }));
    expect(sectionKeys(v.draft!)).toEqual([
      [
        "Alpha",
        [
          ["completed", [1]],
          ["due", [12, 5]], // earlier due date first
          ["progress", [6, 7]],
          ["pending", [10]],
          ["hold", [4]],
          ["unknown", [9, 11]],
          ["release", [8]],
        ],
      ],
    ]);
    const headings = v.draft!.groups[0].sections.map((s) => s.heading);
    expect(headings).toContain("Tasks for Completion by 10/12/2026 (Thursday):");
    expect(headings).toContain("Tasks Completed:");
  });

  it("leaves completed work out unless asked", async () => {
    state.cards = [mk(1, { status: "done", completed_at: "2026-11-20T00:00:00Z" }), mk(2, { status: "todo" })];
    state.given = ["k1", "k2"];
    const v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "Admin" }));
    expect(sectionKeys(v.draft!)).toEqual([["Alpha", [["unknown", [2]]]]]);
  });

  it("includeOpen adds the meeting's other open tasks", async () => {
    state.cards = [mk(1, { status: "todo" }), mk(2, { status: "todo" })];
    state.given = ["k1"];
    state.pending = ["k2", "k1"];
    const without = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    expect(without.draft!.groups[0].sections[0].lines.map((l) => l.number)).toEqual([1]);
    state.mom = null;
    const withOpen = ok(await buildMom(MID, { deadline: DEADLINE, includeOpen: true, signer: "A" }));
    expect(withOpen.draft!.groups[0].sections[0].lines.map((l) => l.number)).toEqual([1, 2]);
  });

  it("a series meeting: includeOpen adds only its own open tasks; includeOthers the apps' others", async () => {
    state.cards = [mk(1, { status: "todo" }), mk(2, { status: "todo" }), mk(3, { status: "todo" })];
    state.given = ["k1"];
    state.pending = ["k1", "k2", "k3"];
    state.links = { k1: "s1", k2: "s1", k3: "s-other" };
    const open = ok(await buildMom(MID, { deadline: DEADLINE, includeOpen: true, signer: "A" }));
    expect(open.draft!.groups[0].sections[0].lines.map((l) => l.number)).toEqual([1, 2]);
    expect(open.include_others).toBe(false);
    state.mom = null;
    const all = ok(await buildMom(MID, { deadline: DEADLINE, includeOpen: true, includeOthers: true, signer: "A" }));
    expect(all.draft!.groups[0].sections[0].lines.map((l) => l.number)).toEqual([1, 2, 3]);
    expect(all.include_others).toBe(true);
    state.links = undefined;
  });

  it("sorts lines by priority, then due date, then number", async () => {
    state.cards = [
      mk(1, { status: "in_progress", priority: "low" }),
      mk(2, { status: "in_progress", priority: "urgent", due_date: "2026-12-30" }),
      mk(3, { status: "in_progress", priority: "urgent", due_date: "2026-12-20" }),
      mk(4, { status: "in_progress", priority: "high" }),
      mk(5, { status: "in_progress", priority: "urgent" }),
    ];
    state.given = state.cards.map((t) => t.id);
    const v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    expect(v.draft!.groups[0].sections[0].lines.map((l) => l.number)).toEqual([3, 2, 5, 4, 1]);
  });

  it("always groups app by app — even one app gets its heading (General last; multi-app tasks under each)", async () => {
    state.cards = [
      mk(1, { status: "todo", targets: [target(B)] }),
      mk(2, { status: "todo", targets: [] }),
      mk(3, { status: "todo", targets: [target(A), target(B)] }),
      mk(4, { status: "todo", targets: [], general_apps: [A] }),
    ];
    state.given = state.cards.map((t) => t.id);
    const v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    expect(sectionKeys(v.draft!)).toEqual([
      ["Alpha", [["unknown", [3, 4]]]],
      ["Beta", [["unknown", [1, 3]]]],
      ["General Tasks", [["unknown", [2]]]],
    ]);
  });

  it("leaves out tasks carried from earlier meetings unless the other open tasks are asked for", async () => {
    state.cards = [mk(1, { status: "todo" }), mk(2, { status: "in_progress" }), mk(3, { status: "todo" })];
    state.given = ["k1"];
    state.carried = ["k2"];
    state.pending = ["k1", "k2", "k3"];
    const off = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    expect(sectionKeys(off.draft!)).toEqual([["Alpha", [["unknown", [1]]]]]);
    const on = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A", includeOpen: true }));
    expect(sectionKeys(on.draft!)).toEqual([["Alpha", [["progress", [2]], ["unknown", [1, 3]]]]]);
  });

  it("points format: Dear Team, a topic per point, no dates, General Action Points", async () => {
    state.template = "points";
    vi.mocked(generateJson).mockImplementation(async (parts) => {
      const text = (parts[0] as { text: string }).text;
      return { lines: [...text.matchAll(/^(\d+)\. Title: (.*)$/gm)].map((m) => ({ i: Number(m[1]), k: `Topic ${m[2]}.`, t: `${m[2]} will be done.` })) } as never;
    });
    state.cards = [mk(1, { status: "on_hold" }), mk(2, { status: "todo", due_date: "2026-12-01" }), mk(3, { status: "todo", targets: [] })];
    state.given = state.cards.map((t) => t.id);
    const v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    const d = v.draft!;
    expect(v.template).toBe("points");
    expect(d.template).toBe("points");
    expect(d.greeting).toBe("Dear Team,");
    expect(d.intro).toBe("Please find below the Minutes of Meeting (MoM) for the Mobile Weekly - 26 Nov 2026.");
    expect(sectionKeys(d)).toEqual([
      ["Alpha", [["points", [2, 1]]]], // open work in the timeline's order (due before hold)
      ["General Action Points", [["points", [3]]]],
    ]);
    expect(d.groups[0].sections[0].heading).toBe("");
    expect(d.groups[0].sections[0].lines[0]).toMatchObject({ topic: "Topic T2", text: "T2 will be done." });
  });

  it("points format without the AI: the title, under its first words as the topic", async () => {
    state.template = "points";
    vi.mocked(geminiConfigured).mockReturnValue(false);
    state.cards = [mk(1, { status: "todo", title: "Overtime column in the monthly report" })];
    state.given = ["k1"];
    const v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    expect(v.draft!.groups[0].sections[0].lines[0]).toMatchObject({ topic: "Overtime column in the", text: "Overtime column in the monthly report" });
  });

  it("counts each MOM editor's makes, and a discard keeps the counts", async () => {
    state.cards = [mk(1, { status: "todo" })];
    state.given = ["k1"];
    ok(await buildMom(MID, { deadline: DEADLINE, signer: "E", countFor: "ed1" }));
    let v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "E", countFor: "ed1" }));
    expect(v.makes).toEqual({ ed1: 2 });
    v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "Admin" })); // admins aren't counted
    expect(v.makes).toEqual({ ed1: 2 });
    const { discardDraft } = await import("@/lib/mom");
    v = ok(await discardDraft(MID));
    expect(v.draft).toBeNull();
    expect(v.makes).toEqual({ ed1: 2 });
    expect(state.mom).toMatchObject({ makes: { ed1: 2 } });
  });

  it("two people at once: a make in progress blocks the other, and a stale copy never overwrites", async () => {
    state.cards = [mk(1, { status: "todo" })];
    state.given = ["k1"];
    // Someone is making it right now.
    state.mom = { making: { by: "Yash", at: new Date().toISOString() }, updated_at: "2026-12-03T10:00:00.000Z" };
    const busy = await buildMom(MID, { deadline: DEADLINE, signer: "Sanket" });
    expect(busy).toMatchObject({ status: 409 });
    expect((busy as { error: string }).error).toMatch(/Yash is making/);
    // A mark left by a request that died no longer blocks.
    state.mom = { making: { by: "Yash", at: new Date(Date.now() - 10 * 60_000).toISOString() }, updated_at: "2026-12-03T10:00:00.000Z" };
    const v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "Sanket" }));
    expect(v.making).toBeNull();
    expect((state.mom as { making?: unknown }).making).toBeNull();
    // An edit made on an older copy is refused; on the current copy it saves.
    const { saveDraft, setFinal } = await import("@/lib/mom");
    expect(await saveDraft(MID, v.draft, "2026-01-01T00:00:00.000Z")).toMatchObject({ status: 409 });
    const saved2 = ok(await saveDraft(MID, v.draft, v.updated_at));
    // Finalizing twice (two people clicking together) is harmless.
    const f1 = ok(await setFinal(MID, true, "A", saved2.updated_at));
    expect(ok(await setFinal(MID, true, "B", saved2.updated_at)).finalized_by).toBe("A");
    expect(f1.finalized_by).toBe("A");
  });

  it("an editor's third make is refused", async () => {
    state.cards = [mk(1, { status: "todo" })];
    state.given = ["k1"];
    state.mom = { makes: { ed1: 2 }, updated_at: "2026-12-03T10:00:00.000Z" };
    expect(await buildMom(MID, { deadline: DEADLINE, signer: "E", countFor: "ed1", makeLimit: 2 })).toMatchObject({ status: 429 });
  });

  it("a one-time meeting picks its own format, which is remembered; a series keeps its series'", async () => {
    state.series = null;
    state.cards = [mk(1, { status: "todo" })];
    state.given = ["k1"];
    expect((await readMom(MID))!.template).toBe("timeline");
    const v = ok(await buildMom(MID, { template: "points", signer: "A" }));
    expect([v.template, v.draft!.template, v.draft!.greeting]).toEqual(["points", "points", "Dear Team,"]);
    // Made again without saying: the same; edited, finalized or discarded: still remembered.
    expect(ok(await buildMom(MID, { signer: "A" })).draft!.template).toBe("points");
    expect(ok(await setFinal(MID, true, "A")).template).toBe("points");
    ok(await setFinal(MID, false, "A"));
    expect(ok(await discardDraft(MID)).template).toBe("points");
    expect((await readMom(MID))!.template).toBe("points");
    expect(ok(await buildMom(MID, { template: "timeline", signer: "A" })).draft!.template).toBe("timeline");
    expect((await readMom(MID))!.template).toBe("timeline");

    state.mom = null;
    state.series = { name: "Mobile Weekly", recur_weekday: 4 };
    expect(ok(await buildMom(MID, { template: "points", signer: "A" })).draft!.template).toBe("timeline");
  });

  it("a greeting edited in one format isn't carried into the other", async () => {
    state.cards = [mk(1, { status: "todo" })];
    state.given = ["k1"];
    ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    (state.mom as { draft: MomDraft }).draft.greeting = "Hello sir,";
    state.template = "points";
    const v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    expect(v.draft!.greeting).toBe("Dear Team,");
  });

  it("writes subject, intro, recipients (active with e-mail only) and signer", async () => {
    state.cards = [mk(1, { status: "todo" })];
    state.given = ["k1"];
    const v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "Admin Person" }));
    const d = v.draft!;
    expect(d.subject).toBe("MOM - Mobile Weekly - 26-November-2026");
    expect(d.intro).toBe("Please check the MOM - Mobile Weekly for 26-November-2026 Thursday.");
    expect(d.greeting).toBe("Dear Sir,");
    expect(d.signature).toBe("Admin Person");
    expect(d.recipients).toEqual([
      { name: "Ravi Shah", email: "ravi@x.test" },
      { name: "Asha", email: "asha@x.test" },
    ]);
    expect(v.status).toBe("draft");
    expect(v.deadline).toBe(DEADLINE);
  });

  it("one-time meeting: recipients from meeting_members, title-based name", async () => {
    state.series = null;
    state.cards = [mk(1, { status: "todo" })];
    state.given = ["k1"];
    const v = ok(await buildMom(MID, { signer: "A" }));
    expect(v.draft!.subject).toBe("MOM - Weekly sync - 26-November-2026");
    expect(v.deadline).toBe("2026-12-03"); // a week after, with no schedule
    expect((env.sb!.calls as Call[]).some((c) => c.table === "meeting_members")).toBe(true);
  });

  it("an invalid deadline falls back to the series' next meeting day", async () => {
    const v = ok(await buildMom(MID, { deadline: "10/12/2026", signer: "A" }));
    expect(v.deadline).toBe("2026-12-03");
  });

  it("uses AI wording and caches it per task text", async () => {
    state.cards = [mk(1, { status: "todo", title: "Fix login" })];
    state.given = ["k1"];
    let v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    expect(v.draft!.groups[0].sections[0].lines[0].text).toBe("Fix login (worded).");
    expect(v.draft!.warning).toBeNull();
    expect(generateJson).toHaveBeenCalledTimes(1);
    // Again: cached, no AI call.
    v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    expect(generateJson).toHaveBeenCalledTimes(1);
    expect(v.draft!.groups[0].sections[0].lines[0].text).toBe("Fix login (worded).");
    // Title changed -> worded again.
    state.cards = [mk(1, { status: "todo", title: "Fix login on iOS" })];
    v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    expect(generateJson).toHaveBeenCalledTimes(2);
    expect(v.draft!.groups[0].sections[0].lines[0].text).toBe("Fix login on iOS (worded).");
  });

  it("keeps the edited greeting / signature of an earlier draft", async () => {
    state.cards = [mk(1, { status: "todo" })];
    state.given = ["k1"];
    ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    (state.mom as { draft: MomDraft }).draft.greeting = "Hello team,";
    (state.mom as { draft: MomDraft }).draft.signature = "Boss";
    const v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    expect(v.draft!.greeting).toBe("Hello team,");
    expect(v.draft!.signature).toBe("Boss");
  });

  it("sanitises AI output (control chars, whitespace, 500-char cap)", async () => {
    vi.mocked(generateJson).mockResolvedValue({ lines: [{ i: 1, t: "  Do\u0000 the\n\nthing " + "x".repeat(600) }, { i: 99, t: "nobody" }] } as never);
    state.cards = [mk(1, { status: "todo" })];
    state.given = ["k1"];
    const v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    const text = v.draft!.groups[0].sections[0].lines[0].text;
    expect(text.startsWith("Do the thing ")).toBe(true);
    expect(text).toHaveLength(500);
  });

  it("falls back to titles with a warning when AI is off, partial or failing", async () => {
    state.cards = [mk(1, { status: "todo", title: "One" }), mk(2, { status: "todo", title: "Two" })];
    state.given = ["k1", "k2"];

    vi.mocked(geminiConfigured).mockReturnValue(false);
    let v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    expect(v.draft!.warning).toMatch(/AI isn't set up/);
    expect(v.draft!.groups[0].sections[0].lines.map((l) => l.text)).toEqual(["One", "Two"]);
    expect(generateJson).not.toHaveBeenCalled();

    vi.mocked(geminiConfigured).mockReturnValue(true);
    state.mom = null;
    vi.mocked(generateJson).mockResolvedValue({ lines: [{ i: 2, t: "Two, worded." }] } as never);
    v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    expect(v.draft!.warning).toMatch(/couldn't be shortened/);
    expect(v.draft!.groups[0].sections[0].lines.map((l) => l.text)).toEqual(["One", "Two, worded."]);

    state.mom = null;
    vi.mocked(generateJson).mockRejectedValue(new GeminiError("Quota used up", 429));
    v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    expect(v.draft!.warning).toBe("Quota used up — task titles are used as written for now.");

    state.mom = null;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(generateJson).mockRejectedValue(new TypeError("fetch failed"));
    v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    expect(v.draft!.warning).toMatch(/^The AI couldn't be reached/);
  });

  it("words the lines in groups of 40, side by side under one deadline", async () => {
    state.cards = Array.from({ length: 125 }, (_, i) => mk(i + 1, { status: "todo" }));
    state.given = state.cards.map((t) => t.id);
    const v = ok(await buildMom(MID, { deadline: DEADLINE, signer: "A" }));
    expect(generateJson).toHaveBeenCalledTimes(4);
    const deadlines = vi.mocked(generateJson).mock.calls.map((c) => (c[1] as { deadline: number }).deadline);
    expect(new Set(deadlines).size).toBe(1);
    expect(v.draft!.warning).toBeNull();
    expect(v.draft!.groups[0].sections[0].lines.at(-1)!.text).toBe("T125 (worded).");
  });

  it("refuses while final; 404 for a missing meeting; 500 when tasks can't be read", async () => {
    state.mom = { status: "final", draft: {} };
    expect(await buildMom(MID, { signer: "A" })).toMatchObject({ status: 409 });
    env.sb = fakeSupabase(() => ({ data: null }));
    expect(await buildMom(MID, { signer: "A" })).toEqual({ error: "Meeting not found", status: 404 });
    env.sb = fakeSupabase(handler);
    state.mom = null;
    state.packError = true;
    expect(await buildMom(MID, { includeOpen: true, signer: "A" })).toMatchObject({ status: 500 });
  });

  it("the saved cache keeps only lines of tasks still in the mail", async () => {
    state.mom = { lines: { gone: { h: "x", t: "old" } } };
    state.cards = [mk(1, { status: "todo" })];
    state.given = ["k1"];
    await buildMom(MID, { deadline: DEADLINE, signer: "A" });
    expect(Object.keys((saved as { lines: object }).lines)).toEqual(["k1"]);
  });
});

describe("readMom / saveDraft / setFinal / momEditorIds", () => {
  beforeEach(async () => {
    state.cards = [task({ id: "k1", number: 1, title: "T1", status: "todo" })];
    state.given = ["k1"];
    ok(await buildMom(MID, { deadline: DEADLINE, signer: "Admin" }));
  });

  it("readMom returns the saved draft and settings, or defaults", async () => {
    const v = await readMom(MID);
    expect(v).toMatchObject({ status: "draft", deadline: DEADLINE, include_done: false });
    state.mom = null;
    expect(await readMom(MID)).toMatchObject({ draft: null, status: null, deadline: "2026-12-03" });
    env.sb = fakeSupabase(() => ({ data: null }));
    expect(await readMom(MID)).toBeNull();
  });

  it("saveDraft keeps only known shapes, cleans and caps text", async () => {
    const v = ok(
      await saveDraft(MID, {
        subject: "  New\u0000 subject ",
        greeting: "",
        signature: "x".repeat(500),
        extra: "dropped",
        groups: [
          {
            app: "Alpha",
            sections: [
              { key: "due", heading: "", lines: [{ task_id: "k1", number: "1", text: "Line one" }, { text: "   " }] },
              { key: "evil", heading: "x", lines: [{ text: "nope" }] },
            ],
          },
          { app: 5, sections: [] },
          null,
        ],
      }),
    );
    const d = v.draft!;
    expect(d.subject).toBe("New subject");
    expect(d.greeting).toBe("Dear Sir,");
    expect(d.signature).toHaveLength(120);
    expect(d).not.toHaveProperty("extra");
    expect(d.groups).toEqual([{ app: "Alpha", sections: [{ key: "due", heading: "Tasks for Completion by 10/12/2026 (Thursday):", lines: [{ task_id: "k1", number: 1, text: "Line one" }] }] }]);
    expect(d.warning).toBeNull();
  });

  it("saveDraft refuses junk, a missing draft and a final MOM", async () => {
    expect(await saveDraft(MID, null)).toMatchObject({ status: 400 });
    expect(await saveDraft(MID, { groups: "x" })).toMatchObject({ status: 400 });
    ok(await setFinal(MID, true, "admin-1"));
    expect(await saveDraft(MID, { groups: [] })).toMatchObject({ status: 409 });
    state.mom = {};
    expect(await saveDraft(MID, { groups: [] })).toMatchObject({ status: 409, error: "Make the MOM first" });
  });

  it("setFinal finalizes and takes back", async () => {
    const f = ok(await setFinal(MID, true, "admin-1"));
    expect(f).toMatchObject({ status: "final", finalized_by: "admin-1" });
    expect(f.finalized_at).toBeTruthy();
    const d = ok(await setFinal(MID, false, "admin-1"));
    expect(d).toMatchObject({ status: "draft", finalized_by: null, finalized_at: null });
    state.mom = {};
    expect(await setFinal(MID, true, "x")).toMatchObject({ status: 409 });
  });

  it("a failed save is a 500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    env.sb = fakeSupabase((c) => (c.ops[0]?.[0] === "update" ? { error: { message: "x" } } : handler(c)));
    expect(await setFinal(MID, true, "x")).toEqual({ error: "Couldn't save the MOM", status: 500 });
  });

  it("momEditorIds: the series' list, or the one-time meeting's; empty on error", async () => {
    expect(await momEditorIds({ id: MID, series_id: "s1" })).toEqual(["s-editor"]);
    expect(await momEditorIds({ id: MID })).toEqual(["e1", "e2"]);
    env.sb = fakeSupabase(() => ({ error: { message: "column does not exist" } }));
    expect(await momEditorIds({ id: MID })).toEqual([]);
    const s = fakeSupabase(() => ({ data: { mom_editor_ids: null } }));
    env.sb = s;
    expect(await momEditorIds({ id: MID, series_id: "s1" })).toEqual([]);
    expect(has(s.calls[0], "eq", "id", "s1")).toBe(true);
  });
});

describe("MOM from the recording: action items and decisions", () => {
  const items = () => [
    { kind: "task", text: "Check the usage points with the active license count", title: "Usage points by active licenses", app: "Alpha", due: null },
    { kind: "decision", text: "Usage points are counted from active licenses, not all employees", app: "Alpha" },
    { kind: "decision", text: "The next release goes out on Friday." },
  ];
  const shape = (d: MomDraft) => d.groups.map((g) => [g.app, g.sections.map((s) => [s.key, s.heading, s.lines.map((l) => l.text)])]);

  it("action items and decisions the AI left out: as noted, a Decisions section per app", async () => {
    rec.items = items();
    const v = ok(await buildMom(MID, { deadline: DEADLINE, actions: "only", decisions: true, signer: "Admin" }));
    expect(shape(v.draft!)).toEqual([
      ["Alpha", [["unknown", "Timeline Unknown:", ["Check the usage points with the active license count."]], ["decisions", "Decisions:", ["Usage points are counted from active licenses, not all employees."]]]],
      ["General Tasks", [["decisions", "Decisions:", ["The next release goes out on Friday."]]]],
    ]);
    expect(v.decisions).toBe(true);
    expect(v.draft!.decisions).toBe(true);
    expect(v.actions).toBe("only");
  });

  it("action items only: no decisions", async () => {
    rec.items = items();
    const v = ok(await buildMom(MID, { deadline: DEADLINE, actions: "only", decisions: false, signer: "Admin" }));
    expect(shape(v.draft!)).toEqual([["Alpha", [["unknown", "Timeline Unknown:", ["Check the usage points with the active license count."]]]]]);
    expect(v.decisions).toBe(false);
  });

  it("decisions only (no action items): the tasks plus the decisions", async () => {
    rec.items = items();
    const t = task({ id: "k1", number: 1, title: "T1", targets: [target(A)], status: "todo" });
    state.cards = [t];
    state.given = ["k1"];
    const v = ok(await buildMom(MID, { deadline: DEADLINE, actions: "none", decisions: true, signer: "Admin" }));
    expect(shape(v.draft!)).toEqual([
      ["Alpha", [["unknown", "Timeline Unknown:", ["T1 (worded)."]], ["decisions", "Decisions:", ["Usage points are counted from active licenses, not all employees."]]]],
      ["General Tasks", [["decisions", "Decisions:", ["The next release goes out on Friday."]]]],
    ]);
  });

  it("a MOM of just the decisions when the recording heard no action items", async () => {
    rec.items = items().filter((x) => x.kind === "decision");
    const v = ok(await buildMom(MID, { deadline: DEADLINE, actions: "only", decisions: true, signer: "Admin" }));
    expect(v.draft!.groups.flatMap((g) => g.sections.map((s) => s.key))).toEqual(["decisions", "decisions"]);
    // Without decisions there is nothing to write.
    state.mom = null;
    const r = await buildMom(MID, { deadline: DEADLINE, actions: "only", decisions: false, signer: "Admin" });
    expect(r).toMatchObject({ status: 409 });
  });

  it("points format: Decisions and Action items apart; nothing noted is lost", async () => {
    rec.items = items();
    state.template = "points";
    vi.mocked(generateJson).mockResolvedValue({ points: [{ from: [1], app: "General", topic: "First Point.", text: "The team will do it"}], discussed: [] } as never);
    const v = ok(await buildMom(MID, { deadline: DEADLINE, actions: "only", decisions: true, signer: "Admin" }));
    const lines = v.draft!.groups.flatMap((g) => g.sections.flatMap((s) => s.lines));
    expect(v.draft!.groups.map((g) => [g.app, g.sections.map((s) => s.heading)])).toEqual([["Alpha", ["Decisions:", "Action items:"]], ["General Action Points", ["Decisions:"]]]);
    expect(lines).toHaveLength(items().length); // one written, the rest as noted
    expect(lines.find((l) => l.topic === "First Point")).toMatchObject({ text: "Do it." });
    expect(lines.some((l) => /\bthe team will\b/i.test(l.text))).toBe(false);
    // Edited and saved: the parts of an older draft stay. Made again from the same recording: no second AI call.
    const subs = [{ topic: "Part", text: "Check it." }, { topic: "Other", text: "It is done." }];
    const withParts = { ...v.draft!, groups: v.draft!.groups.map((g) => ({ ...g, sections: g.sections.map((x) => ({ ...x, lines: x.lines.map((l) => (l.topic === "First Point" ? { ...l, subs } : l)) })) })) };
    const edited = ok(await saveDraft(MID, withParts, v.updated_at));
    expect(edited.draft!.groups.flatMap((g) => g.sections.flatMap((s) => s.lines)).find((l) => l.subs)!.subs).toHaveLength(2);
    const calls = vi.mocked(generateJson).mock.calls.length;
    ok(await buildMom(MID, { deadline: DEADLINE, actions: "only", decisions: true, signer: "Admin" }));
    expect(vi.mocked(generateJson).mock.calls.length).toBe(calls);
  });

  it("timeline format: the AI's wording under the product it named, by the day that was said", async () => {
    rec.items = [
      { kind: "task", text: "Hide extra fields", due: "Friday" },
      { kind: "task", text: "Move the check-in button" },
      { kind: "decision", text: "No new modules for now" },
    ];
    vi.mocked(generateJson).mockResolvedValue({ points: [
      { from: [1], app: "Panel Web", topic: "Extra fields", text: "Hide the extra fields on the Shift page."},
      { from: [2], app: "panel web", topic: "Check-in button", text: "Show the check-in button at the top of the card."},
      { from: [3], app: "Common for A and B", topic: "New modules", text: "No new modules will be added for now."},
    ] } as never);
    const v = ok(await buildMom(MID, { deadline: DEADLINE, actions: "only", decisions: true, signer: "Admin" }));
    // A group named for one entry only is no group: it goes to General.
    expect(v.draft!.groups.map((g) => [g.app, g.sections.map((s) => [s.key, s.lines.map((l) => l.text)])])).toEqual([
      ["Panel Web", [["due", ["Hide the extra fields on the Shift page."]], ["unknown", ["Show the check-in button at the top of the card."]]]],
      ["General Tasks", [["decisions", ["No new modules will be added for now."]]]],
    ]);
  });

  it("points format when the AI is busy: the points as noted, with a warning", async () => {
    rec.items = items();
    state.template = "points";
    vi.mocked(generateJson).mockRejectedValue(new GeminiError("The AI is busy", 503));
    const v = ok(await buildMom(MID, { deadline: DEADLINE, actions: "only", decisions: true, signer: "Admin" }));
    expect(v.draft!.warning).toContain("as noted");
    expect(v.draft!.groups.flatMap((g) => g.sections.flatMap((s) => s.lines))).toHaveLength(items().length);
  });

  it("keep_settings keeps the saved decisions choice; saving an edited draft keeps the section", async () => {
    rec.items = items();
    ok(await buildMom(MID, { deadline: DEADLINE, actions: "only", decisions: true, signer: "Admin" }));
    const again = ok(await buildMom(MID, { actions: "only", keepSettings: true, signer: "Admin" }));
    expect(again.decisions).toBe(true);
    const edited = ok(await saveDraft(MID, again.draft, again.updated_at));
    expect(edited.draft!.groups.flatMap((g) => g.sections.map((s) => s.key))).toContain("decisions");
  });

  it("repeated decisions are written once", async () => {
    rec.items = [...items(), { kind: "decision", text: "The next release goes out on Friday." }];
    const v = ok(await buildMom(MID, { deadline: DEADLINE, actions: "only", decisions: true, signer: "Admin" }));
    expect(v.draft!.groups.find((g) => g.app === "General Tasks")!.sections[0].lines).toHaveLength(1);
  });
});
