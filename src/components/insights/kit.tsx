"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import { inNum, pctChange, rangeLabel, monthLong, dayLabel } from "@/lib/insights/format";
import type { Range } from "@/lib/insights/report";

/* ------------------------------- definitions ------------------------------- */

export const GLOSS: { key: string; title: string; text: string; money?: boolean }[] = [
  { key: "net", money: true, title: "Net earnings", text: "Subscriptions after the store's fee + ad earnings − ad spend (ads-only apps: − GPU cost). Same formula and figures as the revenue ledger." },
  { key: "sub", money: true, title: "Subscriptions", text: "Money from paid plans after the store's cut. Play: charges minus refunds × (1 − 15% fee). App Store: Apple's exact proceeds. Arrives about 2 days late." },
  { key: "ads", money: true, title: "Ad earnings", text: "AdMob's estimated earnings in USD, converted at the ledger's USD rate. The last 1–2 days can still move a little." },
  { key: "spend", money: true, title: "Ad spend", text: "Google Ads cost of the campaigns mapped to the app in the ledger." },
  { key: "gpu", money: true, title: "GPU cost", text: "Cloud GPU cost of the AI apps, before the monthly free credit." },
  { key: "dau", title: "Daily users", text: "People who used the app on a day (Firebase active users), averaged over the days of the period that have a number." },
  { key: "mau", title: "Monthly users", text: "People active in the 30 days up to the period's last day (Firebase)." },
  { key: "d1", title: "Day-1 retention", text: "Of people who opened the app for the first time on a day, the share who came back the next day. Average of the daily values." },
  { key: "ipu", title: "Ads per user", text: "Ads shown ÷ daily users, per day: how many ads one person sees in a day. A sudden fall means ads stopped loading." },
  { key: "rate", money: true, title: "Ad rate", text: "₹ earned for every 1,000 ads shown (eCPM). Set by advertisers' demand; the app can't change it quickly." },
  { key: "arpdau", money: true, title: "Earned per daily user", text: "(Subscriptions + ad earnings) ÷ daily users, per day (ARPDAU). The best single health number for earning." },
  { key: "inst", title: "Installs, uninstalls", text: "Play install and uninstall events (reinstalls included); they arrive about 5 days late. Compared per day so short and long periods match." },
  { key: "store", title: "Store visitors, install rate", text: "Play Console: people who opened the store listing without having the app, and the share of them who installed. Play's data ends a few days back." },
  { key: "cpi", money: true, title: "Cost per install", text: "Ad spend ÷ installs Google Ads counted from its campaigns. What those users earn later is not recorded yet, so return on ad spend can't be measured." },
  { key: "plans", money: true, title: "New, cancelled, paying", text: "Play financial statistics per plan: new purchases and cancellations in the period, paying subscribers on its last day." },
  { key: "crashfree", title: "Crash-free users", text: "Share of a version's users who had no crash (Firebase Crashlytics, read through Analytics). Updates during the day." },
  { key: "vitals", title: "Crashes, freezes", text: "Play vitals daily counts. A freeze (ANR) is the app not responding for 5+ seconds. Google lowers store visibility when more than 0.47% of daily users hit one." },
  { key: "forecast", money: true, title: "Forecast", text: "Straight line: total so far × days in the month ÷ days counted. Same method as the ledger." },
  { key: "effect", title: "Release effect", text: "Average of up to 7 days after a version went live vs the 7 days before (the release day left out). People update over several days, so the effect builds up." },
];

/** Footnote numbers follow the definitions this viewer sees. */
export function useFootnotes(money: boolean) {
  return useMemo(() => {
    const list = GLOSS.filter((g) => money || !g.money);
    const index = new Map(list.map((g, i) => [g.key, i + 1]));
    const Fn = ({ k }: { k: string }) => (index.has(k) ? <span className="ins-fn">{index.get(k)}</span> : null);
    return { list, Fn };
  }, [money]);
}

