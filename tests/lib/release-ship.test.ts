import { describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth";
import { fakeSupabase, has, verb, type Call, type Handler } from "../helpers/fake-supabase";

const db = vi.hoisted(() => ({ sb: null as null | ReturnType<typeof import("../helpers/fake-supabase").fakeSupabase> }));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => db.sb!.client }));
vi.mock("next/server", () => ({ after: () => undefined }));
vi.mock("@/lib/notify", () => ({ notifyUsers: vi.fn(async () => undefined) }));

import { resyncShipStatus, setReleaseTasks } from "@/lib/releases";

const admin: SessionUser = { uid: "admin-1", role: "admin", email: "a@x", tv: 0, mc: false };
const member: SessionUser = { uid: "member-1", role: "member", email: "m@x", tv: 0, mc: false };
/** Approval requests filed during the last world (task_request_status). */
const requested: { task: string; to: string }[] = [];

interface World {
  tasks: { id: string; status: string; requested_status?: string | null }[];
  targets: { task_id: string; released_at: string | null }[];
  logs: { task_id: string; from_status: string | null; to_status: string; note: string | null }[];
}

/** Answers the reads resyncShipStatus makes; records each status change it applies. */
function world(w: World) {
  const applied: { task: string; to: string; note: string }[] = [];
  requested.length = 0;
  const handler: Handler = (c: Call) => {
    if (c.rpc === "task_request_status") {
      const a = c.args as { p_task: string; p_to: string };
      requested.push({ task: a.p_task, to: a.p_to });
      return {};
    }
    if (c.rpc === "task_apply_status") {
      const a = c.args as { p_task: string; p_to: string; p_note: string };
      applied.push({ task: a.p_task, to: a.p_to, note: a.p_note });
      return {};
    }
    if (c.table === "tasks") return { data: w.tasks.map((t) => ({ requested_status: null, ...t })) };
    if (c.table === "task_targets") return { data: w.targets };
    if (c.table === "task_status_log") return { data: [...w.logs].reverse() }; // newest first
    return undefined;
  };
  db.sb = fakeSupabase(handler);
  return applied;
}

const shipStep = (task: string, from: string, to: "partial" | "done") => ({ task_id: task, from_status: from, to_status: to, note: "Shipped on 1 of 2 targets — App Android v1" });

