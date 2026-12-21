"use client";

import Link from "next/link";
import { useState } from "react";
import { useTaskComposer } from "@/components/task-composer";
import { cn } from "@/lib/cn";
import { inNum, rupees, rupeesShort, monShort, monthLong, rangeLabel, dayLabel, pctChange } from "@/lib/insights/format";
import { dauOf, installsPerDay, d1Of, adsPerUser, perUser, type Finding } from "@/lib/insights/report";
import type { MainReport, AppRow, WatchRow } from "@/lib/insights/build";
import { scoreCols, scoreRow, crashFree, type Labels, type FnT } from "./shared";
import { Card, Cnt, Definitions, Delta, MonthSelect, Note, Pill, RTable, V, useFootnotes, usePaged, type Col, type Row, type Tone } from "./kit";
import { AppIcon, C, Head, KpiTiles, MoreNumbers, Spark, TipRow, TrendChart, Updated, changeText, freshSources, type Kpi } from "./viz";

const STATUS: Record<AppRow["status"], [string, Tone]> = {
  falling: ["FALLING", "red"],
  watch: ["WATCH", "amber"],
  steady: ["STEADY", "grey"],
  growing: ["GROWING", "green"],
  small: ["SMALL", "blue"],
};

export function Report({ r, setMonth, onRefresh, busy }: { r: MainReport; setMonth: (m: string) => void; onRefresh: () => void; busy: boolean }) {
  const money = r.money;
  const { Fn } = useFootnotes(money);
  const win = r.win;
  const L = { D: rangeLabel(win.D), N: rangeLabel(win.N), P1: monthLong(win.P1[0].slice(0, 7), false), P2: monthLong(win.P2[0].slice(0, 7), false) };
  const title = win.current ? `${monthLong(win.month, false)} so far` : monthLong(win.month);
  const sub = win.current ? `${L.D}, compared with ${L.N}` : `Compared with ${L.N}`;
  return (
    <div className="ins-page ins-main mx-auto flex w-full max-w-[1280px] flex-col gap-7 px-4 py-5 sm:px-6 sm:py-6">
      <header className="flex flex-wrap items-end gap-x-4 gap-y-3">
        <div className="min-w-0 flex-[1_1_260px]">
          <h1 className="text-[24px] font-semibold leading-tight tracking-tight text-ink sm:text-[28px]">{title}</h1>
          <p className="mt-1 text-[13px] text-ink-muted">{money ? "All apps" : "Your apps"} · {sub}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Updated readAt={r.readAt} onRefresh={onRefresh} busy={busy} sources={freshSources(r.fresh)} />
          <MonthSelect months={r.months} value={win.month} onChange={setMonth} />
        </div>
      </header>
      <Overview r={r} />
      <Attention r={r} />
      <Shelf r={r} />
      {win.current && r.watch.length ? <WatchCards rows={r.watch} /> : null}
      <MoreNumbers sub={money ? "Scorecard, month by month, every app in a table, definitions" : "Scorecard, month by month, every app in a table, definitions"}>
        <div className="flex flex-col gap-3">
          <Head title="Scorecard" q="Every total against last month and the two full months before" />
          <Scorecard r={r} L={L} Fn={Fn} />
        </div>
        <div className="flex flex-col gap-3">
          <Head title="Month by month" q="Is it a dip or a trend" />
          <Monthly r={r} />
        </div>
        <div className="flex flex-col gap-3">
          <Head title="Every app" />
          <EveryApp r={r} L={L} Fn={Fn} />
        </div>
        {win.current ? (
          <div className="flex flex-col gap-3">
            <Head title="Release watch in detail" />
            <Watch rows={r.watch} Fn={Fn} />
          </div>
        ) : null}
        <div className="flex flex-col gap-3">
          <Head title="What the numbers mean" />
          <Definitions money={money} />
        </div>
      </MoreNumbers>
    </div>
  );
}

/* ------------------------------ overview + chart ----------------------------- */

const users = (x: number) => (x >= 100000 ? `${(x / 100000).toFixed(1)}L` : x >= 1000 ? `${(x / 1000).toFixed(x >= 10000 ? 0 : 1)}K` : inNum(x));

