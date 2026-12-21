import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser, meetingsOnlyBlocked } from "@/lib/guard";
import { serverError, withErrors } from "@/lib/api";
import { buildMain } from "@/lib/insights/build";
import { InsightsSetupError, insightsConfigured } from "@/lib/insights/google";
import { forgetReads } from "@/lib/insights/data";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Insights, all apps: ?m=YYYY-MM (default the month the ledger's data is up to). Admins: every app with
 * money; members: their own apps, no money (the report is built without it — see lib/insights/report.ts).
 */
async function handleGET(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const blocked = meetingsOnlyBlocked(u);
  if (blocked) return blocked;
  if (!insightsConfigured()) return NextResponse.json({ configured: false });
  const m = new URL(req.url).searchParams.get("m");
  const month = m && /^\d{4}-(0[1-9]|1[0-2])$/.test(m) ? m : null;
  // "Refresh" on the page: read the sources again (at most once a minute per server).
  if (new URL(req.url).searchParams.get("fresh") === "1") forgetReads();
  try {
    const data = await buildMain({ uid: u.uid, admin: u.role === "admin" }, month);
    return NextResponse.json({ configured: true, ...data }, { headers: { "cache-control": "private, no-store" } });
  } catch (e) {
    if (e instanceof InsightsSetupError) return NextResponse.json({ configured: false, reason: e.message });
    return serverError(e, "Couldn't read the app numbers. Please try again.");
  }
}

export const GET = withErrors(handleGET);
