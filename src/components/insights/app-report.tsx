"use client";

import Link from "next/link";
import { useMemo } from "react";
import { useTaskComposer } from "@/components/task-composer";
import { cn } from "@/lib/cn";
import { inNum, rupees, rupeesShort, monthLong, rangeLabel, dayLabel, pctChange } from "@/lib/insights/format";
import { dauOf, installsPerDay, d1Of, adsPerUser, perUser, adRate, type Agg } from "@/lib/insights/report";
import type { AppReport, SeriesPoint } from "@/lib/insights/build";
import { scoreCols, scoreRow, crashFree, type Labels, type FnT } from "./shared";
import { Card, Cnt, Definitions, Delta, DataUpTo, Kv, MonthSelect, Note, Pill, RTable, Section, SectionNav, V, useFootnotes, usePaged, type Col, type Row } from "./kit";

export function Report({ r, setMonth }: { r: AppReport; setMonth: (m: string) => void }) {
  const money = r.money;
  const { Fn } = useFootnotes(money);
  const win = r.win;
  const L: Labels = { D: rangeLabel(win.D), N: rangeLabel(win.N), P1: monthLong(win.P1[0].slice(0, 7), false), P2: monthLong(win.P2[0].slice(0, 7), false) };
  const android = r.app.platform === "android";
  const parts: { key: string; title: string; q: string; src?: string; node: React.ReactNode }[] = [
    { key: "sum", title: "Summary", q: "What happened, why, and what to do", node: <Summary r={r} L={L} /> },
    { key: "score", title: "Scorecard", q: "Every key number against last month", src: money ? "ledger · Firebase" : "Firebase · Play", node: <Scorecard r={r} L={L} Fn={Fn} /> },
    { key: "days", title: "Day by day", q: "When it changed, and what went live then", src: "ledger · release log", node: <Timeline r={r} /> },
    ...(money ? [{ key: "money", title: "Money", q: "Which part of earnings moved", src: "ledger", node: <Money r={r} L={L} Fn={Fn} /> }] : []),
    ...(money && r.plans?.length ? [{ key: "subs", title: "Subscriptions", q: "Are people still buying, and how many are paying", src: `Play · till ${dayLabel(r.plansWin!.D[1])}`, node: <Plans r={r} Fn={Fn} /> }] : []),
    ...(android ? [{ key: "acq", title: "Acquisition and store listing", q: "Where installs come from and how well the listing converts", src: money ? "Play · Google Ads" : "Play", node: <Acquisition r={r} Fn={Fn} /> }] : []),
    { key: "eng", title: "Engagement", q: "Do people use the app as much as before", src: "Firebase", node: <Engagement r={r} L={L} Fn={Fn} /> },
    { key: "rel", title: "Releases", q: "What each version did to the numbers", src: "release log · ledger", node: <Releases r={r} Fn={Fn} /> },
    { key: "stab", title: "Stability", q: "Is the app crashing or freezing", src: android ? "Crashlytics · Play vitals" : "Crashlytics", node: <Stability r={r} Fn={Fn} /> },
    { key: "daily", title: "Daily data", q: "Every day, every number", src: "ledger", node: <Daily r={r} Fn={Fn} /> },
    { key: "def", title: "Definitions and sources", q: "What every number means and where it comes from", node: <Definitions money={money} /> },
  ];
  const nav = parts.map((p) => (p.key === "acq" ? "Acquisition" : p.key === "def" ? "Definitions" : p.title));
  return (
    <div className="ins-page mx-auto w-full max-w-[1400px] px-4 py-5 sm:px-6 sm:py-6">
      <div className="mb-4 flex flex-wrap items-end gap-x-5 gap-y-3">
        <div className="flex min-w-0 flex-[1_1_320px] items-center gap-3">
          {r.app.icon ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={r.app.icon} alt="" className="size-11 flex-none rounded-xl border border-line object-cover" />
          ) : (
            <span className="grid size-11 flex-none place-items-center rounded-xl text-sm font-bold text-white" style={{ background: r.app.color ?? "#0b6b4f" }}>{r.app.name.slice(0, 2).toUpperCase()}</span>
          )}
          <div className="min-w-0">
            <div className="text-xs font-medium text-ink-muted">
              <Link href={`/insights${win.current ? "" : `?m=${win.month}`}`} className="hover:underline">Insights</Link> · App report
            </div>
            <h1 className="mt-0.5 text-[21px] font-semibold leading-tight tracking-tight text-ink sm:text-[25px]">
              {r.app.name} <span className="font-normal text-ink-muted">· {android ? "Android" : "iOS"}</span>
            </h1>
            <div className="mt-1 text-[12.5px] text-ink-muted">
              {win.current ? `${monthLong(win.month)} so far` : monthLong(win.month)} · {L.D} vs {L.N}
              {r.releases[0] ? ` · live ${r.releases[0].version} since ${dayLabel(r.releases[0].day)}` : ""}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {r.app.others.map((o) => (
            <Link key={o.slug} href={`/insights/${o.slug}${win.current ? "" : `?m=${win.month}`}`} className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[12.5px] font-medium text-ink hover:bg-canvas">
              {o.label.endsWith("iOS") ? "iOS" : "Android"} →
            </Link>
          ))}
          <MonthSelect months={r.months} value={win.month} onChange={setMonth} />
        </div>
      </div>
      <DataUpTo fresh={r.fresh} extra={android && r.store ? [{ label: "Store listing", src: "Play", d: r.store.win.D[1] }] : []} />
      <div className="ins-lay mt-5">
        <SectionNav items={nav} />
        <div className="ins-main flex min-w-0 flex-col gap-8">
          {parts.map((p, i) => (
            <Section key={p.key} n={i + 1} title={p.title} q={p.q} src={p.src}>
              {p.node}
            </Section>
          ))}
        </div>
      </div>
    </div>
  );
}

