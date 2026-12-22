import { Tick } from "@/components/ui/motion";
import { PLATFORM_META, taskRef } from "@/lib/domain";
import type { Release } from "@/lib/types";

const SHOWN = 8;

/** A version was marked released here just now: the line runs to Live, then what it shipped appears. */
export function ReleaseLive({ release: r }: { release: Release }) {
  const shipped = (r.tasks ?? []).filter((t) => t.released_at);
  return (
    <section className="rounded-xl border border-emerald-200 bg-surface p-4">
      <p className="break-words text-[14px] font-semibold text-ink">
        {r.app?.name ? `${r.app.name} ` : ""}
        {r.version_name} is live on {PLATFORM_META[r.platform].label}
      </p>
      <div className="relative mt-4 grid grid-cols-3 text-center text-[12.5px] text-ink-muted">
        <span className="absolute left-[16.66%] top-2.5 h-[3px] w-2/3 rounded-full bg-line" />
        <span className="live-line absolute left-[16.66%] top-2.5 h-[3px] w-2/3 rounded-full bg-emerald-600" />
        {["Planned", "Testing", "Live"].map((s) => (
          <span key={s} className={`relative flex flex-col items-center gap-1.5 ${s === "Live" ? "font-semibold text-emerald-700" : ""}`}>
            <span className={`flex h-[23px] w-[23px] items-center justify-center rounded-full bg-emerald-600 text-surface ${s === "Live" ? "live-dot" : ""}`}>
              <Tick size={13} />
            </span>
            {s}
          </span>
        ))}
      </div>
      {shipped.length > 0 && (
        <div className="mt-4 flex flex-wrap gap-1.5">
          {shipped.slice(0, SHOWN).map((t, i) => (
            <span key={t.id} className="live-chip break-words rounded-lg bg-emerald-50 px-2.5 py-1 text-[12.5px] font-medium text-emerald-800" style={{ "--n": i } as React.CSSProperties}>
              {taskRef(t.number)} {t.title}
            </span>
          ))}
          {shipped.length > SHOWN && (
            <span className="live-chip px-1 py-1 text-[12.5px] text-ink-muted" style={{ "--n": SHOWN } as React.CSSProperties}>
              and {shipped.length - SHOWN} more
            </span>
          )}
        </div>
      )}
    </section>
  );
}
