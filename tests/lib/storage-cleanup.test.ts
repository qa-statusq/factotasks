import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase, has, verb, type Call, type Handler } from "../helpers/fake-supabase";

const db = vi.hoisted(() => ({ sb: null as null | ReturnType<typeof import("../helpers/fake-supabase").fakeSupabase> }));
vi.mock("@/lib/supabase", async (orig) => ({ ...(await orig<typeof import("@/lib/supabase")>()), getSupabase: () => db.sb!.client }));
vi.mock("@/lib/activity", () => ({ logActivity: vi.fn(async () => undefined) }));
vi.mock("@/lib/notify", () => ({ notifyUsers: vi.fn(async () => undefined), adminIds: vi.fn(async () => ["admin-1"]) }));
vi.mock("@/lib/transcript/run", () => ({ closeTopicsWithoutVideo: vi.fn(async () => undefined) }));
const drive = vi.hoisted(() => ({
  files: {} as Record<string, { id: string; name: string; size: number; mimeType: string; createdTime: string; byPanel: boolean }[]>,
  deleteFile: vi.fn(async (_id: string) => "deleted" as const),
}));
vi.mock("@/lib/google-drive", () => ({
  driveConfigured: () => true,
  driveRootId: () => "root",
  findFolder: async (name: string) => (name in drive.files ? name : null),
  listFolder: async (id: string) => drive.files[id] ?? [],
  deleteFile: (id: string) => drive.deleteFile(id),
  unshareFile: vi.fn(async () => undefined),
}));

import { findOrphans, monthsBefore, parseCleanupSettings, runStorageCleanup, CLEANUP_DEFAULTS } from "@/lib/storage-cleanup";
import { notifyUsers } from "@/lib/notify";

const withDb = (h: Handler) => (db.sb = fakeSupabase(h));
const old = "2026-10-01T00:00:00Z";
const file = (id: string, extra: Partial<{ mimeType: string; createdTime: string; byPanel: boolean; size: number }> = {}) => ({ id, name: `${id}.bin`, size: 10, mimeType: "application/octet-stream", createdTime: old, byPanel: true, ...extra });

beforeEach(() => {
  drive.files = {};
  drive.deleteFile.mockClear();
  vi.mocked(notifyUsers).mockClear();
});

describe("monthsBefore", () => {
  it("counts calendar months and keeps the day where it can", () => {
    expect(monthsBefore(new Date("2026-12-11T10:00:00Z"), 6).toISOString()).toBe("2026-06-11T10:00:00.000Z");
    expect(monthsBefore(new Date("2027-01-15T00:00:00Z"), 12).toISOString()).toBe("2026-01-15T00:00:00.000Z");
  });
  it("falls back to the month's last day (31 Mar - 1 month = 28 Feb)", () => {
    expect(monthsBefore(new Date("2027-03-31T00:00:00Z"), 1).toISOString()).toBe("2027-02-28T00:00:00.000Z");
  });
});

describe("parseCleanupSettings", () => {
  it("is off with the recommended periods by default", () => {
    expect(parseCleanupSettings(null)).toEqual(CLEANUP_DEFAULTS);
    expect(CLEANUP_DEFAULTS).toEqual({ enabled: false, video_months: 6, file_months: 12, large_mb: 50 });
  });
  it("only takes listed values; anything else falls back", () => {
    expect(parseCleanupSettings({ enabled: "yes", video_months: 5, file_months: 24, large_mb: "100" })).toEqual({ enabled: false, video_months: 6, file_months: 24, large_mb: 100 });
    expect(parseCleanupSettings({ enabled: true, video_months: 0, file_months: 0 })).toMatchObject({ enabled: true, video_months: 0, file_months: 0 });
  });
});

describe("findOrphans (leftover files)", () => {
  const known: Record<string, Record<string, unknown>[]> = {
    task_attachments: [{ drive_file_id: "t1", preview_file_id: "p1" }],
    meeting_attachments: [{ drive_file_id: "m1", preview_file_id: null }],
    chat_attachments: [{ drive_file_id: "c1", preview_file_id: null }],
    meeting_recordings: [{ drive_file_id: "r1" }, { drive_file_id: null }],
  };
  const answer = (failOn?: string): Handler => (c: Call) => (c.table === failOn ? { error: { message: "boom" } } : { data: known[c.table!] ?? [] });

  it("never flags a file a row points at, a new file, a file a person changed, or a non-recording at the root", async () => {
    withDb(answer());
    drive.files = {
      root: [file("r1", { mimeType: "video/webm" }), file("r-old", { mimeType: "video/webm" }), file("doc", { mimeType: "application/pdf" }), file("r-person", { mimeType: "video/webm", byPanel: false })],
      "Task attachments": [file("t1"), file("t-old"), file("t-new", { createdTime: new Date().toISOString() })],
      Previews: [file("p1")],
      "Meeting files": [file("m1")],
      "Chat files": [file("c1")],
    };
    // Enough panel files that two leftovers are a believable share.
    for (let i = 0; i < 20; i++) drive.files["Chat files"].push({ ...file(`c-k${i}`) });
    known.chat_attachments.push(...Array.from({ length: 20 }, (_, i) => ({ drive_file_id: `c-k${i}`, preview_file_id: null })));
    const r = await findOrphans(new Date());
    expect(r.stop).toBeNull();
    expect(r.orphans.map((o) => o.id).sort()).toEqual(["r-old", "t-old"]);
  });

  it("stops (removes nothing) when too much looks unused", async () => {
    withDb(() => ({ data: [] }));
    drive.files = { "Task attachments": Array.from({ length: 30 }, (_, i) => file(`x${i}`)) };
    const r = await findOrphans(new Date());
    expect(r.stop).toMatch(/too many/);
  });

  it("throws when any table can't be read (an incomplete list would make real files look unused)", async () => {
    withDb(answer("chat_attachments"));
    await expect(findOrphans(new Date())).rejects.toThrow(/chat_attachments/);
  });
});

