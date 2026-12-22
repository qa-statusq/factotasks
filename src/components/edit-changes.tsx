"use client";

import { LinkedText } from "@/components/ui/rich-text";
import { prettyDate } from "@/components/release-format";
import { cn } from "@/lib/cn";
import type { TaskEditChange } from "@/lib/types";

/** One side of a change: a date, a list (each item; ones only on this side marked), or text. */
function Value({ c, side }: { c: TaskEditChange; side: "from" | "to" }) {
  const v = c[side];
  const empty = <span className="italic text-ink-subtle">None</span>;
  if (v == null || v === "" || (Array.isArray(v) && !v.length)) return empty;
  if (c.kind === "date" && typeof v === "string") return <>{prettyDate(v)}</>;
  if (Array.isArray(v)) {
    const other = new Set((Array.isArray(c[side === "from" ? "to" : "from"]) ? (c[side === "from" ? "to" : "from"] as string[]) : []));
    return (
      <span className="flex flex-wrap gap-1">
        {v.map((x, i) => (
          <span
            key={`${x}-${i}`}
            className={cn(
              "rounded px-1.5 py-0.5 text-[12px] ring-1 ring-inset",
              other.has(x) ? "bg-canvas text-ink-muted ring-line" : side === "to" ? "bg-emerald-50 text-emerald-800 ring-emerald-200" : "bg-red-50 text-red-700 line-through ring-red-200"
            )}
          >
            {x}
          </span>
        ))}
      </span>
    );
  }
  return <span className="whitespace-pre-wrap break-words"><LinkedText text={v} /></span>;
}

/**
 * What an edit changes, field by field: the value now → the value asked for. Long text (a description)
 * is clamped on each side; lists mark what is added (green) or taken out (struck).
 */
export function ChangeTable({ changes, className }: { changes: TaskEditChange[]; className?: string }) {
  if (!changes.length) return null;
  return (
    <div className={cn("overflow-hidden rounded-lg ring-1 ring-line", className)}>
      <div className="hidden grid-cols-[140px_minmax(0,1fr)_minmax(0,1fr)] gap-3 bg-canvas px-3 py-1.5 text-[11px] font-medium uppercase tracking-wide text-ink-subtle sm:grid">
        <span>Field</span>
        <span>Now</span>
        <span>Asked for</span>
      </div>
      <ul className="divide-y divide-line/70">
        {changes.map((c) => (
          <li key={c.field} className="grid grid-cols-1 gap-1 px-3 py-2 text-[13px] sm:grid-cols-[140px_minmax(0,1fr)_minmax(0,1fr)] sm:gap-3">
            <span className="font-medium text-ink">{c.label}</span>
            <span className="min-w-0 text-ink-muted">
              <span className="mr-1 text-[11px] text-ink-subtle sm:hidden">Now:</span>
              <span className={cn(c.field === "description" && "line-clamp-6 block")}>
                <Value c={c} side="from" />
              </span>
            </span>
            <span className="min-w-0 text-ink">
              <span className="mr-1 text-[11px] text-ink-subtle sm:hidden">Asked for:</span>
              <span className={cn(c.field === "description" && "line-clamp-6 block")}>
                <Value c={c} side="to" />
              </span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
