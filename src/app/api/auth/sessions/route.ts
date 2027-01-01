import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { createSession, setSessionCookie, invalidateAuthCache } from "@/lib/auth";
import { fail, ok, serverError, readJsonObject, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { rateLimited } from "@/lib/rate-limit";
import { logActivity } from "@/lib/activity";
import { rememberDevice } from "@/lib/device";
import { SESSION_DAYS, browserOf, deviceLabel, openSession, revokeSessions } from "@/lib/sessions";

export const dynamic = "force-dynamic";

/** Where the signed-in person is signed in: their own live sign-ins, newest activity first. */
async function handleGET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const since = new Date(Date.now() - SESSION_DAYS * 86_400_000).toISOString();
  const { data, error } = await getSupabase()
    .from("user_sessions")
    .select("id, user_agent, ip, created_at, last_seen")
    .eq("user_id", u.uid)
    .eq("token_version", u.tv)
    .is("revoked_at", null)
    .gte("last_seen", since)
    .order("last_seen", { ascending: false })
    .limit(50);
  if (error) return serverError(error);
  return NextResponse.json({
    sessions: (data || []).map((r) => ({ id: r.id, device: deviceLabel(r.user_agent as string | null), ip: r.ip, created_at: r.created_at, last_seen: r.last_seen, current: r.id === u.sid })),
    // This browser signed in before sign-ins were recorded: it is not in the list,
    // and "Sign out of all other devices" moves it onto a recorded one.
    untracked: !u.sid,
  });
}

/**
 * { device } — this browser says what it is, once per sign-in (sent by the app shell). Names sign-ins made while
 * only the hosting's own "Google" was recorded, and marks the browser as known: it is signed in already, so
 * signing in on it again later is nothing to warn about.
 */
async function handlePATCH(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const limited = await rateLimited(u.uid, "sessions", 30, 60);
  if (limited) return limited;
  const { device } = await readJsonObject(req);
  await rememberDevice(u.uid);
  const ua = browserOf(req, device);
  if (u.sid && ua) {
    const { error } = await getSupabase().from("user_sessions").update({ user_agent: ua }).eq("id", u.sid).eq("user_id", u.uid).eq("user_agent", "Google");
    if (error) return serverError(error);
  }
  return ok();
}

/** End one of your own sign-ins: ?id=<session>. */
async function handleDELETE(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const limited = await rateLimited(u.uid, "sessions", 30, 60);
  if (limited) return limited;
  const id = new URL(req.url).searchParams.get("id");
  if (!isUuid(id)) return fail("Session not found", 404);
  let n = 0;
  try {
    n = await revokeSessions(u.uid, { only: id!.toLowerCase() });
  } catch (e) {
    return serverError(e);
  }
  if (!n) return fail("Session not found", 404);
  invalidateAuthCache(u.uid);
  after(() => logActivity({ action: "auth.session_revoke", actor: { id: u.uid, email: u.email }, summary: "Signed out one device" }));
  return ok();
}

/** { others: true, keep_endpoint? } — sign out every other device, including ones from before sign-ins were recorded. */
async function handlePOST(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const limited = await rateLimited(u.uid, "sessions", 30, 60);
  if (limited) return limited;
  const b = await readJsonObject(req);
  if (b.others !== true) return fail("Nothing to do");
  const sb = getSupabase();
  // A new token version ends every older token at once (also those that name no session);
  // this browser is re-issued a token on the new version and keeps working.
  const nextVersion = u.tv + 1;
  // Compare-and-swap, CHECKED: when the stored version already moved on (a password change or
  // reset elsewhere, seen through a stale auth cache), nothing must be re-issued — minting a token
  // on tv+1 would revive exactly the session that change ended.
  const { data: bumped, error } = await sb.from("users").update({ token_version: nextVersion }).eq("id", u.uid).eq("token_version", u.tv).select("id");
  if (error) return serverError(error);
  if (!bumped?.length) {
    invalidateAuthCache(u.uid);
    return fail("Your sign-in changed a moment ago — reload the page and try again", 409);
  }
  invalidateAuthCache(u.uid);
  let sid = u.sid;
  try {
    await revokeSessions(u.uid, { keep: sid });
  } catch (e) {
    return serverError(e);
  }
  if (sid) await sb.from("user_sessions").update({ token_version: nextVersion }).eq("id", sid);
  else sid = await openSession(u.uid, nextVersion, req, b.device);
  // Signed-out devices stop getting notifications too; this browser keeps its own.
  {
    let q = sb.from("push_subscriptions").delete().eq("user_id", u.uid);
    if (typeof b.keep_endpoint === "string" && b.keep_endpoint) q = q.neq("endpoint", b.keep_endpoint);
    await q;
  }
  await setSessionCookie(await createSession({ uid: u.uid, role: u.role, email: u.email, tv: nextVersion, mc: u.mc, sid }));
  after(() => logActivity({ action: "auth.session_revoke_others", actor: { id: u.uid, email: u.email }, summary: "Signed out all other devices" }));
  return ok();
}

export const GET = withErrors(handleGET);
export const PATCH = withErrors(handlePATCH);
export const DELETE = withErrors(handleDELETE);
export const POST = withErrors(handlePOST);
