"use client";

import Link from "next/link";
import { useTaskComposer } from "@/components/task-composer";
import { cn } from "@/lib/cn";
import { inNum, rupees, rupeesShort, monShort, monthLong, rangeLabel, dayLabel, pctChange } from "@/lib/insights/format";
import { dauOf, installsPerDay, d1Of, adsPerUser, perUser, type Finding } from "@/lib/insights/report";
import type { MainReport, AppRow, WatchRow } from "@/lib/insights/build";
import { scoreCols, scoreRow, crashFree, type Labels, type FnT } from "./shared";
import { Card, Cnt, Definitions, Delta, DataUpTo, MonthSelect, Note, Pill, RTable, Section, SectionNav, V, useFootnotes, usePaged, type Col, type Row, type Tone } from "./kit";

const STATUS: Record<AppRow["status"], [string, Tone]> = {
  falling: ["FALLING", "red"],
  watch: ["WATCH", "amber"],
  steady: ["STEADY", "grey"],
  growing: ["GROWING", "green"],
  small: ["SMALL", "blue"],
};
const TONE: Record<Finding["tone"], [string, Tone]> = { fix: ["FIX NOW", "red"], plan: ["PLAN", "amber"], scale: ["SCALE", "green"], watch: ["WATCH", "amber"] };

export function Report({ r, setMonth }: { r: MainReport; setMonth: (m: string) => void }) {
  const money = r.money;
  const { Fn } = useFootnotes(money);
  const win = r.win;
  const L = { D: rangeLabel(win.D), N: rangeLabel(win.N), P1: monthLong(win.P1[0].slice(0, 7), false), P2: monthLong(win.P2[0].slice(0, 7), false) };
  const nav = ["Summary", "Scorecard", "Month by month", "Every app", ...(win.current ? ["Release watch"] : []), "Definitions"];
  const title = win.current ? `${monthLong(win.month)} so far` : monthLong(win.month);
  return (
    <div className="ins-page mx-auto w-full max-w-[1400px] px-4 py-5 sm:px-6 sm:py-6">
      <div className="mb-4 flex flex-wrap items-end gap-x-5 gap-y-3">
        <div className="min-w-0 flex-[1_1_320px]">
          <div className="text-xs font-medium text-ink-muted">Insights · {money ? "Monthly business review" : "Monthly product review"}</div>
          <h1 className="mt-0.5 text-[22px] font-semibold leading-tight tracking-tight text-ink sm:text-[25px]">{title} — {money ? "all apps" : "your apps"}</h1>
          <div className="mt-1 text-[12.5px] text-ink-muted">
            {L.D} vs {L.N}
            {win.current ? `, plus full ${L.P1} and ${L.P2}` : `, plus ${L.P2}`}
          </div>
        </div>
        <MonthSelect months={r.months} value={win.month} onChange={setMonth} />
      </div>
      <DataUpTo fresh={r.fresh} />
      <div className="ins-lay mt-5">
        <SectionNav items={nav} />
        <div className="ins-main flex min-w-0 flex-col gap-8">
          <Section n={1} title="Summary" q={money ? "What needs a decision, ranked by money" : "What needs attention, ranked by people affected"}>
            <Findings r={r} />
          </Section>
          <Section n={2} title="Scorecard" q="Is it up or down, and by how much" src={money ? "ledger · Firebase" : "Firebase · Play"}>
            <Scorecard r={r} L={L} Fn={Fn} />
          </Section>
          <Section n={3} title="Month by month" q="Is this a dip or a trend" src="ledger">
            <Monthly r={r} />
          </Section>
          <Section n={4} title="Every app" q="Which apps are healthy and which need attention" src={money ? "ledger · Firebase" : "Firebase"}>
            <EveryApp r={r} L={L} Fn={Fn} />
          </Section>
          {win.current ? (
            <Section n={5} title="Release watch" q="Did the latest versions break anything" src="Crashlytics · Firebase Realtime">
              <Watch rows={r.watch} Fn={Fn} />
            </Section>
          ) : null}
          <Section n={nav.length} title="Definitions and sources" q="What every number means and where it comes from">
            <Definitions money={money} />
          </Section>
        </div>
      </div>
    </div>
  );
}

/* --------------------------------- summary --------------------------------- */

function Findings({ r }: { r: MainReport }) {
  const composer = useTaskComposer();
  const byslug = new Map(r.apps.map((a) => [a.slug, a]));
  if (!r.findings.length)
    return (
      <Card>
        <div className="text-[13px] text-ink-muted">Nothing needs a decision this period: no app broke, fell for months or jumped. The scorecard and the app list below have the detail.</div>
      </Card>
    );
  return (
    <div className="divide-y divide-line/70 rounded-xl border border-line bg-surface">
      {r.findings.map((f, i) => {
        const a = byslug.get(f.slug);
        const [lab, tone] = TONE[f.tone];
        return (
          <div key={i} className="ins-fd p-4 sm:p-[18px]">
            <div className="ins-fm min-w-0">
              <Pill tone={tone}>{lab}</Pill>
              <h3 className="mt-1.5 text-[14.5px] font-semibold leading-snug text-ink">{f.title}</h3>
              <p className="mt-1.5 text-[13px] leading-relaxed text-ink-muted">{f.evidence}</p>
            </div>
            <div className="min-w-0">
              <div className="mb-1 text-[11px] text-ink-subtle">{r.money ? "Money" : "Daily users"}</div>
              {r.money ? (
                <>
                  <div className={cn("text-[19px] font-bold tracking-tight", (f.money ?? 0) < 0 ? "text-red-700" : "text-emerald-700")}>{(f.money ?? 0) < 0 ? "−" : "+"}{rupeesShort(Math.abs(f.money ?? 0))}</div>
                  <Cnt>{f.moneyNote}</Cnt>
                </>
              ) : (
                <div className="text-[19px] font-bold tracking-tight text-ink">{inNum(f.users ?? 0)}</div>
              )}
            </div>
            <div className="min-w-0">
              <div className="mb-1 text-[11px] text-ink-subtle">Recommended action · {f.owner}</div>
              <div className="text-[13px] leading-relaxed text-ink">{f.action}</div>
              <div className="mt-2.5 flex flex-wrap gap-2">
                {a?.appId ? (
                  <button type="button" className="rounded-lg border border-line bg-surface px-2.5 py-1 text-[12.5px] font-medium text-ink hover:bg-canvas" onClick={() => composer.open({ app_id: a.appId, platform: a.platform, title: f.task.title, description: f.task.description, type: f.tone === "fix" ? "bug" : f.tone === "plan" ? "marketing" : "research", priority: f.tone === "fix" ? "urgent" : "medium" })}>
                    Make a task
                  </button>
                ) : null}
                <Link href={`/insights/${f.slug}${r.win.current ? "" : `?m=${r.win.month}`}`} className="rounded-lg px-2.5 py-1 text-[12.5px] font-medium text-ink-muted hover:bg-canvas hover:text-ink">
                  Open report →
                </Link>
              </div>
            </div>
          </div>
        );
      })}
    </div>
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
