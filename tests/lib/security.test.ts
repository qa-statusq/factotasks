import { describe, expect, it } from "vitest";
import { SignJWT } from "jose";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { passwordProblem } from "@/lib/password-rules";
import { patchWebmHead } from "@/lib/webm-duration";
import { parseHead } from "@/lib/transcript/webm-opus";
import { scanWebm } from "@/lib/webm-cues";
import { sawRequest } from "@/lib/validate";

const secret = () => new TextEncoder().encode(process.env.AUTH_SECRET!);
const token = (claims: Record<string, unknown>, ageH = 0) => {
  const iat = Math.floor(Date.now() / 1000) - ageH * 3600;
  return new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setIssuedAt(iat).setExpirationTime(iat + 7 * 86400).sign(secret());
};
const person = { uid: "u1", role: "member", email: "a@x.test", tv: 1, mc: false, sid: "s1" };
const call = async (path: string, headers: Record<string, string>, method = "GET", claims: Record<string, unknown> = person, ageH = 0) =>
  proxy(new NextRequest(`http://localhost${path}`, { method, headers: { cookie: `ft_session=${await token(claims, ageH)}`, ...headers } }));

describe("proxy: writes from other sites", () => {
  it("refuses them, sign-in included; the panel's own go through", async () => {
    expect((await call("/api/tasks", { "sec-fetch-site": "cross-site" }, "POST")).status).toBe(403);
    expect((await call("/api/auth/login", { "sec-fetch-site": "same-site" }, "POST")).status).toBe(403);
    expect((await call("/api/tasks", { "sec-fetch-site": "same-origin" }, "POST")).status).toBe(200);
    expect((await call("/api/tasks", {}, "POST")).status).toBe(200);
  });
});

describe("proxy: an uploaded page", () => {
  const file = "/api/tasks/11111111-1111-4111-8111-111111111111/attachments/22222222-2222-4222-8222-222222222222?run=1";
  it("runs in the viewer's frame, sandboxed", async () => {
    const res = await call(file, { "sec-fetch-dest": "iframe" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toMatch(/^sandbox /);
  });
  it("downloads when opened as a page of its own", async () => {
    for (const h of [{ "sec-fetch-dest": "document" }, {}] as Record<string, string>[]) {
      const res = await call(file, h);
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toMatch(/\?download=1$/);
    }
  });
});

describe("proxy: tokens", () => {
  it("one without a person is not a sign-in", async () => {
    expect((await call("/api/tasks", {}, "GET", { people: ["u1"] })).status).toBe(401);
  });
  it("one that names no recorded sign-in is not renewed", async () => {
    const { sid: _sid, ...old } = person;
    void _sid;
    expect((await call("/api/tasks", {}, "GET", old, 48)).headers.get("set-cookie") ?? "").not.toMatch(/ft_session=/);
    expect((await call("/api/tasks", {}, "GET", person, 48)).headers.get("set-cookie") ?? "").toMatch(/ft_session=/);
  });
});

describe("new passwords", () => {
  it("refuses short, common, run and own-name ones", () => {
    for (const p of ["short1!", "Password@123", "1234567890", "abcdefghijk", "aaaaaaaaaaaa", "factoHR@2026"]) expect(passwordProblem(p)).toBeTruthy();
    expect(passwordProblem("priya@20262026", ["priya@x.test"])).toMatch(/own name/);
  });
  it("accepts ordinary good ones, and the panel's generated ones", () => {
    for (const p of ["mango river 42", "kX7mPq2RvT9b", "blue-Kettle-Sunday"]) expect(passwordProblem(p, ["priya@x.test", "Priya"])).toBeNull();
  });
});

/** A WebM head whose Info holds a TimecodeScale claiming 2^55 bytes: the parsers looped on it for hours. */
function hostileWebm(): Uint8Array {
  const scale = [0x2a, 0xd7, 0xb1, 0x01, 0x80, 0, 0, 0, 0, 0, 0, 1, 2, 3];
  const info = [0x15, 0x49, 0xa9, 0x66, 0x80 | scale.length, ...scale];
  return new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, ...info, 0x1f, 0x43, 0xb6, 0x75, 0x80]);
}
describe("a crafted recording can't freeze the server", () => {
  it("every WebM reader answers at once", async () => {
    const t = Date.now();
    expect(patchWebmHead(hostileWebm(), 10)).toBeNull();
    parseHead(hostileWebm());
    await scanWebm(new Response(hostileWebm() as BodyInit).body!);
    // Tracks with a track number claiming 2^40 bytes.
    const num = [0xd7, 0x04, 0, 0, 0, 0, 1];
    const entry = [0xae, 0x80 | num.length, ...num];
    const b = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x16, 0x54, 0xae, 0x6b, 0x80 | entry.length, ...entry]);
    expect(await scanWebm(new Response(b as BodyInit).body!)).toBeNull();
    expect(Date.now() - t).toBeLessThan(500);
  });
});

describe("approvals decide what was seen", () => {
  it("the same request passes, a replaced one doesn't, an older page still works", () => {
    expect(sawRequest("2026-12-29T10:00:00.123+00:00", "2026-12-29T10:00:00.123Z")).toBe(true);
    expect(sawRequest("2026-12-29T10:00:00Z", "2026-12-29T10:05:00Z")).toBe(false);
    expect(sawRequest(undefined, "2026-12-29T10:05:00Z")).toBe(true);
  });
});
