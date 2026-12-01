import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase, has, type Call, type Handler } from "../helpers/fake-supabase";

const env = vi.hoisted(() => ({ sb: null as null | { client: unknown; calls: unknown[] } }));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => env.sb!.client }));
vi.mock("@/lib/series-access", () => ({ closeOverdueMeetings: vi.fn(async () => 0) }));
vi.mock("@/lib/notify", () => ({ adminIds: vi.fn(async () => ["admin-1"]), notifyUsers: vi.fn(async () => undefined) }));
vi.mock("@/lib/activity", () => ({ logActivity: vi.fn(async () => undefined) }));

import { createScheduledMeetings } from "@/lib/meeting-schedule";
import { closeOverdueMeetings } from "@/lib/series-access";
import { notifyUsers } from "@/lib/notify";
import { logActivity } from "@/lib/activity";

type Series = { id: string; name: string; app_ids: string[]; recur_weekday: number; recur_time: string; recur_last: string | null };
interface World {
  series: Series[] | null;
  sameDay: boolean;
  open: { id: string; title: string } | null;
  notified: number;
  claimed: boolean;
  insertError: boolean;
}
let w: World;
const S1: Series = { id: "s1", name: "Mobile", app_ids: ["a1"], recur_weekday: 4, recur_time: "11:00", recur_last: null };

const handler: Handler = (c: Call) => {
  const verb = c.ops[0]?.[0];
  if (c.table === "meeting_series" && verb === "select") return w.series ? { data: w.series } : { error: { message: "column does not exist" } };
  if (c.table === "meeting_series" && verb === "update") {
    if (has(c, "select", "id")) return { data: w.claimed ? [{ id: "s1" }] : [] };
    return {};
  }
  if (c.table === "meetings" && verb === "select" && has(c, "eq", "status", "open")) return { data: w.open };
  if (c.table === "meetings" && verb === "select") return { data: w.sameDay ? { id: "m-old" } : null };
  if (c.table === "meetings" && verb === "insert") return w.insertError ? { error: { message: "insert failed: x" } } : { data: { id: "m-new", title: (c.ops[0][1][0] as { title: string }).title } };
  if (c.table === "notifications") return { count: w.notified };
  return undefined;
};

let sb: ReturnType<typeof fakeSupabase>;
const at = (iso: string) => {
  vi.setSystemTime(new Date(iso));
  return new Date(iso);
};
beforeEach(() => {
  w = { series: [{ ...S1 }], sameDay: false, open: null, notified: 0, claimed: true, insertError: false };
  sb = fakeSupabase(handler);
  env.sb = sb;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.mocked(closeOverdueMeetings).mockClear();
  vi.mocked(notifyUsers).mockClear();
  vi.mocked(logActivity).mockClear();
});
afterEach(() => vi.useRealTimers());

const WED_9AM = "2026-12-02T03:30:00Z"; // Wednesday 09:00 India; the series meets Thursdays 11:00