/* --------------------------------- summary --------------------------------- */

function Summary({ r, L }: { r: AppReport; L: Labels }) {
  const composer = useTaskComposer();
  const { D, N } = r.w;
  const f = r.findings[0];
  const happened = r.money ? (
    <>
      Net earnings {L.D} are <b>{rupees(D.net ?? 0)}</b> against <b>{rupees(N.net ?? 0)}</b> in {L.N} (<Pct a={D.net ?? 0} b={N.net ?? 0} />).
      {r.win.forecast ? <> The month will end near <b>{rupeesShort((D.net ?? 0) * r.win.forecast)}</b>; {L.P1} was {rupeesShort(r.w.P1.net ?? 0)}.</> : null}
    </>
  ) : (
    <>
      <b>{inNum(dauOf(D))}</b> people a day used the app in {L.D}, against <b>{inNum(dauOf(N))}</b> in {L.N} (<Pct a={dauOf(D)} b={dauOf(N)} />). Day-1 retention {d1Of(D)?.toFixed(1) ?? "—"}% (was {d1Of(N)?.toFixed(1) ?? "—"}%).
    </>
  );
  const blocks: [string, "blue" | "red" | "green", React.ReactNode][] = [
    ["WHAT HAPPENED", "blue", happened],
    ["WHY", f ? "red" : "blue", f ? f.evidence : "No break in ads, subscriptions or users this period; the changes above are within the usual range."],
    ["DECISION", "green", f ? <><b>{f.action}</b></> : "No action needed. Keep an eye on the release watch after the next version."],
  ];
  return (
    <Card>
      <div className="ins-g3">
        {blocks.map(([h, tone, body]) => (
          <div key={h} className="min-w-0">
            <Pill tone={tone}>{h}</Pill>
            <div className="mt-2 text-[13.5px] leading-relaxed text-ink">{body}</div>
          </div>
        ))}
      </div>
      {f && r.app.appId ? (
        <div className="mt-4 flex justify-end border-t border-line/60 pt-3">
          <button type="button" className="rounded-lg border border-line bg-surface px-2.5 py-1 text-[12.5px] font-medium text-ink hover:bg-canvas" onClick={() => composer.open({ app_id: r.app.appId, platform: r.app.platform, title: f.task.title, description: f.task.description, type: f.tone === "fix" ? "bug" : "research", priority: f.tone === "fix" ? "urgent" : "medium" })}>
            Make a task
          </button>
        </div>
      ) : null}
    </Card>
  );
}

function Pct({ a, b }: { a: number; b: number }) {
  const p = pctChange(a, b);
  if (p == null) return <>new</>;
  return <span className={p < -2 ? "text-red-700" : p > 2 ? "text-emerald-700" : ""}>{p >= 0 ? "+" : "−"}{Math.abs(p).toFixed(0)}%</span>;
}

/* -------------------------------- scorecard -------------------------------- */

function Scorecard({ r, L, Fn }: { r: AppReport; L: Labels; Fn: FnT }) {
  const w = r.w;
  const o = { current: r.win.current, forecast: r.win.forecast, money: r.money };
  const rows: Row[] = [
    ...(r.money
      ? ([
          { key: "g1", group: "Money" },
          scoreRow("net", <>Net earnings<Fn k="net" /></>, w, (a) => a.net ?? 0, rupees, { ...o, fc: true }),
          ...(r.app.kind === "subscription" ? [scoreRow("sub", <>Subscriptions<Fn k="sub" /></>, w, (a) => a.sub ?? 0, rupees, { ...o, fc: true })] : []),
          scoreRow("ads", <>Ad earnings<Fn k="ads" /></>, w, (a) => a.ads ?? 0, rupees, { ...o, fc: true }),
          ...((w.D.spend ?? 0) + (w.N.spend ?? 0) + (w.P1.spend ?? 0) > 0 ? [scoreRow("spend", <>Ad spend<Fn k="spend" /></>, w, (a) => a.spend ?? 0, rupees, { ...o, fc: true, cost: true })] : []),
          ...((w.D.gpu ?? 0) + (w.P1.gpu ?? 0) > 0 ? [scoreRow("gpu", <>GPU cost<Fn k="gpu" /></>, w, (a) => a.gpu ?? 0, rupees, { ...o, fc: true, cost: true })] : []),
          { key: "g2", group: "Earning per user" },
          scoreRow("arp", <>Earned per daily user<Fn k="arpdau" /></>, w, (a) => perUser(a), (x) => `₹${x.toFixed(2)}`, o),
          scoreRow("rate", <>Ad rate per 1,000 ads<Fn k="rate" /></>, w, (a) => adRate(a), (x) => `₹${x.toFixed(0)}`, o),
        ] as Row[])
      : []),
    { key: "g3", group: "Users" },
    scoreRow("dau", <>Daily users<Fn k="dau" /></>, w, (a) => (a.dauDays ? dauOf(a) : null), (x) => inNum(x), o),
    scoreRow("mau", <>Monthly users<Fn k="mau" /></>, w, (a) => a.mau, (x) => inNum(x), o),
    scoreRow("inst", <>Installs a day<Fn k="inst" /></>, w, (a) => (a.instDays ? installsPerDay(a) : null), (x) => inNum(x), o),
    scoreRow("un", <>Uninstalls per 100 installs<Fn k="inst" /></>, w, (a) => (a.inst ? (a.uninst / a.inst) * 100 : null), (x) => x.toFixed(1), { ...o, cost: true, pts: true, cnt: (a) => (a.inst ? `${inNum(a.uninst)} of ${inNum(a.inst)}` : "") }),
    scoreRow("d1", <>Day-1 retention<Fn k="d1" /></>, w, (a) => d1Of(a), (x) => `${x.toFixed(1)}%`, { ...o, pts: true }),
    scoreRow("ipu", <>Ads per user a day<Fn k="ipu" /></>, w, (a) => (a.dauSum ? adsPerUser(a) : null), (x) => x.toFixed(2), o),
  ];
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface">
      <RTable size="w6" cols={scoreCols(L, r.win.current, !!r.win.forecast, r.money)} rows={rows} foot="Installs are compared per day: Play's install report arrives about 5 days late." />
    </div>
  );
}

