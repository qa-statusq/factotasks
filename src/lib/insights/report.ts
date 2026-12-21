import { inNum, pctChange, rupees, rupeesShort, signed, dayLabel } from "./format";

/**
 * Insights math — pure, shared by the API routes and the tests. Same formulas as the revenue ledger:
 * net = subscriptions after the store fee + ad earnings − ad spend (− GPU cost for ads-only apps), daily
 * users averaged over the days that have them, forecast = total so far × days in month ÷ days counted.
 *
 * Money is an ADMIN view. Members get the same report built with `money = false`: every rupee figure
 * (subscriptions, ad earnings, spend, GPU, net, per-user earnings, ad rate) is never computed into
 * their payload, so it cannot leak through the browser.
 */

export type Ymd = string;
export type Range = [Ymd, Ymd];

export interface LedgerApp {
  slug: string;
  name: string;
  kind: "subscription" | "ads-only";
  platform: "android" | "ios";
  pkg: string | null;
  iosId: string | null;
  ga: { propertyId: string; streamIds: string[] }[];
  buckets: string[];
}

export interface DayEntry {
  date: Ymd;
  sub: number | null;
  ads: number | null;
  spend: number | null;
  gpu: number | null;
  net: number | null;
  imps: number | null;
  adInst: number | null;
  dau: number | null;
  inst: number | null;
  uninst: number | null;
  d1: number | null;
  mau: number | null;
}

/** A window's totals. Money keys exist only in an admin's report. */
export interface Agg {
  days: number;
  dauSum: number;
  dauDays: number;
  impsOnDau: number;
  inst: number;
  uninst: number;
  instDays: number;
  d1Sum: number;
  d1Days: number;
  mau: number | null;
  sub?: number;
  ads?: number;
  spend?: number;
  gpu?: number;
  net?: number;
  adInst?: number;
}

export interface Windows {
  month: string; // YYYY-MM
  current: boolean; // the month still running (D = month to date)
  D: Range;
  N: Range; // the same days of the month before (whole month when D is a whole month)
  P1: Range; // whole previous month
  P2: Range; // whole month before that
  forecast: number | null; // days in month ÷ days counted, current month only
}

const lastDayOf = (ym: string) => new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).getUTCDate();
export const prevMonth = (ym: string) => {
  const y = +ym.slice(0, 4);
  const m = +ym.slice(5, 7);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
};
const full = (ym: string): Range => [`${ym}-01`, `${ym}-${String(lastDayOf(ym)).padStart(2, "0")}`];

export function windows(asOf: Ymd, month?: string | null): Windows {
  const cur = asOf.slice(0, 7);
  const m = month && month <= cur ? month : cur;
  const pm = prevMonth(m);
  const P1 = full(pm);
  const P2 = full(prevMonth(pm));
  if (m === cur) {
    const day = +asOf.slice(8, 10);
    const nDay = Math.min(day, lastDayOf(pm));
    return { month: m, current: true, D: [`${m}-01`, asOf], N: [`${pm}-01`, `${pm}-${String(nDay).padStart(2, "0")}`], P1, P2, forecast: day < lastDayOf(m) ? lastDayOf(m) / day : null };
  }
  return { month: m, current: false, D: full(m), N: P1, P1, P2, forecast: null };
}

/** Months from the first with data to the as-of month, newest first. */
export function monthsBetween(first: Ymd, asOf: Ymd): string[] {
  const out: string[] = [];
  for (let m = asOf.slice(0, 7); m >= first.slice(0, 7) && out.length < 36; m = prevMonth(m)) out.push(m);
  return out;
}

const inRange = (d: Ymd, [a, b]: Range) => d >= a && d <= b;

export function agg(entries: DayEntry[], r: Range, money: boolean): Agg {
  const o: Agg = { days: 0, dauSum: 0, dauDays: 0, impsOnDau: 0, inst: 0, uninst: 0, instDays: 0, d1Sum: 0, d1Days: 0, mau: null };
  let sub = 0, ads = 0, spend = 0, gpu = 0, net = 0, adInst = 0;
  for (const e of entries) {
    if (!inRange(e.date, r)) continue;
    o.days++;
    if (e.dau) {
      o.dauSum += e.dau;
      o.dauDays++;
      o.impsOnDau += e.imps ?? 0;
    }
    if (e.inst != null) {
      o.inst += e.inst;
      o.uninst += e.uninst ?? 0;
      o.instDays++;
    }
    if (e.d1 != null) {
      o.d1Sum += e.d1;
      o.d1Days++;
    }
    if (e.mau) o.mau = e.mau;
    sub += e.sub ?? 0;
    ads += e.ads ?? 0;
    spend += e.spend ?? 0;
    gpu += e.gpu ?? 0;
    net += e.net ?? 0;
    adInst += e.adInst ?? 0;
  }
  if (money) Object.assign(o, { sub, ads, spend, gpu, net, adInst });
  return o;
}

