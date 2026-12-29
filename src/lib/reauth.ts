import type { NextResponse } from "next/server";
import type { SessionUser } from "./auth";
import { fail } from "./api";
import { verifyPassword } from "./password";
import { rateLimited } from "./rate-limit";
import { getSupabase } from "./supabase";

/**
 * The steps that hand someone else's account (or admin rights) over ask for the acting admin's OWN
 * password again, so a stolen or unlocked session alone can't do them. Returns the error to send, or
 * null when the password is right. Never 401: that signs the tab out.
 */
export async function confirmSelf(u: SessionUser, password: unknown): Promise<NextResponse | null> {
  if (typeof password !== "string" || !password || password.length > 200) return fail("Enter your own password to confirm", 403);
  const limited = (await rateLimited(u.uid, "reauth", 5, 60)) ?? (await rateLimited(u.uid, "reauth-day", 40, 86_400));
  if (limited) return limited;
  const { data, error } = await getSupabase().from("users").select("password_hash").eq("id", u.uid).maybeSingle();
  if (error) return fail("Couldn't check your password. Please try again.", 503);
  if (!data || !(await verifyPassword(password, data.password_hash as string))) return fail("Your own password is incorrect", 403);
  return null;
}
