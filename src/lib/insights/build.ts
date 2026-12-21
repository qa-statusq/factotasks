import { getSupabase } from "../supabase";
import { istDayKey, istToday, shiftYmd } from "../ist";
import { appStoreId } from "../google-play";
import { gaRealtime, gaReport, ledgerApps, ledgerSeries, playReport, readAt } from "./data";
import {
  agg, buildFindings, crashVerdict, dauOf, releaseEffect, statusOf, sumAgg, windows, monthsBetween, prevMonth,
  type Agg, type AppInput, type DayEntry, type Effect, type Finding, type LedgerApp, type Range, type ReleaseLite, type Status, type Verdict, type Windows,
} from "./report";

/**
 * Assembles the two Insights payloads for one viewer. Admins: every app in the ledger, with money.
 * Members: only the apps they are on (app_members, matched to the ledger by Play package / App Store
 * id), and the report is BUILT without money (see report.ts) — no rupee figure is ever sent to them.
 */

export interface Viewer {
  uid: string;
  admin: boolean;
}

export interface AppMeta {
  slug: string;
  label: string; // "OLD PF Android"
  name: string; // "OLD PF"
  platform: "android" | "ios";
  kind: LedgerApp["kind"];
  appId: string | null; // the panel's app
  color: string | null;
  icon: string | null;
}

interface PanelApp {
  id: string;
  name: string;
  color: string;
  icon_url: string | null;
  icon_android_url: string | null;
  icon_ios_url: string | null;
  android_package: string | null;
  appstore_url: string | null;
}

async function panelApps(): Promise<PanelApp[]> {
  const { data, error } = await getSupabase().from("apps").select("id, name, color, icon_url, icon_android_url, icon_ios_url, android_package, appstore_url");
  if (error) throw error;
  return (data ?? []) as PanelApp[];
}

/** The ledger apps this viewer may see, each matched to the panel's app. */
async function visible(v: Viewer): Promise<{ apps: LedgerApp[]; meta: Map<string, AppMeta> }> {
  const [ledger, panel, mine] = await Promise.all([
    ledgerApps(),
    panelApps(),
    v.admin ? Promise.resolve(null) : getSupabase().from("app_members").select("app_id").eq("user_id", v.uid).then((r) => {
      if (r.error) throw r.error;
      return new Set((r.data ?? []).map((x: { app_id: string }) => x.app_id));
    }),
  ]);
  const byPkg = new Map(panel.filter((p) => p.android_package).map((p) => [p.android_package!.trim(), p]));
  const byIos = new Map(panel.map((p) => [appStoreId(p.appstore_url), p] as const).filter(([k]) => k));
  const meta = new Map<string, AppMeta>();
  const apps: LedgerApp[] = [];
  for (const a of ledger) {
    const p = (a.pkg && byPkg.get(a.pkg)) || (a.iosId && byIos.get(a.iosId)) || null;
    if (mine && (!p || !mine.has(p.id))) continue;
    const name = p?.name ?? a.name.replace(/\s+iOS$/i, "");
    meta.set(a.slug, {
      slug: a.slug,
      name,
      label: `${name} ${a.platform === "ios" ? "iOS" : "Android"}`,
      platform: a.platform,
      kind: a.kind,
      appId: p?.id ?? null,
      color: p?.color ?? null,
      icon: (a.platform === "ios" ? p?.icon_ios_url : p?.icon_android_url) ?? p?.icon_url ?? null,
    });
    apps.push(a);
  }
  return { apps, meta };
}

