import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase, has, type Call } from "../helpers/fake-supabase";
import type { SessionUser } from "@/lib/auth";
import type { TaskCard } from "@/lib/types";

const db = vi.hoisted(() => ({ sb: null as null | ReturnType<typeof import("../helpers/fake-supabase").fakeSupabase> }));
const ai = vi.hoisted(() => ({ on: true, run: vi.fn() }));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => db.sb!.client }));
vi.mock("@/lib/chat/server", () => ({ chatGate: async () => null }));
vi.mock("@/lib/gemini", () => ({ geminiConfigured: () => ai.on, generateJson: vi.fn(), modelOrder: () => ["m"], GeminiError: class GeminiError extends Error {} }));
vi.mock("@/lib/gemini-quick", () => ({ quickJson: (...a: unknown[]) => ai.run(...a) }));

import { cleanMatches, reuseComment, sameByWords, shortlist } from "@/lib/task-dup";
import { findSame } from "@/lib/task-dup-run";
import { GeminiError } from "@/lib/gemini";
import { parseItemRef } from "@/lib/transcript/mark-item";

const card = (number: number, title: string, more: Partial<TaskCard> = {}) => ({ id: `t${number}`, number, title, description: null, status: "in_progress", targets: [], general_apps: [], assignees: [], created_by: null, created_at: "2026-12-01T00:00:00Z", completed_at: null, ...more }) as unknown as TaskCard;
const app = (id: string) => ({ general_apps: [{ id, name: id }] }) as unknown as Partial<TaskCard>;
const pool = [card(1, "Check PayPal Braintree features, pricing and costs"), card(2, "50 backlink creation for InOut"), card(3, "Fix login crash", app("a1"))];

describe("comparing by words", () => {
  it("finds a near-identical title, not a different batch or another app", () => {
    expect(sameByWords({ title: "Check Braintree PayPal pricing, features, costs" }, pool)?.number).toBe(1);
    expect(sameByWords({ title: "2nd 50 backlink creation for InOut" }, pool)).toBeNull();
    expect(sameByWords({ title: "Fix login crash", app_ids: ["a2"] }, pool)).toBeNull();
    expect(sameByWords({ title: "Fix login crash", app_ids: ["a1"] }, pool)?.number).toBe(3);
  });
  it("shortlists the nearest first", () => {
    expect(shortlist({ title: "Braintree charges" }, pool)[0].number).toBe(1);
  });
});

describe("the AI's answer", () => {
  it("only tasks it was shown, with that task's own title, never another app's", () => {
    const items = [{ title: "a" }, { title: "b" }, { title: "c", app_ids: ["a2"] }];
    const r = cleanMatches({ matches: [{ item: 1, same: true, task: 1, title: "Check PayPal Braintree features, pricing and costs" }, { item: 2, same: true, task: 2, title: "Fix login crash" }, { item: 3, same: true, task: 3, title: "Fix login crash" }, { item: 1, same: true, task: 99 }, { item: 9, same: true, task: 1 }] }, items, pool);
    expect(r.map((t) => t?.number ?? null)).toEqual([1, null, null]);
    expect(cleanMatches("nonsense", items, pool)).toEqual([null, null, null]);
  });
});

describe("findSame", () => {
  const admin: SessionUser = { uid: "u1", role: "admin", email: "a@x", tv: 0, mc: false };
  const member: SessionUser = { uid: "u2", role: "member", email: "m@x", tv: 0, mc: false };
  let calls: Call[] = [];
  beforeEach(() => {
    ai.on = true;
    ai.run.mockReset();
    calls = [];
    db.sb = fakeSupabase((c) => {
      calls.push(c);
      return c.table === "tasks" ? { data: pool.map((task_card) => ({ task_card })) } : { data: [] };
    });
  });
  it("returns what the hint shows", async () => {
    ai.run.mockResolvedValue({ matches: [{ item: 1, why: "", same: true, task: 1, title: "Check PayPal Braintree features, pricing and costs" }] });
    const [m] = await findSame(admin, [{ title: "See what Braintree charges" }]);
    expect(m).toMatchObject({ id: "t1", number: 1, status: "in_progress" });
  });
  it("AI busy: near-identical titles still count, nothing throws, and it is asked again next time", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    ai.run.mockRejectedValue(new (GeminiError as unknown as new (m: string) => Error)("busy"));
    const item = [{ title: "Check Braintree PayPal pricing, features, costs" }];
    expect((await findSame(admin, item))[0]?.number).toBe(1);
    await findSame(admin, item);
    expect(ai.run).toHaveBeenCalledTimes(2);
  });
  it("a member's tasks go through the Tasks list's rule", async () => {
    ai.on = false;
    await findSame(member, [{ title: "Anything at all" }]);
    const q = calls.find((c) => c.table === "tasks")!;
    expect(q.ops.filter((o) => o[0] === "or")).toHaveLength(2);
    expect(has(q, "neq", "status", "cancelled")).toBe(true);
  });
});

describe("Use this task", () => {
  const existing = { title: "Check Braintree pricing", description: "Compare plans and fees" };
  it("comments only with what is new", () => {
    expect(reuseComment({ title: "Check Braintree pricing.", description: "compare plans", existing, meeting: null })).toBe("");
    expect(reuseComment({ title: "Check Braintree pricing", description: "Ask about refunds", existing, meeting: null })).toBe("Asked for again:\nAsk about refunds");
    expect(reuseComment({ title: "See Braintree fees", description: "", existing, meeting: { title: "Weekly", day: "17 Dec 2026" } })).toBe("Given again in “Weekly” (17 Dec 2026).\nSee Braintree fees");
  });
  it("reads an action item's reference strictly", () => {
    expect(parseItemRef("0b0f7a52-1111-4222-8333-444455556666:3:abc12")).toEqual({ recordingId: "0b0f7a52-1111-4222-8333-444455556666", index: 3 });
    expect(parseItemRef("x:3:abc")).toBeNull();
    expect(parseItemRef(undefined)).toBeNull();
  });
});
