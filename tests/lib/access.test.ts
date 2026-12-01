import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth";
import { fakeSupabase, has, type Handler } from "../helpers/fake-supabase";

const db = vi.hoisted(() => ({ handler: (() => undefined) as Handler, sb: null as null | ReturnType<typeof import("../helpers/fake-supabase").fakeSupabase> }));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => db.sb!.client }));
vi.mock("@/lib/activity", () => ({ logActivity: vi.fn(async () => undefined) }));

import { canApprove, canChangeStatus, canDeleteTask, canEditTask, isAdmin } from "@/lib/task-access";
import { NONE_ID, canSeeApp, canSeeTask, visibleAppIds } from "@/lib/visibility";
import {
  canAccessMeeting,
  canAccessRecording,
  canAccessSeries,
  canKeepUploading,
  canUseOriginMeeting,
  closeOverdueMeetings,
  memberMeetingIds,
  memberSeriesIds,
} from "@/lib/series-access";
import { logActivity } from "@/lib/activity";

const admin: SessionUser = { uid: "admin-1", role: "admin", email: "a@x", tv: 0, mc: false };
const member: SessionUser = { uid: "mem-1", role: "member", email: "m@x", tv: 0, mc: false };
const other: SessionUser = { uid: "mem-2", role: "member", email: "o@x", tv: 0, mc: false };

function withDb(handler: Handler) {
  db.sb = fakeSupabase(handler);
  return db.sb;
}
beforeEach(() => {
  vi.mocked(logActivity).mockClear();
  withDb(() => undefined);
});

describe("task-access (pure rules)", () => {
  const t = { created_by: "mem-1", status: "todo", assignee_ids: ["mem-3"] };
  it("admins may do everything", () => {
    expect(isAdmin(admin)).toBe(true);
    expect(canEditTask(admin, t)).toBe(true);
    expect(canChangeStatus(admin, t)).toBe(true);
    expect(canApprove(admin)).toBe(true);
    expect(canDeleteTask(admin, t)).toBe(true);
  });
  it("the creator and assignees may edit and move status, never approve or delete", () => {
    const assignee: SessionUser = { ...member, uid: "mem-3" };
    for (const u of [member, assignee]) {
      expect(canEditTask(u, t)).toBe(true);
      expect(canChangeStatus(u, t)).toBe(true);
      expect(canApprove(u)).toBe(false);
      expect(canDeleteTask(u, t)).toBe(false);
    }
  });
  it("an uninvolved member may do nothing", () => {
    expect(isAdmin(other)).toBe(false);
    expect(canEditTask(other, t)).toBe(false);
    expect(canChangeStatus(other, t)).toBe(false);
  });
  it("a task with no creator (system-made) is only the assignees' and admins'", () => {
    const sys = { created_by: null, status: "todo", assignee_ids: [] };
    expect(canEditTask(member, sys)).toBe(false);
    expect(canEditTask(admin, sys)).toBe(true);
  });
  it("an unknown role is not an admin", () => {
    const weird = { ...member, role: "Admin" };
    expect(isAdmin(weird)).toBe(false);
    expect(canDeleteTask(weird, { created_by: weird.uid, status: "todo", assignee_ids: [] })).toBe(false);
  });
});

describe("visibility", () => {
  it("admins are unrestricted without a query", async () => {
    const sb = withDb(() => undefined);
    expect(await visibleAppIds(admin)).toBeNull();
    expect(await canSeeApp(admin, "any")).toBe(true);
    expect(await canSeeTask(admin, "t")).toBe(true);
    expect(sb.calls).toHaveLength(0);
  });
  it("members see the apps they belong to", async () => {
    const sb = withDb((c) => (c.table === "app_members" ? { data: [{ app_id: "a1" }, { app_id: "a2" }] } : undefined));
    expect(await visibleAppIds(member)).toEqual(["a1", "a2"]);
    expect(has(sb.calls[0], "eq", "user_id", member.uid)).toBe(true);
    expect(await canSeeApp(member, "a2")).toBe(true);
    expect(await canSeeApp(member, "a3")).toBe(false);
  });
  it("fails closed on a database error", async () => {
    withDb(() => ({ data: null, error: { message: "down" } }));
    expect(await visibleAppIds(member)).toEqual([]);
    expect(await canSeeApp(member, "a1")).toBe(false);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await canSeeTask(member, "t1")).toBe(false);
  });
  it("canSeeTask asks task_visible and needs exactly true", async () => {
    const sb = withDb((c) => (c.rpc === "task_visible" ? { data: (c.args as { p_task: string }).p_task === "ok" } : undefined));
    expect(await canSeeTask(member, "ok")).toBe(true);
    expect(await canSeeTask(member, "no")).toBe(false);
    expect(sb.calls[0].args).toEqual({ p_task: "ok", p_user: member.uid });
    withDb(() => ({ data: "true" }));
    expect(await canSeeTask(member, "x")).toBe(false);
  });
  it("NONE_ID is the nil uuid", () => {
    expect(NONE_ID).toBe("00000000-0000-0000-0000-000000000000");
  });
});