/** Released versions per (panel app, platform) with the tasks they shipped. */
async function panelReleases(appIds: string[], since: string): Promise<Map<string, ReleaseLite[]>> {
  const out = new Map<string, ReleaseLite[]>();
  if (!appIds.length) return out;
  const sb = getSupabase();
  const { data, error } = await sb
    .from("releases")
    .select("id, app_id, platform, version_name, released_at")
    .in("app_id", appIds)
    .eq("status", "released")
    .gte("released_at", `${since}T00:00:00Z`)
    .order("released_at", { ascending: true });
  if (error) throw error;
  const rel = (data ?? []) as { id: string; app_id: string; platform: string; version_name: string; released_at: string }[];
  const tasks = new Map<string, { id: string; number: number; title: string }[]>();
  if (rel.length) {
    const { data: tt, error: e2 } = await sb.from("task_targets").select("release_id, task:tasks(id, number, title)").in("release_id", rel.map((r) => r.id));
    if (e2) throw e2;
    for (const t of (tt ?? []) as unknown as { release_id: string; task: { id: string; number: number; title: string } | null }[]) {
      if (!t.task) continue;
      if (!tasks.has(t.release_id)) tasks.set(t.release_id, []);
      tasks.get(t.release_id)!.push(t.task);
    }
  }
  for (const r of rel) {
    const k = `${r.app_id}:${r.platform}`;
    if (!out.has(k)) out.set(k, []);
    out.get(k)!.push({ id: r.id, version: r.version_name, day: istDayKey(r.released_at), tasks: (tasks.get(r.id) ?? []).sort((a, b) => a.number - b.number) });
  }
  return out;
}

const relKey = (m: AppMeta) => `${m.appId}:${m.platform}`;

/** Where each source's numbers end, for the "Data up to" line. */
function freshness(series: Map<string, DayEntry[]>, slugs: string[], money: boolean) {
  const last = (pick: (e: DayEntry) => number | null) => {
    let d: string | null = null;
    for (const s of slugs) for (const e of series.get(s) ?? []) if (pick(e) != null && (!d || e.date > d)) d = e.date;
    return d;
  };
  return {
    users: last((e) => e.dau),
    installs: last((e) => e.inst),
    ...(money ? { ads: last((e) => e.ads), subs: last((e) => e.sub), spend: last((e) => e.spend) } : {}),
  };
}

export interface AppRow extends AppMeta {
  w: { D: Agg; N: Agg; P1: Agg; P2: Agg };
  status: Status;
  /** The last 30 days up to the period's end: net earnings (admins) or daily users (members). */
  spark: (number | null)[];
}

/** One day of the chosen period and the same day of the period before, all apps together. */
export interface DayTotal {
  d: string;
  dau: number | null;
  inst: number | null;
  net?: number | null;
  ads?: number | null;
  sub?: number | null;
  /** The same day number of the month before. */
  prev: { d: string; dau: number | null; inst: number | null; net?: number | null } | null;
}

export interface WatchRow {
  slug: string;
  label: string;
  version: string;
  day: string;
  prev: string | null;
  now: { users: number; crashed: number };
  before: { users: number; crashed: number } | null;
  live: { on: number; total: number } | null;
  verdict: Verdict;
  ipu: { before: number; after: number } | null;
}

export interface MainReport {
  money: boolean;
  asOf: string;
  months: string[];
  win: Windows;
  fresh: Record<string, string | null>;
  apps: AppRow[];
  total: { D: Agg; N: Agg; P1: Agg; P2: Agg };
  monthly: { months: string[]; rows: { slug: string; label: string; net?: (number | null)[]; dau: (number | null)[] }[] };
  findings: Finding[];
  watch: WatchRow[];
  daily: DayTotal[];
  pins: { slug: string; label: string; version: string; day: string }[];
  readAt: number;
}

function monthAggs(series: DayEntry[], months: string[], money: boolean) {
  return months.map((m) => {
    const a = agg(series, [`${m}-01`, `${m}-31`], money);
    return { month: m, dau: a.dauDays ? Math.round(dauOf(a)) : 0, net: a.net ?? 0, days: a.days };
  });
}

