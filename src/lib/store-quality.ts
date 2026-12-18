import { getSupabase } from "./supabase";
import { appStoreId, appStoreReviews, playConfigured, playReviews, playVitals, PlayAccessError, type PlayReview } from "./google-play";
import { generateJson, geminiConfigured } from "./gemini";
import { announceInAppChat } from "./chat/announce";
import { adminIds, notifyUsers } from "./notify";
import { istClock } from "./standup";
import { safeText } from "./safe-text";

/**
 * What users say and how the app holds up, per app (the app page's Store tab):
 *  - store reviews: Google Play (Play Console access) and the App Store (public feed), kept in
 *    store_reviews; the AI gives each new review a short topic so complaints can be counted;
 *  - Android vitals: crash and ANR rate per version code and day (Play Console access), in app_vitals.
 * The store-check cron (every 30 min, from 08:00 IST) syncs each app not synced in the last 20 hours;
 * an admin can sync one app at once. After a sync, a released Android version whose crash or ANR
 * rate clearly passed the previous version's is announced once in the app's group and to admins.
 */
export const QUALITY_HOUR_MIN = 8 * 60;

export type PlayState = "ok" | "no_access" | "not_set_up" | "error";
export interface SyncResult {
  app: string;
  reviews: number;
  vitals: number;
  play: PlayState | null;
  alerted?: string | null;
}

type AppRow = { id: string; name: string; status: string; has_android: boolean; has_ios: boolean; android_package: string | null; appstore_url: string | null };

async function saveReviews(appId: string, platform: "android" | "ios", list: PlayReview[]): Promise<number> {
  if (!list.length) return 0;
  const rows = list.map((r) => ({
    app_id: appId,
    platform,
    review_id: r.id.slice(0, 200),
    author: r.author ? safeText(r.author).slice(0, 120) : null,
    rating: r.rating,
    body: safeText(r.text).slice(0, 4000) || null,
    version: r.version?.slice(0, 40) ?? null,
    reviewed_at: r.at,
    // Nothing to read: no AI needed.
    topic: r.text.trim() ? null : r.rating >= 4 ? "Praise" : "No comment",
  }));
  const { error, count } = await getSupabase().from("store_reviews").upsert(rows, { onConflict: "app_id,platform,review_id", ignoreDuplicates: true, count: "exact" });
  if (error) throw error;
  return count ?? 0;
}

async function saveVitals(appId: string, pkg: string): Promise<number> {
  const [crash, anr] = await Promise.all([playVitals(pkg, "crash"), playVitals(pkg, "anr")]);
  const rows = new Map<string, { app_id: string; platform: "android"; version_code: string; day: string; crash_rate: number | null; anr_rate: number | null; users: number | null; fetched_at: string }>();
  const now = new Date().toISOString();
  const row = (vc: string, day: string) => {
    const k = `${vc}|${day}`;
    let r = rows.get(k);
    if (!r) rows.set(k, (r = { app_id: appId, platform: "android", version_code: vc, day, crash_rate: null, anr_rate: null, users: null, fetched_at: now }));
    return r;
  };
  for (const c of crash) Object.assign(row(c.versionCode, c.day), { crash_rate: c.rate, users: c.users });
  for (const a of anr) {
    const r = row(a.versionCode, a.day);
    r.anr_rate = a.rate;
    r.users ??= a.users;
  }
  if (!rows.size) return 0;
  const { error } = await getSupabase().from("app_vitals").upsert([...rows.values()], { onConflict: "app_id,platform,version_code,day" });
  if (error) throw error;
  return rows.size;
}