function Overview({ r }: { r: MainReport }) {
  const money = r.money;
  const { D, N } = r.total;
  const days = r.daily;
  const col = (k: "net" | "ads" | "sub" | "dau" | "inst") => days.map((d) => (d[k] ?? null) as number | null);
  const prevCol = (k: "net" | "dau" | "inst") => days.map((d) => (d.prev ? ((d.prev[k] ?? null) as number | null) : null));
  const fc = money && r.win.forecast ? (D.net ?? 0) * r.win.forecast : null;
  const kpis: Kpi[] = money
    ? [
        { key: "net", label: "Net earnings", value: rupeesShort(D.net ?? 0), change: changeText(D.net, N.net), good: (D.net ?? 0) >= (N.net ?? 0), was: rupeesShort(N.net ?? 0), spark: col("net"), color: C.money, chartable: true },
        { key: "ads", label: "Ad earnings", value: rupeesShort(D.ads ?? 0), change: changeText(D.ads, N.ads), good: (D.ads ?? 0) >= (N.ads ?? 0), was: rupeesShort(N.ads ?? 0), spark: col("ads"), color: C.money, chartable: true },
        { key: "sub", label: "Subscriptions", value: rupeesShort(D.sub ?? 0), change: changeText(D.sub, N.sub), good: (D.sub ?? 0) >= (N.sub ?? 0), was: rupeesShort(N.sub ?? 0), spark: col("sub"), color: C.money, chartable: true },
        { key: "dau", label: "Daily users", value: users(dauOf(D)), change: changeText(dauOf(D), dauOf(N)), good: dauOf(D) >= dauOf(N), was: users(dauOf(N)), spark: col("dau"), color: C.users, chartable: true },
        { key: "inst", label: "Installs a day", value: users(installsPerDay(D)), change: changeText(installsPerDay(D), installsPerDay(N)), good: installsPerDay(D) >= installsPerDay(N), was: users(installsPerDay(N)), spark: col("inst"), color: C.users, chartable: true },
      ]
    : [
        { key: "dau", label: "Daily users", value: users(dauOf(D)), change: changeText(dauOf(D), dauOf(N)), good: dauOf(D) >= dauOf(N), was: users(dauOf(N)), spark: col("dau"), color: C.users, chartable: true },
        { key: "inst", label: "Installs a day", value: users(installsPerDay(D)), change: changeText(installsPerDay(D), installsPerDay(N)), good: installsPerDay(D) >= installsPerDay(N), was: users(installsPerDay(N)), spark: col("inst"), color: C.users, chartable: true },
        (() => {
          // Totals carry no day-1 figure: weight each app's by its daily users.
          const w = (k: "D" | "N") => {
            let sum = 0;
            let wt = 0;
            for (const x of r.apps) {
              const d = d1Of(x.w[k]);
              const u = dauOf(x.w[k]);
              if (d != null && u) {
                sum += d * u;
                wt += u;
              }
            }
            return wt ? sum / wt : null;
          };
          const a = w("D");
          const b = w("N");
          return { key: "d1", label: "Day-1 retention", value: a == null ? "—" : `${a.toFixed(1)}%`, change: a != null && b != null ? `${a >= b ? "+" : "−"}${Math.abs(a - b).toFixed(1)} pts` : null, good: a != null && b != null ? a >= b : null, was: b == null ? "—" : `${b.toFixed(1)}%`, color: C.users, chartable: false };
        })(),
        { key: "ipu", label: "Ads per user a day", value: adsPerUser(D).toFixed(2), change: changeText(adsPerUser(D), adsPerUser(N)), good: adsPerUser(D) >= adsPerUser(N), was: adsPerUser(N).toFixed(2), color: C.users, chartable: false },
      ];
  const [metric, setMetric] = useState(kpis[0].key);
  const k = kpis.find((x) => x.key === metric) ?? kpis[0];
  const isMoney = ["net", "ads", "sub"].includes(k.key);
  const fmt = (v: number) => (isMoney ? rupeesShort(v) : users(v));
  const cur = col(k.key as "net");
  const prev = ["net", "dau", "inst"].includes(k.key) ? prevCol(k.key as "net") : null;
  const pins = r.pins
    .map((p) => ({ i: days.findIndex((d) => d.d === p.day), label: `${p.label.replace(/ (Android|iOS)$/, "")} ${p.version}`, bad: r.findings.some((f) => f.slug === p.slug && f.day && Math.abs(Date.parse(f.day) - Date.parse(p.day)) <= 5 * 86_400_000 && f.day >= p.day) }))
    .filter((p) => p.i >= 0);
  const known = cur.filter((v) => v != null).length;
  return (
    <section className="flex flex-col gap-3">
      <KpiTiles items={kpis} active={metric} onPick={setMetric} />
      <div className="rounded-xl border border-line bg-surface p-3 sm:p-4">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-1">
          <div className="min-w-0">
            <div className="text-[14px] font-semibold text-ink">{k.label}, day by day</div>
            <div className="text-[12px] text-ink-muted">
              {money && k.key === "net" && fc != null ? `On pace for about ${rupeesShort(fc)} this month. ` : ""}Hover or tap a day to compare it.
            </div>
          </div>
          <div className="flex flex-wrap gap-x-3.5 gap-y-1 text-[11.5px] text-ink-muted">
            <span className="whitespace-nowrap"><i className="mr-1.5 inline-block size-2.5 rounded-sm align-[-1px]" style={{ background: k.color }} />{rangeLabel(r.win.D)}</span>
            {prev ? <span className="whitespace-nowrap"><i className="mr-1.5 inline-block h-0.5 w-3.5 align-middle" style={{ background: `repeating-linear-gradient(90deg,${C.prev} 0 3px,transparent 3px 5px)` }} />Same day last month</span> : null}
            {pins.length ? <span className="whitespace-nowrap"><i className="mr-1.5 inline-block size-2 rounded-full align-[0px]" style={{ background: C.release }} />Release</span> : null}
          </div>
        </div>
        {known ? (
          <TrendChart
            x={days.map((d) => d.d)}
            series={[{ key: "cur", label: k.label, color: k.color, values: cur, kind: "bar" }, ...(prev ? [{ key: "prev", label: "Last month", color: C.prev, values: prev, kind: "ghost" as const }] : [])]}
            fmt={fmt}
            pins={pins}
            tip={(i) => {
              const d = days[i];
              const v = cur[i];
              const pv = prev?.[i] ?? null;
              const rel = r.pins.filter((p) => p.day === d.d);
              return (
                <>
                  <div className="mb-1 font-semibold text-ink">{new Date(`${d.d}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })}</div>
                  <TipRow color={k.color} label={k.label} value={v == null ? "not in yet" : isMoney ? rupees(v) : inNum(v)} sub={v != null && pv ? changeText(v, pv) : undefined} />
                  {prev ? <TipRow color={C.prev} dashed label={d.prev ? dayLabel(d.prev.d) : "Last month"} value={pv == null ? "—" : isMoney ? rupees(pv) : inNum(pv)} /> : null}
                  {money && k.key === "net" && d.ads != null ? (
                    <div className="mt-1 border-t border-line pt-1">
                      <TipRow label="Ads" value={rupees(d.ads ?? 0)} />
                      <TipRow label="Subscriptions" value={rupees(d.sub ?? 0)} />
                    </div>
                  ) : null}
                  {rel.map((p) => (
                    <div key={p.slug + p.version} className="mt-1 text-[12px] font-medium" style={{ color: C.release }}>
                      {p.label} {p.version} went live
                    </div>
                  ))}
                </>
              );
            }}
          />
        ) : (
          <div className="grid h-[200px] place-items-center text-[13px] text-ink-muted">No days in this period yet.</div>
        )}
      </div>
    </section>
  );
}

/* --------------------------------- attention --------------------------------- */

const TONE2: Record<Finding["tone"], [string, Tone]> = { fix: ["Fix now", "red"], plan: ["Plan", "amber"], scale: ["Do more of this", "green"], watch: ["Keep an eye on", "amber"] };

function Attention({ r }: { r: MainReport }) {
  const composer = useTaskComposer();
  const byslug = new Map(r.apps.map((a) => [a.slug, a]));
  const q = r.win.current ? "" : `?m=${r.win.month}`;
  return (
    <section className="flex flex-col gap-3">
      <Head title="Needs attention" q={r.findings.length ? (r.money ? "Biggest money first. Open one to see why and what to do." : "Most people affected first. Open one to see why and what to do.") : undefined} />
      {r.findings.length ? (
        <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface">
          {r.findings.map((f, i) => {
            const a = byslug.get(f.slug);
            const [lab, tone] = TONE2[f.tone];
            return (
              <details key={i} className="group" open={i === 0}>
                <summary className="grid cursor-pointer list-none grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-3.5 hover:bg-canvas/60 sm:px-5 [&::-webkit-details-marker]:hidden">
                  {a ? <AppIcon icon={a.icon} color={a.color} name={a.name} size={34} /> : <span />}
                  <span className="min-w-0">
                    <span className="block text-[14px] font-semibold leading-snug text-ink">{f.title}</span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-ink-muted">
                      <Pill tone={tone}>{lab}</Pill>
                      <span>{f.owner}</span>
                    </span>
                  </span>
                  <span className="text-right">
                    {r.money ? (
                      <b className={cn("block whitespace-nowrap text-[16px] font-semibold tabular-nums", (f.money ?? 0) < 0 ? "text-red-700" : "text-emerald-700")}>
                        {(f.money ?? 0) < 0 ? "−" : "+"}
                        {rupeesShort(Math.abs(f.money ?? 0))}
                      </b>
                    ) : (
                      <b className="block whitespace-nowrap text-[16px] font-semibold tabular-nums text-ink">{users(f.users ?? 0)}</b>
                    )}
                    <span className="block whitespace-nowrap text-[11px] text-ink-subtle">{r.money ? "a month" : "people a day"}</span>
                  </span>
                </summary>
                <div className="grid gap-4 px-4 pb-4 sm:grid-cols-2 sm:px-5 sm:pl-[66px]">
                  <div className="min-w-0">
                    <div className="text-[12px] font-semibold text-ink-muted">What happened</div>
                    <p className="mt-1 text-[13px] leading-relaxed text-ink">{f.evidence}</p>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[12px] font-semibold text-ink-muted">What to do</div>
                    <p className="mt-1 text-[13px] leading-relaxed text-ink">{f.action}</p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      {a?.appId ? (
                        <button type="button" className="rounded-lg bg-ink px-3 py-1.5 text-[12.5px] font-medium text-surface hover:opacity-90" onClick={() => composer.open({ app_id: a.appId, platform: a.platform, title: f.task.title, description: f.task.description, type: f.tone === "fix" ? "bug" : f.tone === "plan" ? "marketing" : "research", priority: f.tone === "fix" ? "urgent" : "medium" })}>
                          Make a task
                        </button>
                      ) : null}
                      <Link href={`/insights/${f.slug}${q}`} className="rounded-lg border border-line px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-canvas">
                        Open {a?.name ?? "app"}
                      </Link>
                    </div>
                  </div>
                </div>
              </details>
            );
          })}
        </div>
      ) : (
        <div className="rounded-xl border border-line bg-surface px-4 py-4 text-[13px] text-ink-muted sm:px-5">Nothing stands out this period: no app broke, kept falling for months or jumped.</div>
      )}
    </section>
  );
}

/* ----------------------------------- shelf ----------------------------------- */

const DOT: Record<AppRow["status"], [string, string]> = {
  falling: ["#d92d20", "Falling"],
  watch: ["#d97706", "Slipping"],
  steady: ["#a3a39b", "Steady"],
  growing: ["#0b7a5a", "Growing"],
  small: ["#7c8db5", "Small"],
};

function Shelf({ r }: { r: MainReport }) {
  const [q, setQ] = useState("");
  const [f, setF] = useState<"all" | "attention" | "android" | "ios">("all");
  const qs = r.win.current ? "" : `?m=${r.win.month}`;
  const list = r.apps.filter(
    (a) => (!q || a.label.toLowerCase().includes(q.toLowerCase())) && (f === "all" || (f === "attention" ? a.status === "falling" || a.status === "watch" : a.platform === f)),
  );
  const count = (k: typeof f) => r.apps.filter((a) => (k === "all" ? true : k === "attention" ? a.status === "falling" || a.status === "watch" : a.platform === k)).length;
  return (
    <section className="flex flex-col gap-3">
      <Head title={r.money ? "Apps" : "Your apps"} q="Open an app for its full report" />
      <div className="flex flex-wrap items-center gap-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find an app" aria-label="Find an app" className="min-w-0 flex-[1_1_180px] rounded-lg border border-line bg-surface px-3 py-1.5 text-[13px] text-ink outline-none focus:border-ink/30 sm:max-w-[260px]" />
        <div className="flex flex-wrap gap-1.5">
          {(["all", "attention", "android", "ios"] as const).map((k) => (
            <button key={k} type="button" onClick={() => setF(k)} aria-pressed={f === k} className={cn("whitespace-nowrap rounded-full border px-3 py-1 text-[12.5px] font-medium", f === k ? "border-ink bg-ink text-surface" : "border-line bg-surface text-ink-muted hover:text-ink")}>
              {k === "all" ? "All" : k === "attention" ? "Slipping" : k === "android" ? "Android" : "iOS"} <span className="opacity-60">{count(k)}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,232px),1fr))] gap-2.5">
        {list.map((a) => {
          const { D, N } = a.w;
          const head = r.money ? D.net ?? 0 : dauOf(D);
          const was = r.money ? N.net ?? 0 : dauOf(N);
          const ch = changeText(head, was);
          const [dot, st] = DOT[a.status];
          return (
            <Link key={a.slug} href={`/insights/${a.slug}${qs}`} className="group flex min-w-0 flex-col gap-2 rounded-xl border border-line bg-surface p-3.5 hover:border-ink/25">
              <div className="flex min-w-0 items-center gap-2.5">
                <AppIcon icon={a.icon} color={a.color} name={a.name} size={34} />
                <div className="min-w-0 flex-1">
                  <div className="text-[13.5px] font-semibold leading-tight text-ink">{a.name}</div>
                  <div className="text-[11.5px] text-ink-subtle">{a.platform === "ios" ? "iOS" : "Android"}</div>
                </div>
                <span className="flex items-center gap-1.5 whitespace-nowrap text-[11.5px] font-medium text-ink-muted">
                  <i className="size-2 rounded-full" style={{ background: dot }} />
                  {st}
                </span>
              </div>
              <div className="flex items-end justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[18px] font-semibold leading-tight tracking-tight text-ink tabular-nums">{r.money ? rupeesShort(head) : users(head)}</div>
                  <div className="text-[11.5px] text-ink-muted">
                    {r.money ? "net" : "people a day"}
                    {ch ? <b className={cn("ml-1.5 font-semibold", head >= was ? "text-emerald-700" : "text-red-700")}>{ch}</b> : null}
                  </div>
                </div>
                <Spark values={a.spark} color={r.money ? C.money : C.users} className="h-8 w-[44%] max-w-[120px]" />
              </div>
            </Link>
          );
        })}
        {!list.length ? <div className="col-span-full rounded-xl border border-dashed border-line px-4 py-6 text-center text-[13px] text-ink-muted">No app matches.</div> : null}
      </div>
    </section>
  );
}

/* --------------------------------- watch cards -------------------------------- */

const VERDICT2: Record<WatchRow["verdict"], [string, Tone, string]> = {
  healthy: ["Healthy", "green", "Crashes are rare."],
  watch: ["Watch", "amber", "Crashing more than the version before."],
  issue: ["Problem", "red", "Clearly worse than before: check Crashlytics now."],
  early: ["Too early", "grey", "Under 500 people on it so far."],
};

function WatchCards({ rows }: { rows: WatchRow[] }) {
  return (
    <section className="flex flex-col gap-3">
      <Head title="New versions" q="Versions released in the last 14 days, checked for crashes" />
      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,260px),1fr))] gap-2.5">
        {rows.map((w) => {
          const [lab, tone, text] = VERDICT2[w.verdict];
          const cf = crashFree(w.now);
          const share = w.live && w.live.total ? Math.round((w.live.on / w.live.total) * 100) : null;
          return (
            <Link key={w.slug + w.version} href={`/insights/${w.slug}`} className="flex min-w-0 flex-col gap-2 rounded-xl border border-line bg-surface p-3.5 hover:border-ink/25">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold text-ink">
                    {w.label.replace(/ (Android|iOS)$/, "")} {w.version}
                  </div>
                  <div className="text-[11.5px] text-ink-subtle">
                    {w.label.endsWith("iOS") ? "iOS" : "Android"}, out since {dayLabel(w.day)}
                  </div>
                </div>
                <Pill tone={tone}>{lab}</Pill>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <div className="text-[16px] font-semibold tabular-nums text-ink">{cf == null ? "—" : `${cf.toFixed(2)}%`}</div>
                  <div className="text-[11.5px] text-ink-muted">crash-free · {inNum(w.now.crashed)} of {inNum(w.now.users)}</div>
                </div>
                <div>
                  <div className="text-[16px] font-semibold tabular-nums text-ink">{share == null ? "—" : `${share}%`}</div>
                  <div className="text-[11.5px] text-ink-muted">of people now use it</div>
                </div>
              </div>
              {share != null ? (
                <div className="h-1.5 overflow-hidden rounded-full bg-canvas">
                  <i className="block h-full rounded-full" style={{ width: `${share}%`, background: C.release }} />
                </div>
              ) : null}
              <div className="text-[12px] leading-snug text-ink-muted">{text}</div>
            </Link>
          );
        })}
      </div>
    </section>
  );
}

/* -------------------------------- scorecard -------------------------------- */

function Scorecard({ r, L, Fn }: { r: MainReport; L: Labels; Fn: FnT }) {
  const w = r.total;
  const o = { current: r.win.current, forecast: r.win.forecast, money: r.money };
  const RF = rupees;
  const rows: Row[] = r.money
    ? [
        { key: "g1", group: "Money" },
        scoreRow("net", <>Net earnings<Fn k="net" /></>, w, (a) => a.net ?? 0, RF, { ...o, fc: true }),
        scoreRow("sub", <>Subscriptions<Fn k="sub" /></>, w, (a) => a.sub ?? 0, RF, { ...o, fc: true }),
        scoreRow("ads", <>Ad earnings<Fn k="ads" /></>, w, (a) => a.ads ?? 0, RF, { ...o, fc: true }),
        scoreRow("spend", <>Ad spend<Fn k="spend" /></>, w, (a) => a.spend ?? 0, RF, { ...o, fc: true, cost: true }),
        scoreRow("gpu", <>GPU cost<Fn k="gpu" /></>, w, (a) => a.gpu ?? 0, RF, { ...o, fc: true, cost: true }),
        { key: "g2", group: "Users and earning" },
        scoreRow("dau", <>Daily users, all apps<Fn k="dau" /></>, w, (a) => a.dauSum / Math.max(1, a.dauDays), (x) => inNum(x), o),
        scoreRow("inst", <>Installs a day<Fn k="inst" /></>, w, (a) => installsPerDay(a), (x) => inNum(x), o),
        scoreRow("arp", <>Earned per daily user<Fn k="arpdau" /></>, w, (a) => perUser(a), (x) => `₹${x.toFixed(2)}`, o),
        scoreRow("ipu", <>Ads per user a day<Fn k="ipu" /></>, w, (a) => adsPerUser(a), (x) => x.toFixed(2), o),
      ]
    : [
        { key: "g2", group: "Users" },
        scoreRow("dau", <>Daily users, your apps<Fn k="dau" /></>, w, (a) => a.dauSum / Math.max(1, a.dauDays), (x) => inNum(x), o),
        scoreRow("inst", <>Installs a day<Fn k="inst" /></>, w, (a) => installsPerDay(a), (x) => inNum(x), o),
        scoreRow("un", <>Uninstalls per 100 installs<Fn k="inst" /></>, w, (a) => (a.inst ? (a.uninst / a.inst) * 100 : null), (x) => x.toFixed(1), { ...o, cost: true, pts: true, cnt: (a) => `${inNum(a.uninst)} of ${inNum(a.inst)}` }),
        scoreRow("ipu", <>Ads per user a day<Fn k="ipu" /></>, w, (a) => adsPerUser(a), (x) => x.toFixed(2), o),
      ];
  const gap = r.money ? (w.N.net ?? 0) - (w.D.net ?? 0) : 0;
  const top = r.money ? [...r.apps].sort((a, b) => ((b.w.N.net ?? 0) - (b.w.D.net ?? 0)) - ((a.w.N.net ?? 0) - (a.w.D.net ?? 0)))[0] : null;
  const fc = r.money && r.win.forecast ? (w.D.net ?? 0) * r.win.forecast : null;
  return (
    <>
      <div className="overflow-hidden rounded-xl border border-line bg-surface">
        <RTable size="w6" cols={scoreCols(L, r.win.current, !!r.win.forecast, r.money)} rows={rows} foot={`${L.D} is compared with ${L.N}. Full-month columns are for context.`} />
      </div>
      {r.money && top && gap > 0 ? (
        <Note>
          {fc != null ? <>At this pace {monthLong(r.win.month, false)} ends near <b className="text-ink">{rupeesShort(fc)}</b> ({(() => { const p = pctChange(fc, w.P1.net ?? 0) ?? 0; return `${p >= 0 ? "+" : "−"}${Math.abs(p).toFixed(0)}%`; })()} on {L.P1}). </> : null}
          {top.label} explains <b className="text-ink">{Math.min(100, Math.round((((top.w.N.net ?? 0) - (top.w.D.net ?? 0)) / gap) * 100))}%</b> of the {rupeesShort(gap)} gap to {L.N}.
        </Note>
      ) : null}
    </>
  );
}

/* --------------------------------- monthly --------------------------------- */

const COLORS = ["#0b6b4f", "#2f5bd3", "#b9b9b1"];

function Monthly({ r }: { r: MainReport }) {
  const money = r.money;
  const ms = r.monthly.months;
  const pick = (row: MainReport["monthly"]["rows"][number]) => (money ? row.net! : row.dau);
  const lead = [...r.monthly.rows].sort((a, b) => (pick(b).slice(-2, -1)[0] ?? 0) - (pick(a).slice(-2, -1)[0] ?? 0)).slice(0, 2);
  const totals = ms.map((_, i) => r.monthly.rows.reduce((s, x) => s + (pick(x)[i] ?? 0), 0));
  const fcLast = r.win.current && r.win.forecast && money ? totals[totals.length - 1] * r.win.forecast : null;
  const max = Math.max(1, ...totals, fcLast ?? 0) * 1.08;
  const fmtShort = (x: number) => (money ? rupeesShort(x).replace("₹", "") : x >= 1000 ? `${(x / 1000).toFixed(1)}K` : inNum(x));
  const others = r.monthly.rows.length - lead.length;
  return (
    <>
      <Card title={money ? "Net earnings by month" : "Daily users by month"} sub={`${monShort(ms[0])} ${ms[0].slice(0, 4)} – ${monShort(ms[ms.length - 1])} ${ms[ms.length - 1].slice(0, 4)}. ${money ? "Every listing's net earnings, stacked by app." : "Each month's average daily users, stacked by app."}`}>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-2">
          <div className="ins-mb border-b border-line">
            {ms.map((m, i) => {
              const segs = [...lead.map((x) => pick(x)[i] ?? 0), totals[i] - lead.reduce((s, x) => s + (pick(x)[i] ?? 0), 0)];
              const isLast = i === ms.length - 1;
              const shown = isLast && fcLast != null ? fcLast : totals[i];
              return (
                <div key={m} className={cn("flex min-w-0 flex-col items-center", i < ms.length - 6 && "ins-old")}>
                  <span className={cn("h-5 whitespace-nowrap text-[11px] font-semibold", isLast && fcLast != null ? "text-ink-subtle" : "text-ink")}>
                    {totals[i] ? fmtShort(shown) : ""}
                    {isLast && fcLast != null ? "*" : ""}
                  </span>
                  <div className="flex h-[180px] w-[72%] flex-col-reverse">
                    {segs.map((v, k) => (
                      <i key={k} className="block w-full" style={{ height: `${(Math.max(0, v) / max) * 100}%`, background: COLORS[k] }} />
                    ))}
                    {isLast && fcLast != null ? <i className="block w-full" style={{ height: `${((fcLast - totals[i]) / max) * 100}%`, background: "repeating-linear-gradient(135deg,#d6d6cf 0 4px,transparent 4px 8px)" }} /> : null}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="ins-mb text-center text-[11px] text-ink-subtle">
            {ms.map((m, i) => (
              <span key={m} className={cn(i < ms.length - 6 && "ins-old")}>{monShort(m)}</span>
            ))}
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-ink-muted">
          {lead.map((x, k) => (
            <span key={x.slug} className="whitespace-nowrap"><i className="mr-1.5 inline-block size-2.5 rounded-sm align-[-1px]" style={{ background: COLORS[k] }} />{x.label}</span>
          ))}
          {others > 0 ? <span className="whitespace-nowrap"><i className="mr-1.5 inline-block size-2.5 rounded-sm align-[-1px]" style={{ background: COLORS[2] }} />{others} other {others === 1 ? "listing" : "listings"}</span> : null}
          {fcLast != null ? <span className="whitespace-nowrap">* forecast for the whole month</span> : null}
        </div>
      </Card>
      <MonthlyTable r={r} />
    </>
  );
}

function MonthlyTable({ r }: { r: MainReport }) {
  const money = r.money;
  const ms = r.monthly.months.slice(-6);
  const off = r.monthly.months.length - 6;
  const fc = r.win.current && r.win.forecast && money ? r.win.forecast : null;
  const fmt = (x: number | null) => (x == null ? <span className="text-ink-subtle">—</span> : money ? rupeesShort(x) : inNum(x));
  const rows = [...r.monthly.rows].slice(0, 8);
  const pick = (row: MainReport["monthly"]["rows"][number]) => (money ? row.net! : row.dau);
  const cols: Col[] = [
    { h: "App", label: "App" },
    ...ms.map((m, i) => ({ h: `${monShort(m)}${i === ms.length - 1 && r.win.current ? " so far" : ""}`, label: `${monShort(m)}${i === ms.length - 1 && r.win.current ? " so far" : ""}` })),
    ...(fc ? [{ h: "Forecast", label: "Month forecast" }] : []),
  ];
  const body: Row[] = rows.map((row) => {
    const v = pick(row).slice(off);
    const last = v[v.length - 1];
    const prev = v[v.length - 2];
    const f = fc && last != null ? last * fc : null;
    return {
      key: row.slug,
      href: `/insights/${row.slug}`,
      cells: [
        row.label,
        ...v.map((x, i) => (i === v.length - 1 && !fc ? <><V>{fmt(x)}</V><Delta a={x} b={prev} fmt={(y) => (money ? rupeesShort(y) : inNum(y))} /></> : fmt(x))),
        ...(fc ? [<><V>{f == null ? "—" : rupeesShort(f)}</V><Delta a={f} b={prev} fmt={rupeesShort} /></>] : []),
      ],
    };
  });
  const totals = ms.map((_, i) => r.monthly.rows.reduce((s, x) => s + (pick(x)[off + i] ?? 0), 0));
  body.push({ key: "tot", kind: "tot", cells: [`All ${r.monthly.rows.length} listings`, ...totals.map((x) => fmt(x)), ...(fc ? [<V key="f">{rupeesShort(totals[totals.length - 1] * fc)}</V>] : [])] });
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface">
      <RTable size="w8" cols={cols} rows={body} foot={money ? "Net earnings per month. Open an app for its full report." : "Average daily users per month. Open an app for its full report."} />
    </div>
  );
}

/* -------------------------------- every app -------------------------------- */

function EveryApp({ r, L, Fn }: { r: MainReport; L: Labels; Fn: FnT }) {
  const { slice, pager, range } = usePaged(r.apps, 8);
  const q = r.win.current ? "" : `?m=${r.win.month}`;
  const cols: Col[] = r.money
    ? [
        { h: "App", label: "App" },
        { h: <>Net, {L.D}<Fn k="net" /></>, label: `Net, ${L.D}` },
        { h: <>Subscriptions<Fn k="sub" /></>, label: "Subscriptions" },
        { h: <>Ads<Fn k="ads" /></>, label: "Ad earnings" },
        { h: <>Daily users<Fn k="dau" /></>, label: "Daily users" },
        { h: <>Per user a day<Fn k="arpdau" /></>, label: "Earned per daily user" },
        { h: <>Day-1<Fn k="d1" /></>, label: "Day-1 retention" },
        { h: "Status", label: "Status" },
      ]
    : [
        { h: "App", label: "App" },
        { h: <>Daily users<Fn k="dau" /></>, label: "Daily users" },
        { h: <>Installs a day<Fn k="inst" /></>, label: "Installs a day" },
        { h: <>Ads per user<Fn k="ipu" /></>, label: "Ads per user a day" },
        { h: <>Day-1<Fn k="d1" /></>, label: "Day-1 retention" },
        { h: "Status", label: "Status" },
      ];
  const rows: Row[] = slice.map((a) => {
    const { D, N } = a.w;
    const [st, tone] = STATUS[a.status];
    const d1 = d1Of(D);
    const d1n = d1Of(N);
    const users = (
      <>
        <V>{inNum(dauOf(D))}</V>
        <Delta a={dauOf(D)} b={dauOf(N)} fmt={(x) => inNum(x)} />
      </>
    );
    const d1c = (
      <>
        <V>{d1 == null ? "—" : `${d1.toFixed(1)}%`}</V>
        <Delta a={d1} b={d1n} fmt={(x) => x.toFixed(1)} pts />
      </>
    );
    return {
      key: a.slug,
      href: `/insights/${a.slug}${q}`,
      cells: r.money
        ? [
            a.label,
            <><V>{rupeesShort(D.net ?? 0)}</V><Delta a={D.net} b={N.net} fmt={rupeesShort} /></>,
            rupeesShort(D.sub ?? 0),
            rupeesShort(D.ads ?? 0),
            users,
            (() => {
              const p = perUser(D);
              const pn = perUser(N);
              return <><V>{p == null ? "—" : `₹${p.toFixed(2)}`}</V><Cnt>{pn == null ? "" : `was ₹${pn.toFixed(2)}`}</Cnt></>;
            })(),
            d1c,
            <Pill key="s" tone={tone}>{st}</Pill>,
          ]
        : [
            a.label,
            users,
            <><V>{inNum(installsPerDay(D))}</V><Delta a={installsPerDay(D)} b={installsPerDay(N)} fmt={(x) => inNum(x)} /></>,
            <><V>{adsPerUser(D).toFixed(2)}</V><Cnt>was {adsPerUser(N).toFixed(2)}</Cnt></>,
            d1c,
            <Pill key="s" tone={tone}>{st}</Pill>,
          ],
    };
  });
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface">
      <RTable
        size="w8"
        cols={cols}
        rows={rows}
        foot={
          <>
            <span>{range} · Status compares {r.money ? "net earnings" : "daily users"} with {L.N}{r.money ? ": Falling below −30%, Watch −8% to −30%, Growing above +8%." : ": Falling below −20%, Watch −6% to −20%, Growing above +6%."}</span>
            {pager}
          </>
        }
      />
    </div>
  );
}

/* ------------------------------- release watch ------------------------------ */

const VERDICT: Record<WatchRow["verdict"], [string, Tone, string]> = {
  healthy: ["HEALTHY", "green", "Crashes are rare."],
  watch: ["WATCH", "amber", "Crash rate is higher than the previous version's."],
  issue: ["ISSUE", "red", "Crash rate is clearly worse: look at Crashlytics now."],
  early: ["TOO EARLY", "grey", "Fewer than 500 people on it yet."],
};

function Watch({ rows, Fn }: { rows: WatchRow[]; Fn: FnT }) {
  if (!rows.length) return <Card><div className="text-[13px] text-ink-muted">No version went live in the last 14 days.</div></Card>;
  const cols: Col[] = [
    { h: "App", label: "App" },
    { h: "New version", label: "New version" },
    { h: "On it right now", label: "On it right now" },
    { h: <>Crash-free<Fn k="crashfree" /></>, label: "Crash-free users" },
    { h: "Previous version", label: "Previous version" },
    { h: "Verdict", label: "Verdict", cls: "txt full" },
  ];
  const body: Row[] = rows.map((w) => {
    const [lab, tone, text] = VERDICT[w.verdict];
    const cf = crashFree(w.now);
    const cfp = w.before ? crashFree(w.before) : null;
    const ipuNote = w.ipu && w.ipu.before > 0.5 && w.ipu.after < w.ipu.before * 0.6 ? ` Ads per user fell ${w.ipu.before.toFixed(2)} → ${w.ipu.after.toFixed(2)} since.` : "";
    return {
      key: w.slug,
      href: `/insights/${w.slug}`,
      cells: [
        w.label,
        <><V>{w.version}</V><Cnt>since {dayLabel(w.day)}</Cnt></>,
        w.live ? <><V>{inNum(w.live.on)} of {inNum(w.live.total)}</V><Cnt>{Math.round((w.live.on / Math.max(1, w.live.total)) * 100)}% of people active in 30 min</Cnt></> : <span className="text-ink-subtle">—</span>,
        <><V className={cn(w.verdict === "issue" && "text-red-700", w.verdict === "watch" && "text-amber-800")}>{cf == null ? "—" : `${cf.toFixed(3)}%`}</V><Cnt>{inNum(w.now.crashed)} of {inNum(w.now.users)} crashed</Cnt></>,
        w.before ? <><V>{w.prev ?? "Older"} · {cfp == null ? "—" : `${cfp.toFixed(3)}%`}</V><Cnt>{inNum(w.before.crashed)} of {inNum(w.before.users)} crashed</Cnt></> : <span className="text-ink-subtle">—</span>,
        <span key="v" className="text-[12.5px] leading-relaxed text-ink"><Pill tone={tone}>{lab}</Pill> {text}{ipuNote}</span>,
      ],
    };
  });
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface">
      <RTable size="w8" cols={cols} rows={body} foot="Versions that went live in the last 14 days, counted from their release day. Crash-free users update during the day; “right now” = the last 30 minutes. Crash stack traces need the Crashlytics BigQuery export." />
    </div>
  );
}
