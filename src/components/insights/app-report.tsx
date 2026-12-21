"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useTaskComposer } from "@/components/task-composer";
import { cn } from "@/lib/cn";
import { inNum, rupees, rupeesShort, monthLong, rangeLabel, dayLabel, pctChange } from "@/lib/insights/format";
import { dauOf, installsPerDay, d1Of, adsPerUser, perUser, adRate, type Agg } from "@/lib/insights/report";
import type { AppReport } from "@/lib/insights/build";
import { scoreCols, scoreRow, crashFree, type Labels, type FnT } from "./shared";
import { Card, Cnt, Definitions, Delta, Kv, MonthSelect, Note, RTable, V, useFootnotes, usePaged, type Col, type Row } from "./kit";
import { AppSwitcher, BarRow, C, Head, KpiTiles, MoreNumbers, TipRow, TrendChart, Updated, changeText, freshSources, type Kpi } from "./viz";

export function Report({ r, setMonth, onRefresh, busy }: { r: AppReport; setMonth: (m: string) => void; onRefresh: () => void; busy: boolean }) {
  const money = r.money;
  const { Fn } = useFootnotes(money);
  const win = r.win;
  const L: Labels = { D: rangeLabel(win.D), N: rangeLabel(win.N), P1: monthLong(win.P1[0].slice(0, 7), false), P2: monthLong(win.P2[0].slice(0, 7), false) };
  const android = r.app.platform === "android";
  const qs = win.current ? "" : `?m=${win.month}`;
  const current = r.switcher.find((x) => x.slug === r.app.slug) ?? { slug: r.app.slug, label: r.app.label, name: r.app.name, platform: r.app.platform, icon: r.app.icon, color: r.app.color };
  return (
    <div className="ins-page ins-main mx-auto flex w-full max-w-[1280px] flex-col gap-7 px-4 py-5 sm:px-6 sm:py-6">
      <header className="flex flex-col gap-3">
        <Link href={`/insights${qs}`} className="w-max text-[12.5px] font-medium text-ink-muted hover:text-ink">
          ‹ All apps
        </Link>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <AppSwitcher current={current} items={r.switcher} hrefFor={(s) => `/insights/${s}${qs}`} />
          <div className="flex flex-wrap items-center gap-2">
            {r.app.others.length ? (
              <div className="flex rounded-lg border border-line bg-surface p-0.5 text-[12.5px] font-medium">
                <span className="rounded-md bg-ink px-2.5 py-1 text-surface">{android ? "Android" : "iOS"}</span>
                {r.app.others.map((o) => (
                  <Link key={o.slug} href={`/insights/${o.slug}${qs}`} className="rounded-md px-2.5 py-1 text-ink-muted hover:text-ink">
                    {o.label.endsWith("iOS") ? "iOS" : "Android"}
                  </Link>
                ))}
              </div>
            ) : null}
            <Updated readAt={r.readAt} onRefresh={onRefresh} busy={busy} sources={freshSources(r.fresh, android && r.store ? [{ label: "Store listing (Play)", d: r.store.win.D[1] }] : [])} />
            <MonthSelect months={r.months} value={win.month} onChange={setMonth} />
          </div>
        </div>
        <p className="text-[13px] text-ink-muted">
          {win.current ? `${monthLong(win.month, false)} so far` : monthLong(win.month)} · {L.D} compared with {L.N}
          {r.releases[0] ? ` · latest version ${r.releases[0].version}, out since ${dayLabel(r.releases[0].day)}` : ""}
        </p>
      </header>
      <Story r={r} L={L} />
      <AppOverview r={r} />
      <div className="ins-g2">
        <ReleaseList r={r} />
        <StabilityCard r={r} />
      </div>
      {money ? (
        <section className="flex flex-col gap-3">
          <Head title="Money" q="Which part of earnings moved, and by how much" />
          <Money r={r} L={L} Fn={Fn} />
        </section>
      ) : null}
      <div className={android && r.store ? "ins-g2" : ""}>
        {android && r.store ? <Sources r={r} /> : null}
        <EngagementCard r={r} L={L} />
      </div>
      <MoreNumbers sub={`Scorecard${money && r.plans?.length ? ", plans" : ""}${android ? ", search terms" : ""}, every release, every day, definitions`}>
        <div className="flex flex-col gap-3">
          <Head title="Scorecard" q="Every number against last month and the two full months before" />
          <Scorecard r={r} L={L} Fn={Fn} />
        </div>
        {money && r.plans?.length ? (
          <div className="flex flex-col gap-3">
            <Head title="Subscription plans" q="Are people still buying, and how many are paying" />
            <Plans r={r} Fn={Fn} />
          </div>
        ) : null}
        {android ? (
          <div className="flex flex-col gap-3">
            <Head title="Store listing and search terms" />
            <Acquisition r={r} Fn={Fn} />
          </div>
        ) : null}
        <div className="flex flex-col gap-3">
          <Head title="Every release" q="Up to 7 days after each version vs the 7 days before" />
          <Releases r={r} Fn={Fn} />
        </div>
        <div className="flex flex-col gap-3">
          <Head title="Crashes in detail" />
          <Stability r={r} Fn={Fn} />
        </div>
        <div className="flex flex-col gap-3">
          <Head title="Engagement in detail" />
          <Engagement r={r} L={L} Fn={Fn} />
        </div>
        <div className="flex flex-col gap-3">
          <Head title="Every day" />
          <Daily r={r} Fn={Fn} />
        </div>
        <div className="flex flex-col gap-3">
          <Head title="What the numbers mean" />
          <Definitions money={money} />
        </div>
      </MoreNumbers>
    </div>
  );
}