async function releaseWatch(apps: LedgerApp[], meta: Map<string, AppMeta>, rels: Map<string, ReleaseLite[]>, series: Map<string, DayEntry[]>, lastDate: string): Promise<WatchRow[]> {
  const today = istToday();
  const since = shiftYmd(today, -14);
  const jobs = apps.map(async (a): Promise<WatchRow | null> => {
    const m = meta.get(a.slug)!;
    const list = rels.get(relKey(m)) ?? [];
    const cur = [...list].reverse().find((r) => r.day >= since);
    if (!cur || !a.ga.length) return null;
    const prev = [...list].reverse().find((r) => r.day < cur.day) ?? null;
    const [vers, rt] = await Promise.all([
      gaReport(a, { dateRanges: [{ startDate: cur.day, endDate: "today" }], dimensions: [{ name: "appVersion" }], metrics: [{ name: "activeUsers" }, { name: "crashAffectedUsers" }], limit: 30 }).catch(() => []),
      gaRealtime(a).catch(() => []),
    ]);
    const row = (v: string | undefined) => {
      const r = v ? vers.find((x) => x[0] === v) : undefined;
      return r ? { users: Number(r[1]), crashed: Number(r[2]) } : null;
    };
    const now = row(cur.version) ?? { users: 0, crashed: 0 };
    const before = row(prev?.version) ?? (() => {
      const other = vers.filter((x) => x[0] !== cur.version && x[0] !== "(not set)").sort((x, y) => Number(y[1]) - Number(x[1]))[0];
      return other ? { users: Number(other[1]), crashed: Number(other[2]) } : null;
    })();
    const total = rt.reduce((s, r) => s + Number(r[1]), 0);
    const on = Number(rt.find((r) => r[0] === cur.version)?.[1] ?? 0);
    const s = series.get(a.slug) ?? [];
    const eff = releaseEffect(s, cur.day, lastDate, false);
    return {
      slug: a.slug,
      label: m.label,
      version: cur.version,
      day: cur.day,
      prev: prev?.version ?? null,
      now,
      before,
      live: total ? { on, total } : null,
      verdict: crashVerdict(now, before),
      ipu: eff ? { before: eff.before.ipu, after: eff.after.ipu } : null,
    };
  });
  return (await Promise.all(jobs)).filter((x): x is WatchRow => !!x);
}

export async function buildMain(v: Viewer, month: string | null): Promise<MainReport> {
  const money = v.admin;
  const { apps, meta } = await visible(v);
  const from = `${prevMonth(prevMonth(prevMonth(istToday().slice(0, 7))))}-01`;
  const yearAgo = shiftYmd(istToday(), -365).slice(0, 7) + "-01";
  const [{ bySlug, lastDate }, longRun] = await Promise.all([ledgerSeries(from), ledgerSeries(yearAgo < from ? yearAgo : from)]);
  const asOf = lastDate ?? shiftYmd(istToday(), -1);
  const firstDay = [...longRun.bySlug.values()].flat().reduce((m, e) => (e.date < m ? e.date : m), asOf);
  const win = windows(asOf, month);
  // An older month needs older days than the 3-month read.
  const series = win.P2[0] < from ? (await ledgerSeries(win.P2[0])).bySlug : bySlug;
  const rels = await panelReleases([...new Set([...meta.values()].map((m) => m.appId).filter((x): x is string => !!x))], shiftYmd(asOf, -150));

  const rows: AppRow[] = apps.map((a) => {
    const s = series.get(a.slug) ?? [];
    const w = { D: agg(s, win.D, money), N: agg(s, win.N, money), P1: agg(s, win.P1, money), P2: agg(s, win.P2, money) };
    const sparkFrom = shiftYmd(win.D[1], -29);
    const spark = s.filter((e) => e.date >= sparkFrom && e.date <= win.D[1]).map((e) => (money ? (e.net ?? null) : (e.dau ?? null)));
    return { ...meta.get(a.slug)!, w, status: statusOf(w.D, w.N, money), spark };
  });
  rows.sort((x, y) => (money ? (y.w.P1.net ?? 0) - (x.w.P1.net ?? 0) : dauOf(y.w.P1) - dauOf(x.w.P1)));
  const total = {
    D: sumAgg(rows.map((r) => r.w.D), money),
    N: sumAgg(rows.map((r) => r.w.N), money),
    P1: sumAgg(rows.map((r) => r.w.P1), money),
    P2: sumAgg(rows.map((r) => r.w.P2), money),
  };

  // Twelve months up to the chosen one.
  const ms: string[] = [];
  for (let m = win.month; ms.length < 12; m = prevMonth(m)) ms.unshift(m);
  const longSeries = longRun.bySlug;
  const monthly = {
    months: ms,
    rows: rows.map((r) => {
      const ma = monthAggs(longSeries.get(r.slug) ?? [], ms, money);
      return { slug: r.slug, label: r.label, dau: ma.map((x) => (x.days ? x.dau : null)), ...(money ? { net: ma.map((x) => (x.days ? Math.round(x.net) : null)) } : {}) };
    }),
  };

  const fullMonths = ms.filter((m) => m < asOf.slice(0, 7)).slice(-5);
  const inputs: AppInput[] = rows.map((r) => {
    const s = (longSeries.get(r.slug) ?? []).filter((e) => e.date <= win.D[1]);
    const ma = monthAggs(s, fullMonths, money);
    return {
      app: apps.find((a) => a.slug === r.slug)!,
      label: r.label,
      series: s,
      D: r.w.D,
      N: r.w.N,
      P1: r.w.P1,
      forecast: win.forecast,
      monthlyDau: ma.map((x) => ({ month: x.month, dau: x.dau })),
      ...(money ? { monthlyNet: ma.map((x) => ({ month: x.month, net: x.net })) } : {}),
      releases: r.appId ? rels.get(relKey(r)) ?? [] : [],
    };
  });

  return {
    money,
    asOf,
    months: monthsBetween(firstDay, asOf),
    win,
    fresh: freshness(series, apps.map((a) => a.slug), money),
    apps: rows,
    total,
    monthly,
    findings: buildFindings(inputs, money),
    watch: win.current ? await releaseWatch(apps, meta, rels, series, asOf) : [],
    daily: dailyTotals(series, apps.map((a) => a.slug), win.D, win.N, money),
    pins: rows.flatMap((r) => (r.appId ? rels.get(relKey(r)) ?? [] : []).filter((x) => x.day >= win.D[0] && x.day <= win.D[1]).map((x) => ({ slug: r.slug, label: r.label, version: x.version, day: x.day }))),
    readAt: readAt(),
  };
}

