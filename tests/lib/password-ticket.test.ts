import { afterEach, describe, expect, it, vi } from "vitest";
import { hashPassword, safeEqual, verifyPassword } from "@/lib/password";
import { issueTicket, readTicket } from "@/lib/upload-ticket";

afterEach(() => vi.useRealTimers());

describe("password hashing (scrypt)", () => {
  it("hash/verify round trip; wrong password fails", async () => {
    const h = await hashPassword("correct horse battery staple");
    expect(h).toMatch(/^scrypt\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(await verifyPassword("correct horse battery staple", h)).toBe(true);
    expect(await verifyPassword("correct horse battery stapl", h)).toBe(false);
    expect(await verifyPassword("", h)).toBe(false);
  });

  it("salts every hash", async () => {
    const [a, b] = await Promise.all([hashPassword("same"), hashPassword("same")]);
    expect(a).not.toBe(b);
    expect(await verifyPassword("same", a)).toBe(true);
    expect(await verifyPassword("same", b)).toBe(true);
  });

  it("handles unicode passwords", async () => {
    const h = await hashPassword("पासवर्ड🔒");
    expect(await verifyPassword("पासवर्ड🔒", h)).toBe(true);
    expect(await verifyPassword("पासवर्ड", h)).toBe(false);
  });

  it("rejects malformed or tampered stored hashes without throwing", async () => {
    const h = await hashPassword("pw");
    const [, salt, hash] = h.split("$");
    expect(await verifyPassword("pw", "")).toBe(false);
    expect(await verifyPassword("pw", "plain-text-password")).toBe(false);
    expect(await verifyPassword("pw", `bcrypt$${salt}$${hash}`)).toBe(false);
    expect(await verifyPassword("pw", `scrypt$$${hash}`)).toBe(false);
    expect(await verifyPassword("pw", `scrypt$${salt}$`)).toBe(false);
    // a short (truncated) hash is refused before any compare
    expect(await verifyPassword("pw", `scrypt$${salt}$${Buffer.from("short").toString("base64")}`)).toBe(false);
    // a different salt with the same hash
    expect(await verifyPassword("pw", `scrypt$${Buffer.from("other-salt-16byt").toString("base64")}$${hash}`)).toBe(false);
  });
});

describe("safeEqual", () => {
  it("equal strings only; missing sides are false", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false); // unequal lengths don't throw
    expect(safeEqual("", "")).toBe(false);
    expect(safeEqual(null, "x")).toBe(false);
    expect(safeEqual("x", undefined)).toBe(false);
  });
});

describe("upload tickets (HMAC-signed)", () => {
  const base = { t: "task-1", u: "user-1", s: 123_456, f: "report.pdf" };

  it("issue -> read round trip carries every field plus nonce and expiry", () => {
    const { token, nonce } = issueTicket({ ...base, m: "note", g: "item-1" });
    const t = readTicket(token);
    expect(t).toMatchObject({ ...base, m: "note", g: "item-1", n: nonce });
    expect(nonce).toMatch(/^[0-9a-f-]{36}$/);
    expect(t!.x).toBeGreaterThan(Date.now());
  });

  it("each ticket has its own nonce", () => {
    expect(issueTicket(base).nonce).not.toBe(issueTicket(base).nonce);
  });

  it("expires after its ttl", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
    const { token } = issueTicket(base, 60_000);
    vi.setSystemTime(new Date("2026-12-01T00:00:59Z"));
    expect(readTicket(token)).not.toBeNull();
    vi.setSystemTime(new Date("2026-12-01T00:01:00Z"));
    expect(readTicket(token)).toBeNull();
  });

  it("default ttl is 24 hours", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
    const { token } = issueTicket(base);
    vi.setSystemTime(new Date("2026-12-01T23:59:59Z"));
    expect(readTicket(token)).not.toBeNull();
    vi.setSystemTime(new Date("2026-12-02T00:00:00Z"));
    expect(readTicket(token)).toBeNull();
  });

  it("a changed body (another task, bigger size, later expiry) is refused", () => {
    const { token } = issueTicket(base);
    const [body, sig] = token.split(".");
    const t = JSON.parse(Buffer.from(body, "base64url").toString());
    for (const patch of [{ t: "task-2" }, { s: 999_999_999 }, { u: "admin" }, { x: t.x + 1e9 }]) {
      const forged = Buffer.from(JSON.stringify({ ...t, ...patch })).toString("base64url");
      expect(readTicket(`${forged}.${sig}`)).toBeNull();
    }
  });

  it("a changed or missing signature is refused", () => {
    const { token } = issueTicket(base);
    const [body, sig] = token.split(".");
    const flipped = sig.slice(0, -1) + (sig.endsWith("A") ? "B" : "A");
    expect(readTicket(`${body}.${flipped}`)).toBeNull();
    expect(readTicket(`${body}.`)).toBeNull();
    expect(readTicket(body)).toBeNull();
    expect(readTicket(`.${sig}`)).toBeNull();
  });

  it("a ticket signed with another secret is refused", () => {
    const { token } = issueTicket(base);
    vi.stubEnv("AUTH_SECRET", "another-secret-that-is-at-least-32-characters-long");
    expect(readTicket(token)).toBeNull();
  });

  it("junk input is refused without throwing", () => {
    expect(readTicket(undefined)).toBeNull();
    expect(readTicket(null)).toBeNull();
    expect(readTicket(42)).toBeNull();
    expect(readTicket("")).toBeNull();
    expect(readTicket("a.b")).toBeNull();
    expect(readTicket("x".repeat(2001))).toBeNull();
  });

  it("a validly signed but non-JSON / non-object body is refused", async () => {
    const { createHmac } = await import("node:crypto");
    const sign = (b: string) => createHmac("sha256", `upload:${process.env.AUTH_SECRET}`).update(b).digest("base64url");
    for (const raw of ["not json", "null", "5"]) {
      const b = Buffer.from(raw).toString("base64url");
      expect(readTicket(`${b}.${sign(b)}`)).toBeNull();
    }
  });

  it("refuses to work with a missing or short AUTH_SECRET", () => {
    vi.stubEnv("AUTH_SECRET", "short");
    expect(() => issueTicket(base)).toThrow(/32 characters/);
    vi.stubEnv("AUTH_SECRET", "");
    expect(() => issueTicket(base)).toThrow(/32 characters/);
  });
});
