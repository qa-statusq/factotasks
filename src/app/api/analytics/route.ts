import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser, meetingsOnlyBlocked } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { serverError, memberJson, withErrors } from "@/lib/api";
import { istToday, isYmd, shiftYmd } from "@/lib/ist";

export const dynamic = "force-dynamic";

const MAX_DAYS = 400;

/**
 * ?from=YYYY-MM-DD&to=YYYY-MM-DD (IST days, at most 400 apart; default the
 * last six months). Throughput by period, cycle time, aging, per app, per
 * person, releases, meetings — one RPC.
 */
async function handleGET(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const blocked = meetingsOnlyBlocked(u);
  if (blocked) return blocked;
  const sp = new URL(req.url).searchParams;
  const today = istToday();
  let to = sp.get("to") || today;
  let from = sp.get("from") || shiftYmd(today, -182);
  if (!isYmd(from) || !isYmd(to)) return NextResponse.json({ error: "Dates must be YYYY-MM-DD" }, { status: 400 });
  if (from > to) [from, to] = [to, from];
  if (to > today) to = today;
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > MAX_DAYS) from = shiftYmd(to, -MAX_DAYS);
  // Members get their own apps' analytics; admins the whole team.
  const { data, error } = await getSupabase().rpc("analytics_pack", { p_from: from, p_to: to, ...(u.role === "admin" ? {} : { p_user: u.uid }) });
  if (error) return serverError(error);
  // Per-person throughput is a lead's view; members see apps, periods and mixes only.
  if (u.role !== "admin" && data && typeof data === "object") delete (data as Record<string, unknown>).by_person;
  return memberJson(u, data);
}

export const GET = withErrors(handleGET);
