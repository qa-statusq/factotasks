import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose";
import { fakeSupabase, type Handler } from "../helpers/fake-supabase";

const env = vi.hoisted(() => ({
  cookie: undefined as string | undefined,
  sb: null as null | { client: unknown; calls: { table?: string }[] },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "ft_session" && env.cookie ? { name, value: env.cookie } : undefined),
    set: vi.fn(),
  }),
}));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => env.sb!.client }));

import {
  AuthUnavailableError,
  clearSessionCookieOn,
  createSession,
  getAuthenticatedUser,
  getSessionUser,
  invalidateAuthCache,
  type SessionUser,
} from "@/lib/auth";
import { SESSION_DAYS, deviceLabel, openSession, revokeSessions } from "@/lib/sessions";

const base: SessionUser = { uid: "u1", role: "member", email: "m@x.test", tv: 3, mc: false };
const secret = () => new TextEncoder().encode(process.env.AUTH_SECRET!);

beforeEach(() => {
  env.cookie = undefined;
  invalidateAuthCache();
});
afterEach(() => vi.useRealTimers());

describe("session token", () => {
  it("createSession -> getSessionUser round trip (sid optional)", async () => {
    env.cookie = await createSession({ ...base, sid: "s-1" });
    expect(await getSessionUser()).toEqual({ ...base, sid: "s-1" });
    env.cookie = await createSession(base);
    expect(await getSessionUser()).toEqual(base);
  });

  it("never puts names or prefs into the token", async () => {
    const tok = await createSession({ ...base, firstName: "Ravi", prefs: { theme: "dark" } });
    const payload = JSON.parse(Buffer.from(tok.split(".")[1], "base64url").toString());
    expect(Object.keys(payload).sort()).toEqual(["email", "exp", "iat", "mc", "role", "tv", "uid"]);
    expect(payload.exp - payload.iat).toBe(SESSION_DAYS * 86_400);
  });

  it("no cookie -> null", async () => {
    expect(await getSessionUser()).toBeNull();
  });

  it("expires after 7 days", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
    env.cookie = await createSession(base);
    vi.setSystemTime(new Date("2026-12-07T23:59:00Z"));
    expect(await getSessionUser()).not.toBeNull();
    vi.setSystemTime(new Date("2026-12-08T00:00:01Z"));
    expect(await getSessionUser()).toBeNull();
  });

  it("a tampered payload or signature is refused", async () => {
    const tok = await createSession(base);
    const [h, p, s] = tok.split(".");
    const evil = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, "base64url").toString()), role: "admin" })).toString("base64url");
    env.cookie = `${h}.${evil}.${s}`;
    expect(await getSessionUser()).toBeNull();
    // Change a middle character (the last one only carries a few bits, so changing it can leave the bytes the same).
    const mid = s.length >> 1;
    env.cookie = `${h}.${p}.${s.slice(0, mid)}${s[mid] === "A" ? "B" : "A"}${s.slice(mid + 1)}`;
    expect(await getSessionUser()).toBeNull();
    env.cookie = "garbage";
    expect(await getSessionUser()).toBeNull();
  });

  it("alg=none and other secrets / algorithms are refused", async () => {
    const none = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({ uid: "u1", role: "admin" })).toString("base64url")}.`;
    env.cookie = none;
    expect(await getSessionUser()).toBeNull();
    env.cookie = await new SignJWT({ uid: "u1", role: "admin" }).setProtectedHeader({ alg: "HS256" }).setExpirationTime("1h").sign(new TextEncoder().encode("x".repeat(40)));
    expect(await getSessionUser()).toBeNull();
    env.cookie = await new SignJWT({ uid: "u1", role: "admin" }).setProtectedHeader({ alg: "HS512" }).setExpirationTime("1h").sign(secret());
    expect(await getSessionUser()).toBeNull();
  });

  it("a token without uid is refused; missing claims get safe defaults", async () => {
    env.cookie = await new SignJWT({ role: "admin" }).setProtectedHeader({ alg: "HS256" }).setExpirationTime("1h").sign(secret());
    expect(await getSessionUser()).toBeNull();
    env.cookie = await new SignJWT({ uid: 7, mc: "yes" }).setProtectedHeader({ alg: "HS256" }).setExpirationTime("1h").sign(secret());
    expect(await getSessionUser()).toEqual({ uid: "7", role: "member", email: "", tv: 0, mc: false });
  });

  it("refuses a missing or short AUTH_SECRET", async () => {
    vi.stubEnv("AUTH_SECRET", "");
    await expect(createSession(base)).rejects.toThrow(/AUTH_SECRET/);
    vi.stubEnv("AUTH_SECRET", "too-short");
    await expect(createSession(base)).rejects.toThrow(/32 characters/);
  });

  it("clearSessionCookieOn expires the cookie with the same identity attributes", () => {
    const set = vi.fn();
    const res = { cookies: { set } } as unknown as Parameters<typeof clearSessionCookieOn>[0];
    expect(clearSessionCookieOn(res)).toBe(res);
    expect(set).toHaveBeenCalledWith("ft_session", "", expect.objectContaining({ maxAge: 0, path: "/", httpOnly: true, sameSite: "strict", expires: new Date(0) }));
  });
});

describe("getAuthenticatedUser (token + database)", () => {
  const row = { id: "u1", role: "member", email: "fresh@x.test", token_version: 3, is_active: true, must_change_password: false, first_name: "Ravi", last_name: null, meetings_only: true, prefs: null };
  const answer = (userRow: unknown, sess?: { data?: unknown; error?: unknown }): Handler => (c) => {
    if (c.table === "users") return { data: userRow };
    if (c.table === "user_sessions" && c.ops[0][0] === "select") return sess ?? { data: { revoked_at: null, last_seen: new Date().toISOString() } };
    return undefined;
  };
  const withDb = (h: Handler) => (env.sb = fakeSupabase(h));

  it("returns the fresh DB identity with defaults", async () => {
    withDb(answer(row));
    env.cookie = await createSession(base);
    const u = await getAuthenticatedUser();
    expect(u).toMatchObject({ uid: "u1", email: "fresh@x.test", role: "member", tv: 3, firstName: "Ravi", lastName: null, department: "other", color: "#4f46e5", prefs: {}, meetingsOnly: true, mc: false });
  });

  it("meetingsOnly never applies to admins", async () => {
    withDb(answer({ ...row, role: "admin" }));
    env.cookie = await createSession(base);
    expect((await getAuthenticatedUser())?.meetingsOnly).toBe(false);
  });

  it("null when signed out, user gone, token_version bumped or account deactivated", async () => {
    withDb(answer(row));
    expect(await getAuthenticatedUser()).toBeNull();
    env.cookie = await createSession(base);
    withDb(answer(null));
    expect(await getAuthenticatedUser()).toBeNull();
    withDb(answer({ ...row, token_version: 4 }));
    expect(await getAuthenticatedUser()).toBeNull();
    withDb(answer({ ...row, is_active: false }));
    expect(await getAuthenticatedUser()).toBeNull();
  });

  it("a revoked or missing sign-in (sid) is signed out", async () => {
    env.cookie = await createSession({ ...base, sid: "s-1" });
    withDb(answer(row, { data: { revoked_at: "2026-11-30T00:00:00Z", last_seen: new Date().toISOString() } }));
    expect(await getAuthenticatedUser()).toBeNull();
    withDb(answer(row, { data: null }));
    expect(await getAuthenticatedUser()).toBeNull();
  });

  it("a database failure is 'unavailable', never 'signed out'", async () => {
    env.cookie = await createSession(base);
    withDb(() => ({ error: { message: "timeout" } }));
    await expect(getAuthenticatedUser()).rejects.toBeInstanceOf(AuthUnavailableError);
    env.cookie = await createSession({ ...base, sid: "s-1" });
    withDb(answer(row, { error: { message: "timeout" } }));
    await expect(getAuthenticatedUser()).rejects.toBeInstanceOf(AuthUnavailableError);
  });

  it("caches a positive check for a few seconds; invalidateAuthCache drops it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
    const sb = withDb(answer(row));
    env.cookie = await createSession(base);
    await getAuthenticatedUser();
    await getAuthenticatedUser();
    expect(sb.calls.filter((c) => c.table === "users")).toHaveLength(1);
    vi.setSystemTime(new Date("2026-12-01T00:00:11Z"));
    await getAuthenticatedUser();
    expect(sb.calls.filter((c) => c.table === "users")).toHaveLength(2);
    invalidateAuthCache("u1");
    await getAuthenticatedUser();
    expect(sb.calls.filter((c) => c.table === "users")).toHaveLength(3);
  });

  it("parallel checks of one session share one database read", async () => {
    const sb = withDb(answer(row));
    env.cookie = await createSession(base);
    const out = await Promise.all([getAuthenticatedUser(), getAuthenticatedUser(), getAuthenticatedUser()]);
    expect(out.every((u) => u?.uid === "u1")).toBe(true);
    expect(sb.calls.filter((c) => c.table === "users")).toHaveLength(1);
  });

  it("refreshes a stale last_seen in the background", async () => {
    env.cookie = await createSession({ ...base, sid: "s-1" });
    const sb = withDb(answer(row, { data: { revoked_at: null, last_seen: "2020-01-01T00:00:00Z" } }));
    await getAuthenticatedUser();
    await new Promise((r) => setTimeout(r, 0));
    expect(sb.calls.some((c) => c.table === "user_sessions" && c.ops[0][0] === "update")).toBe(true);
  });
});

describe("sessions", () => {
  const req = (headers: Record<string, string>) => new Request("http://x.test/", { headers });

  it.each([
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36", "Chrome on Windows"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36 Edg/130.0", "Edge on Windows"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1", "Safari on iPhone"],
    ["Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/120 Mobile Safari/604.1", "Chrome on iPad"],
    ["Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 SamsungBrowser/23.0 Chrome/115.0 Mobile Safari/537.36", "Samsung Internet on Android"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 14.0; rv:120.0) Gecko/20100101 Firefox/120.0", "Firefox on Mac"],
    ["Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/120.0 Safari/537.36", "Chrome on Chromebook"],
    ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 OPR/105.0 Chrome/120 Safari/537.36", "Opera on Linux"],
    ["curl/8.4.0", "Unknown browser"],
    ["", "Unknown browser"],
  ])("deviceLabel(%j) = %s", (ua, label) => {
    expect(deviceLabel(ua)).toBe(label);
  });
  it("deviceLabel(null)", () => {
    expect(deviceLabel(null)).toBe("Unknown browser");
    expect(deviceLabel(undefined)).toBe("Unknown browser");
  });

  it("openSession records the sign-in (capped UA, client ip) and returns its id", async () => {
    const sb = (env.sb = fakeSupabase((c) => (c.table === "user_sessions" ? { data: { id: "sess-9" } } : undefined)));
    const id = await openSession("u1", 3, req({ "user-agent": "x".repeat(500), "x-forwarded-for": "203.0.113.5" }));
    expect(id).toBe("sess-9");
    const ins = sb.calls[0] as unknown as { ops: [string, unknown[]][] };
    const row = ins.ops[0][1][0] as { user_agent: string; ip: string; token_version: number };
    expect(row.user_agent).toHaveLength(300);
    expect(row.ip).toBe("203.0.113.5");
    expect(row.token_version).toBe(3);
  });

  it("openSession never blocks sign-in on failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    env.sb = fakeSupabase(() => ({ error: { message: "x" } }));
    expect(await openSession("u1", 0, req({}))).toBeUndefined();
  });

  it("revokeSessions: one, or all but the current; throws on error", async () => {
    const sb = (env.sb = fakeSupabase(() => ({ data: [{ id: "a" }, { id: "b" }] })));
    expect(await revokeSessions("u1", { keep: "cur" })).toBe(2);
    const c = sb.calls[0] as unknown as { ops: [string, unknown[]][] };
    expect(c.ops.some(([n, a]) => n === "neq" && a[1] === "cur")).toBe(true);
    expect(c.ops.some(([n, a]) => n === "is" && a[0] === "revoked_at")).toBe(true);
    await revokeSessions("u1", { only: "x" });
    const d = sb.calls[1] as unknown as { ops: [string, unknown[]][] };
    expect(d.ops.some(([n, a]) => n === "eq" && a[0] === "id" && a[1] === "x")).toBe(true);
    env.sb = fakeSupabase(() => ({ error: { message: "x" } }));
    await expect(revokeSessions("u1", {})).rejects.toBeTruthy();
  });
});
