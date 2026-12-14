import { describe, expect, it, vi } from "vitest";

vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: () => undefined }));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => { throw new Error("no database in this test"); } }));

import { changedKeys, type Current } from "@/lib/task-edits";

const cur: Current = {
  title: "Fix login",
  description: null,
  type: "bug",
  priority: "high",
  due_date: "2026-12-20",
  labels: ["auth", "ios"],
  zoho_ids: [],
  estimate_hours: 4,
  series_id: null,
  origin_meeting_id: null,
  targets: ["app-1:android", "app-1:ios"],
  general_app_ids: [],
  assignees: ["u1", "u2"],
};

describe("task edit requests: what really changes", () => {
  it("keeps only fields whose value differs from the task now", () => {
    expect(changedKeys(cur, { title: "Fix login", priority: "urgent", description: null }, undefined)).toEqual(["priority"]);
  });
  it("compares lists as sets (order does not matter)", () => {
    expect(changedKeys(cur, { labels: ["ios", "auth"] }, ["u2", "u1"])).toEqual([]);
    expect(changedKeys(cur, { labels: ["auth"] }, ["u1"])).toEqual(["labels", "assignees"]);
  });
  it("compares apps per app and platform, and estimates as numbers", () => {
    expect(changedKeys(cur, { targets: [{ app_id: "app-1", platform: "ios" }, { app_id: "app-1", platform: "android" }], estimate_hours: 4 }, undefined)).toEqual([]);
    expect(changedKeys(cur, { targets: [{ app_id: "app-1", platform: "android" }] }, undefined)).toEqual(["targets"]);
  });
  it("sees a cleared due date and a new meeting series", () => {
    expect(changedKeys(cur, { due_date: null, series_id: "s-1" }, undefined)).toEqual(["due_date", "series_id"]);
  });
});
