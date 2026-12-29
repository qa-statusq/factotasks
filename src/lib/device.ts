import { createHash } from "node:crypto";
import { SignJWT } from "jose/jwt/sign";
import { jwtVerify } from "jose/jwt/verify";
import { cookies } from "next/headers";

/**
 * "Has this person signed in on this browser before?" A long-lived signed cookie names the people who
 * did; it opens nothing by itself (its key differs from the session's). A sign-in on a browser
 * without it tells the person, on the devices they already use.
 */
const COOKIE = "ft_device";
const DAYS = 400; // the longest a browser keeps a cookie
const MAX_PEOPLE = 10;

const key = () => createHash("sha256").update(`ft-device:${process.env.AUTH_SECRET ?? ""}`).digest();

/** Marks this browser as known for `uid`; true when it already was. */
export async function rememberDevice(uid: string): Promise<boolean> {
  const jar = await cookies();
  let people: string[] = [];
  const old = jar.get(COOKIE)?.value;
  if (old) {
    try {
      const { payload } = await jwtVerify(old, key(), { algorithms: ["HS256"] });
      if (Array.isArray(payload.people)) people = payload.people.filter((x): x is string => typeof x === "string");
    } catch {
      /* not ours, or run out: a new browser */
    }
  }
  const known = people.includes(uid);
  const next = [uid, ...people.filter((x) => x !== uid)].slice(0, MAX_PEOPLE);
  const token = await new SignJWT({ people: next }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime(`${DAYS}d`).sign(key());
  jar.set(COOKIE, token, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/api/auth", maxAge: DAYS * 86_400 });
  return known;
}