describe("createScheduledMeetings", () => {
  it("does nothing when no series repeats (or the column is missing)", async () => {
    w.series = [];
    expect(await createScheduledMeetings(at(WED_9AM))).toEqual({ created: [], skipped: [] });
    w.series = null;
    expect(await createScheduledMeetings(at(WED_9AM))).toEqual({ created: [], skipped: [] });
    expect(closeOverdueMeetings).not.toHaveBeenCalled();
  });

  it("creates the meeting the day before, claiming the day first", async () => {
    const out = await createScheduledMeetings(at(WED_9AM));
    expect(closeOverdueMeetings).toHaveBeenCalledWith(true);
    expect(out.created).toEqual([{ series: "Mobile", meeting_id: "m-new", held_at: "2026-12-03T05:30:00.000Z" }]);
    const claim = sb.calls.find((c) => c.table === "meeting_series" && c.ops[0][0] === "update" && has(c, "select", "id"))!;
    expect(claim.ops[0][1][0]).toEqual({ recur_last: "2026-12-03" });
    expect(has(claim, "is", "recur_last", null)).toBe(true);
    const ins = sb.calls.find((c) => c.ops[0]?.[0] === "insert")!;
    expect(ins.ops[0][1][0]).toEqual({ title: "Mobile · 3 Dec 2026", held_at: "2026-12-03T05:30:00.000Z", created_by: null, series_id: "s1", app_ids: ["a1"] });
    // claim happens before the insert
    expect(sb.calls.indexOf(claim)).toBeLessThan(sb.calls.indexOf(ins));
    expect(logActivity).toHaveBeenCalledWith(expect.objectContaining({ action: "meeting.create", entityId: "m-new", summary: expect.stringContaining("every Thursday at 11:00") }));
  });

  it("from Wednesday 00:00 India time, not earlier", async () => {
    expect((await createScheduledMeetings(at("2026-12-01T18:29:00Z"))).created).toHaveLength(0); // Tue 23:59 IST
    expect((await createScheduledMeetings(at("2026-12-01T18:30:00Z"))).created).toHaveLength(1); // Wed 00:00 IST
  });

  it("the claim is conditional on the previous recur_last", async () => {
    w.series = [{ ...S1, recur_last: "2026-11-26" }];
    await createScheduledMeetings(at(WED_9AM));
    const claim = sb.calls.find((c) => c.table === "meeting_series" && has(c, "select", "id"))!;
    expect(has(claim, "eq", "recur_last", "2026-11-26")).toBe(true);
  });

  it("skips a day already made (or skipped)", async () => {
    w.series = [{ ...S1, recur_last: "2026-12-03" }];
    const out = await createScheduledMeetings(at(WED_9AM));
    expect(out).toEqual({ created: [], skipped: [] });
    expect(sb.calls.some((c) => c.ops[0]?.[0] === "insert")).toBe(false);
  });

  it("a meeting made by hand that day counts as this week's", async () => {
    w.sameDay = true;
    const out = await createScheduledMeetings(at(WED_9AM));
    expect(out.skipped).toEqual([{ series: "Mobile", reason: "a meeting on that day exists" }]);
    const mark = sb.calls.find((c) => c.table === "meeting_series" && c.ops[0][0] === "update")!;
    expect(mark.ops[0][1][0]).toEqual({ recur_last: "2026-12-03" });
    // looked within the India day of the meeting
    const look = sb.calls.find((c) => c.table === "meetings" && has(c, "gte", "held_at", "2026-12-02T18:30:00.000Z"))!;
    expect(has(look, "lt", "held_at", "2026-12-03T18:30:00.000Z")).toBe(true);
  });

  it("while the previous meeting is open: nothing is created and admins are told once", async () => {
    w.open = { id: "m-open", title: "Mobile · 26 Nov 2026" };
    let out = await createScheduledMeetings(at(WED_9AM));
    expect(out.skipped).toEqual([{ series: "Mobile", reason: "previous meeting still open" }]);
    expect(notifyUsers).toHaveBeenCalledTimes(1);
    expect(notifyUsers).toHaveBeenCalledWith(expect.objectContaining({ userIds: ["admin-1"], kind: "meeting.schedule", url: "/meetings/m-open" }));
    w.notified = 1;
    out = await createScheduledMeetings(at(WED_9AM));
    expect(notifyUsers).toHaveBeenCalledTimes(1);
    expect(sb.calls.some((c) => c.ops[0]?.[0] === "insert")).toBe(false);
  });

  it("losing the claim to a parallel run creates nothing", async () => {
    w.claimed = false;
    const out = await createScheduledMeetings(at(WED_9AM));
    expect(out).toEqual({ created: [], skipped: [] });
    expect(sb.calls.some((c) => c.ops[0]?.[0] === "insert")).toBe(false);
  });

  it("a failed insert gives the day back so the next run retries", async () => {
    w.insertError = true;
    w.series = [{ ...S1, recur_last: "2026-11-26" }];
    const out = await createScheduledMeetings(at(WED_9AM));
    expect(out.skipped).toEqual([{ series: "Mobile", reason: "insert failed: x" }]);
    const undo = sb.calls.filter((c) => c.table === "meeting_series" && c.ops[0][0] === "update").at(-1)!;
    expect(undo.ops[0][1][0]).toEqual({ recur_last: "2026-11-26" });
    expect(has(undo, "eq", "recur_last", "2026-12-03")).toBe(true);
  });
});