describe("series-access", () => {
  // mem-1 is in series s1; a member of one-time meeting m-own.
  const handler: Handler = (c) => {
    if (c.table === "meeting_series_members") return { data: c.ops.some((o) => o[0] === "eq" && o[1][1] === member.uid) ? [{ series_id: "s1" }] : [] };
    if (c.table === "meeting_members") {
      if (c.ops[0][1][0] === "meeting_id") return { data: [{ meeting_id: "m-own" }] };
      const ok = has(c, "eq", "meeting_id", "m-own") && has(c, "eq", "user_id", member.uid);
      return { data: ok ? { user_id: member.uid } : null };
    }
    if (c.table === "meetings") {
      if (has(c, "eq", "id", "m-s1")) return { data: { id: "m-s1", series_id: "s1" } };
      if (has(c, "eq", "id", "m-own")) return { data: { id: "m-own", series_id: null } };
      return { data: null };
    }
    return undefined;
  };
  beforeEach(() => withDb(handler));

  it("memberSeriesIds / memberMeetingIds read the member lists", async () => {
    expect(await memberSeriesIds(member.uid)).toEqual(["s1"]);
    expect(await memberSeriesIds(other.uid)).toEqual([]);
    expect(await memberMeetingIds(member.uid)).toEqual(["m-own"]);
  });
  it("member lookups fail closed on error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    withDb(() => ({ error: { message: "boom" } }));
    expect(await memberSeriesIds(member.uid)).toEqual([]);
    expect(await memberMeetingIds(member.uid)).toEqual([]);
    expect(await canAccessMeeting(member, { id: "m-s1", series_id: "s1" })).toBe(false);
  });

  it("canAccessMeeting: admin; series member; one-time meeting's own people", async () => {
    expect(await canAccessMeeting(admin, { id: "zzz", series_id: "nope" })).toBe(true);
    expect(await canAccessMeeting(member, { id: "m-s1", series_id: "s1" })).toBe(true);
    expect(await canAccessMeeting(other, { id: "m-s1", series_id: "s1" })).toBe(false);
    expect(await canAccessMeeting(member, { id: "m-s2", series_id: "s2" })).toBe(false);
    expect(await canAccessMeeting(member, { id: "m-own", series_id: null })).toBe(true);
    expect(await canAccessMeeting(other, { id: "m-own", series_id: null })).toBe(false);
  });
  it("a series meeting ignores one-time membership (series rules win)", async () => {
    // m-own appears in meeting_members, but with a series set only the series list counts.
    expect(await canAccessMeeting(member, { id: "m-own", series_id: "s2" })).toBe(false);
  });
  it("no id and no series -> members are refused", async () => {
    expect(await canAccessMeeting(member, {})).toBe(false);
    expect(await canAccessMeeting(member, { id: null, series_id: null })).toBe(false);
  });

  it("canUseOriginMeeting: the meeting must exist and be open to the person", async () => {
    expect(await canUseOriginMeeting(member, "m-s1")).toBe(true);
    expect(await canUseOriginMeeting(member, "m-own")).toBe(true);
    expect(await canUseOriginMeeting(other, "m-s1")).toBe(false);
    expect(await canUseOriginMeeting(admin, "missing")).toBe(false);
  });

  it("canAccessRecording follows its meeting; an orphan recording is admin-only", async () => {
    expect(await canAccessRecording(admin, null)).toBe(true);
    expect(await canAccessRecording(member, null)).toBe(false);
    expect(await canAccessRecording(member, undefined)).toBe(false);
    expect(await canAccessRecording(member, { id: "m-s1", series: { id: "s1" } })).toBe(true);
    expect(await canAccessRecording(member, { id: "m-own", series: null })).toBe(true);
    expect(await canAccessRecording(other, { id: "m-own" })).toBe(false);
  });

  it("canAccessSeries", async () => {
    expect(await canAccessSeries(admin, null)).toBe(true);
    expect(await canAccessSeries(member, "s1")).toBe(true);
    expect(await canAccessSeries(member, "s2")).toBe(false);
    expect(await canAccessSeries(member, null)).toBe(false);
    expect(await canAccessSeries(member, undefined)).toBe(false);
  });

  it("canKeepUploading: admin, or the recorder while still on the meeting", async () => {
    const r = { recorded_by: member.uid, meeting: { id: "m-s1", series: { id: "s1" } } };
    expect(await canKeepUploading(admin, { ...r, recorded_by: "someone" })).toBe(true);
    expect(await canKeepUploading(member, r)).toBe(true);
    expect(await canKeepUploading(other, { ...r, recorded_by: other.uid })).toBe(false); // taken off / never on it
    expect(await canKeepUploading(member, { ...r, recorded_by: other.uid })).toBe(false); // not theirs
    expect(await canKeepUploading(member, { recorded_by: member.uid, meeting: null })).toBe(false);
  });
});

