"use client";

import { EmptyState } from "@/components/ui/misc";
import { IconAnalytics } from "@/components/ui/icons";
import { rupees, pctChange } from "@/lib/insights/format";
import type { Agg } from "@/lib/insights/report";
import { Cnt, Delta, V, type Col, type Row } from "./kit";

export function NotSetUp({ admin, reason }: { admin: boolean; reason?: string }) {
  return (
    <div className="px-4 py-12">
      <EmptyState
        icon={<IconAnalytics size={20} />}
        title="Insights isn't connected yet"
        description={
          admin
            ? `${reason ?? "This server can't read the revenue ledger yet."} Insights reuses the ledger's own access (no second sign-in): give this backend the ledger's secrets, then reload.`
            : "An admin needs to connect the app numbers first."
        }
      />
    </div>
  );
}

export type Labels = { D: string; N: string; P1: string; P2: string };
export type FnT = ({ k }: { k: string }) => React.ReactNode;

export function scoreCols(L: Labels, current: boolean, forecast: boolean, money: boolean): Col[] {
  return [
    { h: "Metric", label: "Metric" },
    { h: L.D, label: L.D },
    { h: L.N, label: L.N },
    ...(current ? [{ h: `${L.P1}, full`, label: `${L.P1}, full` }] : []),
    { h: `${L.P2}, full`, label: `${L.P2}, full` },
    ...(forecast && money ? [{ h: "Forecast", label: "Month forecast" }] : []),
  ];
}

/** One scorecard line: this period with its change, last period, the full months, and the forecast. */
export function scoreRow(key: string, name: React.ReactNode, w: { D: Agg; N: Agg; P1: Agg; P2: Agg }, val: (a: Agg) => number | null, fmt: (x: number) => string, o: { current: boolean; forecast: number | null; money: boolean; cost?: boolean; pts?: boolean; fc?: boolean; cnt?: (a: Agg) => string }): Row {
  const d = val(w.D);
  const n = val(w.N);
  const show = (x: number | null) => (x == null ? <span className="text-ink-subtle">—</span> : fmt(x));
  const fcVal = o.fc && o.forecast && d != null ? d * o.forecast : null;
  return {
    key,
    cells: [
      name,
      <>
        <V>{show(d)}</V>
        {o.cnt ? <Cnt>{o.cnt(w.D)}</Cnt> : null}
        <Delta a={d} b={n} fmt={fmt} cost={o.cost} pts={o.pts} />
      </>,
      <>
        {show(n)}
        {o.cnt ? <Cnt>{o.cnt(w.N)}</Cnt> : null}
      </>,
      ...(o.current ? [show(val(w.P1))] : []),
      show(val(w.P2)),
      ...(o.forecast && o.money
        ? [
            fcVal == null ? (
              <span className="text-ink-subtle">—</span>
            ) : (
              <>
                <V>{rupees(fcVal)}</V>
                <Cnt>{(() => {
                  const p = pctChange(fcVal, val(w.P1) ?? 0);
                  return p == null ? "" : `${p >= 0 ? "+" : "−"}${Math.abs(p).toFixed(0)}% vs ${"last month"}`;
                })()}</Cnt>
              </>
            ),
          ]
        : []),
    ],
  };
}

export function crashFree(x: { users: number; crashed: number }) {
  return x.users ? 100 - (x.crashed / x.users) * 100 : null;
}

