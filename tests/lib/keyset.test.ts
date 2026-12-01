import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor, tsIdKeysetDesc } from "@/lib/keyset";

const ID = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");

describe("encodeCursor / decodeCursor", () => {
  it("round-trips the known fields", () => {
    const c = { i: ID, c: "2026-11-30T10:15:00.123456+00:00", n: 42 };
    const tok = encodeCursor(c);
    expect(tok).toMatch(/^[A-Za-z0-9_-]+$/); // url-safe, no padding
    expect(decodeCursor(tok)).toEqual(c);
  });

  it.each(["2026-11-30T10:15:00Z", "2026-11-30T10:15:00", "2026-11-30T10:15:00+0530", "2026-11-30T10:15:00.5-05:00"])("accepts timestamp %s", (ts) => {
    expect(decodeCursor(encodeCursor({ c: ts }))).toEqual({ c: ts });
  });

  it("empty object decodes to {}", () => {
    expect(decodeCursor(encodeCursor({}))).toEqual({});
  });

  it("null / empty -> null (first page)", () => {
    expect(decodeCursor(null)).toBeNull();
    expect(decodeCursor(undefined)).toBeNull();
    expect(decodeCursor("")).toBeNull();
  });

  it("garbage / non-object payloads -> null", () => {
    expect(decodeCursor("!!!not base64!!!")).toBeNull();
    expect(decodeCursor(b64("not json"))).toBeNull();
    expect(decodeCursor(b64("null"))).toBeNull();
    expect(decodeCursor(b64("[]"))).toBeNull();
    expect(decodeCursor(b64("42"))).toBeNull();
    expect(decodeCursor(b64('"str"'))).toBeNull();
  });

  it("tampered fields -> null", () => {
    expect(decodeCursor(encodeCursor({ i: "not-a-uuid" }))).toBeNull();
    expect(decodeCursor(encodeCursor({ i: `${ID}' or 1=1` }))).toBeNull();
    expect(decodeCursor(encodeCursor({ c: "yesterday" }))).toBeNull();
    expect(decodeCursor(encodeCursor({ c: '2026-11-30T10:15:00Z"),id.gt.(0' }))).toBeNull();
    expect(decodeCursor(encodeCursor({ n: 1.5 }))).toBeNull();
    expect(decodeCursor(b64(JSON.stringify({ n: "5" })))).toBeNull();
    expect(decodeCursor(b64(JSON.stringify({ i: 5 })))).toBeNull();
    expect(decodeCursor(encodeCursor({ i: ID, x: "extra" }))).toBeNull();
    // A raw "__proto__" key is an own property after JSON.parse: unknown field -> rejected.
    expect(decodeCursor(b64(`{"__proto__":{"i":"${ID}"}}`))).toBeNull();
  });
});

describe("tsIdKeysetDesc", () => {
  it("builds the (col desc, id desc) predicate", () => {
    expect(tsIdKeysetDesc("created_at", { c: "2026-11-30T10:15:00Z", i: ID })).toBe(
      `created_at.lt."2026-11-30T10:15:00Z",and(created_at.eq."2026-11-30T10:15:00Z",id.lt."${ID}")`,
    );
  });
  it("strips quotes and backslashes so values can't break out of the filter", () => {
    const out = tsIdKeysetDesc("t", { c: 'x"),or(id.gt.0', i: 'a\\"b' });
    expect(out).toBe('t.lt."x),or(id.gt.0",and(t.eq."x),or(id.gt.0",id.lt."ab")');
    // Each value stays inside exactly one pair of quotes.
    expect(out.match(/"/g)).toHaveLength(6);
  });
});