function dailyTotals(series: Map<string, DayEntry[]>, slugs: string[], D: Range, N: Range, money: boolean): DayTotal[] {
  const byDay = new Map<string, { dau: number; dauN: number; inst: number; instN: number; net: number; ads: number; sub: number; n: number }>();
  for (const slug of slugs)
    for (const e of series.get(slug) ?? []) {
      if (!((e.date >= D[0] && e.date <= D[1]) || (e.date >= N[0] && e.date <= N[1]))) continue;
      const t = byDay.get(e.date) ?? { dau: 0, dauN: 0, inst: 0, instN: 0, net: 0, ads: 0, sub: 0, n: 0 };
      if (e.dau) { t.dau += e.dau; t.dauN++; }
      if (e.inst != null) { t.inst += e.inst; t.instN++; }
      t.net += e.net ?? 0;
      t.ads += e.ads ?? 0;
      t.sub += e.sub ?? 0;
      t.n++;
      byDay.set(e.date, t);
    }
  const pick = (d: string) => {
    const t = byDay.get(d);
    if (!t) return null;
    return { d, dau: t.dauN ? t.dau : null, inst: t.instN ? t.inst : null, ...(money ? { net: Math.round(t.net), ads: Math.round(t.ads), sub: Math.round(t.sub) } : {}) };
  };
  const out: DayTotal[] = [];
  for (let d = D[0]; d <= D[1]; d = shiftYmd(d, 1)) {
    const cur = pick(d) ?? { d, dau: null, inst: null, ...(money ? { net: null, ads: null, sub: null } : {}) };
    const nd = `${N[0].slice(0, 8)}${d.slice(8, 10)}`;
    const p = nd <= N[1] ? pick(nd) : null;
    out.push({ ...cur, prev: p ? { d: p.d, dau: p.dau, inst: p.inst, ...(money ? { net: p.net } : {}) } : null });
  }
  return out;
}

/* ------------------------------- one app ---------------------------------- */

export interface SeriesPoint {
  d: string;
  dau: number | null;
  ipu: number | null;
  d1: number | null;
  inst: number | null;
  ads?: number | null;
  sub?: number | null;
  spend?: number | null;
  net?: number | null;
  newSubs?: number | null;
}