export function Definitions({ money }: { money: boolean }) {
  const { list } = useFootnotes(money);
  return (
    <div className="rounded-xl border border-line bg-surface p-4 sm:p-5">
      <div className="ins-gl text-[12.5px] leading-relaxed">
        {list.map((g, i) => (
          <div key={g.key} className="grid grid-cols-[22px_minmax(0,1fr)] gap-1">
            <span className="pt-0.5 font-mono text-[11px] font-semibold text-ink-subtle">{i + 1}</span>
            <span className="text-ink-muted">
              <b className="font-semibold text-ink">{g.title}.</b> {g.text}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/* --------------------------------- pieces --------------------------------- */

export function Section({ n, title, q, src, children }: { n: number; title: string; q: string; src?: string; children: React.ReactNode }) {
  return (
    <section id={`s${n}`} className="flex min-w-0 scroll-mt-20 flex-col gap-3">
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2.5 gap-y-0.5 border-b border-line pb-2.5 sm:grid-cols-[auto_minmax(0,1fr)_auto]">
        <span className="row-span-2 font-mono text-xs text-ink-subtle">{String(n).padStart(2, "0")}</span>
        <h2 className="text-[17px] font-semibold tracking-tight text-ink">{title}</h2>
        {src ? <span className="col-start-2 font-mono text-[10.5px] text-ink-subtle sm:col-start-3 sm:row-start-1 sm:text-right">{src}</span> : null}
        <span className="col-start-2 text-[12.5px] text-ink-muted sm:col-span-2">{q}</span>
      </div>
      {children}
    </section>
  );
}

export function Card({ title, sub, children, className, pad = true }: { title?: React.ReactNode; sub?: React.ReactNode; children: React.ReactNode; className?: string; pad?: boolean }) {
  return (
    <div className={cn("min-w-0 rounded-xl border border-line bg-surface", className)}>
      {title ? (
        <div className={cn("px-4 pt-4 sm:px-[18px]", pad ? "" : "pb-1")}>
          <div className="text-[13.5px] font-semibold text-ink">{title}</div>
          {sub ? <div className="mt-0.5 text-xs text-ink-muted">{sub}</div> : null}
        </div>
      ) : null}
      <div className={cn(pad && "px-4 pb-4 pt-3 sm:px-[18px]")}>{children}</div>
    </div>
  );
}

export function Note({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn("border-l-2 border-line py-0.5 pl-2.5 text-[12.5px] leading-relaxed text-ink-muted", className)}>{children}</div>;
}

export type Tone = "red" | "amber" | "green" | "blue" | "grey";
const PILL: Record<Tone, string> = {
  red: "bg-red-50 text-red-700",
  amber: "bg-amber-50 text-amber-800",
  green: "bg-emerald-50 text-emerald-700",
  blue: "bg-blue-50 text-blue-700",
  grey: "bg-canvas text-ink-muted",
};
export function Pill({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return <span className={cn("inline-block whitespace-nowrap rounded px-1.5 py-0.5 text-[10.5px] font-semibold tracking-wide", PILL[tone])}>{children}</span>;
}

export const Cnt = ({ children }: { children: React.ReactNode }) => <span className="ins-cnt">{children}</span>;
export const V = ({ children, className }: { children: React.ReactNode; className?: string }) => <span className={cn("ins-v", className)}>{children}</span>;

/** "−₹6,42,812 · −59.7%" in green / red / grey. `cost`: a fall is good. `pts`: percentage points. */
export function Delta({ a, b, fmt, cost, pts, suffix }: { a: number | null | undefined; b: number | null | undefined; fmt: (x: number) => string; cost?: boolean; pts?: boolean; suffix?: string }) {
  if (a == null || b == null) return null;
  const d = a - b;
  const p = pts ? d : pctChange(a, b);
  const flat = Math.abs(p ?? 0) < (pts ? 0.3 : 2);
  const good = cost ? d < 0 : d > 0;
  const tone = flat ? "text-ink-subtle" : good ? "text-emerald-700" : "text-red-700";
  const pc = p == null ? "new" : p > 300 ? `×${(a / b).toFixed(0)}` : `${p >= 0 ? "+" : "−"}${Math.abs(p).toFixed(1)}%`;
  const text = pts ? `${d >= 0 ? "+" : "−"}${Math.abs(d).toFixed(1)} pts` : `${d >= 0 ? "+" : "−"}${fmt(Math.abs(d)).replace(/^[−-]/, "")} · ${pc}`;
  return <span className={cn("ins-sub", tone)}>{text}{suffix ? ` ${suffix}` : ""}</span>;
}

/* ------------------------------ responsive table --------------------------- */

export interface Col {
  h: React.ReactNode;
  /** Plain label shown above the value when the table becomes cards. */
  label: string;
  cls?: string;
}
export type Row = { key: string; cells: React.ReactNode[]; kind?: "tot" | "hl"; href?: string } | { key: string; group: string };

/**
 * A table while it fits; labelled cards (2 a row on tablets, 1 on phones) when its own space is
 * narrower than `size` (w4 ≈ 520 px, w6 ≈ 760 px, w8 ≈ 980 px). See .ins-* in globals.css.
 */
export function RTable({ size, cols, rows, foot }: { size: "w4" | "w6" | "w8"; cols: Col[]; rows: Row[]; foot?: React.ReactNode }) {
  return (
    <>
      <div className="ins-cq">
        <table className={cn("ins-rt", `ins-${size}`)}>
          <thead>
            <tr>
              {cols.map((c, i) => (
                <th key={i} className={cn(i === 0 && "c0", c.cls)}>
                  {c.h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) =>
              "group" in r ? (
                <tr key={r.key} className="grp">
                  <td colSpan={cols.length}>{r.group}</td>
                </tr>
              ) : (
                <tr key={r.key} className={cn(r.kind === "tot" && "tot", r.kind === "hl" && "bg-red-50/40")}>
                  {r.cells.map((c, i) => (
                    <td key={i} className={cn(i === 0 && "c0", cols[i]?.cls)} data-l={cols[i]?.label}>
                      {i === 0 && r.href ? (
                        <Link href={r.href} className="font-semibold text-ink hover:underline">
                          {c}
                        </Link>
                      ) : (
                        c
                      )}
                    </td>
                  ))}
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
      {foot ? <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line/60 px-3.5 py-2.5 text-xs text-ink-subtle">{foot}</div> : null}
    </>
  );
}

/** Pages of `size` rows with ‹ 1 / 3 › in the table's footer. */
export function usePaged<T>(items: T[], size: number) {
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(items.length / size));
  const p = Math.min(page, pages - 1);
  const slice = items.slice(p * size, p * size + size);
  const pager =
    pages > 1 ? (
      <span className="ml-auto flex items-center gap-1.5">
        <button type="button" className="rounded-md border border-line bg-surface px-2 py-0.5 text-ink disabled:opacity-40" disabled={p === 0} onClick={() => setPage(p - 1)} aria-label="Previous page">
          ‹
        </button>
        <span className="tabular-nums">
          {p + 1} / {pages}
        </span>
        <button type="button" className="rounded-md border border-line bg-surface px-2 py-0.5 text-ink disabled:opacity-40" disabled={p >= pages - 1} onClick={() => setPage(p + 1)} aria-label="Next page">
          ›
        </button>
      </span>
    ) : null;
  const range = items.length ? `${p * size + 1}–${Math.min(items.length, p * size + size)} of ${inNum(items.length)}` : "None";
  return { slice, pager, range };
}

/* --------------------------------- key/value -------------------------------- */

export function Kv({ rows }: { rows: { k: React.ReactNode; sub?: React.ReactNode; v: React.ReactNode; tone?: "up" | "dn"; strong?: boolean }[] }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-2.5 text-[13px]">
      {rows.map((r, i) => (
        <div key={i} className={cn("contents")}>
          <span className={cn("min-w-0", r.strong && "border-t border-line pt-2.5 font-semibold")}>
            {r.k}
            {r.sub ? <Cnt>{r.sub}</Cnt> : null}
          </span>
          <b className={cn("whitespace-nowrap text-right font-semibold", r.tone === "up" && "text-emerald-700", r.tone === "dn" && "text-red-700", r.strong && "border-t border-line pt-2.5")}>{r.v}</b>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------ page furniture ------------------------------ */

export function SectionNav({ items }: { items: string[] }) {
  return (
    <>
      <nav className="ins-nav text-[12.5px]" aria-label="Sections">
        {items.map((t, i) => (
          <a key={t} href={`#s${i + 1}`} className="flex items-center gap-2 whitespace-nowrap rounded-md border border-line bg-surface px-2.5 py-1 text-ink-muted hover:text-ink @min-[1100px]/ins-page:border-transparent @min-[1100px]/ins-page:bg-transparent">
            <span className="font-mono text-[11px] text-ink-subtle">{String(i + 1).padStart(2, "0")}</span>
            {t}
          </a>
        ))}
      </nav>
      <div className="ins-jump">
        <select
          className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-[13px] font-medium text-ink"
          defaultValue=""
          onChange={(e) => {
            const el = document.getElementById(e.target.value);
            if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
            e.target.value = "";
          }}
          aria-label="Jump to a section"
        >
          <option value="" disabled>
            Jump to a section…
          </option>
          {items.map((t, i) => (
            <option key={t} value={`s${i + 1}`}>
              {String(i + 1).padStart(2, "0")} {t}
            </option>
          ))}
        </select>
      </div>
    </>
  );
}

export function MonthSelect({ months, value, onChange }: { months: string[]; value: string; onChange: (m: string) => void }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} aria-label="Month" className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[12.5px] font-medium text-ink">
      {months.map((m, i) => (
        <option key={m} value={m}>
          {monthLong(m)}
          {i === 0 ? " (so far)" : ""}
        </option>
      ))}
    </select>
  );
}

export function DataUpTo({ fresh, extra }: { fresh: Record<string, string | null>; extra?: { label: string; src: string; d: string | null }[] }) {
  const items: { label: string; src: string; d: string | null }[] = [
    ...(fresh.ads !== undefined ? [{ label: "Ads", src: "AdMob", d: fresh.ads }] : []),
    ...(fresh.subs !== undefined ? [{ label: "Subscriptions", src: "Play, App Store", d: fresh.subs }] : []),
    ...(fresh.spend !== undefined ? [{ label: "Ad spend", src: "Google Ads", d: fresh.spend }] : []),
    { label: "Users", src: "Firebase", d: fresh.users },
    { label: "Installs", src: "Play", d: fresh.installs },
    { label: "Crashes", src: "Crashlytics", d: "live" },
    ...(extra ?? []),
  ];
  return (
    <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-xl border border-line bg-surface px-4 py-2.5 text-xs sm:flex sm:flex-wrap sm:gap-x-5">
      <b className="col-span-2 font-semibold text-ink">Data up to</b>
      {items.map((i) => (
        <span key={i.label} className="min-w-0 text-ink-muted sm:whitespace-nowrap">
          {i.label} <span className="font-mono text-[10.5px] text-ink-subtle">{i.src} · {i.d === "live" ? "live" : i.d ? dayLabel(i.d) : "—"}</span>
        </span>
      ))}
    </div>
  );
}

export const rl = (r: Range) => rangeLabel(r);
