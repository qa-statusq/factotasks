import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase, has, type Call, type Handler } from "../helpers/fake-supabase";

const env = vi.hoisted(() => ({ sb: null as null | { client: unknown; calls: unknown[] }, throws: false }));
vi.mock("@/lib/supabase", () => ({
  getSupabase: () => {
    if (env.throws) throw new Error("no db");
    return env.sb!.client;
  },
}));

import { accountKeys, checkThrottle, clearThrottle, lockIfExceeded, overLimit, registerFailure, reserveAttempt } from "@/lib/throttle";
import { rateLimited } from "@/lib/rate-limit";

const withDb = (h: Handler) => {
  const s = fakeSupabase(h);
  env.sb = s;
  return s;
};
const NOW = new Date("2026-12-01T10:00:00.000Z");
beforeEach(() => {
  env.throws = false;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const IPK = "email:a@x|ip:1.2.3.4";
const ACK = "email:a@x";
const minutesFromNow = (iso: string | null) => (iso ? (Date.parse(iso) - NOW.getTime()) / 60_000 : null);

describe("clientIp", () => {
  // Module state (proxy list from env, one-time log) -> fresh module per case.
  async function ip(headers: Record<string, string>, envs: Record<string, string> = {}) {
    vi.resetModules();
    for (const [k, v] of Object.entries(envs)) vi.stubEnv(k, v);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { clientIp } = await import("@/lib/throttle");
    return clientIp(new Request("http://x.test/", { headers }));
  }

  it("no headers -> 'unknown'; x-real-ip as fallback", async () => {
    expect(await ip({})).toBe("unknown");
    expect(await ip({ "x-real-ip": "198.51.100.1" })).toBe("198.51.100.1");
  });
  it("a single entry is the client", async () => {
    expect(await ip({ "x-forwarded-for": "203.0.113.9" })).toBe("203.0.113.9");
  });
  it("reads from the RIGHT: a spoofed first entry is ignored", async () => {
    expect(await ip({ "x-forwarded-for": "6.6.6.6, 203.0.113.9" })).toBe("203.0.113.9");
  });
  it("skips private, loopback and Google load-balancer hops", async () => {
    expect(await ip({ "x-forwarded-for": "6.6.6.6, 203.0.113.9, 10.1.2.3, 35.191.4.5, 130.211.1.1, 127.0.0.1" })).toBe("203.0.113.9");
    expect(await ip({ "x-forwarded-for": "203.0.113.9, 172.16.0.1, 192.168.0.9, 169.254.1.1" })).toBe("203.0.113.9");
    expect(await ip({ "x-forwarded-for": "2001:db8::1, fd00::1, fe80::2, ::1" })).toBe("2001:db8::1");
  });
  it("CIDR edges: 172.32.x is public; 130.211.4.x is outside /22", async () => {
    expect(await ip({ "x-forwarded-for": "1.1.1.1, 172.32.0.1" })).toBe("172.32.0.1");
    expect(await ip({ "x-forwarded-for": "1.1.1.1, 130.211.4.1" })).toBe("130.211.4.1");
  });
  it("all hops private -> the first one", async () => {
    expect(await ip({ "x-forwarded-for": "10.0.0.1, 192.168.1.1" })).toBe("10.0.0.1");
  });
  it("XFF_TRUSTED_PROXIES adds addresses / CIDRs", async () => {
    expect(await ip({ "x-forwarded-for": "6.6.6.6, 203.0.113.9, 198.51.100.77" }, { XFF_TRUSTED_PROXIES: "198.51.100.0/24" })).toBe("203.0.113.9");
    expect(await ip({ "x-forwarded-for": "6.6.6.6, 203.0.113.9, 2001:DB8::5" }, { XFF_TRUSTED_PROXIES: " 2001:db8::5 , " })).toBe("203.0.113.9");
  });
  it("XFF_TRUSTED_HOPS drops trailing hops (capped at 5)", async () => {
    expect(await ip({ "x-forwarded-for": "6.6.6.6, 203.0.113.9, 34.1.1.1" }, { XFF_TRUSTED_HOPS: "1" })).toBe("203.0.113.9");
    expect(await ip({ "x-forwarded-for": "6.6.6.6, 203.0.113.9, 34.1.1.1" }, { XFF_TRUSTED_HOPS: "junk" })).toBe("34.1.1.1");
  });
  it("blank entries are ignored", async () => {
    expect(await ip({ "x-forwarded-for": " , 203.0.113.9 , " })).toBe("203.0.113.9");
  });
});

describe("login throttle", () => {
  it("accountKeys: per e-mail+address, and per e-mail", () => {
    expect(accountKeys("a@x", "1.2.3.4")).toEqual([IPK, ACK]);
  });

  it("overLimit: more than 5 for the pair, more than 25 for the account", () => {
    expect(overLimit(new Map([[IPK, 5], [ACK, 25]]))).toBe(false);
    expect(overLimit(new Map([[IPK, 6], [ACK, 6]]))).toBe(true);
    expect(overLimit(new Map([[IPK, 1], [ACK, 26]]))).toBe(true);
    expect(overLimit(new Map())).toBe(false);
  });

  it("checkThrottle: locked while any lock is in the future", async () => {
    withDb(() => ({ data: [{ key: IPK, locked_until: new Date(NOW.getTime() + 90_500).toISOString() }, { key: ACK, locked_until: new Date(NOW.getTime() - 1000).toISOString() }] }));
    expect(await checkThrottle([IPK, ACK])).toEqual({ locked: true, retryAfterSec: 91 });
    withDb(() => ({ data: [{ key: IPK, locked_until: null }] }));
    expect(await checkThrottle([IPK])).toEqual({ locked: false, retryAfterSec: 0 });
    withDb(() => ({ data: null }));
    expect(await checkThrottle([IPK])).toEqual({ locked: false, retryAfterSec: 0 });
  });

  it("registerFailure counts, decays stale counters and locks at the cap with escalation", async () => {
    const fresh = new Date(NOW.getTime() - 3600_000).toISOString();
    const stale = new Date(NOW.getTime() - 25 * 3600_000).toISOString();
    const rowsFor = async (data: unknown[]) => {
      const s = withDb((c) => (verb(c) === "select" ? { data } : undefined));
      await registerFailure([IPK, ACK]);
      return (s.calls.find((c) => verb(c) === "upsert")!.ops[0][1][0] as { key: string; fails: number; locked_until: string | null }[]);
    };
    const verb = (c: Call) => c.ops[0][0];

    let rows = await rowsFor([]);
    expect(rows.map((r) => [r.key, r.fails, r.locked_until])).toEqual([[IPK, 1, null], [ACK, 1, null]]);

    rows = await rowsFor([{ key: IPK, fails: 4, updated_at: fresh }, { key: ACK, fails: 24, updated_at: fresh }]);
    expect(rows[0].fails).toBe(5);
    expect(minutesFromNow(rows[0].locked_until)).toBe(15);
    expect(rows[1].fails).toBe(25);
    expect(minutesFromNow(rows[1].locked_until)).toBe(15);

    rows = await rowsFor([{ key: IPK, fails: 6, updated_at: fresh }]);
    expect(minutesFromNow(rows[0].locked_until)).toBe(60); // 15 * 2^2
    rows = await rowsFor([{ key: IPK, fails: 40, updated_at: fresh }]);
    expect(minutesFromNow(rows[0].locked_until)).toBe(360); // capped at 6h

    rows = await rowsFor([{ key: IPK, fails: 4, updated_at: stale }]);
    expect(rows[0]).toMatchObject({ fails: 1, locked_until: null });
  });

  it("reserveAttempt clears stale/expired rows then increments each key atomically", async () => {
    const s = withDb((c) => (c.rpc === "throttle_hit" ? { data: (c.args as { p_key: string }).p_key === IPK ? 3 : 7 } : undefined));
    const m = await reserveAttempt([IPK, ACK]);
    expect([...m!]).toEqual([[IPK, 3], [ACK, 7]]);
    const deletes = s.calls.filter((c) => c.ops[0]?.[0] === "delete");
    expect(deletes).toHaveLength(2);
    expect(deletes.some((c) => has(c, "lt", "updated_at", new Date(NOW.getTime() - 86_400_000).toISOString()))).toBe(true);
    expect(deletes.some((c) => has(c, "lt", "locked_until", NOW.toISOString()))).toBe(true);
  });

  it("reserveAttempt returns null when the RPC is missing", async () => {
    withDb((c) => (c.rpc ? { error: { message: "function does not exist" } } : undefined));
    expect(await reserveAttempt([IPK])).toBeNull();
    withDb((c) => (c.rpc ? { data: "7" } : undefined));
    expect(await reserveAttempt([IPK])).toBeNull();
  });

  it("lockIfExceeded locks keys at/over their cap and returns the longest lock", async () => {
    let s = withDb(() => undefined);
    expect(await lockIfExceeded(new Map([[IPK, 4], [ACK, 24]]))).toBe(0);
    expect(s.calls).toHaveLength(0);
    s = withDb(() => undefined);
    expect(await lockIfExceeded(new Map([[IPK, 5], [ACK, 10]]))).toBe(15 * 60);
    expect(s.calls).toHaveLength(1);
    expect(has(s.calls[0], "eq", "key", IPK)).toBe(true);
    expect(minutesFromNow((s.calls[0].ops[0][1][0] as { locked_until: string }).locked_until)).toBe(15);
    expect(await lockIfExceeded(new Map([[IPK, 7], [ACK, 25]]))).toBe(60 * 60);
    expect(await lockIfExceeded(new Map([[ACK, 99]]))).toBe(360 * 60);
  });

  it("clearThrottle deletes the keys", async () => {
    const s = withDb(() => undefined);
    await clearThrottle([IPK, ACK]);
    expect(s.calls[0].ops[0][0]).toBe("delete");
    expect(has(s.calls[0], "in", "key", [IPK, ACK])).toBe(true);
  });
});

describe("rateLimited (fixed window)", () => {
  it("allows up to max, then answers 429 with Retry-After", async () => {
    vi.setSystemTime(new Date("2026-12-01T10:00:20.000Z"));
    let count = 0;
    const s = withDb((c) => (c.rpc === "throttle_hit" ? { data: ++count } : undefined));
    for (let i = 0; i < 3; i++) expect(await rateLimited("u1", "ai", 3, 60)).toBeNull();
    const res = await rateLimited("u1", "ai", 3, 60);
    expect(res?.status).toBe(429);
    expect(res?.headers.get("Retry-After")).toBe("40");
    expect(await res?.json()).toEqual({ error: expect.stringMatching(/too fast/) });
    const bucket = Math.floor(Date.now() / 60_000);
    expect(s.calls[0].args).toEqual({ p_key: `rl:ai:u1:${bucket}` });
  });

  it("Retry-After is at least 1 second", async () => {
    vi.setSystemTime(new Date("2026-12-01T10:00:59.900Z"));
    withDb(() => ({ data: 99 }));
    expect((await rateLimited("u", "a", 1, 60))?.headers.get("Retry-After")).toBe("1");
  });

  it("falls back to select + upsert when the RPC is missing", async () => {
    const s = withDb((c) => {
      if (c.rpc) return { error: { message: "missing" } };
      if (c.ops[0][0] === "select") return { data: { fails: 2 } };
      return undefined;
    });
    expect(await rateLimited("u1", "sync", 3, 60)).toBeNull(); // 3rd call
    const up = s.calls.find((c) => c.ops[0]?.[0] === "upsert")!;
    expect(up.ops[0][1][0]).toMatchObject({ fails: 3 });
    withDb((c) => (c.rpc ? { error: { message: "missing" } } : c.ops[0][0] === "select" ? { data: { fails: 3 } } : undefined));
    expect((await rateLimited("u1", "sync", 3, 60))?.status).toBe(429);
  });

  it("fails open when the store can't be reached", async () => {
    env.throws = true;
    expect(await rateLimited("u1", "ai", 1, 60)).toBeNull();
  });
});