/* --------------------------------- timeline -------------------------------- */

function Timeline({ r }: { r: AppReport }) {
  const s = r.series;
  const brk = r.findings.find((f) => f.day)?.day ?? null;
  if (s.length < 7) return <Card><div className="text-[13px] text-ink-muted">Not enough days yet.</div></Card>;
  const n = s.length;
  const rels = [...r.releases].filter((x) => x.day >= s[0].d && x.day <= s[n - 1].d);
  const idx = (d: string) => s.findIndex((p) => p.d >= d);
  const hasNewSubs = r.money && s.some((p) => p.newSubs != null && p.newSubs > 0);
  const lines: { title: string; note: string; pick: (p: SeriesPoint) => number | null; fmt: (x: number) => string; line?: boolean }[] = r.money
    ? [
        { title: "Ad earnings a day", note: "AdMob", pick: (p) => p.ads ?? null, fmt: (x) => rupeesShort(x) },
        hasNewSubs
          ? { title: "New subscriptions a day", note: "Play, all plans", pick: (p) => p.newSubs ?? null, fmt: (x) => inNum(x) }
          : { title: "Subscriptions a day", note: "after the store fee", pick: (p) => p.sub ?? null, fmt: (x) => rupeesShort(x) },
        { title: "Daily users", note: "Firebase", pick: (p) => p.dau, fmt: (x) => (x >= 1000 ? `${(x / 1000).toFixed(0)}K` : inNum(x)), line: true },
      ]
    : [
        { title: "Ads per user a day", note: "ads shown ÷ daily users", pick: (p) => p.ipu, fmt: (x) => x.toFixed(1) },
        { title: "Daily users", note: "Firebase", pick: (p) => p.dau, fmt: (x) => (x >= 1000 ? `${(x / 1000).toFixed(0)}K` : inNum(x)), line: true },
        { title: "Day-1 retention", note: "%", pick: (p) => p.d1, fmt: (x) => `${x.toFixed(0)}%`, line: true },
      ];
  const bi = brk ? idx(brk) : -1;
  const level = (pick: (p: SeriesPoint) => number | null, from: number, to: number) => {
    const v = s.slice(Math.max(0, from), Math.max(0, to)).map(pick).filter((x): x is number => x != null);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  };
  const W = 1000;
  const H = 110;
  const bw = W / n;
  const x = (i: number) => i * bw + bw / 2;
  return (
    <Card title="Day by day" sub={`${dayLabel(s[0].d)} – ${dayLabel(s[n - 1].d)}, one bar per day. Dashed lines are this app's releases from the release log.${brk ? " Red: from the day it broke." : ""}`}>
      <div className="ins-cq">
        <div className="ins-tl">
          <span className="ins-gap" />
          <span />
          <div className="relative h-5">
            {rels.map((rel) => {
              const i = idx(rel.day);
              if (i < 0) return null;
              const bad = brk != null && rel.day <= brk && (Date.parse(brk) - Date.parse(rel.day)) / 86_400_000 <= 5;
              return (
                <span key={rel.id} className={cn("ins-mk absolute top-0 -translate-x-1/2 whitespace-nowrap rounded px-1.5 text-[10.5px] font-semibold", bad ? "ins-mk-bad bg-red-50 text-red-700" : "bg-violet-50 text-violet-700")} style={{ left: `${((i + 0.5) / n) * 100}%` }}>
                  {rel.version}
                </span>
              );
            })}
          </div>
        </div>
        {lines.map((ln) => {
          const vals = s.map(ln.pick);
          const max = Math.max(1, ...vals.map((v) => v ?? 0)) * 1.1;
          const pre = bi > 0 ? level(ln.pick, bi - 7, bi) : null;
          const post = bi > 0 ? level(ln.pick, bi, n) : null;
          return (
            <div key={ln.title} className="ins-tl mt-4">
              <div className="ins-tlt min-w-0">
                <div className="text-[12.5px] font-semibold text-ink">{ln.title}</div>
                <div className="mt-0.5 text-[11.5px] leading-snug text-ink-subtle">
                  {pre != null && post != null ? `${ln.fmt(pre)} → ${ln.fmt(post)} a day around ${dayLabel(brk!)}` : ln.note}
                </div>
              </div>
              <div className="flex flex-col justify-between text-right text-[10.5px] text-ink-subtle" style={{ height: H }}>
                <span>{ln.fmt(max / 1.1)}</span>
                <span>0</span>
              </div>
              <svg width="100%" height={H} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={ln.title}>
                <line x1={0} y1={H - 0.5} x2={W} y2={H - 0.5} stroke="currentColor" className="text-line" vectorEffect="non-scaling-stroke" />
                {ln.line ? (
                  <polyline fill="none" stroke="currentColor" className="text-ink-muted" strokeWidth={2} vectorEffect="non-scaling-stroke" points={vals.map((v, i) => (v == null ? null : `${x(i)},${H - (v / max) * H}`)).filter(Boolean).join(" ")} />
                ) : (
                  vals.map((v, i) => {
                    const h = v == null ? 0 : Math.max(1, (v / max) * H);
                    return <rect key={i} x={i * bw + bw * 0.12} y={H - h} width={bw * 0.76} height={h} fill={bi >= 0 && i >= bi ? "#d92d20" : "#2f5bd3"} />;
                  })
                )}
                {rels.map((rel) => {
                  const i = idx(rel.day);
                  return i < 0 ? null : <line key={rel.id} x1={x(i)} y1={0} x2={x(i)} y2={H} stroke={brk && rel.day <= brk && (Date.parse(brk) - Date.parse(rel.day)) / 86_400_000 <= 5 ? "#d92d20" : "#9b72cb"} strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />;
                })}
              </svg>
            </div>
          );
        })}
        <div className="ins-tl">
          <span className="ins-gap" />
          <span />
          <div className="mt-1.5 flex justify-between text-[11px] text-ink-subtle">
            <span>{dayLabel(s[0].d)}</span>
            <span>{dayLabel(s[Math.floor(n / 2)].d)}</span>
            <span>{dayLabel(s[n - 1].d)}</span>
          </div>
        </div>
      </div>
      {rels.length ? (
        <div className="mt-3 text-xs text-ink-muted">
          Releases: {rels.map((x) => `${x.version} ${dayLabel(x.day)}`).join(" · ")}
        </div>
      ) : null}
    </Card>
  );
}

