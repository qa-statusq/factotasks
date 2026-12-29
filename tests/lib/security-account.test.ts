import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase, opArgs, type Call } from "../helpers/fake-supabase";

const ME = "3b0f7a52-1111-4222-8333-444455556666";
const OTHER = "4b0f7a52-1111-4222-8333-444455556666";
const st = vi.hoisted(() => ({ sb: null as null | ReturnType<typeof import("../helpers/fake-supabase").fakeSupabase>, jar: new Map<string, string>(), notify: vi.fn(), limited: null as null | Response }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (f: () => unknown) => f() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (n: string) => (st.jar.has(n) ? { name: n, value: st.jar.get(n)! } : undefined), set: (n: string, v: string) => void st.jar.set(n, v) }) }));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => st.sb!.client }));
vi.mock("@/lib/guard", () => ({ requireAccessUser: async () => ({ uid: ME, role: "admin", email: "boss@x.test", firstName: "Asha", lastName: "Patel", tv: 0, mc: false }) }));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: async () => st.limited }));
vi.mock("@/lib/activity", () => ({ logActivity: async () => {} }));
vi.mock("@/lib/notify", () => ({ notifyUsers: st.notify, adminIds: async () => [ME] }));

import { PATCH } from "@/app/api/users/[id]/route";
import { POST } from "@/app/api/users/route";
import { rememberDevice } from "@/lib/device";
import { hashPassword } from "@/lib/password";
import { createSession, getAuthenticatedUser, invalidateAuthCache } from "@/lib/auth";

let hash = "";
let calls: Call[] = [];
let madeDaysAgo = 1;
beforeAll(async () => void (hash = await hashPassword("my own words 7")));
beforeEach(() => {
  st.jar.clear();
  st.notify.mockReset();
  invalidateAuthCache();
  calls = [];
  madeDaysAgo = 1;
  st.sb = fakeSupabase((c) => {
    calls.push(c);
    if (c.table === "user_sessions") return { data: { revoked_at: null, last_seen: new Date().toISOString(), created_at: new Date(Date.now() - madeDaysAgo * 86_400_000).toISOString() } };
    if (c.table !== "users") return {};
    const cols = String(opArgs(c, "select")?.[0] ?? "");
    if (cols === "password_hash") return { data: { password_hash: hash } };
    if (cols === "*") return { data: { role: "member", email: "a@x.test", token_version: 0, is_active: true, prefs: {} } };
    if (c.ops[0]?.[0] === "insert") return { data: { id: OTHER, email: "n@x.test", first_name: "N", role: "admin" } };
    if (cols === "color") return { data: [] };
    return { data: { role: "member", token_version: 0, is_active: true, first_name: "Ravi", last_name: null, email: "ravi@x.test", department: "other" }, count: 1 };
  });
});
const req = (body: unknown) => new Request("http://localhost/api/users", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const patch = (id: string, body: unknown) => (PATCH as unknown as (r: Request, c: unknown) => Promise<Response>)(req(body), { params: Promise.resolve({ id }) });
const add = (body: unknown) => (POST as unknown as (r: Request) => Promise<Response>)(req(body));
const wrote = () => calls.some((c) => c.table === "users" && ["update", "insert"].includes(c.ops[0]?.[0]));

describe("taking over an account needs the admin's own password", () => {
  it("your own password can't be replaced from the Team page", async () => {
    expect((await patch(ME, { password: "mango river 42", confirm_password: "my own words 7" })).status).toBe(400);
    expect(wrote()).toBe(false);
  });
  it("a reset or a promotion without it (or with a wrong one) is refused and nothing is written", async () => {
    for (const b of [{ password: "mango river 42" }, { password: "mango river 42", confirm_password: "guess" }, { role: "admin" }, { role: "admin", confirm_password: "guess" }]) expect((await patch(OTHER, b)).status).toBe(403);
    expect((await add({ first_name: "N", email: "n@x.test", password: "mango river 42", role: "admin" })).status).toBe(403);
    expect(wrote()).toBe(false);
  });
  it("with it they go through, and a new admin is announced to the admins", async () => {
    expect((await patch(OTHER, { password: "mango river 42", confirm_password: "my own words 7" })).status).toBe(200);
    expect(st.notify).not.toHaveBeenCalled();
    expect((await patch(OTHER, { role: "admin", confirm_password: "my own words 7" })).status).toBe(200);
    expect(st.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "security.admin", userIds: [ME] }));
  });
  it("ordinary edits ask for nothing", async () => {
    expect((await patch(OTHER, { title: "Tester" })).status).toBe(200);
    expect((await add({ first_name: "N", email: "n@x.test", password: "mango river 42" })).status).toBe(200);
  });
});

describe("known browsers", () => {
  it("a person is new on a browser once; a tampered cookie counts as new", async () => {
    expect(await rememberDevice("u1")).toBe(false);
    expect(await rememberDevice("u1")).toBe(true);
    expect(await rememberDevice("u2")).toBe(false);
    expect(await rememberDevice("u1")).toBe(true);
    st.jar.set("ft_device", st.jar.get("ft_device")!.slice(0, -4) + "AAAA");
    expect(await rememberDevice("u1")).toBe(false);
  });
});

describe("a sign-in ends 30 days after it was made", () => {
  it("works at 29 days, not at 31", async () => {
    st.jar.set("ft_session", await createSession({ uid: "u1", role: "member", email: "a@x.test", tv: 0, mc: false, sid: "s1" }));
    madeDaysAgo = 29;
    expect(await getAuthenticatedUser()).not.toBeNull();
    invalidateAuthCache();
    madeDaysAgo = 31;
    expect(await getAuthenticatedUser()).toBeNull();
  });
});
