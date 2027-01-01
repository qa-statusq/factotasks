import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase, opArgs, type Call } from "../helpers/fake-supabase";

const ME = "3b0f7a52-1111-4222-8333-444455556666";
const OTHER = "4b0f7a52-1111-4222-8333-444455556666";
const st = vi.hoisted(() => ({ sb: null as null | ReturnType<typeof import("../helpers/fake-supabase").fakeSupabase>, jar: new Map<string, string>(), notify: vi.fn(), limited: null as null | Response }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (f: () => unknown) => f() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (n: string) => (st.jar.has(n) ? { name: n, value: st.jar.get(n)! } : undefined), set: (n: string, v: string) => void st.jar.set(n, v) }) }));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => st.sb!.client }));
vi.mock("@/lib/guard", () => ({ requireAccessUser: async () => ({ uid: ME, sid: "sess-1", role: "admin", email: "boss@x.test", firstName: "Asha", lastName: "Patel", tv: 0, mc: false }) }));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: async () => st.limited }));
vi.mock("@/lib/activity", () => ({ logActivity: async () => {} }));
vi.mock("@/lib/notify", () => ({ notifyUsers: st.notify, adminIds: async () => [ME] }));

import { PATCH } from "@/app/api/users/[id]/route";
import { POST } from "@/app/api/users/route";
import { PATCH as nameDevice } from "@/app/api/auth/sessions/route";
import { rememberDevice } from "@/lib/device";
import { hashPassword } from "@/lib/password";
import { createSession, getAuthenticatedUser, invalidateAuthCache, signInOver } from "@/lib/auth";
import { browserOf, deviceLabel } from "@/lib/sessions";
import { clientIp } from "@/lib/throttle";

let hash = "";
let calls: Call[] = [];
let madeDaysAgo = 1;
let seenAgo = 0;
let recording: { data?: unknown; error?: unknown } = {};
beforeAll(async () => void (hash = await hashPassword("my own words 7")));
beforeEach(() => {
  st.jar.clear();
  st.notify.mockReset();
  invalidateAuthCache();
  calls = [];
  madeDaysAgo = 1;
  seenAgo = 0;
  recording = {};
  st.sb = fakeSupabase((c) => {
    calls.push(c);
    if (c.table === "user_sessions") return { data: { revoked_at: null, last_seen: new Date(Date.now() - seenAgo).toISOString(), created_at: new Date(Date.now() - madeDaysAgo * 86_400_000).toISOString() } };
    if (c.table === "meeting_recordings") return recording;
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

describe("a sign-in ends 30 days after it was made, but never while the person is working", () => {
  const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
  const ist = (d: string) => Date.parse(d + "+05:30");
  const iso = (n: number) => new Date(n).toISOString();
  const MADE = ist("2027-01-01T11:00:00");

  it("minute by minute through days 29 to 60, with long breaks: not one sign-out between 9:00 and 23:59", () => {
    let seen = MADE + 29 * DAY;
    const ended: string[] = [];
    for (let now = seen; now < MADE + 60 * DAY; now += MIN) {
      const h = new Date(now + 5.5 * HOUR).getUTCHours();
      // At work 9 to midnight, away 11 to 17 for a long meeting elsewhere; the laptop sleeps at night.
      if (h < 9 || (h >= 11 && h < 17)) continue;
      if (signInOver(iso(MADE), iso(seen), now)) {
        ended.push(iso(now));
        break;
      }
      seen = now;
    }
    // Over at the first opening after a night's rest, and nowhere else.
    expect(ended).toEqual([iso(ist("2027-02-01T09:00:00"))]);
  });
  it("a tab that never rests: ends only at night, only after day 37", () => {
    let first = 0;
    for (let now = MADE; now < MADE + 60 * DAY && !first; now += MIN) if (signInOver(iso(MADE), iso(now - MIN), now)) first = now;
    expect(iso(first)).toBe(iso(ist("2027-02-08T02:00:00")));
    for (let h = 5; h < 26; h++) expect(signInOver(iso(MADE), iso(ist("2027-03-01T00:00:00") + h * HOUR - MIN), ist("2027-03-01T00:00:00") + h * HOUR)).toBe(false);
  });
  it("the server: in use on day 31 or 50 goes on; rested is over; recording is never over; an unreadable answer is not a sign-out", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: ist("2027-03-01T15:00:00") });
    try {
      st.jar.set("ft_session", await createSession({ uid: "u1", role: "member", email: "a@x.test", tv: 0, mc: false, sid: "s1" }));
      const ask = (days: number, restedHours: number, rec: unknown = { data: [] }) => {
        invalidateAuthCache();
        madeDaysAgo = days;
        seenAgo = restedHours * HOUR;
        recording = rec as typeof recording;
        return getAuthenticatedUser();
      };
      expect(await ask(31, 0)).not.toBeNull();
      expect(await ask(50, 5)).not.toBeNull();
      expect(await ask(31, 9)).toBeNull();
      expect(await ask(31, 9, { data: [{ id: "r1" }] })).not.toBeNull();
      await expect(ask(31, 9, { error: { message: "down" } })).rejects.toThrow();
      vi.setSystemTime(ist("2027-03-02T03:00:00")); // late at night, still recording
      expect(await ask(50, 0, { data: [{ id: "r1" }] })).not.toBeNull();
      expect(await ask(50, 0)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a browser already signed in names itself once", () => {
  it("fixes only its own sign-in's \"Google\" name, and signing in there later is no longer news", async () => {
    const r = await (nameDevice as unknown as (r: Request) => Promise<Response>)(req({ device: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36" }));
    expect(r.status).toBe(200);
    const c = calls.find((x) => x.table === "user_sessions" && x.ops[0]?.[0] === "update")!;
    expect(opArgs(c, "update")?.[0]).toEqual({ user_agent: expect.stringContaining("Windows NT") });
    expect(c.ops.filter(([op]) => op === "eq").map(([, ...a]) => a.flat())).toEqual([["id", "sess-1"], ["user_id", ME], ["user_agent", "Google"]]);
    expect(await rememberDevice(ME)).toBe(true);
  });
});

describe("naming the browser behind the hosting's own User-Agent", () => {
  const from = (ua: string) => new Request("http://localhost/", { headers: { "user-agent": ua } });
  const PHONE = "Mozilla/5.0 (Linux; Android 15; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36";
  it("uses what the page says; junk falls back to the header", () => {
    expect(deviceLabel(browserOf(from("Google"), PHONE))).toBe("Chrome on Android");
    expect(deviceLabel(browserOf(from("Google"), PHONE + " FactoTasksApp"))).toBe("FactoTasks app on Android");
    expect(browserOf(from(PHONE), "<b>me</b>")).toBe(PHONE);
    expect(browserOf(from(PHONE), { a: 1 })).toBe(PHONE);
    expect(browserOf(from("Google"), "Mozilla/5.0 " + "x".repeat(900))!.length).toBe(300);
  });
  it("the visitor's address is found behind Google's front end", () => {
    const ip = (xff: string) => clientIp(new Request("http://localhost/", { headers: { "x-forwarded-for": xff } }));
    expect(ip("203.0.113.9, 64.233.172.10")).toBe("203.0.113.9");
    expect(ip("1.1.1.1, 203.0.113.9, 192.178.11.2, 169.254.1.1")).toBe("203.0.113.9");
    expect(ip("34.93.10.10")).toBe("34.93.10.10");
  });
});
