import { describe, expect, it } from "vitest";
import { SignJWT, jwtVerify } from "jose";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";

const secret = () => new TextEncoder().encode(process.env.AUTH_SECRET!);
const claims = { uid: "u1", role: "admin", email: "a@x.test", tv: 2, mc: false, sid: "s1" };

/** A session token issued `ageH` hours ago (still inside its 7 days). */
async function tokenAged(ageH: number): Promise<string> {
  const iat = Math.floor(Date.now() / 1000) - ageH * 3600;
  return new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setIssuedAt(iat).setExpirationTime(iat + 7 * 86400).sign(secret());
}
const call = async (path: string, token: string) => proxy(new NextRequest(`http://localhost${path}`, { headers: { cookie: `ft_session=${token}` } }));
const setCookie = (res: Response) => res.headers.get("set-cookie") ?? "";

describe("rolling sign-in (proxy)", () => {
  it("a token older than 12 h is renewed for 7 more days, same claims", async () => {
    const res = await call("/api/meetings", await tokenAged(6 * 24 + 23)); // 1 h before it would have run out
    const sc = setCookie(res);
    expect(sc).toMatch(/ft_session=/);
    expect(sc).toMatch(/Max-Age=604800/);
    expect(sc).toMatch(/HttpOnly/i);
    const fresh = /ft_session=([^;]+)/.exec(sc)![1];
    const { payload } = await jwtVerify(fresh, secret(), { algorithms: ["HS256"] });
    expect(payload).toMatchObject(claims);
    expect(payload.exp! - payload.iat!).toBe(7 * 86400);
    expect(Math.abs(payload.iat! - Date.now() / 1000)).toBeLessThan(5);
  });

  it("a recent token is left alone (no cookie written on every request)", async () => {
    const res = await call("/api/meetings", await tokenAged(2));
    expect(setCookie(res)).not.toMatch(/ft_session=/);
  });

  it("an expired token is not renewed: the API answers 401", async () => {
    const iat = Math.floor(Date.now() / 1000) - 8 * 86400;
    const dead = await new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setIssuedAt(iat).setExpirationTime(iat + 7 * 86400).sign(secret());
    const res = await call("/api/meetings", dead);
    expect(res.status).toBe(401);
    expect(setCookie(res)).not.toMatch(/ft_session=ey/);
  });
});