export function sumAgg(list: Agg[], money: boolean): Agg {
  const o: Agg = { days: 0, dauSum: 0, dauDays: 0, impsOnDau: 0, inst: 0, uninst: 0, instDays: 0, d1Sum: 0, d1Days: 0, mau: null };
  for (const a of list) {
    o.days = Math.max(o.days, a.days);
    o.dauSum += a.dauSum;
    o.dauDays = Math.max(o.dauDays, a.dauDays);
    o.impsOnDau += a.impsOnDau;
    o.inst += a.inst;
    o.uninst += a.uninst;
    o.instDays = Math.max(o.instDays, a.instDays);
    o.mau = (o.mau ?? 0) + (a.mau ?? 0) || null;
  }
  if (money) for (const k of ["sub", "ads", "spend", "gpu", "net", "adInst"] as const) o[k] = list.reduce((s, a) => s + (a[k] ?? 0), 0);
  return o;
}

/* ------------------------------ derived values ----------------------------- */

export const dauOf = (a: Agg) => (a.dauDays ? a.dauSum / a.dauDays : 0);
export const installsPerDay = (a: Agg) => (a.instDays ? a.inst / a.instDays : 0);
export const d1Of = (a: Agg) => (a.d1Days ? a.d1Sum / a.d1Days : null);
export const adsPerUser = (a: Agg) => (a.dauSum ? a.impsOnDau / a.dauSum : 0);
export const perUser = (a: Agg) => (a.dauSum && a.sub != null ? ((a.sub ?? 0) + (a.ads ?? 0)) / a.dauSum : null);
export const adRate = (a: Agg) => (a.impsOnDau && a.ads != null ? (a.ads / a.impsOnDau) * 1000 : null);

export type Status = "falling" | "watch" | "steady" | "growing" | "small";

/** Health of an app this period: money for admins, daily users for members. */
export function statusOf(D: Agg, N: Agg, money: boolean): Status {
  if (money && D.net != null && N.net != null) {
    const p = pctChange(D.net, N.net);
    if (D.net > 10000 && (p == null || p > 8)) return "growing";
    if (p == null || N.net < 3000) return "small";
    if (p < -30) return "falling";
    if (p < -8) return "watch";
    return p > 8 ? "growing" : "steady";
  }
  const u = dauOf(D);
  if (u < 300) return "small";
  const p = pctChange(u, dauOf(N));
  if (p == null) return "small";
  if (p < -20) return "falling";
  if (p < -6) return "watch";
  return p > 6 ? "growing" : "steady";
}

/* ------------------------------ what broke when ---------------------------- */

export interface Break {
  day: Ymd;
  before: number;
  after: number;
  beforeDays: number;
  afterDays: number;
}

/**
 * The day a daily value fell hardest: the 7 days before vs up to 7 after, over the last 90 days.
 * Reported only when the "after" level is under `maxRatio` of the "before" level.
 */