describe("closeOverdueMeetings", () => {
  const meetings = [
    // past day, inherits series auto_close = true -> closes
    { id: "past-series", title: "A", held_at: "2026-11-28T05:30:00Z", auto_close: null, series: { auto_close: true } },
    // past day, series as an embed array saying false -> stays
    { id: "past-noclose", title: "B", held_at: "2026-11-28T05:30:00Z", auto_close: null, series: [{ auto_close: false }] },
    // past day, meeting says false overriding series true -> stays
    { id: "past-override", title: "C", held_at: "2026-11-28T05:30:00Z", auto_close: false, series: { auto_close: true } },
    // past day, no series, nothing set -> default true -> closes
    { id: "past-default", title: "D", held_at: "2026-11-29T18:29:00Z", auto_close: null, series: null },
    // today (India) -> stays
    { id: "today", title: "E", held_at: "2026-11-30T18:30:00Z", auto_close: true, series: null },
    // past, but someone else closed it first (update matches no row) -> not counted
    { id: "race", title: "F", held_at: "2026-11-01T05:30:00Z", auto_close: true, series: null },
  ];
  const handler: Handler = (c) => {
    if (c.table === "meetings" && c.ops[0][0] === "select" && has(c, "limit", 200)) return { data: meetings };
    if (c.table === "meetings" && c.ops[0][0] === "select") {
      const id = c.ops.find((o) => o[0] === "eq" && o[1][0] === "id")?.[1][1];
      return { data: { id, series_id: null, status: "open" } };
    }
    if (c.table === "meetings" && c.ops[0][0] === "update") {
      return { data: has(c, "eq", "id", "race") ? [] : [{ id: "x" }] };
    }
    return undefined;
  };

  const run = async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T06:00:00Z")); // Dec 1 in India
    const sb = withDb(handler);
    const n = await closeOverdueMeetings(true);
    vi.useRealTimers();
    const updated = sb.calls.filter((c) => c.table === "meetings" && c.ops[0][0] === "update").map((c) => c.ops.find((o) => o[0] === "eq")?.[1][1]);
    const logged = vi.mocked(logActivity).mock.calls.map((c) => c[0].entityId);
    return { sb, n, updated, logged };
  };

  it("tries to close only meetings whose India day is over and that want to close", async () => {
    const { sb, updated } = await run();
    expect(updated.sort()).toEqual(["past-default", "past-series", "race"]);
    // Updates are conditional on still being open, and freeze status + time.
    const upd = sb.calls.find((c) => c.ops[0][0] === "update")!;
    expect(has(upd, "eq", "status", "open")).toBe(true);
    expect(upd.ops[0][1][0]).toMatchObject({ status: "finalized" });
    expect(typeof (upd.ops[0][1][0] as { finalized_at: string }).finalized_at).toBe("string");
  });

  it("logs and counts the meetings it closed", async () => {
    const { logged } = await run();
    expect(logged).toEqual(expect.arrayContaining(["past-series", "past-default"]));
  });

  // BUG: finalizeMeeting returns { error: null, skipped: true } when another instance
  // closed the meeting first, but closeOverdueMeetings only checks `error`, so the
  // losing instance still counts it and writes a second "Closed meeting automatically"
  // audit row — exactly what the conditional update was meant to prevent.
  it("a meeting another instance already closed is neither counted nor logged again", async () => {
    const { n, logged } = await run();
    expect(logged).not.toContain("race");
    expect(n).toBe(2);
  });

  it("without force it sweeps at most once a minute", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-05T06:00:00Z"));
    const sb = withDb(handler);
    await closeOverdueMeetings();
    const first = sb.calls.length;
    expect(first).toBeGreaterThan(0);
    vi.setSystemTime(new Date("2026-12-05T06:00:30Z"));
    expect(await closeOverdueMeetings()).toBe(0);
    expect(sb.calls.length).toBe(first);
    vi.setSystemTime(new Date("2026-12-05T06:01:01Z"));
    await closeOverdueMeetings();
    expect(sb.calls.length).toBeGreaterThan(first);
    vi.useRealTimers();
  });

  it("a failing sweep closes nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    withDb(() => ({ error: { message: "down" } }));
    expect(await closeOverdueMeetings(true)).toBe(0);
  });
});