/* ---------------------------------- money ---------------------------------- */

function Money({ r, L, Fn }: { r: AppReport; L: Labels; Fn: FnT }) {
  const { D, N } = r.w;
  const ads = { D: D.ads ?? 0, N: N.ads ?? 0 };
  // Ads split into users × ads per user × ad rate (log shares, the ledger's "Why?" method).
  const parts = useMemo(() => {
    if (!(ads.D > 0 && ads.N > 0 && D.dauSum && N.dauSum && D.impsOnDau && N.impsOnDau)) return null;
    const total = Math.log(ads.D / ads.N);
    const diff = ads.D - ads.N;
    if (!total) return null;
    const f = [Math.log(D.dauSum / N.dauSum), Math.log(adsPerUser(D) / adsPerUser(N)), Math.log((adRate(D) ?? 1) / (adRate(N) ?? 1))];
    return f.map((x) => (x / total) * diff);
  }, [ads.D, ads.N, D, N]);
  const t = (x: number) => (x < 0 ? "dn" : "up") as "dn" | "up";
  const subD = (D.sub ?? 0) - (N.sub ?? 0);
  const spendD = -((D.spend ?? 0) - (N.spend ?? 0));
  const gpuD = -((D.gpu ?? 0) - (N.gpu ?? 0));
  const tot = { D: (D.sub ?? 0) + ads.D, N: (N.sub ?? 0) + ads.N };
  return (
    <div className="ins-g2">
      <Card title="Why net earnings changed" sub={`${L.D} vs ${L.N}. The lines add up to the total.`}>
        <Kv
          rows={[
            ...(parts
              ? [
                  { k: <>Ads per user<Fn k="ipu" /></>, sub: `${adsPerUser(N).toFixed(2)} → ${adsPerUser(D).toFixed(2)} a day`, v: rupees(parts[1]), tone: t(parts[1]) },
                  { k: <>Daily users<Fn k="dau" /></>, sub: `${inNum(dauOf(N))} → ${inNum(dauOf(D))}`, v: rupees(parts[0]), tone: t(parts[0]) },
                  { k: <>Ad rate<Fn k="rate" /></>, sub: `₹${(adRate(N) ?? 0).toFixed(0)} → ₹${(adRate(D) ?? 0).toFixed(0)} per 1,000 ads`, v: rupees(parts[2]), tone: t(parts[2]) },
                ]
              : [{ k: <>Ad earnings<Fn k="ads" /></>, sub: `${rupees(ads.N)} → ${rupees(ads.D)}`, v: rupees(ads.D - ads.N), tone: t(ads.D - ads.N) }]),
            ...(r.app.kind === "subscription" ? [{ k: <>Subscriptions<Fn k="sub" /></>, sub: `${rupees(N.sub ?? 0)} → ${rupees(D.sub ?? 0)}`, v: rupees(subD), tone: t(subD) }] : []),
            ...(spendD ? [{ k: <>Ad spend<Fn k="spend" /></>, sub: `${rupees(N.spend ?? 0)} → ${rupees(D.spend ?? 0)}`, v: rupees(spendD), tone: t(spendD) }] : []),
            ...(gpuD ? [{ k: <>GPU cost<Fn k="gpu" /></>, sub: `${rupees(N.gpu ?? 0)} → ${rupees(D.gpu ?? 0)}`, v: rupees(gpuD), tone: t(gpuD) }] : []),
            { k: "Change in net earnings", v: rupees((D.net ?? 0) - (N.net ?? 0)), tone: t((D.net ?? 0) - (N.net ?? 0)), strong: true },
          ]}
        />
        {parts ? <Note className="mt-3.5">Ads are split into users × ads per user × ad rate (log shares, the same method as the ledger&rsquo;s &ldquo;Why?&rdquo;).</Note> : null}
      </Card>
      <Card title="Where the money comes from" sub="Share of earnings before ad spend">
        <Kv
          rows={[
            { k: `Ads, ${L.N}`, sub: `${rupees(ads.N)} of ${rupees(tot.N)}`, v: tot.N ? `${Math.round((ads.N / tot.N) * 100)}%` : "—" },
            { k: `Ads, ${L.D}`, sub: `${rupees(ads.D)} of ${rupees(tot.D)}`, v: tot.D ? `${Math.round((ads.D / tot.D) * 100)}%` : "—" },
            { k: <>Earned per daily user<Fn k="arpdau" /></>, sub: `was ₹${(perUser(N) ?? 0).toFixed(2)}`, v: `₹${(perUser(D) ?? 0).toFixed(2)}`, tone: (perUser(D) ?? 0) < (perUser(N) ?? 0) ? "dn" : "up" },
          ]}
        />
      </Card>
    </div>
  );
}