export function findBreak(series: DayEntry[], value: (e: DayEntry) => number | null, maxRatio: number): Break | null {
  const s = series.slice(-90).map((e) => ({ d: e.date, v: value(e) }));
  let bestI = -1;
  let bestRatio = maxRatio;
  let bestAfter = 0;
  const mean = (l: (number | null)[]) => {
    const v = l.filter((x): x is number => x != null);
    return v.length ? v.reduce((x, y) => x + y, 0) / v.length : null;
  };
  for (let i = 8; i <= s.length - 4; i++) {
    // The day just before is left out: a change usually rolls in over it.
    const b = s.slice(i - 8, i - 1).map((x) => x.v);
    const a = s.slice(i, i + 7).map((x) => x.v);
    if (b.filter((v) => v != null).length < 5 || a.filter((v) => v != null).length < 4) continue;
    const bm = mean(b)!;
    const am = mean(a)!;
    if (bm <= 0) continue;
    // The level must stay down for the rest of the series too.
    const rm = mean(s.slice(i).map((x) => x.v))!;
    const ratio = Math.max(am, rm) / bm;
    if (ratio < bestRatio) {
      bestRatio = ratio;
      bestI = i;
      bestAfter = rm;
    }
  }
  if (bestI < 0) return null;
  const before = mean(s.slice(bestI - 8, bestI - 1).map((x) => x.v))!;
  // The first day already below half-way is when it started.
  let start = bestI;
  for (let j = bestI - 2; j < bestI; j++) if (s[j].v != null && s[j].v! < (before + bestAfter) / 2) {
    start = j;
    break;
  }
  const pre = s.slice(Math.max(0, start - 7), start).map((x) => x.v);
  return { day: s[start].d, before: mean(pre) ?? before, after: bestAfter, beforeDays: pre.filter((v) => v != null).length, afterDays: s.length - start };
}

export interface ReleaseLite {
  id: string;
  version: string;
  day: Ymd; // IST release day
  tasks: { id: string; number: number; title: string }[];
}

/** The release that went live 0–5 days before a break (people update over a few days). */
export function releaseBefore(releases: ReleaseLite[], day: Ymd): ReleaseLite | null {
  let best: ReleaseLite | null = null;
  for (const r of releases) {
    const gap = (Date.parse(day) - Date.parse(r.day)) / 86_400_000;
    if (gap >= 0 && gap <= 5 && (!best || r.day > best.day)) best = r;
  }
  return best;
}

export interface Effect {
  afterDays: number;
  before: { dau: number; ipu: number; d1: number | null; ads?: number; sub?: number };
  after: { dau: number; ipu: number; d1: number | null; ads?: number; sub?: number };
}

/** 7 days before a release vs up to 7 days after it (the release day itself left out). */
export function releaseEffect(series: DayEntry[], day: Ymd, lastDate: Ymd, money: boolean): Effect | null {
  const before = series.filter((e) => e.date < day && e.date >= shift(day, -7));
  const after = series.filter((e) => e.date > day && e.date <= shift(day, 7) && e.date <= lastDate);
  if (after.length < 3 || before.length < 3) return null;
  const pack = (l: DayEntry[]) => {
    const a = agg(l, [l[0].date, l[l.length - 1].date], money);
    return { dau: dauOf(a), ipu: adsPerUser(a), d1: d1Of(a), ...(money ? { ads: (a.ads ?? 0) / l.length, sub: (a.sub ?? 0) / l.length } : {}) };
  };
  return { afterDays: after.length, before: pack(before), after: pack(after) };
}

