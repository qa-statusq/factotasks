import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase, verb, type Handler } from "../helpers/fake-supabase";

const db = vi.hoisted(() => ({ sb: null as null | ReturnType<typeof import("../helpers/fake-supabase").fakeSupabase> }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: () => undefined }));
vi.mock("@/lib/supabase", async (orig) => ({ ...(await orig<typeof import("@/lib/supabase")>()), getSupabase: () => db.sb!.client }));
vi.mock("@/lib/activity", () => ({ logActivity: vi.fn(async () => undefined) }));
vi.mock("@/lib/notify", () => ({ notifyUsers: vi.fn(async () => undefined), adminIds: vi.fn(async () => ["admin-1"]) }));

import { fileEditRequest } from "@/lib/release-requests";
import type { SessionUser } from "@/lib/auth";

const member = { uid: "m-1", role: "member", firstName: "Asha", lastName: "Patel", email: "a@x" } as unknown as SessionUser;
const rel = { id: "rel-1", app_id: "app-1", platform: "android" as const, version_name: "1.2" };
const app = { name: "Shop" } as Parameters<typeof fileEditRequest>[3];

function run(handler: Handler) {
  db.sb = fakeSupabase(handler);
  return fileEditRequest(member, rel, ["t-1", "t-2"], app, null, { added: 1, removed: 0 });
}
const writes = () => db.sb!.calls.filter((c) => c.table === "release_requests").map(verb);

describe("a member's change to a version's tasks (release request)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("never upserts: ON CONFLICT can't use the partial one-per-version index (42P10)", async () => {
    await run((c) => (verb(c) === "update" ? { data: [] } : undefined));
    expect(writes()).toEqual(["update", "insert"]);
  });

  it("replaces the waiting request of that version instead of adding a second", async () => {
    await run((c) => (verb(c) === "update" ? { data: [{ id: "req-1" }] } : undefined));
    expect(writes()).toEqual(["update"]);
  });

  it("two members at the same moment: the later one replaces the first", async () => {
    let updates = 0;
    await run((c) => {
      if (verb(c) === "update") return { data: updates++ === 0 ? [] : [{ id: "req-1" }] };
      if (verb(c) === "insert") return { error: { code: "23505" } };
      return undefined;
    });
    expect(writes()).toEqual(["update", "insert", "update"]);
  });
});