/* ----------------------------------- story ---------------------------------- */

const big = (x: number) => (x >= 100000 ? `${(x / 100000).toFixed(1)}L` : x >= 1000 ? `${(x / 1000).toFixed(x >= 10000 ? 0 : 1)}K` : inNum(x));

function Story({ r, L }: { r: AppReport; L: Labels }) {
  const composer = useTaskComposer();
  const { D, N } = r.w;
  const f = r.findings[0];
  const main = r.money ? [D.net ?? 0, N.net ?? 0] : [dauOf(D), dauOf(N)];
  const p = pctChange(main[0], main[1]);
  const tone = f ? (f.tone === "fix" ? "bad" : f.tone === "scale" ? "good" : "warn") : p == null || Math.abs(p) < 6 ? "calm" : p > 0 ? "good" : "warn";
  const bar = { bad: C.bad, warn: "#d97706", good: C.money, calm: C.prev }[tone];
  const what = r.money
    ? `Net earnings ${rupeesShort(main[0])} in ${L.D}, ${p == null ? "new" : `${p >= 0 ? "up" : "down"} ${Math.abs(p).toFixed(0)}%`} on ${L.N}${r.win.forecast ? `; on pace for about ${rupeesShort(main[0] * r.win.forecast)} this month` : ""}.`
    : `${big(main[0])} people a day in ${L.D}, ${p == null ? "new" : `${p >= 0 ? "up" : "down"} ${Math.abs(p).toFixed(0)}%`} on ${L.N}.`;
  return (
    <section className="overflow-hidden rounded-xl border border-line bg-surface" style={{ boxShadow: `inset 3px 0 0 ${bar}` }}>
      <div className="px-4 py-4 sm:px-5">
        <div className="text-[16px] font-semibold leading-snug text-ink sm:text-[17px]">{f ? f.title : what}</div>
        {f ? <p className="mt-1 text-[13px] text-ink-muted">{what}</p> : <p className="mt-1 text-[13px] text-ink-muted">Nothing broke this period: no fall in ads, subscriptions or users that needs action.</p>}
        {f ? (
          <div className="mt-3.5 grid gap-4 sm:grid-cols-2">
            <div className="min-w-0">
              <div className="text-[12px] font-semibold text-ink-muted">Why</div>
              <p className="mt-1 text-[13px] leading-relaxed text-ink">{f.evidence}</p>
            </div>
            <div className="min-w-0">
              <div className="text-[12px] font-semibold text-ink-muted">What to do · {f.owner}</div>
              <p className="mt-1 text-[13px] leading-relaxed text-ink">{f.action}</p>
              {r.app.appId ? (
                <button type="button" className="mt-3 rounded-lg bg-ink px-3 py-1.5 text-[12.5px] font-medium text-surface hover:opacity-90" onClick={() => composer.open({ app_id: r.app.appId, platform: r.app.platform, title: f.task.title, description: f.task.description, type: f.tone === "fix" ? "bug" : "research", priority: f.tone === "fix" ? "urgent" : "medium" })}>
                  Make a task
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}

/* ------------------------------ overview + chart ----------------------------- */

type MKey = "net" | "ads" | "sub" | "dau" | "ipu" | "inst" | "d1";

function AppOverview({ r }: { r: AppReport }) {
  const { D, N } = r.w;
  const s = r.series;
  const inD = (d: string) => d >= r.win.D[0] && d <= r.win.D[1];
  const col = (k: MKey) => s.map((p) => (p[k] ?? null) as number | null);
  const sparkOf = (k: MKey) => s.filter((p) => inD(p.d)).map((p) => (p[k] ?? null) as number | null);
  const sub = r.money && r.app.kind === "subscription";
  const mk = (key: MKey, label: string, a: number | null, b: number | null, f: (x: number) => string, color: string, pts = false): Kpi => ({
    key,
    label,
    value: a == null ? "—" : f(a),
    change: a == null || b == null ? null : pts ? `${a >= b ? "+" : "−"}${Math.abs(a - b).toFixed(1)} pts` : changeText(a, b),
    good: a == null || b == null ? null : a >= b,
    was: b == null ? "—" : f(b),
    spark: sparkOf(key),
    color,
    chartable: true,
  });
  const kpis: Kpi[] = [
    ...(r.money
      ? [
          mk("net", "Net earnings", D.net ?? 0, N.net ?? 0, rupeesShort, C.money),
          mk("ads", "Ad earnings", D.ads ?? 0, N.ads ?? 0, rupeesShort, C.money),
          ...(sub ? [mk("sub", "Subscriptions", D.sub ?? 0, N.sub ?? 0, rupeesShort, C.money)] : []),
        ]
      : []),
    mk("dau", "Daily users", D.dauDays ? dauOf(D) : null, N.dauDays ? dauOf(N) : null, big, C.users),
    mk("ipu", "Ads per user a day", D.dauSum ? adsPerUser(D) : null, N.dauSum ? adsPerUser(N) : null, (x) => x.toFixed(2), C.users),
    mk("inst", "Installs a day", D.instDays ? installsPerDay(D) : null, N.instDays ? installsPerDay(N) : null, big, C.users),
    mk("d1", "Day-1 retention", d1Of(D), d1Of(N), (x) => `${x.toFixed(1)}%`, C.users, true),
  ];
  const [metric, setMetric] = useState<string>(kpis[0].key);
  const k = kpis.find((x) => x.key === metric) ?? kpis[0];
  const isMoney = ["net", "ads", "sub"].includes(k.key);
  const fmtAxis = (v: number) => (isMoney ? rupeesShort(v) : k.key === "ipu" ? v.toFixed(1) : k.key === "d1" ? `${v.toFixed(0)}%` : big(v));
  const fmtVal = (v: number | null | undefined) => (v == null ? "—" : isMoney ? rupees(v) : k.key === "ipu" ? v.toFixed(2) : k.key === "d1" ? `${v}%` : inNum(v));
  const brk = r.findings.find((f) => f.day)?.day ?? null;
  const pins = r.releases
    .map((x) => ({ i: s.findIndex((p) => p.d >= x.day), label: x.version, bad: brk != null && x.day <= brk && (Date.parse(brk) - Date.parse(x.day)) / 86_400_000 <= 5 }))
    .filter((p) => p.i >= 0 && s[p.i].d === r.releases.find((x) => x.version === p.label)!.day);
  const i0 = s.findIndex((p) => inD(p.d));
  const i1 = s.length - 1 - [...s].reverse().findIndex((p) => inD(p.d));
  const line = k.key === "dau" || k.key === "d1";
  const others: { key: MKey; label: string; f: (v: number) => string }[] = [
    ...(r.money ? [{ key: "net" as MKey, label: "Net", f: rupees }, { key: "ads" as MKey, label: "Ads", f: rupees }, ...(sub ? [{ key: "sub" as MKey, label: "Subscriptions", f: rupees }] : [])] : []),
    { key: "dau", label: "Daily users", f: (v: number) => inNum(v) },
    { key: "ipu", label: "Ads per user", f: (v: number) => v.toFixed(2) },
    { key: "inst", label: "Installs", f: (v: number) => inNum(v) },
    { key: "d1", label: "Day-1", f: (v: number) => `${v}%` },
  ];
  return (
    <section className="flex flex-col gap-3">
      <KpiTiles items={kpis} active={metric} onPick={setMetric} />
      <div className="rounded-xl border border-line bg-surface p-3 sm:p-4">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-1">
          <div className="min-w-0">
            <div className="text-[14px] font-semibold text-ink">{k.label}, last {s.length} days</div>
            <div className="text-[12px] text-ink-muted">The shaded part is {rangeLabel(r.win.D)}. Hover or tap a day for all its numbers.</div>
          </div>
          <div className="flex flex-wrap gap-x-3.5 gap-y-1 text-[11.5px] text-ink-muted">
            <span className="whitespace-nowrap"><i className="mr-1.5 inline-block size-2 rounded-full" style={{ background: C.release }} />Release</span>
            {pins.some((p) => p.bad) ? <span className="whitespace-nowrap"><i className="mr-1.5 inline-block size-2 rounded-full" style={{ background: C.bad }} />Release that broke something</span> : null}
          </div>
        </div>
        <TrendChart
          x={s.map((p) => p.d)}
          series={[{ key: k.key, label: k.label, color: k.color, values: col(k.key as MKey), kind: line ? "line" : "bar" }]}
          fmt={fmtAxis}
          pins={pins}
          shade={i0 >= 0 ? [i0, i1] : undefined}
          tip={(i) => {
            const p = s[i];
            const rel = r.releases.find((x) => x.day === p.d);
            return (
              <>
                <div className="mb-1 font-semibold text-ink">{new Date(`${p.d}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })}</div>
                <TipRow color={k.color} label={k.label} value={fmtVal(p[k.key as MKey])} />
                <div className="mt-1 border-t border-line pt-1">
                  {others
                    .filter((o) => o.key !== k.key)
                    .map((o) => (
                      <TipRow key={o.key} label={o.label} value={p[o.key] == null ? "—" : o.f(p[o.key]!)} />
                    ))}
                </div>
                {rel ? (
                  <div className="mt-1.5 border-t border-line pt-1.5 text-[12px]">
                    <b style={{ color: C.release }}>{rel.version} went live</b>
                    {rel.tasks.slice(0, 2).map((t) => (
                      <div key={t.id} className="text-ink-muted">
                        T-{t.number} {t.title}
                      </div>
                    ))}
                    {rel.tasks.length > 2 ? <div className="text-ink-subtle">+{rel.tasks.length - 2} more</div> : null}
                  </div>
                ) : null}
              </>
            );
          }}
        />
      </div>
    </section>
  );
}

/* ---------------------------------- releases -------------------------------- */

function ReleaseList({ r }: { r: AppReport }) {
  const brk = r.findings.find((f) => f.day)?.day ?? null;
  const chip = (label: string, a: number | undefined | null, b: number | undefined | null, f: (x: number) => string) => {
    if (a == null || b == null || !a) return null;
    const p = ((b - a) / a) * 100;
    if (Math.abs(p) < 8) return null;
    return (
      <span key={label} className={cn("whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11.5px] font-medium", p < 0 ? "bg-red-50 text-red-700" : "bg-emerald-50 text-emerald-700")}>
        {label} {f(a)} → {f(b)}
      </span>
    );
  };
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <Head title="Releases" q="What each version did, 7 days after vs 7 days before" />
      <div className="divide-y divide-line rounded-xl border border-line bg-surface">
        {r.releases.length ? (
          r.releases.slice(0, 5).map((x) => {
            const e = x.effect;
            const bad = brk != null && x.day <= brk && (Date.parse(brk) - Date.parse(x.day)) / 86_400_000 <= 5;
            const chips = e
              ? [
                  r.money ? chip("Ads/day", e.before.ads, e.after.ads, rupeesShort) : null,
                  chip("Ads per user", e.before.ipu, e.after.ipu, (v) => v.toFixed(2)),
                  r.money && r.app.kind === "subscription" ? chip("Subs/day", e.before.sub, e.after.sub, rupeesShort) : null,
                  chip("Users", e.before.dau, e.after.dau, big),
                ].filter(Boolean)
              : [];
            return (
              <div key={x.id} className="flex min-w-0 gap-3 px-4 py-3">
                <span className="mt-1 size-2.5 flex-none rounded-full" style={{ background: bad ? C.bad : C.release }} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <b className={cn("text-[13.5px] font-semibold", bad ? "text-red-700" : "text-ink")}>{x.version}</b>
                    <span className="text-[12px] text-ink-subtle">{dayLabel(x.day)} · {x.tasks.length} {x.tasks.length === 1 ? "task" : "tasks"}</span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {!e ? <span className="text-[12px] text-ink-subtle">Too early to tell</span> : chips.length ? chips : <span className="text-[12px] text-ink-subtle">No clear change</span>}
                  </div>
                </div>
              </div>
            );
          })
        ) : (
          <div className="px-4 py-4 text-[13px] text-ink-muted">No version of this app was marked released in the last months.</div>
        )}
      </div>
    </section>
  );
}

/* --------------------------------- stability -------------------------------- */

function StabilityCard({ r }: { r: AppReport }) {
  const vers = (r.ga?.versions ?? []).slice(0, 5);
  const v = r.vitals;
  const maxRate = Math.max(1e-9, ...vers.map((x) => (x.users ? x.crashed / x.users : 0)));
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <Head title="Crashes" q="Crash-free users per version. Longer bar = more crashes; red above 0.2% of users." />
      <div className="rounded-xl border border-line bg-surface px-4 py-2">
        {vers.length ? (
          vers.map((x) => {
            const rate = x.users ? x.crashed / x.users : 0;
            return <BarRow key={x.v} label={x.v} sub={`${big(x.users)} users`} value={`${(100 - rate * 100).toFixed(2)}%`} valueSub="crash-free" frac={rate / maxRate} color={rate > 0.002 ? C.bad : "#e3a008"} tone={rate > 0.002 ? "bad" : undefined} />;
          })
        ) : (
          <div className="py-3 text-[13px] text-ink-muted">No crash data from Firebase for this period.</div>
        )}
        {v ? (
          <div className="mt-1 grid grid-cols-3 gap-2 border-t border-line py-3 text-center">
            <div>
              <div className="text-[16px] font-semibold tabular-nums text-ink">{inNum(v.D.crashes)}</div>
              <div className="text-[11.5px] text-ink-muted">crashes, was {inNum(v.N.crashes)}</div>
            </div>
            <div>
              <div className="text-[16px] font-semibold tabular-nums text-ink">{inNum(v.D.anrs)}</div>
              <div className="text-[11.5px] text-ink-muted">freezes, was {inNum(v.N.anrs)}</div>
            </div>
            <div>
              <div className="text-[16px] font-semibold tabular-nums text-ink">{v.rating.total?.toFixed(2) ?? "—"}★</div>
              <div className="text-[11.5px] text-ink-muted">store rating</div>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}

/* -------------------------------- engagement -------------------------------- */

function EngagementCard({ r, L }: { r: AppReport; L: Labels }) {
  const t = r.ga?.tot;
  const { D, N } = r.w;
  const mmss = (x: number) => `${Math.floor(x / 60)}m ${String(Math.round(x % 60)).padStart(2, "0")}s`;
  const stat = (label: string, v: string, was: string | null, good: boolean | null) => (
    <div key={label} className="min-w-0 rounded-lg bg-canvas px-3 py-2.5">
      <div className="text-[12px] text-ink-muted">{label}</div>
      <div className="mt-0.5 text-[17px] font-semibold tabular-nums text-ink">{v}</div>
      {was ? <div className={cn("text-[11.5px]", good == null ? "text-ink-subtle" : good ? "text-emerald-700" : "text-red-700")}>was {was}</div> : null}
    </div>
  );
  const tpp = t && t.D[0] ? t.D[2] / t.D[0] : null;
  const tppN = t && t.N[0] ? t.N[2] / t.N[0] : null;
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <Head title="How people use it" q={`Firebase, ${L.D} compared with ${L.N}`} />
      <div className="grid grid-cols-2 gap-2 rounded-xl border border-line bg-surface p-3">
        {stat("Time in app per person", tpp == null ? "—" : mmss(tpp), tppN == null ? null : mmss(tppN), tpp != null && tppN != null ? tpp >= tppN * 0.97 : null)}
        {stat("Sessions per person", t && t.D[0] ? (t.D[3] / t.D[0]).toFixed(2) : "—", t && t.N[0] ? (t.N[3] / t.N[0]).toFixed(2) : null, t && t.N[0] && t.D[0] ? t.D[3] / t.D[0] >= (t.N[3] / t.N[0]) * 0.97 : null)}
        {stat("New users", t ? big(t.D[1]) : "—", t ? big(t.N[1]) : null, t ? t.D[1] >= t.N[1] * 0.97 : null)}
        {stat("Open it on a given day", D.mau ? `1 in ${Math.max(1, Math.round(D.mau / Math.max(1, dauOf(D))))}` : "—", N.mau ? `1 in ${Math.max(1, Math.round(N.mau / Math.max(1, dauOf(N))))}` : null, null)}
      </div>
    </section>
  );
}

/* ---------------------------------- sources --------------------------------- */

function Sources({ r }: { r: AppReport }) {
  const st = r.store!;
  const max = Math.max(1, ...st.sources.map((x) => x.D[1]));
  const rate = (x: [number, number]) => (x[1] ? (x[0] / x[1]) * 100 : null);
  const terms = st.terms.slice(0, 5);
  const tmax = Math.max(1, ...terms.map((t) => t.D[1]));
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <Head title="Where installs come from" q={`Play store listing, ${rangeLabel(st.win.D)}. The bar is visitors; the % is how many installed.`} />
      <div className="rounded-xl border border-line bg-surface px-4 py-2">
        {st.sources.map((x) => {
          const rd = rate(x.D);
          const rn = rate(x.N);
          return <BarRow key={x.name} label={x.name} sub={`${big(x.D[1])} visitors`} value={rd == null ? "—" : `${rd.toFixed(0)}%`} valueSub={rn == null ? undefined : `was ${rn.toFixed(0)}%`} tone={rd != null && rn != null ? (rd < rn - 3 ? "bad" : rd > rn + 3 ? "good" : undefined) : undefined} frac={x.D[1] / max} color={C.users} />;
        })}
        {terms.length ? (
          <div className="mt-1 border-t border-line pt-2">
            <div className="pt-1 text-[12px] font-semibold text-ink-muted">Top searches</div>
            {terms.map((t) => {
              const rd = rate(t.D);
              return <BarRow key={t.term} label={t.term} sub={`${big(t.D[1])} visitors`} value={rd == null ? "—" : `${rd.toFixed(0)}%`} frac={t.D[1] / tmax} color="#8fa6e6" />;
            })}
          </div>
        ) : null}
      </div>
    </section>
  );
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
