import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser, meetingsOnlyBlocked } from "@/lib/guard";
import { fail, serverError, withErrors } from "@/lib/api";
import { buildApp } from "@/lib/insights/build";
import { InsightsSetupError, insightsConfigured } from "@/lib/insights/google";
import { forgetReads } from "@/lib/insights/data";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Insights, one app (a ledger listing, e.g. "oldpf"): ?m=YYYY-MM. Members only reach apps they are on. */
async function handleGET(req: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const blocked = meetingsOnlyBlocked(u);
  if (blocked) return blocked;
  const { slug } = await params;
  if (!/^[a-z0-9_-]{1,40}$/i.test(slug)) return fail("Not found", 404);
  if (!insightsConfigured()) return NextResponse.json({ configured: false });
  const m = new URL(req.url).searchParams.get("m");
  const month = m && /^\d{4}-(0[1-9]|1[0-2])$/.test(m) ? m : null;
  // "Refresh" on the page: read the sources again (at most once a minute per server).
  if (new URL(req.url).searchParams.get("fresh") === "1") forgetReads();
  try {
    const data = await buildApp({ uid: u.uid, admin: u.role === "admin" }, slug, month);
    if (!data) return fail("Not found", 404);
    return NextResponse.json({ configured: true, ...data }, { headers: { "cache-control": "private, no-store" } });
  } catch (e) {
    if (e instanceof InsightsSetupError) return NextResponse.json({ configured: false, reason: e.message });
    return serverError(e, "Couldn't read this app's numbers. Please try again.");
  }
}

export const GET = withErrors(handleGET);