export interface AppReport {
  money: boolean;
  asOf: string;
  months: string[];
  win: Windows;
  fresh: Record<string, string | null>;
  app: AppMeta & { pkg: string | null; iosId: string | null; others: { slug: string; label: string }[] };
  w: { D: Agg; N: Agg; P1: Agg; P2: Agg };
  series: SeriesPoint[];
  releases: (ReleaseLite & { effect: Effect | null })[];
  findings: Finding[];
  plans: { plan: string; D: [number, number]; N: [number, number]; active: number; activeBefore: number }[] | null;
  plansWin: { D: Range; N: Range } | null;
  store: { win: { D: Range; N: Range }; sources: { name: string; D: [number, number]; N: [number, number] }[]; terms: { term: string; D: [number, number]; N: [number, number] }[] } | null;
  ga: {
    tot: { D: number[]; N: number[] } | null; // users, new users, engagement seconds, sessions
    versions: { v: string; users: number; crashed: number }[];
    today: { v: string; users: number; crashed: number }[];
  } | null;
  vitals: { win: { D: Range; N: Range }; D: { crashes: number; anrs: number; days: number }; N: { crashes: number; anrs: number; days: number }; rating: { D: number | null; N: number | null; total: number | null } } | null;
  /** Every app this viewer may open, for the app switcher. */
  switcher: { slug: string; label: string; name: string; platform: string; icon: string | null; color: string | null }[];
  readAt: number;
}

/** Clip a window pair to where a source's data ends, keeping both the same length. */
function clipPair(win: Windows, end: string | null): { D: Range; N: Range } | null {
  if (!end || end < win.D[0]) return null;
  const dEnd = end < win.D[1] ? end : win.D[1];
  const len = (Date.parse(dEnd) - Date.parse(win.D[0])) / 86_400_000;
  const nEnd = shiftYmd(win.N[0], Math.round(len));
  return { D: [win.D[0], dEnd], N: [win.N[0], nEnd < win.N[1] ? nEnd : win.N[1]] };
}

const lastDateOf = (rows: Record<string, string>[]) => rows.reduce<string | null>((m, r) => (r.Date && (!m || r.Date > m) ? r.Date : m), null);
const inR = (d: string, [a, b]: Range) => d >= a && d <= b;