/* ------------------------------ subscriptions ------------------------------ */

const planName = (p: string) =>
  p
    .replace(/-autorenew/, "")
    .replace(/-v(\d+)$/, " (v$1)")
    .replace(/^./, (c) => c.toUpperCase());

function Plans({ r, Fn }: { r: AppReport; Fn: FnT }) {
  const pw = r.plansWin!;
  const plans = r.plans!;
  const s = (f: (p: (typeof plans)[number]) => number) => plans.reduce((a, p) => a + f(p), 0);
  const rows: Row[] = plans.map((p) => ({
    key: p.plan,
    cells: [
      planName(p.plan),
      p.N[0] ? <><V>{inNum(p.D[0])}</V><Delta a={p.D[0]} b={p.N[0]} fmt={(x) => inNum(x)} /></> : <><V>{inNum(p.D[0])}</V><Cnt>{p.D[0] ? "new plan" : "no new buyers"}</Cnt></>,
      <><V>{inNum(p.D[1])}</V><Cnt>was {inNum(p.N[1])}</Cnt></>,
      <><V>{inNum(p.active)}</V><Delta a={p.active} b={p.activeBefore} fmt={(x) => inNum(x)} /></>,
    ],
  }));
  const nD = s((p) => p.D[0]);
  const cD = s((p) => p.D[1]);
  rows.push({ key: "tot", kind: "tot", cells: ["All plans", <><V>{inNum(nD)}</V><Delta a={nD} b={s((p) => p.N[0])} fmt={(x) => inNum(x)} /></>, <><V>{inNum(cD)}</V><Cnt>was {inNum(s((p) => p.N[1]))}</Cnt></>, <><V>{inNum(s((p) => p.active))}</V><Delta a={s((p) => p.active)} b={s((p) => p.activeBefore)} fmt={(x) => inNum(x)} /></>] });
  const days = (Date.parse(pw.D[1]) - Date.parse(pw.D[0])) / 86_400_000 + 1;
  const net = Math.round(((nD - cD) / days) * 30);
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface">
      <RTable
        size="w4"
        cols={[
          { h: <>Plan<Fn k="plans" /></>, label: "Plan" },
          { h: `New, ${rangeLabel(pw.D)}`, label: `New, ${rangeLabel(pw.D)}` },
          { h: "Cancelled", label: "Cancelled" },
          { h: `Paying on ${dayLabel(pw.D[1])}`, label: `Paying on ${dayLabel(pw.D[1])}` },
        ]}
        rows={rows}
        foot={
          <span className="leading-relaxed">
            {nD} new against {cD} cancelled in {days} days: the paying base {net < 0 ? `shrinks by about ${inNum(-net)}` : `grows by about ${inNum(net)}`} a month. Compared with {rangeLabel(pw.N)}.
          </span>
        }
      />
    </div>
  );
}

/* ------------------------------- acquisition ------------------------------- */

