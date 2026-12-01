import { NextResponse } from "next/server";
import { getAuthenticatedUser, AuthUnavailableError } from "@/lib/auth";
import { getSupabase } from "@/lib/supabase";
import { withErrors } from "@/lib/api";

export const dynamic = "force-dynamic";

/**
 * The change counter (app_settings.rev, bumped by triggers on every content
 * table). The client polls this tiny row while a tab is visible and only
 * revalidates its screens when the number moves — live-ish updates for 50
 * people at the cost of one indexed primary-key read per poll.
 *
 * It is also how an idle tab learns its session has ENDED (signed out from
 * "Signed-in devices", password changed, account deactivated): the session is
 * verified against the database — two primary-key reads run IN PARALLEL with
 * the counter read, deduped by the auth cache — and a dead one answers 401,
 * which signs the tab out. A verification outage answers 503 (ignored by the
 * poll), never 401, so a database blip can't sign anyone out.
 */
async function handleGET() {
  const [auth, rev] = await Promise.all([
    getAuthenticatedUser().then(
      (u) => (u ? "ok" : "dead"),
      (e) => (e instanceof AuthUnavailableError ? "outage" : Promise.reject(e))
    ),
    getSupabase().from("app_settings").select("value").eq("key", "rev").maybeSingle(),
  ]);
  if (auth === "dead") return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  // A failed counter read must not answer rev 0: when it recovers, the "moved" counter would
  // make every open tab refetch every screen at once.
  if (auth === "outage" || rev.error) return NextResponse.json({ error: "Temporarily unavailable" }, { status: 503 });
  return NextResponse.json({ rev: Number(rev.data?.value ?? 0) });
}

export const GET = withErrors(handleGET);
