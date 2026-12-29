import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser, meetingsOnlyBlocked } from "@/lib/guard";
import { canSeeApp } from "@/lib/visibility";
import { getSupabase } from "@/lib/supabase";
import { fail, memberJson, serverError, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { rateLimitedLocal } from "@/lib/rate-limit";
import { APP_COLS, averageRates, syncApp } from "@/lib/store-quality";
import { playConfigured, appStoreId } from "@/lib/google-play";

export const dynamic = "force-dynamic";
export const maxDuration = 90;

export type StoreReview = { id: string; platform: "android" | "ios"; author: string | null; rating: number; body: string | null; version: string | null; reviewed_at: string | null; topic: string | null };
export type StoreTopic = { topic: string; count: number; low: number; avg: number };
export type StoreVersion = { id: string; platform: "android" | "ios"; version_name: string; build_number: string | null; released_at: string | null; crash: number | null; anr: number | null; users: number; daily_users: number; reviews: number; avg: number | null; alerted: boolean };
export type StorePack = {
  platforms: { android: boolean; ios: boolean };
  setup: { play: boolean; ios_link: boolean };
  last_sync: { at: string; play: string | null } | null;
  summary: { count: number; avg: number | null; last30: number; avg30: number | null; stars: number[] };
  topics: StoreTopic[];
  reviews: StoreReview[];
  versions: StoreVersion[];
};

/** The app page's Store tab: ratings, what users complain about, every review, and crash/ANR rate per version. */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const blocked = meetingsOnlyBlocked(u);
  if (blocked) return blocked;
  const { id } = await params;
  if (!isUuid(id) || !(await canSeeApp(u, id))) return fail("App not found", 404);
  const sb = getSupabase();
  const [{ data: app }, revRes, { data: rels }, { data: mark }] = await Promise.all([
    sb.from("apps").select(APP_COLS).eq("id", id).maybeSingle(),
    sb.from("store_reviews").select("id, platform, author, rating, body, version, reviewed_at, topic").eq("app_id", id).order("reviewed_at", { ascending: false, nullsFirst: false }).limit(1000),
    sb.from("releases").select("id, platform, version_name, build_number, released_at, vitals_alerted_at").eq("app_id", id).eq("status", "released").order("released_at", { ascending: false }).limit(12),
    sb.from("app_settings").select("value").eq("key", `store_quality:${id}`).maybeSingle(),
  ]);
  if (!app) return fail("App not found", 404);
  if (revRes.error) return /store_reviews/i.test(revRes.error.message ?? "") ? fail("Store reviews need the database update (069)", 503) : serverError(revRes.error);
  const reviews = (revRes.data ?? []) as StoreReview[];

  const stars = [0, 0, 0, 0, 0];
  let sum = 0;
  let sum30 = 0;
  let n30 = 0;
  const since30 = Date.now() - 30 * 86_400_000;
  const topics = new Map<string, { count: number; low: number; sum: number }>();
  for (const r of reviews) {
    stars[r.rating - 1]++;
    sum += r.rating;
    if (r.reviewed_at && Date.parse(r.reviewed_at) >= since30) {
      sum30 += r.rating;
      n30++;
    }
    if (r.topic && r.topic !== "No comment") {
      const t = topics.get(r.topic) ?? { count: 0, low: 0, sum: 0 };
      t.count++;
      t.sum += r.rating;
      if (r.rating <= 2) t.low++;
      topics.set(r.topic, t);
    }
  }

  // Vitals per released Android version (by its version code), reviews per version (by version name).
  const releases = (rels ?? []) as { id: string; platform: "android" | "ios"; version_name: string; build_number: string | null; released_at: string | null; vitals_alerted_at: string | null }[];
  const codes = [...new Set(releases.filter((r) => r.platform === "android" && r.build_number).map((r) => r.build_number!.trim()))];
  const { data: vit } = codes.length ? await sb.from("app_vitals").select("version_code, day, crash_rate, anr_rate, users").eq("app_id", id).in("version_code", codes) : { data: [] };
  const vrows = (vit ?? []) as { version_code: string; day: string; crash_rate: number | null; anr_rate: number | null; users: number | null }[];
  const versions: StoreVersion[] = releases.map((r) => {
    const v = r.platform === "android" && r.build_number ? averageRates(vrows, r.build_number.trim()) : { crash: null, anr: null, users: 0, dailyUsers: 0 };
    const mine = reviews.filter((x) => x.platform === r.platform && x.version === r.version_name);
    return { id: r.id, platform: r.platform, version_name: r.version_name, build_number: r.build_number, released_at: r.released_at, crash: v.crash, anr: v.anr, users: v.users, daily_users: v.dailyUsers, reviews: mine.length, avg: mine.length ? mine.reduce((s, x) => s + x.rating, 0) / mine.length : null, alerted: !!r.vitals_alerted_at };
  });

  const pack: StorePack = {
    platforms: { android: !!(app.has_android && app.android_package), ios: !!app.has_ios },
    setup: { play: playConfigured(), ios_link: !!appStoreId(app.appstore_url as string | null) },
    last_sync: (mark?.value as StorePack["last_sync"]) ?? null,
    summary: { count: reviews.length, avg: reviews.length ? sum / reviews.length : null, last30: n30, avg30: n30 ? sum30 / n30 : null, stars },
    topics: [...topics.entries()].map(([topic, t]) => ({ topic, count: t.count, low: t.low, avg: t.sum / t.count })).sort((a, b) => b.low - a.low || b.count - a.count).slice(0, 12),
    reviews: reviews.slice(0, 300),
    versions,
  };
  return memberJson(u, pack);
}

/** Sync this app now (admins): reviews, vitals, topics. */
async function handlePOST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const blocked = meetingsOnlyBlocked(u);
  if (blocked) return blocked;
  if (u.role !== "admin") return fail("Only admins can sync", 403);
  const { id } = await params;
  if (!isUuid(id)) return fail("App not found", 404);
  const limited = rateLimitedLocal(u.uid, "store-sync", 6, 600);
  if (limited) return limited;
  const { data: app } = await getSupabase().from("apps").select(APP_COLS).eq("id", id).maybeSingle();
  if (!app) return fail("App not found", 404);
  // Kept well inside the browser's wait (75 s): topics the AI can't label in time are labelled next sync.
  const res = await syncApp(app as Parameters<typeof syncApp>[0], Date.now() + 40_000);
  return NextResponse.json(res);
}

export const GET = withErrors(handleGET);
export const POST = withErrors(handlePOST);