const shift = (d: Ymd, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/* -------------------------------- findings -------------------------------- */

export interface Finding {
  tone: "fix" | "plan" | "scale" | "watch";
  slug: string;
  app: string;
  title: string;
  evidence: string;
  /** Admin only: ₹ a month at stake (+ gain, − loss) and what it is. */
  money?: number;
  moneyNote?: string;
  /** Members: how many daily users it touches. */
  users?: number;
  action: string;
  owner: string;
  task: { title: string; description: string };
  rank: number;
  /** A break: the day it started (the app report marks it on the chart). */
  day?: Ymd;
}

export interface AppInput {
  app: LedgerApp;
  label: string; // "OLD PF Android"
  series: DayEntry[];
  D: Agg;
  N: Agg;
  monthlyDau: { month: string; dau: number }[]; // full months, oldest first
  monthlyNet?: { month: string; net: number }[];
  releases: ReleaseLite[];
  forecast: number | null;
  P1: Agg;
}

const growth = (a: number, b: number) => {
  const p = pctChange(a, b) ?? 0;
  return p > 300 ? `×${(a / b).toFixed(0)}` : `up ${p.toFixed(0)}%`;
};

const tasksText = (r: ReleaseLite) => r.tasks.slice(0, 3).map((t) => `T-${t.number} “${t.title}”`).join(", ");

/** Up to `max` findings across apps, most money (admins) or most users (members) first. */
export function buildFindings(apps: AppInput[], money: boolean, max = 4): Finding[] {
  const out: Finding[] = [];
  for (const x of apps) {
    const { app, label, series } = x;
    const users = Math.round(dauOf(x.D));
    if (users < 200) continue;

    // 1) A break in ads per user (an ads / config bug) or, for admins, in subscription money.
    // Only breaks worth a decision: a real ad load (≥ 0.5 ads per user a day) or ≥ ₹1,000 a day of subscriptions.
    const ipuRaw = findBreak(series, (e) => (e.dau && e.imps != null ? e.imps / e.dau : null), 0.4);
    const ipuBreak = ipuRaw && ipuRaw.before >= 0.5 && users >= 1000 ? ipuRaw : null;
    const subRaw = money && app.kind === "subscription" ? findBreak(series, (e) => e.sub, 0.45) : null;
    const subBreak = subRaw && subRaw.before >= 1000 ? subRaw : null;
    const brk = ipuBreak ?? subBreak;
    if (brk) {
      const rel = releaseBefore(x.releases, brk.day);
      const what = ipuBreak && subBreak && Math.abs(Date.parse(ipuBreak.day) - Date.parse(subBreak.day)) <= 3 * 86_400_000 ? "ads and subscriptions" : ipuBreak ? "ads" : "subscriptions";
      const adsDay = (l: DayEntry[]) => l.reduce((s, e) => s + (e.ads ?? 0), 0) / Math.max(1, l.length);
      const pre = series.filter((e) => e.date < brk.day).slice(-7);
      // (the "before" week ends the day before it started)
      const post = series.filter((e) => e.date >= brk.day);
      const lossMonth = money ? (adsDay(post) - adsDay(pre)) * 30 + (subBreak ? (subBreak.after - subBreak.before) * 30 : 0) : undefined;
      const parts: string[] = [];
      if (ipuBreak) parts.push(`Ads per user a day ${ipuBreak.before.toFixed(2)} → ${ipuBreak.after.toFixed(2)} from ${dayLabel(ipuBreak.day)}.`);
      if (money && ipuBreak) parts.push(`Ad earnings ${rupees(adsDay(pre))} → ${rupees(adsDay(post))} a day.`);
      if (subBreak) parts.push(`Subscriptions ${rupees(subBreak.before)} → ${rupees(subBreak.after)} a day from ${dayLabel(subBreak.day)}.`);
      const dPre = pre.filter((e) => e.dau).reduce((s, e) => s + e.dau!, 0) / Math.max(1, pre.filter((e) => e.dau).length);
      const dPost = post.filter((e) => e.dau).reduce((s, e) => s + e.dau!, 0) / Math.max(1, post.filter((e) => e.dau).length);
      if (dPre && Math.abs(pctChange(dPost, dPre) ?? 0) < 10) parts.push(`Daily users unchanged (${inNum(dPre)} → ${inNum(dPost)}), so it is not traffic.`);
      if (rel) parts.push(`${rel.version} went live on ${dayLabel(rel.day)}${rel.tasks.length ? ` with ${tasksText(rel)}` : ""}.`);
      const later = x.releases.filter((r) => r.day > brk.day).map((r) => r.version);
      if (later.length) parts.push(`${later.join(", ")} did not bring it back.`);
      const spending = money && (x.D.spend ?? 0) > 0;
      out.push({
        tone: "fix",
        day: brk.day,
        slug: app.slug,
        app: label,
        title: `${label}${rel ? ` ${rel.version}` : ""} broke ${what} on ${dayLabel(brk.day)}`,
        evidence: parts.join(" "),
        ...(money ? { money: lossMonth, moneyNote: "a month, at the current level" } : { users }),
        action: `Hotfix that restores ${what === "subscriptions" ? "purchases" : what === "ads" ? "ad loading" : "ad loading and purchases"}${rel ? ` (start from what ${rel.version} changed)` : ""}.${spending ? " Pause Google Ads until it is live." : ""} Check here within 48 h that ads per user is back near ${(ipuBreak?.before ?? 0).toFixed(1)}.`,
        owner: `${label} team`,
        task: {
          title: `Fix: ${what} stopped on ${label} since ${dayLabel(brk.day)}${rel ? ` (${rel.version})` : ""}`,
          description: parts.join("\n"),
        },
        rank: money ? Math.abs(lossMonth ?? 0) + 1e9 : users * 100,
      });
      continue;
    }

    // 2) A steady fall in daily users over the last full months.
    const md = x.monthlyDau.filter((m) => m.dau > 0);
    if (md.length >= 4) {
      const last = md.slice(-4);
      const falling = last.every((m, i) => i === 0 || m.dau < last[i - 1].dau);
      const drop = pctChange(dauOf(x.D) || last[3].dau, last[0].dau) ?? 0;
      if (falling && drop < -15) {
        const netGap = money && x.monthlyNet && x.forecast ? (x.D.net ?? 0) * x.forecast - (x.P1.net ?? 0) : undefined;
        const ev = `Daily users ${last.map((m) => inNum(m.dau)).join(" → ")} over the last ${last.length} months, now ${inNum(dauOf(x.D))} (${signed(drop)}%).`;
        out.push({
          tone: "plan",
          slug: app.slug,
          app: label,
          title: `${label} has been losing users for ${last.length} months`,
          evidence: ev + (money && x.monthlyNet ? ` Net earnings ${x.monthlyNet.slice(-3).map((m) => rupeesShort(m.net)).join(" → ")}.` : ""),
          ...(money ? { money: netGap, moneyNote: "a month vs last month" } : { users }),
          action: "ASO review: keyword ranking, listing text and screenshots (see Acquisition on the app's report). Check whether another of our apps takes its searches.",
          owner: `${label} team`,
          task: { title: `ASO review: ${label} daily users falling for ${last.length} months`, description: ev },
          rank: money ? Math.abs(netGap ?? 0) : users * Math.abs(drop),
        });
        continue;
      }
    }

    // 3) Growth worth keeping.
    if (money && x.D.net != null && x.N.net != null && x.D.net - x.N.net > 10000 && (pctChange(x.D.net, x.N.net) ?? 0) > 30) {
      const d1 = d1Of(x.D);
      const d1n = d1Of(x.N);
      const gain = x.forecast ? x.D.net * x.forecast - (x.P1.net ?? 0) : x.D.net - x.N.net;
      out.push({
        tone: "scale",
        slug: app.slug,
        app: label,
        title: `${label}: net earnings ${growth(x.D.net, x.N.net)} on last month`,
        evidence: `Net ${rupeesShort(x.D.net)} vs ${rupeesShort(x.N.net)} the same days last month. Daily users ${inNum(dauOf(x.N))} → ${inNum(dauOf(x.D))}.${d1 != null && d1n != null ? ` Day-1 retention ${d1n.toFixed(1)}% → ${d1.toFixed(1)}%.` : ""}`,
        money: gain,
        moneyNote: "a month vs last month",
        action: d1 != null && d1n != null && d1 < d1n - 2 ? "Keep. Day-1 retention is falling: show fewer ads to new users in their first session." : "Keep, and look at what changed so it can be repeated on similar apps.",
        owner: `${label} team`,
        task: { title: `Review growth on ${label}`, description: `Net up from ${rupees(x.N.net)} to ${rupees(x.D.net)}.` },
        rank: Math.abs(gain),
      });
    } else if (!money) {
      const p = pctChange(dauOf(x.D), dauOf(x.N)) ?? 0;
      if (p < -15)
        out.push({
          tone: "watch",
          slug: app.slug,
          app: label,
          title: `${label}: daily users down ${Math.abs(p).toFixed(0)}%`,
          evidence: `Daily users ${inNum(dauOf(x.N))} → ${inNum(dauOf(x.D))} against the same days last month.`,
          users,
          action: "Check the latest release and the store listing (Acquisition on the app's report).",
          owner: `${label} team`,
          task: { title: `Look into falling users on ${label}`, description: `Daily users ${inNum(dauOf(x.N))} → ${inNum(dauOf(x.D))}.` },
          rank: users * Math.abs(p),
        });
    }
  }
  return out.sort((a, b) => b.rank - a.rank).slice(0, max);
}

/* ------------------------------ release watch ------------------------------ */

export type Verdict = "healthy" | "watch" | "issue" | "early";

/** Crash rate of a new version against the one before it. */
export function crashVerdict(n: { users: number; crashed: number }, p: { users: number; crashed: number } | null): Verdict {
  if (n.users < 500) return "early";
  const rn = n.crashed / n.users;
  const rp = p && p.users ? p.crashed / p.users : 0;
  if (rp > 0 && rn > rp * 3 && n.crashed >= 10) return "issue";
  if (rn > 0.002 && n.crashed >= 10) return "issue";
  if (rp > 0 && rn > rp * 1.5 && n.crashed >= 5) return "watch";
  return "healthy";
}
