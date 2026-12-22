"use client";

import { useMemo, useState } from "react";
import { openMoment } from "@/components/moment-player";
import Link from "next/link";
import { PageHeader, LoadError, EmptyState } from "@/components/ui/misc";
import { ListSkeleton } from "@/components/ui/skeleton";
import { Dropdown } from "@/components/ui/dropdown";
import { useCachedFetch } from "@/lib/client-cache";
import { useDocumentTitle } from "@/lib/use-document-title";
import { istDate } from "@/lib/time";
import { clockLabel } from "@/lib/ask";
import { IconCheckCircle, IconPlay, IconPresentation, IconSearch } from "@/components/ui/icons";
import type { Decision } from "@/lib/decisions";
import { ShareMomentButton } from "@/components/share-moment";

const GENERAL = "__general__";

/** Every decision heard in the meeting recordings (the ones you may open), by meeting, newest first. */
export default function DecisionsPage() {
  useDocumentTitle("Decisions · FactoTasks");
  const { data, loading, error, refresh } = useCachedFetch<{ decisions: Decision[] }>("/api/decisions");
  const [q, setQ] = useState("");
  const [app, setApp] = useState("");
  const [series, setSeries] = useState("");
  const all = useMemo(() => data?.decisions ?? [], [data]);

  const appOptions = useMemo(() => {
    const names = [...new Set(all.map((d) => d.app).filter((x): x is string => !!x))].sort((a, b) => a.localeCompare(b));
    return [{ value: "", label: "Every app" }, ...names.map((n) => ({ value: n, label: n })), ...(all.some((d) => !d.app) ? [{ value: GENERAL, label: "General" }] : [])];
  }, [all]);
  const seriesOptions = useMemo(() => {
    const names = [...new Set(all.map((d) => d.meeting?.series?.name).filter((x): x is string => !!x))].sort((a, b) => a.localeCompare(b));
    return names.map((n) => ({ value: n, label: n }));
  }, [all]);

  const filtered = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return all.filter((d) => {
      if (app === GENERAL ? d.app : app && d.app !== app) return false;
      if (series && d.meeting?.series?.name !== series) return false;
      if (words.length) {
        const hay = `${d.text} ${d.app ?? ""} ${d.meeting?.title ?? ""}`.toLowerCase();
        if (!words.every((w) => hay.includes(w))) return false;
      }
      return true;
    });
  }, [all, q, app, series]);

  const groups = useMemo(() => {
    const m = new Map<string, { meeting: Decision["meeting"]; items: Decision[] }>();
    for (const d of filtered) {
      const key = d.meeting?.id ?? d.recording_id;
      const g = m.get(key) ?? { meeting: d.meeting, items: [] };
      g.items.push(d);
      m.set(key, g);
    }
    return [...m.values()];
  }, [filtered]);

  return (
    <div className="flex flex-col gap-5 animate-fade-in">
      <PageHeader title="Decisions" description="Everything decided in recorded meetings, in one place. Play any one from the moment it was discussed." />
      {loading && !data ? (
        <ListSkeleton rows={4} />
      ) : error && !data ? (
        <LoadError onRetry={refresh} />
      ) : !all.length ? (
        <EmptyState icon={<IconCheckCircle size={20} />} title="No decisions yet" description="Once a meeting is recorded and its action items are ready, the decisions taken in it show up here." />
      ) : (
        <>
          <div className="grid grid-cols-2 items-center gap-2 sm:flex sm:flex-wrap">
            <div className="relative col-span-2 sm:min-w-[220px] sm:max-w-sm sm:flex-1">
              <IconSearch size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-subtle" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search decisions…" className="h-9 w-full truncate rounded-lg border border-line bg-surface pl-8 pr-3 text-[13px] text-ink placeholder:text-ink-subtle focus:border-brand-400 focus:outline-none" aria-label="Search decisions" />
            </div>
            {appOptions.length > 2 && <Dropdown fit value={app} onChange={setApp} options={appOptions} className="min-w-0 [&>button]:h-9 max-sm:[&>button]:w-full" />}
            {seriesOptions.length > 1 && <Dropdown fit value={series} onChange={setSeries} options={[{ value: "", label: "All series" }, ...seriesOptions]} className="min-w-0 [&>button]:h-9 max-sm:[&>button]:w-full" />}
            <span className="col-span-2 text-[12px] tabular-nums text-ink-subtle sm:ml-auto">
              {filtered.length} decision{filtered.length === 1 ? "" : "s"}
            </span>
          </div>
          {!groups.length ? (
            <EmptyState icon={<IconSearch size={20} />} title="Nothing matches" description="Try other words, or clear the filters." />
          ) : (
            <div className="flex flex-col gap-4">
              {groups.map((g) => (
                <section key={g.meeting?.id ?? g.items[0].recording_id} className="overflow-hidden rounded-xl border border-line bg-surface">
                  <header className="flex items-center gap-3 border-b border-line/80 bg-canvas/50 px-4 py-2.5">
                    <IconPresentation size={15} className="shrink-0 text-ink-subtle" style={g.meeting?.series ? { color: g.meeting.series.color } : undefined} />
                    <h2 className="min-w-0 flex-1 truncate text-[14px] font-semibold text-ink" title={g.meeting?.title}>
                      {g.meeting ? (
                        <Link href={`/meetings/${g.meeting.id}`} className="hover:underline">
                          {g.meeting.title}
                        </Link>
                      ) : (
                        "Meeting"
                      )}
                    </h2>
                    {g.meeting && <span className="shrink-0 text-[12px] tabular-nums text-ink-subtle">{istDate(g.meeting.held_at)}</span>}
                  </header>
                  <ul className="divide-y divide-line/70">
                    {g.items.map((d) => (
                      <li key={d.id} className="flex items-start gap-3 px-4 py-3">
                        <IconCheckCircle size={16} className="mt-0.5 shrink-0 text-emerald-600" />
                        <div className="min-w-0 flex-1">
                          <p className="break-words text-[13.5px] leading-snug text-ink">{d.text}</p>
                          <span className="mt-1 inline-flex max-w-full items-center rounded-md bg-canvas px-1.5 py-0.5 text-[11.5px] font-medium text-ink-muted ring-1 ring-inset ring-line">
                            <span className="truncate">{d.app ?? "General"}</span>
                          </span>
                        </div>
                        <span className="flex shrink-0 flex-col items-end gap-1.5 sm:flex-row sm:items-center">
                        <ShareMomentButton m={{ recordingId: d.recording_id, at: d.at ?? 0, title: d.text }} className="order-2 sm:order-none" />
                        <button
                          type="button"
                          onClick={() => openMoment(d.recording_id, d.at === null ? null : d.at)}
                          className="tap inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 text-[12px] font-medium text-ink-muted hover:border-ink/20 hover:text-ink"
                          title={d.at !== null ? "Play from where this was discussed" : "Play the recording"}
                        >
                          <IconPlay size={12} />
                          <span className="tabular-nums">{d.at !== null ? clockLabel(d.at) : "Play"}</span>
                        </button>
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