function Acquisition({ r, Fn }: { r: AppReport; Fn: FnT }) {
  const st = r.store;
  const terms = st?.terms ?? [];
  const { slice, pager, range } = usePaged(terms, 8);
  const rate = (x: [number, number]) => (x[1] ? (x[0] / x[1]) * 100 : null);
  const read = (d: [number, number], n: [number, number]): [string, string] => {
    const rd = rate(d) ?? 0;
    const rn = rate(n);
    if (d[1] >= 500 && rd < 15 && rn != null && rn > rd) return ["text-red-700", "Few of these visitors install: likely the wrong intent (people looking for another app). Exclude it from campaigns."];
    if (n[1] >= 200 && d[1] < n[1] * 0.7) return ["text-red-700", "Losing visibility for this term: check its ranking (ASO)."];
    if (rn != null && rd < rn - 15 && d[1] > n[1]) return ["", "More visitors, converting worse: mostly paid or broad traffic."];
    if (d[1] > n[1] * 1.3 && rd >= (rn ?? 0) - 5) return ["text-emerald-700", "Growing and converting well."];
    return ["text-ink-subtle", "Stable."];
  };
  const srcRows: Row[] = (st?.sources ?? []).map((x) => {
    const rd = rate(x.D);
    const rn = rate(x.N);
    return {
      key: x.name,
      cells: [
        x.name,
        <><V>{inNum(x.D[1])}</V><Delta a={x.D[1]} b={x.N[1]} fmt={(y) => inNum(y)} /></>,
        <><V className={cn(rd != null && rn != null && rd < rn - 2 && "text-red-700")}>{rd == null ? "—" : `${rd.toFixed(1)}%`}</V><Cnt>{inNum(x.D[0])} of {inNum(x.D[1])} · was {rn == null ? "—" : `${rn.toFixed(1)}%`}</Cnt></>,
      ],
    };
  });
  if (st) {
    const sum = (w: "D" | "N") => st.sources.reduce<[number, number]>((a, x) => [a[0] + x[w][0], a[1] + x[w][1]], [0, 0]);
    const D = sum("D");
    const N = sum("N");
    srcRows.push({ key: "tot", kind: "tot", cells: ["All sources", <><V>{inNum(D[1])}</V><Delta a={D[1]} b={N[1]} fmt={(y) => inNum(y)} /></>, <><V>{rate(D)?.toFixed(1) ?? "—"}%</V><Cnt>{inNum(D[0])} of {inNum(D[1])} · was {rate(N)?.toFixed(1) ?? "—"}%</Cnt></>] });
  }
  const D = r.w.D;
  const paid = r.money && ((D.spend ?? 0) > 0 || (D.adInst ?? 0) > 0);
  return (
    <>
      <div className={paid ? "ins-g2" : ""}>
        <Card title={<>Store listing traffic<Fn k="store" /></>} sub={st ? `${rangeLabel(st.win.D)} vs ${rangeLabel(st.win.N)} · Play's data ends ${dayLabel(st.win.D[1])}` : "Play Console"} pad={false}>
          {st ? (
            <RTable size="w4" cols={[{ h: "Came from", label: "Came from" }, { h: "Visitors", label: "Visitors" }, { h: "Install rate", label: "Install rate" }]} rows={srcRows} />
          ) : (
            <div className="px-4 pb-4 pt-2 text-[13px] text-ink-muted sm:px-[18px]">No store listing report for this period yet.</div>
          )}
        </Card>
        {paid ? (
          <Card title={<>Paid installs<Fn k="cpi" /></>} sub={`Google Ads, ${rangeLabel(r.win.D)}`}>
            <Kv
              rows={[
                { k: "Spend", v: rupees(D.spend ?? 0), sub: `was ${rupees(r.w.N.spend ?? 0)}` },
                { k: "Installs Google Ads counted", v: inNum(D.adInst ?? 0), sub: `was ${inNum(r.w.N.adInst ?? 0)}` },
                { k: "Cost per install", v: D.adInst ? `₹${((D.spend ?? 0) / D.adInst).toFixed(2)}` : "—" },
                { k: "Earned per daily user now", v: `₹${(perUser(D) ?? 0).toFixed(2)}`, sub: `was ₹${(perUser(r.w.N) ?? 0).toFixed(2)}`, tone: (perUser(D) ?? 0) < (perUser(r.w.N) ?? 0) * 0.6 ? "dn" : undefined },
              ]}
            />
            <Note className="mt-3.5">Return on ad spend can&rsquo;t be measured yet: nothing records what ad-installed users later earn. {(perUser(D) ?? 0) < (perUser(r.w.N) ?? 0) * 0.6 ? <b className="text-ink">Earning per user has collapsed, so new users bring almost nothing now: pause the campaign until it&rsquo;s fixed.</b> : "Compare the cost per install with what a user earns in a month."}</Note>
          </Card>
        ) : null}
      </div>
      {terms.length ? (
        <Card title="Search terms that brought visitors" sub={`${rangeLabel(st!.win.D)} vs ${rangeLabel(st!.win.N)} · terms with 50+ visitors`} pad={false}>
          <RTable
            size="w6"
            cols={[{ h: "Term", label: "Term" }, { h: "Visitors", label: "Visitors" }, { h: "Install rate", label: "Install rate" }, { h: "What it means", label: "What it means", cls: "txt full" }]}
            rows={slice.map((t) => {
              const [tone, text] = read(t.D, t.N);
              const rd = rate(t.D);
              const rn = rate(t.N);
              return {
                key: t.term,
                cells: [t.term, <><V>{inNum(t.D[1])}</V><Cnt>was {inNum(t.N[1])}</Cnt></>, <><V>{rd == null ? "—" : `${rd.toFixed(0)}%`}</V><Cnt>{inNum(t.D[0])} installed · was {rn == null ? "—" : `${rn.toFixed(0)}%`}</Cnt></>, <span key="m" className={tone}>{text}</span>],
              };
            })}
            foot={<><span>{range} terms</span>{pager}</>}
          />
        </Card>
      ) : null}
    </>
  );
}

/* -------------------------------- engagement ------------------------------- */

function Engagement({ r, L, Fn }: { r: AppReport; L: Labels; Fn: FnT }) {
  const t = r.ga?.tot;
  const mmss = (x: number) => `${Math.floor(x / 60)}m ${String(Math.round(x % 60)).padStart(2, "0")}s`;
  const { D, N } = r.w;
  return (
    <div className="ins-g2">
      <Card title="Engagement" sub={`Firebase, ${L.D} vs ${L.N}`}>
        {t && t.D[0] ? (
          <Kv
            rows={[
              { k: <>People who used the app<Fn k="dau" /></>, sub: `was ${inNum(t.N[0] ?? 0)} (${pctTxt(t.D[0], t.N[0])})`, v: inNum(t.D[0]) },
              { k: "New users", sub: `${Math.round((t.D[1] / t.D[0]) * 100)}% of them · was ${inNum(t.N[1] ?? 0)}`, v: inNum(t.D[1]) },
              { k: "Time in app per person", sub: t.N[0] ? `was ${mmss(t.N[2] / t.N[0])} (${pctTxt(t.D[2] / t.D[0], t.N[2] / t.N[0])})` : undefined, v: mmss(t.D[2] / t.D[0]), tone: t.N[0] && t.D[2] / t.D[0] < (t.N[2] / t.N[0]) * 0.9 ? "dn" : undefined },
              { k: "Sessions per person", sub: t.N[0] ? `was ${(t.N[3] / t.N[0]).toFixed(2)}` : undefined, v: (t.D[3] / t.D[0]).toFixed(2) },
              { k: <>Day-1 retention<Fn k="d1" /></>, sub: `was ${d1Of(N)?.toFixed(1) ?? "—"}%`, v: `${d1Of(D)?.toFixed(1) ?? "—"}%`, tone: (d1Of(D) ?? 0) > (d1Of(N) ?? 0) + 0.3 ? "up" : (d1Of(D) ?? 0) < (d1Of(N) ?? 0) - 0.3 ? "dn" : undefined },
            ]}
          />
        ) : (
          <div className="text-[13px] text-ink-muted">Firebase Analytics isn&rsquo;t mapped for this app in the ledger.</div>
        )}
      </Card>
      <Card title={<>Monthly users and stickiness<Fn k="mau" /></>} sub="People active in the 30 days up to the period's last day">
        {D.mau ? (
          <>
            <Kv
              rows={[
                { k: `On ${dayLabel(r.win.D[1])}`, v: inNum(D.mau) },
                ...(N.mau ? [{ k: `On ${dayLabel(r.win.N[1])}`, v: inNum(N.mau) }] : []),
                { k: "Daily ÷ monthly users", sub: N.mau ? `was ${((dauOf(N) / N.mau) * 100).toFixed(1)}%` : undefined, v: `${((dauOf(D) / D.mau) * 100).toFixed(1)}%` },
              ]}
            />
            <Note className="mt-3.5">About 1 in {Math.max(1, Math.round(D.mau / Math.max(1, dauOf(D))))} monthly users opens the app on a given day.</Note>
          </>
        ) : (
          <div className="text-[13px] text-ink-muted">No monthly users figure in the ledger for this app.</div>
        )}
      </Card>
    </div>
  );
}