/** Short topics for reviews that have none yet (one AI call per batch, the app's existing topics reused). */
export async function labelTopics(appId: string, deadline = Date.now() + 40_000): Promise<number> {
  if (!geminiConfigured()) return 0;
  const sb = getSupabase();
  const { data: open } = await sb.from("store_reviews").select("id, rating, body").eq("app_id", appId).is("topic", null).order("reviewed_at", { ascending: false }).limit(60);
  if (!open?.length || deadline - Date.now() < 10_000) return 0;
  const { data: known } = await sb.from("store_reviews").select("topic").eq("app_id", appId).not("topic", "is", null).limit(500);
  const vocab = [...new Set((known ?? []).map((k) => k.topic as string))].filter((t) => t !== "Praise" && t !== "No comment").slice(0, 40);
  const out = await generateJson<{ items?: { i: number; topic: string }[] }>(
    [{ text: open.map((r, i) => `${i}. (${r.rating}★) ${String(r.body ?? "").replace(/\s+/g, " ").slice(0, 400)}`).join("\n") }],
    {
      system: [
        "Each line is an app store review. Give each one a short topic of 1-4 English words naming what it is about, Title Case, e.g. \"Login Crash\", \"Too Many Ads\", \"Slow Loading\", \"Attendance Not Syncing\", \"Praise\".",
        "Use \"Praise\" for a happy review with no specific point. Reviews about the same problem get the SAME topic.",
        vocab.length ? `Reuse these existing topics when one fits: ${vocab.join(", ")}.` : "",
        "Reviews may be in Hindi, Gujarati or other languages; topics are always English.",
      ].filter(Boolean).join("\n"),
      schema: { type: "OBJECT", properties: { items: { type: "ARRAY", items: { type: "OBJECT", properties: { i: { type: "INTEGER" }, topic: { type: "STRING" } }, required: ["i", "topic"] } } }, required: ["items"] },
      temperature: 0,
      maxOutputTokens: 2048,
      attemptMs: 15_000,
      deadline,
    },
  );
  let n = 0;
  for (const it of out.items ?? []) {
    const r = open[it.i];
    const topic = String(it.topic ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    if (!r || !topic) continue;
    const { error } = await sb.from("store_reviews").update({ topic }).eq("id", r.id as string).is("topic", null);
    if (!error) n++;
  }
  return n;
}

type VitalsDay = { version_code: string; day: string; crash_rate: number | null; anr_rate: number | null; users: number | null };

/** A version's rates over the given days, weighted by users (null with no data). */
export function averageRates(rows: VitalsDay[], versionCode: string, fromDay = "", toDay = "9999-12-31"): { crash: number | null; anr: number | null; users: number; dailyUsers: number } {
  let users = 0;
  let days = 0;
  let c = 0;
  let cw = 0;
  let a = 0;
  let aw = 0;
  for (const r of rows) {
    if (r.version_code !== versionCode || r.day < fromDay || r.day > toDay) continue;
    const w = Math.max(1, r.users ?? 1);
    users += r.users ?? 0;
    if (r.users != null) days += 1;
    if (r.crash_rate != null) {
      c += Number(r.crash_rate) * w;
      cw += w;
    }
    if (r.anr_rate != null) {
      a += Number(r.anr_rate) * w;
      aw += w;
    }
  }
  // users = person-days added up (a weight); dailyUsers = the average a day, what people mean by "users".
  return { crash: cw ? c / cw : null, anr: aw ? a / aw : null, users, dailyUsers: days ? Math.round(users / days) : 0 };
}

/** Clearly worse: at least 30% higher AND at least 0.1 percentage point more. */
export function worse(now: number | null, before: number | null): boolean {
  if (now == null || before == null) return false;
  return now > before * 1.3 && now - before >= 0.001;
}

const pct = (x: number) => `${(x * 100).toFixed(2)}%`;

/** The newest released Android version vs the one before: announced once when it crashes (or freezes) clearly more. */
async function checkVitals(app: AppRow): Promise<string | null> {
  const sb = getSupabase();
  const { data: rels } = await sb.from("releases").select("id, version_name, build_number, released_at, vitals_alerted_at").eq("app_id", app.id).eq("platform", "android").eq("status", "released").not("build_number", "is", null).order("released_at", { ascending: false }).limit(2);
  const [cur, prev] = (rels ?? []) as { id: string; version_name: string; build_number: string; released_at: string; vitals_alerted_at: string | null }[];
  if (!cur || !prev || cur.vitals_alerted_at || !cur.released_at) return null;
  const since = cur.released_at.slice(0, 10);
  // Only in the first three weeks of a version, and once it has a couple of days of data.
  if (Date.now() - Date.parse(cur.released_at) > 21 * 86_400_000) return null;
  const { data: v } = await sb.from("app_vitals").select("version_code, day, crash_rate, anr_rate, users").eq("app_id", app.id).in("version_code", [cur.build_number.trim(), prev.build_number.trim()]);
  const rows = (v ?? []) as VitalsDay[];
  const now = averageRates(rows, cur.build_number.trim(), since);
  if (now.users < 50 || rows.filter((r) => r.version_code === cur.build_number.trim() && r.day >= since).length < 2) return null;
  const before = averageRates(rows, prev.build_number.trim());
  const crash = worse(now.crash, before.crash);
  const anr = worse(now.anr, before.anr);
  if (!crash && !anr) return null;
  // Claim first so two runs never announce twice.
  const { data: claimed } = await sb.from("releases").update({ vitals_alerted_at: new Date().toISOString() }).eq("id", cur.id).is("vitals_alerted_at", null).select("id");
  if (!claimed?.length) return null;
  const parts = [crash && `crash rate ${pct(now.crash!)} (was ${pct(before.crash!)} on ${prev.version_name})`, anr && `ANR rate ${pct(now.anr!)} (was ${pct(before.anr!)})`].filter(Boolean).join(" and ");
  const body = [`⚠️ ${app.name} ${cur.version_name} on Android is less stable than the last version`, `Android vitals: ${parts}.`, "Worth a fix task on the next version — open the app's Store tab to make one."].join("\n");
  await announceInAppChat(app.id, body, { max: 600, push: { title: `⚠️ ${app.name} ${cur.version_name}: more ${crash ? "crashes" : "ANRs"}`, body: parts, tag: `vitals:${cur.id}` } });
  await notifyUsers({ userIds: await adminIds(), kind: "release.vitals", title: `⚠️ ${app.name} ${cur.version_name}: more ${crash ? "crashes" : "ANRs"}`, message: `Android vitals: ${parts}.`, url: `/apps/${app.id}?tab=store`, tag: `vitals:${cur.id}` });
  return cur.version_name;
}

/** Sync one app: reviews (both stores), vitals (Android), topics, and the vitals check. */
export async function syncApp(app: AppRow, deadline = Date.now() + 60_000): Promise<SyncResult> {
  const res: SyncResult = { app: app.name, reviews: 0, vitals: 0, play: null };
  // Google Play and the App Store are read at the same time (Play's reviews and vitals too): a sync
  // used to run them one after another and could outlast the browser's wait.
  const play = async () => {
    if (!(app.has_android && app.android_package)) return;
    if (!playConfigured()) return void (res.play = "not_set_up");
    const pkg = app.android_package;
    try {
      const [rev, vit] = await Promise.all([playReviews(pkg).then((r) => saveReviews(app.id, "android", r)), saveVitals(app.id, pkg)]);
      res.reviews += rev;
      res.vitals += vit;
      res.play = "ok";
    } catch (e) {
      res.play = e instanceof PlayAccessError ? "no_access" : "error";
      if (!(e instanceof PlayAccessError)) console.error("[store-quality] play:", app.name, e);
    }
  };
  const ios = async () => {
    const iosId = app.has_ios ? appStoreId(app.appstore_url) : null;
    if (iosId) res.reviews += await saveReviews(app.id, "ios", await appStoreReviews(iosId)).catch((e) => (console.error("[store-quality] app store:", app.name, e), 0));
  };
  await Promise.all([play(), ios()]);
  await labelTopics(app.id, deadline).catch((e) => console.error("[store-quality] topics:", app.name, e));
  if (res.play === "ok") res.alerted = await checkVitals(app).catch((e) => (console.error("[store-quality] vitals check:", app.name, e), null));
  await getSupabase().from("app_settings").upsert({ key: `store_quality:${app.id}`, value: { at: new Date().toISOString(), play: res.play }, updated_at: new Date().toISOString() }, { onConflict: "key" });
  return res;
}

export const APP_COLS = "id, name, status, has_android, has_ios, android_package, appstore_url";

/** The cron's part: from 08:00 IST, each app whose last sync is over 20 hours old (as many as the time allows). */
export async function runStoreQuality(opts: { dryRun?: boolean; now?: number; until?: number } = {}): Promise<SyncResult[] | null> {
  const { minute } = istClock(opts.now);
  if (opts.dryRun || minute < QUALITY_HOUR_MIN) return null;
  const sb = getSupabase();
  const [{ data: apps }, { data: marks }] = await Promise.all([sb.from("apps").select(APP_COLS).neq("status", "archived"), sb.from("app_settings").select("key, value").like("key", "store_quality:%")]);
  const last = new Map((marks ?? []).map((m) => [String(m.key).slice("store_quality:".length), Date.parse((m.value as { at?: string } | null)?.at ?? "") || 0]));
  const out: SyncResult[] = [];
  const until = opts.until ?? Date.now() + 120_000;
  for (const a of (apps ?? []) as AppRow[]) {
    if (!(a.has_android && a.android_package) && !(a.has_ios && appStoreId(a.appstore_url))) continue;
    if (Date.now() - (last.get(a.id) ?? 0) < 20 * 3600_000) continue;
    if (Date.now() > until - 20_000) break;
    out.push(await syncApp(a, Math.min(until, Date.now() + 40_000)));
  }
  return out;
}