describe("resyncShipStatus", () => {
  it("puts a Partly released task back to its earlier status when nothing ships any more (the T99 case)", async () => {
    const applied = world({
      tasks: [{ id: "t99", status: "partial" }],
      targets: [{ task_id: "t99", released_at: null }, { task_id: "t99", released_at: null }],
      logs: [{ task_id: "t99", from_status: "todo", to_status: "in_progress", note: null }, shipStep("t99", "in_progress", "partial")],
    });
    await resyncShipStatus(["t99"], admin, "apps changed");
    expect(applied).toEqual([{ task: "t99", to: "in_progress", note: "No longer shipped — apps changed" }]);
  });

  it("falls back to To do when the history doesn't say", async () => {
    const applied = world({ tasks: [{ id: "a", status: "partial" }], targets: [{ task_id: "a", released_at: null }], logs: [] });
    await resyncShipStatus(["a"], admin, "x");
    expect(applied[0].to).toBe("todo");
  });

  it("moves Partly released to Done when the only unshipped target was removed", async () => {
    const applied = world({ tasks: [{ id: "a", status: "partial" }], targets: [{ task_id: "a", released_at: "2026-11-01T06:30:00Z" }], logs: [shipStep("a", "todo", "partial")] });
    await resyncShipStatus(["a"], admin, "apps changed");
    expect(applied[0].to).toBe("done");
  });

  it("takes a release-made Done back to Partly released when one target is un-shipped", async () => {
    const applied = world({
      tasks: [{ id: "a", status: "done" }],
      targets: [{ task_id: "a", released_at: "2026-11-01T06:30:00Z" }, { task_id: "a", released_at: null }],
      logs: [shipStep("a", "todo", "partial"), { task_id: "a", from_status: "partial", to_status: "done", note: "Shipped — App iOS v1" }],
    });
    await resyncShipStatus(["a"], admin, "x");
    expect(applied).toEqual([{ task: "a", to: "partial", note: "Shipped on 1 of 2 targets — x" }]);
  });

  it("never touches a Done set by hand, a task with a pending request, or other statuses", async () => {
    const applied = world({
      tasks: [{ id: "byhand", status: "done" }, { id: "asking", status: "partial", requested_status: "done" }, { id: "open", status: "in_progress" }],
      targets: [{ task_id: "byhand", released_at: null }, { task_id: "asking", released_at: null }, { task_id: "open", released_at: null }],
      logs: [{ task_id: "byhand", from_status: "in_review", to_status: "done", note: null }],
    });
    await resyncShipStatus(["byhand", "asking", "open"], admin, "x");
    expect(applied).toEqual([]);
  });

  it("a member's edit files a request for a move the policy guards instead of applying it", async () => {
    const applied = world({ tasks: [{ id: "a", status: "partial" }], targets: [{ task_id: "a", released_at: "2026-11-01T06:30:00Z" }], logs: [shipStep("a", "todo", "partial")] });
    const r = await resyncShipStatus(["a"], member, "apps changed", { policy: { mode: "done_only" } });
    expect(applied).toEqual([]);
    expect(requested).toEqual([{ task: "a", to: "done" }]);
    expect(r).toEqual([{ id: "a", from: "partial", to: "done", requested: true }]);
  });

  it("a member's unguarded move still applies directly", async () => {
    const applied = world({ tasks: [{ id: "a", status: "partial" }], targets: [{ task_id: "a", released_at: null }], logs: [shipStep("a", "in_progress", "partial")] });
    await resyncShipStatus(["a"], member, "x", { policy: { mode: "done_only" } });
    expect(applied.map((x) => x.to)).toEqual(["in_progress"]);
    expect(requested).toEqual([]);
  });

  it("an admin (or no policy given) applies a guarded move directly", async () => {
    const applied = world({ tasks: [{ id: "a", status: "partial" }], targets: [{ task_id: "a", released_at: "2026-11-01T06:30:00Z" }], logs: [shipStep("a", "todo", "partial")] });
    await resyncShipStatus(["a"], admin, "x", { policy: { mode: "all" } });
    expect(applied.map((x) => x.to)).toEqual(["done"]);
    expect(requested).toEqual([]);
  });

  it("leaves a status that already matches what ships", async () => {
    const applied = world({ tasks: [{ id: "a", status: "partial" }], targets: [{ task_id: "a", released_at: "2026-11-01T06:30:00Z" }, { task_id: "a", released_at: null }], logs: [shipStep("a", "todo", "partial")] });
    await resyncShipStatus(["a"], admin, "x");
    expect(applied).toEqual([]);
  });
});

describe("setReleaseTasks — unticking", () => {
  function release(linked: { task_id: string; released_at: string | null; number: number }[]) {
    const sb = fakeSupabase((c) => {
      if (c.table === "task_targets" && verb(c) === "select") return { data: linked.map((l) => ({ task_id: l.task_id, released_at: l.released_at, task: { number: l.number } })) };
      if (c.table === "tasks") return { data: [] };
      return undefined;
    });
    db.sb = sb;
    return sb;
  }

  it("an admin's untick takes a SHIPPED task out of the version and clears its shipped stamp", async () => {
    const sb = release([{ task_id: "t99", released_at: "2026-11-01T06:30:00Z", number: 99 }]);
    const r = await setReleaseTasks("rel", "app", "android", [], { unship: true, actor: admin, label: "App Android v1" });
    expect(r.kept).toEqual([]);
    const unship = sb.calls.find((c) => c.table === "task_targets" && verb(c) === "update" && JSON.stringify(c.ops[0][1][0]) === JSON.stringify({ release_id: null, released_at: null }));
    expect(unship && has(unship, "in", "task_id", ["t99"])).toBe(true);
  });

  it("without unship (a member) a shipped task stays and is reported", async () => {
    const sb = release([{ task_id: "t99", released_at: "2026-11-01T06:30:00Z", number: 99 }]);
    const r = await setReleaseTasks("rel", "app", "android", [], { unship: false });
    expect(r.kept).toEqual([99]);
    expect(sb.calls.some((c) => c.table === "task_targets" && verb(c) === "update")).toBe(false);
  });

  it("an unshipped task simply leaves the version", async () => {
    const sb = release([{ task_id: "t5", released_at: null, number: 5 }]);
    await setReleaseTasks("rel", "app", "android", []);
    const out = sb.calls.find((c) => c.table === "task_targets" && verb(c) === "update");
    expect(out?.ops[0][1][0]).toEqual({ release_id: null });
  });
});