const pctTxt = (a: number, b: number) => {
  const p = pctChange(a, b);
  return p == null ? "new" : `${p >= 0 ? "+" : "−"}${Math.abs(p).toFixed(0)}%`;
};

/* --------------------------------- releases -------------------------------- */

function Releases({ r, Fn }: { r: AppReport; Fn: FnT }) {
  const brk = r.findings.find((f) => f.day)?.day ?? null;
  const { slice, pager, range } = usePaged(r.releases, 6);
  if (!r.releases.length) return <Card><div className="text-[13px] text-ink-muted">No version of this app was marked released in the panel in the last four months.</div></Card>;
  const arrow = (a: number | undefined, b: number | undefined, f: (x: number) => string, bad = 0.6) =>
    a == null || b == null ? "—" : <span className={cn(b < a * bad && "font-semibold text-red-700", b > a * 1.15 && "text-emerald-700")}>{f(a)} → {f(b)}</span>;
  const cols: Col[] = [
    { h: "Version", label: "Version" },
    { h: "What shipped", label: "What shipped", cls: "txt full" },
    ...(r.money ? [{ h: <>Ads a day<Fn k="effect" /></>, label: "Ad earnings a day" }] : []),
    { h: <>Ads per user<Fn k="ipu" /></>, label: "Ads per user" },
    ...(r.money && r.app.kind === "subscription" ? [{ h: "Subscriptions a day", label: "Subscriptions a day" }] : []),
    { h: "Daily users", label: "Daily users" },
    { h: "Day-1", label: "Day-1 retention" },
  ];
  const rows: Row[] = slice.map((rel) => {
    const e = rel.effect;
    const bad = brk != null && rel.day <= brk && (Date.parse(brk) - Date.parse(rel.day)) / 86_400_000 <= 5;
    const early = <span className="text-ink-subtle">too early</span>;
    return {
      key: rel.id,
      kind: bad ? "hl" : undefined,
      cells: [
        <><V className={cn(bad && "text-red-700")}>{rel.version}</V><Cnt>{dayLabel(rel.day)}</Cnt></>,
        rel.tasks.length ? (
          <span key="t" className="leading-relaxed">
            {rel.tasks.slice(0, 4).map((t, i) => (
              <span key={t.number}>
                {i ? " · " : ""}
                <Link href={`/tasks/${t.id}`} className="hover:underline">T-{t.number}</Link> {t.title}
              </span>
            ))}
            {rel.tasks.length > 4 ? ` · +${rel.tasks.length - 4} more` : ""}
          </span>
        ) : (
          <span className="text-ink-subtle">No tasks linked</span>
        ),
        ...(r.money ? [e ? arrow(e.before.ads, e.after.ads, (x) => rupees(x)) : early] : []),
        e ? arrow(e.before.ipu, e.after.ipu, (x) => x.toFixed(2)) : early,
        ...(r.money && r.app.kind === "subscription" ? [e ? arrow(e.before.sub, e.after.sub, (x) => rupees(x), 0.8) : early] : []),
        e ? arrow(e.before.dau, e.after.dau, (x) => inNum(x), 0.85) : early,
        e && e.before.d1 != null && e.after.d1 != null ? arrow(e.before.d1, e.after.d1, (x) => `${x.toFixed(1)}%`, 0.85) : e ? "—" : early,
      ],
    };
  });
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface">
      <RTable size="w8" cols={cols} rows={rows} foot={<><span>{range} · up to 7 days after a version went live vs the 7 days before.{r.money ? " Subscriptions a day is money after the store fee." : ""}</span>{pager}</>} />
    </div>
  );
}

/* --------------------------------- stability ------------------------------- */