export async function buildApp(v: Viewer, slug: string, month: string | null): Promise<AppReport | null> {
  const money = v.admin;
  const { apps, meta } = await visible(v);
  const a = apps.find((x) => x.slug === slug);
  if (!a) return null;
  const m = meta.get(slug)!;
  const from = `${prevMonth(prevMonth(prevMonth(istToday().slice(0, 7))))}-01`;
  const yearAgo = shiftYmd(istToday(), -365).slice(0, 7) + "-01";
  const [{ lastDate }, longRun] = await Promise.all([ledgerSeries(from), ledgerSeries(yearAgo < from ? yearAgo : from)]);
  const asOf = lastDate ?? shiftYmd(istToday(), -1);
  const all = longRun.bySlug.get(slug) ?? [];
  const firstDay = all[0]?.date ?? asOf;
  const win = windows(asOf, month);
  const w = { D: agg(all, win.D, money), N: agg(all, win.N, money), P1: agg(all, win.P1, money), P2: agg(all, win.P2, money) };
  const rels = m.appId ? (await panelReleases([m.appId], shiftYmd(win.D[1], -200))).get(relKey(m)) ?? [] : [];

  // ~60 days ending with the chosen window, for the "day it changed" chart and the daily table.
  const sFrom = shiftYmd(win.D[1], -58);
  const days = all.filter((e) => e.date >= sFrom && e.date <= win.D[1]);
  const android = a.platform === "android" && !!a.pkg && a.buckets.length > 0;

  const [subsRows, trafficRows, crashRows, ratingRows, gaTot, gaVers, gaToday] = await Promise.all([
    money && android ? playReport(a, "subs", sFrom < win.N[0] ? sFrom : win.N[0], win.D[1]).catch(() => null) : Promise.resolve(null),
    android ? playReport(a, "traffic", win.N[0], win.D[1]).catch(() => null) : Promise.resolve(null),
    android ? playReport(a, "crashes", win.N[0], win.D[1]).catch(() => null) : Promise.resolve(null),
    android ? playReport(a, "ratings", win.N[0], win.D[1]).catch(() => null) : Promise.resolve(null),
    gaReport(a, { dateRanges: [{ startDate: win.D[0], endDate: win.D[1] }, { startDate: win.N[0], endDate: win.N[1] }], metrics: [{ name: "activeUsers" }, { name: "newUsers" }, { name: "userEngagementDuration" }, { name: "sessions" }] }).catch(() => null),
    gaReport(a, { dateRanges: [{ startDate: win.D[0], endDate: win.D[1] }], dimensions: [{ name: "appVersion" }], metrics: [{ name: "activeUsers" }, { name: "crashAffectedUsers" }], orderBys: [{ metric: { metricName: "activeUsers" }, desc: true }], limit: 8 }).catch(() => null),
    win.current ? gaReport(a, { dateRanges: [{ startDate: "today", endDate: "today" }], dimensions: [{ name: "appVersion" }], metrics: [{ name: "activeUsers" }, { name: "crashAffectedUsers" }], orderBys: [{ metric: { metricName: "activeUsers" }, desc: true }], limit: 5 }, 2 * 60_000).catch(() => null) : Promise.resolve(null),
  ]);

  // New subscriptions a day (all plans).
  const newSubs = new Map<string, number>();
  for (const r of subsRows ?? []) newSubs.set(r.Date, (newSubs.get(r.Date) ?? 0) + (Number(r["New Subscriptions"]) || 0));

  const series: SeriesPoint[] = days.map((e) => ({
    d: e.date,
    dau: e.dau,
    ipu: e.dau && e.imps != null ? e.imps / e.dau : null,
    d1: e.d1,
    inst: e.inst,
    ...(money ? { ads: e.ads, sub: e.sub, spend: e.spend, net: e.net, newSubs: subsRows?.length ? newSubs.get(e.date) ?? (e.date <= (lastDateOf(subsRows) ?? "") ? 0 : null) : null } : {}),
  }));

  // Subscriptions by plan.
  let plans: AppReport["plans"] = null;
  let plansWin: AppReport["plansWin"] = null;
  if (subsRows?.length) {
    const pw = clipPair(win, lastDateOf(subsRows));
    if (pw) {
      plansWin = pw;
      const by = new Map<string, { D: [number, number]; N: [number, number]; act: Map<string, number> }>();
      for (const r of subsRows) {
        const k = r["Base Plan ID"] || r["Product ID"] || "plan";
        if (!by.has(k)) by.set(k, { D: [0, 0], N: [0, 0], act: new Map() });
        const o = by.get(k)!;
        const n = Number(r["New Subscriptions"]) || 0;
        const c = Number(r["Cancelled Subscriptions"]) || 0;
        if (inR(r.Date, pw.D)) {
          o.D[0] += n;
          o.D[1] += c;
        }
        if (inR(r.Date, pw.N)) {
          o.N[0] += n;
          o.N[1] += c;
        }
        o.act.set(r.Date, (o.act.get(r.Date) ?? 0) + (Number(r["Active Subscriptions"]) || 0));
      }
      plans = [...by.entries()]
        .map(([plan, o]) => ({ plan, D: o.D, N: o.N, active: o.act.get(pw.D[1]) ?? 0, activeBefore: o.act.get(pw.N[1]) ?? 0 }))
        .filter((p) => p.D[0] + p.D[1] + p.N[0] + p.N[1] + p.active + p.activeBefore > 0)
        .sort((x, y) => y.active - x.active);
    }
  }

  // Store listing traffic.
  let store: AppReport["store"] = null;
  if (trafficRows?.length) {
    const sw = clipPair(win, lastDateOf(trafficRows));
    if (sw) {
      const src = new Map<string, { D: [number, number]; N: [number, number] }>();
      const terms = new Map<string, { D: [number, number]; N: [number, number] }>();
      for (const r of trafficRows) {
        const which = inR(r.Date, sw.D) ? "D" : inR(r.Date, sw.N) ? "N" : null;
        if (!which) continue;
        const inst = Number(r["Store listing acquisitions"]) || 0;
        const vis = Number(r["Store listing visitors"]) || 0;
        const s = r["Traffic source"] || "Other";
        if (!src.has(s)) src.set(s, { D: [0, 0], N: [0, 0] });
        src.get(s)![which][0] += inst;
        src.get(s)![which][1] += vis;
        const t = (r["Search term"] || "").toLowerCase().trim();
        if (t && !/^(no search term|other)/.test(t)) {
          if (!terms.has(t)) terms.set(t, { D: [0, 0], N: [0, 0] });
          terms.get(t)![which][0] += inst;
          terms.get(t)![which][1] += vis;
        }
      }
      store = {
        win: sw,
        sources: [...src.entries()].map(([name, o]) => ({ name, ...o })).sort((x, y) => y.D[1] - x.D[1]),
        terms: [...terms.entries()].map(([term, o]) => ({ term, ...o })).filter((t) => t.D[1] + t.N[1] >= 50).sort((x, y) => y.D[1] - x.D[1]).slice(0, 60),
      };
    }
  }

  // Play vitals + ratings.
  let vitals: AppReport["vitals"] = null;
  if (crashRows?.length) {
    const vw = clipPair(win, lastDateOf(crashRows));
    if (vw) {
      const sumV = (r: Range) => {
        const l = crashRows.filter((x) => inR(x.Date, r));
        return { crashes: l.reduce((s, x) => s + (Number(x["Daily Crashes"]) || 0), 0), anrs: l.reduce((s, x) => s + (Number(x["Daily ANRs"]) || 0), 0), days: l.length };
      };
      const avgR = (r: Range) => {
        const l = (ratingRows ?? []).filter((x) => inR(x.Date, r) && Number(x["Daily Average Rating"]) > 0);
        return l.length ? l.reduce((s, x) => s + Number(x["Daily Average Rating"]), 0) / l.length : null;
      };
      const lastRating = [...(ratingRows ?? [])].sort((x, y) => x.Date.localeCompare(y.Date)).pop();
      vitals = { win: vw, D: sumV(vw.D), N: sumV(vw.N), rating: { D: avgR(vw.D), N: avgR(vw.N), total: lastRating ? Number(lastRating["Total Average Rating"]) || null : null } };
    }
  }

  const ga: AppReport["ga"] = gaTot || gaVers
    ? {
        tot: (() => {
          // Two date ranges come back as rows tagged date_range_0 / date_range_1.
          const pick = (tag: string) => (gaTot ?? []).find((r) => r[0] === tag)?.slice(1).map(Number) ?? [];
          const D = pick("date_range_0");
          return D.length ? { D, N: pick("date_range_1") } : null;
        })(),
        versions: (gaVers ?? []).filter((r) => r[0] !== "(not set)").map((r) => ({ v: String(r[0]), users: Number(r[1]), crashed: Number(r[2]) })),
        today: (gaToday ?? []).filter((r) => r[0] !== "(not set)" && r[0] !== "(other)").map((r) => ({ v: String(r[0]), users: Number(r[1]), crashed: Number(r[2]) })),
      }
    : null;

  const fullMonths: string[] = [];
  for (let mm = prevMonth(asOf.slice(0, 7)); fullMonths.length < 5; mm = prevMonth(mm)) fullMonths.unshift(mm);
  const ma = monthAggs(all.filter((e) => e.date <= win.D[1]), fullMonths, money);
  const findings = buildFindings(
    [{ app: a, label: m.label, series: all.filter((e) => e.date <= win.D[1]), D: w.D, N: w.N, P1: w.P1, forecast: win.forecast, monthlyDau: ma.map((x) => ({ month: x.month, dau: x.dau })), ...(money ? { monthlyNet: ma.map((x) => ({ month: x.month, net: x.net })) } : {}), releases: rels }],
    money,
    2,
  );

  const others = [...meta.values()].filter((x) => x.name === m.name && x.slug !== slug).map((x) => ({ slug: x.slug, label: x.label }));
  return {
    money,
    asOf,
    months: monthsBetween(firstDay, asOf),
    win,
    fresh: freshness(longRun.bySlug, [slug], money),
    app: { ...m, pkg: a.pkg, iosId: a.iosId, others },
    w,
    series,
    releases: rels
      .filter((r) => r.day >= shiftYmd(win.D[1], -120) && r.day <= win.D[1])
      .reverse()
      .map((r) => ({ ...r, effect: releaseEffect(all, r.day, win.D[1] < asOf ? win.D[1] : asOf, money) })),
    findings,
    plans,
    plansWin,
    store,
    ga,
    vitals,
    switcher: apps.map((x) => meta.get(x.slug)!).map((x) => ({ slug: x.slug, label: x.label, name: x.name, platform: x.platform, icon: x.icon, color: x.color })),
    readAt: readAt(),
  };
}

export { dauOf };
