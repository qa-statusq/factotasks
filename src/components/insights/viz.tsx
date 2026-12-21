"use client";

import Link from "next/link";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { dayLabel } from "@/lib/insights/format";

/* ---------------------------------- colours --------------------------------- */

/** Fixed meanings, the same on every Insights screen. */
export const C = {
  money: "#0b7a5a",
  users: "#2f5bd3",
  release: "#7c5cd6",
  bad: "#d92d20",
  prev: "#a3a39b",
} as const;

/* ----------------------------------- spark ---------------------------------- */

/** A tiny trend line (no axis): the shape of the last 30 days. */
export function Spark({ values, color, className }: { values: (number | null)[]; color: string; className?: string }) {
  const pts = values.map((v, i) => [i, v] as const).filter((p): p is readonly [number, number] => p[1] != null);
  if (pts.length < 2) return <span className={cn("block h-7", className)} />;
  const max = Math.max(...pts.map((p) => p[1]));
  const min = Math.min(0, ...pts.map((p) => p[1]));
  const W = 100;
  const H = 28;
  const x = (i: number) => (i / Math.max(1, values.length - 1)) * W;
  const y = (v: number) => H - 2 - ((v - min) / Math.max(1e-9, max - min)) * (H - 4);
  const d = pts.map(([i, v], k) => `${k ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const last = pts[pts.length - 1];
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={cn("block h-7 w-full overflow-visible", className)} aria-hidden>
      <path d={`${d}L${x(last[0])},${H}L${x(pts[0][0])},${H}Z`} fill={color} opacity={0.08} />
      <path d={d} fill="none" stroke={color} strokeWidth={1.6} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
      <circle cx={x(last[0])} cy={y(last[1])} r={2.2} fill={color} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/* ------------------------------- the big chart ------------------------------ */

export interface TSeries {
  key: string;
  label: string;
  color: string;
  values: (number | null)[];
  /** bar = this period, line = a level, ghost = the period before (dashed). */
  kind: "bar" | "line" | "ghost";
}
export interface Pin {
  i: number;
  label: string;
  bad?: boolean;
}

function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

/** Pins left to right; a label only where it has room after the previous label. */
function placePins(pins: Pin[], cx: (i: number) => number, maxX: number) {
  const out: (Pin & { px: number; text: boolean })[] = [];
  let freeFrom = -1e9;
  for (const p of [...pins].sort((a, b) => a.i - b.i)) {
    const px = cx(p.i);
    const text = px >= freeFrom && px + 10 + p.label.length * 6.2 <= maxX;
    if (text) freeFrom = px + 14 + p.label.length * 6.2;
    out.push({ ...p, px, text });
  }
  return out;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/**
 * Daily chart with a crosshair: hover (or tap, or arrow keys) a day to see its numbers in `tip`.
 * Release pins sit on top; a red pin is the release that matches a break.
 */
export function TrendChart({ x, series, fmt, pins = [], tip, height = 230, shade }: { x: string[]; series: TSeries[]; fmt: (n: number) => string; pins?: Pin[]; tip: (i: number) => React.ReactNode; height?: number; shade?: [number, number] }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [at, setAt] = useState<number | null>(null);
  const n = x.length;
  const L = 46;
  const R = 8;
  const T = 26;
  const B = 24;
  const iw = Math.max(10, w - L - R);
  const ih = height - T - B;
  const band = iw / Math.max(1, n);
  const max = niceMax(Math.max(0, ...series.flatMap((s) => s.values.map((v) => v ?? 0))) * 1.05);
  const y = (v: number) => T + ih - (v / max) * ih;
  const cx = (i: number) => L + band * i + band / 2;
  const ticks = [0, max / 2, max];
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 64))));

  const pick = (clientX: number) => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const i = Math.floor((clientX - r.left - L) / band);
    setAt(i < 0 || i >= n ? null : i);
  };
  const shownPins = placePins(pins, cx, w - R);

  const tipLeft = at == null ? 0 : cx(at) > w / 2 ? Math.max(4, cx(at) - 14 - Math.min(250, w - 24)) : cx(at) + 14;
  return (
    <div
      ref={ref}
      className="relative select-none outline-none focus-visible:ring-2 focus-visible:ring-ink/20"
      style={{ height }}
      tabIndex={0}
      role="img"
      aria-label="Daily chart. Use the arrow keys to move between days."
      onPointerMove={(e) => pick(e.clientX)}
      onPointerDown={(e) => pick(e.clientX)}
      onPointerLeave={(e) => e.pointerType === "mouse" && setAt(null)}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight") setAt((a) => Math.min(n - 1, (a ?? -1) + 1));
        else if (e.key === "ArrowLeft") setAt((a) => Math.max(0, (a ?? n) - 1));
        else if (e.key === "Escape") setAt(null);
        else return;
        e.preventDefault();
      }}
    >
      {w > 0 ? (
        <svg width={w} height={height} className="block">
          {shade ? <rect x={L + band * shade[0]} y={T} width={band * (shade[1] - shade[0] + 1)} height={ih} fill="currentColor" className="text-canvas" /> : null}
          {ticks.map((t) => (
            <g key={t}>
              <line x1={L} x2={w - R} y1={y(t)} y2={y(t)} stroke="var(--color-line)" strokeDasharray={t ? "2 3" : undefined} />
              <text x={L - 8} y={y(t) + 4} textAnchor="end" className="fill-ink-subtle text-[10.5px] tabular-nums">
                {fmt(t)}
              </text>
            </g>
          ))}
          {series.map((s) =>
            s.kind === "bar"
              ? s.values.map((v, i) =>
                  v == null || v <= 0 ? null : (
                    <rect key={`${s.key}${i}`} x={L + band * i + band * 0.16} width={Math.max(1, band * 0.68)} y={y(v)} height={T + ih - y(v)} rx={Math.min(2, band * 0.2)} fill={s.color} opacity={at == null || at === i ? 1 : 0.55} />
                  ),
                )
              : (() => {
                  let d = "";
                  let pen = false;
                  s.values.forEach((v, i) => {
                    if (v == null) {
                      pen = false;
                      return;
                    }
                    d += `${pen ? "L" : "M"}${cx(i).toFixed(1)},${y(v).toFixed(1)}`;
                    pen = true;
                  });
                  return <path key={s.key} d={d} fill="none" stroke={s.color} strokeWidth={s.kind === "ghost" ? 1.5 : 2} strokeDasharray={s.kind === "ghost" ? "4 4" : undefined} strokeLinejoin="round" />;
                })(),
          )}
          {shownPins.map((p) => (
            <g key={`l${p.i}${p.label}`}>
              <line x1={p.px} x2={p.px} y1={T - 6} y2={T + ih} stroke={p.bad ? C.bad : C.release} strokeDasharray="3 3" opacity={0.6} />
              <circle cx={p.px} cy={T - 8} r={3.5} fill={p.bad ? C.bad : C.release} />
            </g>
          ))}
          {shownPins.map((p) =>
            p.text ? (
              <text key={`t${p.i}${p.label}`} x={p.px + 6} y={T - 5} className="text-[10.5px] font-semibold" fill={p.bad ? C.bad : C.release} stroke="var(--color-surface)" strokeWidth={4} paintOrder="stroke" strokeLinejoin="round">
                {p.label}
              </text>
            ) : null,
          )}
          {at != null ? (
            <>
              <line x1={cx(at)} x2={cx(at)} y1={T} y2={T + ih} stroke="currentColor" className="text-ink" strokeWidth={1} opacity={0.35} />
              {series
                .filter((s) => s.kind !== "bar" && s.values[at] != null)
                .map((s) => (
                  <circle key={s.key} cx={cx(at)} cy={y(s.values[at]!)} r={3.5} fill="var(--color-surface)" stroke={s.color} strokeWidth={2} />
                ))}
            </>
          ) : null}
          {x.map((d, i) =>
            i % labelEvery === 0 ? (
              <text key={d} x={cx(i)} y={height - 6} textAnchor="middle" className="fill-ink-subtle text-[10.5px]">
                {dayLabel(d)}
              </text>
            ) : null,
          )}
        </svg>
      ) : null}
      {at != null && w > 0 ? (
        <div className="pointer-events-none absolute top-2 z-10 w-max max-w-[250px] rounded-lg border border-line bg-surface px-3 py-2.5 text-[12.5px] shadow-lg" style={{ left: tipLeft, maxWidth: Math.min(250, w - 24) }}>
          {tip(at)}
        </div>
      ) : null}
    </div>
  );
}

/** One line in a chart tooltip. */
export function TipRow({ color, label, value, sub, dashed }: { color?: string; label: string; value: React.ReactNode; sub?: React.ReactNode; dashed?: boolean }) {
  return (
    <div className="grid grid-cols-[10px_minmax(0,1fr)_auto] items-baseline gap-x-2 py-0.5">
      {color ? <i className="block h-0.5 w-2.5 translate-y-[-3px]" style={{ background: dashed ? `repeating-linear-gradient(90deg,${color} 0 3px,transparent 3px 5px)` : color, height: dashed ? 2 : 8, borderRadius: 2 }} /> : <span />}
      <span className="text-ink-muted">{label}</span>
      <b className="text-right font-semibold tabular-nums text-ink">
        {value}
        {sub ? <span className="ml-1 text-[11px] font-medium text-ink-subtle">{sub}</span> : null}
      </b>
    </div>
  );
}

/* ------------------------------- KPI tiles ---------------------------------- */

export interface Kpi {
  key: string;
  label: string;
  value: string;
  /** Change against the comparison period, already worded ("+12%", "−0.4 pts"). */
  change: string | null;
  good: boolean | null;
  was: string;
  spark?: (number | null)[];
  color: string;
  chartable: boolean;
}

/** Tiles that double as the chart's metric switch (the chartable ones). */
export function KpiTiles({ items, active, onPick }: { items: Kpi[]; active: string; onPick: (k: string) => void }) {
  return (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:[grid-template-columns:repeat(var(--n),minmax(0,1fr))]" style={{ "--n": items.length } as React.CSSProperties}>
      {items.map((k) => {
        const on = k.key === active;
        const Tag = k.chartable ? "button" : "div";
        return (
          <Tag
            key={k.key}
            {...(k.chartable ? { type: "button" as const, onClick: () => onPick(k.key), "aria-pressed": on } : {})}
            className={cn(
              "relative min-w-0 rounded-xl border bg-surface p-3 text-left sm:p-3.5",
              on ? "border-ink/60 ring-1 ring-ink/40" : "border-line",
              k.chartable && !on && "hover:border-ink/25",
            )}
          >
            <div className="flex items-center gap-1.5 text-[12px] font-medium text-ink-muted">
              <i className="size-2 flex-none rounded-full" style={{ background: k.color }} />
              <span className="min-w-0">{k.label}</span>
            </div>
            <div className="mt-1.5 text-[20px] font-semibold leading-tight tracking-tight text-ink tabular-nums sm:text-[22px]">{k.value}</div>
            <div className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5 text-[11.5px]">
              {k.change ? <b className={cn("font-semibold", k.good == null ? "text-ink-muted" : k.good ? "text-emerald-700" : "text-red-700")}>{k.change}</b> : null}
              <span className="text-ink-subtle">was {k.was}</span>
            </div>
            {k.spark ? <Spark values={k.spark} color={k.color} className="mt-2 h-6" /> : null}
          </Tag>
        );
      })}
    </div>
  );
}

/** "+12%" / "−4%" / "×32" for tiles. */
export function changeText(a: number | null | undefined, b: number | null | undefined): string | null {
  if (a == null || b == null || !b) return null;
  const p = ((a - b) / Math.abs(b)) * 100;
  if (p > 300) return `×${(a / b).toFixed(0)}`;
  if (Math.abs(p) < 0.5) return "no change";
  return `${p > 0 ? "+" : "−"}${Math.abs(p).toFixed(Math.abs(p) < 10 ? 1 : 0)}%`;
}

/* ------------------------------- freshness ---------------------------------- */

export function Updated({ readAt, onRefresh, busy, sources }: { readAt: number; onRefresh: () => void; busy: boolean; sources: { label: string; d: string | null }[] }) {
  const [now, setNow] = useState(readAt);
  useEffect(() => {
    const t0 = setTimeout(() => setNow(Date.now()), 0);
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      clearTimeout(t0);
      clearInterval(t);
    };
  }, [readAt]);
  const mins = Math.max(0, Math.round((now - readAt) / 60_000));
  const ago = mins < 1 ? "just now" : mins < 60 ? `${mins} min ago` : new Date(readAt).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
  return (
    <details className="group relative">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[12.5px] text-ink-muted hover:text-ink [&::-webkit-details-marker]:hidden">
        <i className={cn("size-2 rounded-full", mins < 20 ? "bg-emerald-500" : "bg-amber-500")} />
        <span className="whitespace-nowrap">Updated {ago}</span>
      </summary>
      <div className="absolute right-0 z-20 mt-1.5 w-[280px] max-w-[calc(100vw-32px)] rounded-xl border border-line bg-surface p-3.5 text-[12.5px] shadow-lg">
        <div className="font-semibold text-ink">How fresh is this?</div>
        <p className="mt-1 leading-relaxed text-ink-muted">Numbers are read again every 10 minutes. Each source reports with its own delay, so the latest day differs:</p>
        <div className="mt-2.5 grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1.5">
          {sources.map((s) => (
            <div key={s.label} className="contents">
              <span className="text-ink-muted">{s.label}</span>
              <b className="text-right font-semibold text-ink">{s.d === "live" ? "Live" : s.d ? `to ${dayLabel(s.d)}` : "—"}</b>
            </div>
          ))}
        </div>
        <button type="button" disabled={busy} onClick={onRefresh} className="mt-3 w-full rounded-lg border border-line px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-canvas disabled:opacity-50">
          {busy ? "Reading again…" : "Read again now"}
        </button>
      </div>
    </details>
  );
}

export function freshSources(fresh: Record<string, string | null>, extra: { label: string; d: string | null }[] = []) {
  return [
    ...(fresh.ads !== undefined ? [{ label: "Ad earnings", d: fresh.ads }] : []),
    ...(fresh.subs !== undefined ? [{ label: "Subscriptions", d: fresh.subs }] : []),
    ...(fresh.spend !== undefined ? [{ label: "Ad spend", d: fresh.spend }] : []),
    { label: "Users (Firebase)", d: fresh.users },
    { label: "Installs (Play)", d: fresh.installs },
    ...extra,
    { label: "Crashes (Crashlytics)", d: "live" },
  ];
}

/* ------------------------------- app switcher ------------------------------- */

export interface SwitchItem {
  slug: string;
  label: string;
  name: string;
  platform: string;
  icon: string | null;
  color: string | null;
}

export function AppIcon({ icon, color, name, size = 40 }: { icon: string | null; color: string | null; name: string; size?: number }) {
  return icon ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={icon} alt="" width={size} height={size} className="flex-none rounded-[22%] border border-line object-cover" style={{ width: size, height: size }} />
  ) : (
    <span className="grid flex-none place-items-center rounded-[22%] font-bold text-white" style={{ width: size, height: size, background: color ?? C.money, fontSize: size * 0.34 }}>
      {name.slice(0, 2).toUpperCase()}
    </span>
  );
}

/** The app name as a button: opens a searchable list of every app this person may open. */
export function AppSwitcher({ current, items, hrefFor }: { current: SwitchItem; items: SwitchItem[]; hrefFor: (slug: string) => string }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  const list = items.filter((i) => !q || i.label.toLowerCase().includes(q.toLowerCase()));
  return (
    <div ref={box} className="relative min-w-0">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex min-w-0 items-center gap-3 rounded-xl py-1 pl-1 pr-2.5 text-left hover:bg-canvas">
        <AppIcon icon={current.icon} color={current.color} name={current.name} size={44} />
        <span className="min-w-0">
          <span className="block text-[21px] font-semibold leading-tight tracking-tight text-ink sm:text-[24px]">{current.name}</span>
          <span className="block text-[12.5px] text-ink-muted">{current.platform === "ios" ? "iOS" : "Android"} · switch app</span>
        </span>
        <svg width="16" height="16" viewBox="0 0 24 24" className="flex-none text-ink-subtle" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      {open ? (
        <div className="absolute left-0 z-30 mt-1.5 w-[320px] max-w-[calc(100vw-32px)] rounded-xl border border-line bg-surface p-2 shadow-xl">
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find an app" className="mb-1.5 w-full rounded-lg border border-line bg-canvas px-3 py-2 text-[13px] text-ink outline-none focus:border-ink/30" />
          <div className="max-h-[50vh] overflow-y-auto overscroll-contain">
            {list.map((i) => (
              <Link key={i.slug} href={hrefFor(i.slug)} onClick={() => setOpen(false)} className={cn("flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-[13px] hover:bg-canvas", i.slug === current.slug && "bg-canvas font-semibold")}>
                <AppIcon icon={i.icon} color={i.color} name={i.name} size={26} />
                <span className="min-w-0 flex-1 text-ink">{i.name}</span>
                <span className="text-[11.5px] text-ink-subtle">{i.platform === "ios" ? "iOS" : "Android"}</span>
              </Link>
            ))}
            {!list.length ? <div className="px-2 py-3 text-[13px] text-ink-muted">No app matches “{q}”.</div> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* --------------------------------- disclosure -------------------------------- */

export function MoreNumbers({ title = "All numbers", sub, children }: { title?: string; sub?: string; children: React.ReactNode }) {
  return (
    <details className="group rounded-xl border border-line bg-surface">
      <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3.5 sm:px-5 [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 flex-1">
          <span className="block text-[14px] font-semibold text-ink">{title}</span>
          {sub ? <span className="block text-[12.5px] text-ink-muted">{sub}</span> : null}
        </span>
        <svg width="18" height="18" viewBox="0 0 24 24" className="flex-none text-ink-subtle transition-transform group-open:rotate-180" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
          <path d="M6 9l6 6 6-6" />
        </svg>
      </summary>
      <div className="flex flex-col gap-6 border-t border-line px-3 py-4 sm:px-5 sm:py-5">{children}</div>
    </details>
  );
}

/** A section heading without numbers: what it is, and the one question it answers. */
export function Head({ title, q, right }: { title: string; q?: string; right?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1.5">
      <div className="min-w-0">
        <h2 className="text-[16px] font-semibold tracking-tight text-ink">{title}</h2>
        {q ? <p className="mt-0.5 text-[12.5px] text-ink-muted">{q}</p> : null}
      </div>
      {right}
    </div>
  );
}

/** Horizontal bar with a value on the right (lists of sources, versions, plans). */
export function BarRow({ label, sub, value, frac, color, valueSub, tone }: { label: React.ReactNode; sub?: React.ReactNode; value: React.ReactNode; frac: number; color: string; valueSub?: React.ReactNode; tone?: "good" | "bad" }) {
  return (
    <div className="min-w-0 py-2">
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 text-[13px] text-ink">
          {label}
          {sub ? <span className="ml-1.5 text-[11.5px] text-ink-subtle">{sub}</span> : null}
        </span>
        <span className="whitespace-nowrap text-right text-[13px] font-semibold tabular-nums text-ink">
          {value}
          {valueSub ? <span className={cn("ml-1.5 text-[11.5px] font-medium", tone === "bad" ? "text-red-700" : tone === "good" ? "text-emerald-700" : "text-ink-subtle")}>{valueSub}</span> : null}
        </span>
      </div>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-canvas">
        <i className="block h-full rounded-full" style={{ width: `${Math.max(1.5, Math.min(100, frac * 100))}%`, background: color }} />
      </div>
    </div>
  );
}