describe("runStorageCleanup", () => {
  // 03:00 IST
  const night = new Date("2026-12-11T21:30:00Z");
  const on = { enabled: true, video_months: 6, file_months: 12, large_mb: 50 };
  const due = { id: "rec-1", name: "W — Recording 1.webm", size_bytes: 5_000_000, created_at: "2026-05-01T10:00:00Z", recorded_by: "u-1", drive_file_id: "drv-1", cleanup_warned_at: "2026-11-20T21:30:00Z", meeting: { id: "m-1", title: "W" } };

  function world(opts: { settings?: unknown; claim?: boolean; claimRow?: boolean } = {}) {
    return withDb((c: Call) => {
      if (c.rpc === "storage_claim") return { data: (c.args as { p_key: string }).p_key === "storage_cleanup_day" ? (opts.claim ?? true) : false };
      if (c.table === "app_settings") return { data: { value: opts.settings ?? on } };
      if (c.table === "meeting_recordings" && verb(c) === "update" && has(c, "is", "video_removed_at", null)) return { data: opts.claimRow === false ? [] : [{ id: "rec-1" }] };
      if (c.table === "meeting_recordings" && verb(c) === "select" && has(c, "lte", "cleanup_warned_at")) return { data: [due] };
      if (c.table === "meeting_recordings" && verb(c) === "select" && c.ops.some((o) => o[0] === "lte")) return { data: [due] };
      return { data: [] };
    });
  }

  it("does nothing in the daytime", async () => {
    const sb = world();
    const r = await runStorageCleanup(Date.now() + 60_000, new Date("2026-12-11T06:30:00Z"));
    expect(r).toEqual({ ran: false, reason: "only at night" });
    expect(sb.calls.some((c) => c.rpc === "storage_claim")).toBe(false);
  });

  it("does nothing while switched off (beyond tidying reminders)", async () => {
    const sb = world({ settings: { ...on, enabled: false } });
    const r = await runStorageCleanup(Date.now() + 60_000, night);
    expect(r).toEqual({ ran: false, reason: "off" });
    expect(sb.calls.some((c) => c.rpc === "storage_claim")).toBe(false);
    expect(drive.deleteFile).not.toHaveBeenCalled();
  });

  it("runs once a night: a second caller finds the night claimed", async () => {
    world({ claim: false });
    const r = await runStorageCleanup(Date.now() + 60_000, night);
    expect(r.ran).toBe(false);
    expect(drive.deleteFile).not.toHaveBeenCalled();
  });

  it("removes a noticed video only after claiming it, then forgets its file", async () => {
    const sb = world();
    const r = await runStorageCleanup(Date.now() + 60_000, night);
    expect(r.videos).toBe(1);
    expect(drive.deleteFile).toHaveBeenCalledWith("drv-1");
    const claim = sb.calls.find((c) => c.table === "meeting_recordings" && verb(c) === "update" && has(c, "is", "video_removed_at", null))!;
    expect(has(claim, "eq", "keep", false)).toBe(true);
    expect(sb.calls.some((c) => c.table === "meeting_recordings" && verb(c) === "update" && JSON.stringify(c.ops[0][1]).includes('"drive_file_id":null'))).toBe(true);
  });

  it("leaves a video alone when the claim finds it kept or changed meanwhile", async () => {
    world({ claimRow: false });
    const r = await runStorageCleanup(Date.now() + 60_000, night);
    expect(r.videos).toBe(0);
    expect(drive.deleteFile).not.toHaveBeenCalled();
  });

  it("gives the claim back when the file can't be deleted", async () => {
    const sb = world();
    drive.deleteFile.mockRejectedValueOnce(new Error("Google down"));
    const r = await runStorageCleanup(Date.now() + 60_000, night);
    expect(r.videos).toBe(0);
    expect(sb.calls.some((c) => c.table === "meeting_recordings" && verb(c) === "update" && JSON.stringify(c.ops[0][1]) === '[{"video_removed_at":null}]')).toBe(true);
  });
});