function Stability({ r, Fn }: { r: AppReport; Fn: FnT }) {
  const g = r.ga;
  const v = r.vitals;
  const vers = g?.versions ?? [];
  const avgRate = vers.reduce((s, x) => s + x.crashed, 0) / Math.max(1, vers.reduce((s, x) => s + x.users, 0));
  const dau = (w: { days: number }, a: Agg) => dauOf(a) * w.days;
  return (
    <div className={v ? "ins-g2" : ""}>
      <Card title={<>Crash-free users by version<Fn k="crashfree" /></>} sub={`Crashlytics through Firebase, ${rangeLabel(r.win.D)}`} pad={false}>
        {vers.length ? (
          <RTable
            size="w4"
            cols={[{ h: "Version", label: "Version" }, { h: "Users", label: "Users" }, { h: "Crashed", label: "Users who crashed" }, { h: "Crash-free", label: "Crash-free" }]}
            rows={vers.map((x) => {
              const cf = crashFree(x);
              const worse = x.users >= 1000 && x.crashed / x.users > avgRate * 1.5;
              return { key: x.v, cells: [x.v, inNum(x.users), inNum(x.crashed), <V key="c" className={cn(worse && "text-red-700")}>{cf == null ? "—" : `${cf.toFixed(3)}%`}</V>] };
            })}
            foot={g?.today.length ? <span className="leading-relaxed"><b className="text-ink">Today so far</b> · {g.today.map((t) => `${t.v}: ${inNum(t.users)} people, ${inNum(t.crashed)} crashed`).join(" · ")}</span> : undefined}
          />
        ) : (
          <div className="px-4 pb-4 pt-2 text-[13px] text-ink-muted sm:px-[18px]">No crash data from Firebase for this period.</div>
        )}
      </Card>
      {v ? (
        <Card title={<>Play vitals and ratings<Fn k="vitals" /></>} sub={`${rangeLabel(v.win.D)} vs ${rangeLabel(v.win.N)}`}>
          <Kv
            rows={[
              { k: "Crashes", sub: `was ${inNum(v.N.crashes)} (${pctTxt(v.D.crashes / Math.max(1, v.D.days), v.N.crashes / Math.max(1, v.N.days))} a day)`, v: inNum(v.D.crashes), tone: v.D.crashes / Math.max(1, v.D.days) < (v.N.crashes / Math.max(1, v.N.days)) * 0.95 ? "up" : v.D.crashes / Math.max(1, v.D.days) > (v.N.crashes / Math.max(1, v.N.days)) * 1.05 ? "dn" : undefined },
              { k: "Freezes (ANR)", sub: `was ${inNum(v.N.anrs)} (${pctTxt(v.D.anrs / Math.max(1, v.D.days), v.N.anrs / Math.max(1, v.N.days))} a day)`, v: inNum(v.D.anrs), tone: v.D.anrs / Math.max(1, v.D.days) < (v.N.anrs / Math.max(1, v.N.days)) * 0.95 ? "up" : v.D.anrs / Math.max(1, v.D.days) > (v.N.anrs / Math.max(1, v.N.days)) * 1.05 ? "dn" : undefined },
              ...(r.w.D.dauSum ? [{ k: "Freezes per 1,000 daily users a day", sub: r.w.N.dauSum ? `was ${((v.N.anrs / Math.max(1, dau(v.N, r.w.N))) * 1000).toFixed(1)}` : undefined, v: ((v.D.anrs / Math.max(1, dau(v.D, r.w.D))) * 1000).toFixed(1) }] : []),
              ...(v.rating.D != null ? [{ k: "Average stars of new ratings", sub: v.rating.N != null ? `was ${v.rating.N.toFixed(2)}` : undefined, v: v.rating.D.toFixed(2) }] : []),
              ...(v.rating.total != null ? [{ k: "Store rating", v: v.rating.total.toFixed(2) }] : []),
            ]}
          />
          {v.D.anrs > v.D.crashes * 2 ? <Note className="mt-3.5">Freezes outnumber crashes {Math.round(v.D.anrs / Math.max(1, v.D.crashes))} to 1: the app&rsquo;s slow work on the main thread matters more than crashes.</Note> : null}
        </Card>
      ) : null}
    </div>
  );
}

/* ---------------------------------- daily ---------------------------------- */

function Daily({ r, Fn }: { r: AppReport; Fn: FnT }) {
  const days = useMemo(() => r.series.filter((p) => p.d >= r.win.D[0] && p.d <= r.win.D[1]).reverse(), [r.series, r.win.D]);
  const { slice, pager, range } = usePaged(days, 7);
  const cols: Col[] = [
    { h: "Date", label: "Date" },
    ...(r.money
      ? [
          ...(r.app.kind === "subscription" ? [{ h: <>Subscriptions<Fn k="sub" /></>, label: "Subscriptions" }] : []),
          { h: <>Ads<Fn k="ads" /></>, label: "Ad earnings" },
          { h: <>Ad spend<Fn k="spend" /></>, label: "Ad spend" },
          { h: <>Net<Fn k="net" /></>, label: "Net earnings" },
        ]
      : []),
    { h: <>Ads per user<Fn k="ipu" /></>, label: "Ads per user" },
    { h: <>Daily users<Fn k="dau" /></>, label: "Daily users" },
    { h: <>Installs<Fn k="inst" /></>, label: "Installs" },
    { h: <>Day-1<Fn k="d1" /></>, label: "Day-1 retention" },
  ];
  const dash = <span className="text-ink-subtle">—</span>;
  const csv = () => {
    const head = ["date", ...(r.money ? ["subscriptions_inr", "ads_inr", "ad_spend_inr", "net_inr"] : []), "ads_per_user", "daily_users", "installs", "day1_retention_pct"];
    const lines = [head.join(","), ...[...days].reverse().map((p) => [p.d, ...(r.money ? [p.sub, p.ads, p.spend, p.net] : []), p.ipu?.toFixed(3), p.dau, p.inst, p.d1].map((x) => (x == null ? "" : String(x))).join(","))];
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
    a.download = `${r.app.slug}-${r.win.month}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const rows: Row[] = slice.map((p) => ({
    key: p.d,
    cells: [
      new Date(`${p.d}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }),
      ...(r.money
        ? [
            ...(r.app.kind === "subscription" ? [p.sub == null ? dash : rupees(p.sub)] : []),
            p.ads == null ? dash : rupees(p.ads),
            p.spend == null ? dash : rupees(p.spend),
            p.net == null ? dash : <V key="n">{rupees(p.net)}</V>,
          ]
        : []),
      p.ipu == null ? dash : p.ipu.toFixed(2),
      p.dau == null ? dash : inNum(p.dau),
      p.inst == null ? <span className="text-ink-subtle">later</span> : inNum(p.inst),
      p.d1 == null ? <span className="text-ink-subtle">later</span> : `${p.d1}%`,
    ],
  }));
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface">
      <RTable
        size="w8"
        cols={cols}
        rows={rows}
        foot={
          <>
            <span>{range} days</span>
            <span className="ml-auto flex items-center gap-2">
              {pager}
              <button type="button" className="rounded-md border border-line bg-surface px-2 py-0.5 text-ink" onClick={csv}>
                CSV
              </button>
            </span>
          </>
        }
      />
    </div>
  );
}
