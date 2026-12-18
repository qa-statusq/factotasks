"use client";

import { Suspense, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { PageHeader, LoadError, EmptyState, Breadcrumb } from "@/components/ui/misc";
import { ListSkeleton } from "@/components/ui/skeleton";
import { Dropdown } from "@/components/ui/dropdown";
import { StatusBadge } from "@/components/ui/task-chips";
import { useCachedFetch } from "@/lib/client-cache";
import { useDocumentTitle } from "@/lib/use-document-title";
import { fmtYmd } from "@/lib/time";
import { cn } from "@/lib/cn";
import { PLATFORM_META, TYPE_META, type TaskStatus, type TaskType } from "@/lib/domain";
import { IconArrowRight, IconChevronDown, IconRocket } from "@/components/ui/icons";
import type { AppOverview } from "@/lib/types";
import type { CompareTask, CompareVersion } from "@/app/api/releases/compare/route";

/** The groups the changes are shown in: what users notice first, then the rest. */
const GROUPS: { key: string; label: string; types: string[] }[] = [
  { key: "feature", label: "New features", types: ["feature"] },
  { key: "bug", label: "Fixes", types: ["bug"] },
  { key: "improvement", label: "Improvements", types: ["improvement", "design"] },
  { key: "other", label: "Other work", types: ["qa", "release", "research", "marketing", "other"] },
];

export default function CompareVersionsPage() {
  return (
    <Suspense fallback={<ListSkeleton rows={5} />}>
      <CompareScreen />
    </Suspense>
  );
}

function CompareScreen() {
  useDocumentTitle("Compare versions · FactoTasks");
  const sp = useSearchParams();
  const { data: appsData } = useCachedFetch<{ apps: AppOverview[] }>("/api/apps");
  const apps = useMemo(() => (appsData?.apps ?? []).filter((a) => a.status !== "archived" && (a.has_android || a.has_ios)), [appsData]);
  const [appId, setAppId] = useState(sp.get("app") ?? "");
  const app = apps.find((a) => a.id === appId) ?? apps[0];
  const platforms = app ? ([app.has_android && "android", app.has_ios && "ios"].filter(Boolean) as ("android" | "ios")[]) : [];
  const [platformPick, setPlatform] = useState<"android" | "ios" | "">((sp.get("platform") as "android" | "ios") || "");
  const platform = platforms.includes(platformPick as "android") ? (platformPick as "android" | "ios") : platforms[0];

  const { data, loading, error, refresh } = useCachedFetch<{ versions: CompareVersion[] }>(app && platform ? `/api/releases/compare?app=${app.id}&platform=${platform}` : null);
  const versions = useMemo(() => data?.versions ?? [], [data]);
  const [fromId, setFromId] = useState(sp.get("from") ?? "");
  const [toId, setToId] = useState(sp.get("to") ?? "");

  // Default: the newest released version against the one before it.
  const shipped = versions.filter((v) => v.released);
  const defTo = shipped[shipped.length - 1] ?? versions[versions.length - 1];
  const defFrom = shipped.length > 1 ? shipped[shipped.length - 2] : versions[0];
  const fromIdx = Math.max(0, versions.findIndex((v) => v.id === (versions.some((x) => x.id === fromId) ? fromId : defFrom?.id)));
  const toIdx = Math.max(0, versions.findIndex((v) => v.id === (versions.some((x) => x.id === toId) ? toId : defTo?.id)));
  const lo = Math.min(fromIdx, toIdx);
  const hi = Math.max(fromIdx, toIdx);
  const from = versions[lo];
  const to = versions[hi];
  // Everything after "from" up to and including "to".
  const span = useMemo(() => (from && to && hi > lo ? versions.slice(lo + 1, hi + 1) : []), [versions, from, to, lo, hi]);

  useEffect(() => {
    if (!app || !platform) return;
    const q = new URLSearchParams({ app: app.id, platform, ...(from ? { from: from.id } : {}), ...(to ? { to: to.id } : {}) });
    window.history.replaceState(null, "", `/releases/compare?${q}`);
  }, [app, platform, from, to]);

  const tasks = useMemo(() => {
    const seen = new Map<string, CompareTask & { version: string }>();
    for (const v of span) for (const t of v.tasks) if (!seen.has(t.id)) seen.set(t.id, { ...t, version: v.version_name });
    return [...seen.values()];
  }, [span]);
  const people = useMemo(() => new Set(tasks.flatMap((t) => t.people)).size, [tasks]);
  const countOf = (types: string[]) => tasks.filter((t) => types.includes(t.type)).length;
  const versionOptions = versions.map((v) => ({ value: v.id, label: `${v.version_name}${v.released ? "" : " · not live"}` }));

  return (
    <div className="flex flex-col gap-5 animate-fade-in">
      <Breadcrumb items={[{ label: "Releases", href: "/releases" }, { label: "Compare versions" }]} />
      <PageHeader title="Compare versions" description="Pick two versions of an app: everything that shipped between them, in one list." className="-mt-2" />

      <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
        <Dropdown fit value={app?.id ?? ""} onChange={(v) => { setAppId(v); setFromId(""); setToId(""); }} options={apps.map((a) => ({ value: a.id, label: a.name }))} placeholder="App" className="col-span-2 min-w-0 sm:col-span-1 [&>button]:h-9 max-sm:[&>button]:w-full" />
        {platforms.length > 1 && (
          <Dropdown fit value={platform ?? ""} onChange={(v) => { setPlatform(v as "android" | "ios"); setFromId(""); setToId(""); }} options={platforms.map((p) => ({ value: p, label: PLATFORM_META[p].label }))} className="col-span-2 min-w-0 sm:col-span-1 [&>button]:h-9 max-sm:[&>button]:w-full" />
        )}
        {versions.length > 1 && (
          <div className="col-span-2 flex min-w-0 items-center gap-2">
            <Dropdown fit value={from?.id ?? ""} onChange={setFromId} options={versionOptions} className="min-w-0 flex-1 sm:flex-none [&>button]:h-9 [&>button]:w-full" />
            <IconArrowRight size={15} className="shrink-0 text-ink-subtle" />
            <Dropdown fit value={to?.id ?? ""} onChange={setToId} options={versionOptions} className="min-w-0 flex-1 sm:flex-none [&>button]:h-9 [&>button]:w-full" />
          </div>
        )}
      </div>

      {!apps.length && appsData ? (
        <EmptyState icon={<IconRocket size={20} />} title="No apps to compare" description="Apps with an Android or iOS version show here." />
      ) : loading && !data ? (
        <ListSkeleton rows={5} />
      ) : error && !data ? (
        <LoadError onRetry={refresh} />
      ) : versions.length < 2 ? (
        <EmptyState icon={<IconRocket size={20} />} title="Not enough versions yet" description="Compare needs at least two versions of this app on this platform." />
      ) : !span.length ? (
        <EmptyState icon={<IconRocket size={20} />} title="Pick two different versions" description="Choose an older version on the left and a newer one on the right." />
      ) : (
        <>
          <div className="flex min-w-0 items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3">
            <VersionPill v={from!} />
            <IconArrowRight size={16} className="shrink-0 text-ink-subtle" />
            <VersionPill v={to!} />
            <span className="ml-auto hidden shrink-0 text-[12px] text-ink-subtle sm:inline">
              {span.length} version{span.length === 1 ? "" : "s"} · {fmtYmd(from!.day, { year: true })} → {fmtYmd(to!.day, { year: true })}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            <Stat label="Versions" value={span.length} />
            <Stat label="Features" value={countOf(["feature"])} />
            <Stat label="Fixes" value={countOf(["bug"])} />
            <Stat label="Improvements" value={countOf(["improvement", "design"])} />
            <Stat label="People" value={people} className="col-span-2 sm:col-span-1" />
          </div>

          {GROUPS.map((g) => {
            const list = tasks.filter((t) => g.types.includes(t.type));
            if (!list.length) return null;
            return (
              <section key={g.key} className="overflow-hidden rounded-xl border border-line bg-surface">
                <header className="flex items-center gap-2 border-b border-line/80 bg-canvas/50 px-4 py-2.5">
                  <h2 className="min-w-0 flex-1 truncate text-[14px] font-semibold text-ink">{g.label}</h2>
                  <span className="shrink-0 text-[12px] tabular-nums text-ink-subtle">{list.length}</span>
                </header>
                <ul className="divide-y divide-line/70">
                  {list.map((t) => (
                    <li key={t.id}>
                      <Link href={`/tasks/${t.id}`} className="flex min-w-0 items-start gap-3 px-4 py-2.5 hover:bg-canvas/60">
                        <span className="mt-px shrink-0 text-[12px] font-semibold tabular-nums text-ink-subtle">T-{t.number}</span>
                        <span className="min-w-0 flex-1">
                          <span className="line-clamp-2 break-words text-[13.5px] leading-snug text-ink">{t.title}</span>
                          <span className="mt-0.5 block truncate text-[12px] text-ink-subtle">
                            {TYPE_META[t.type as TaskType]?.label ?? "Other"} · {t.version}
                            {t.people.length ? ` · ${t.people.join(", ")}` : ""}
                          </span>
                        </span>
                        <StatusBadge status={t.status as TaskStatus} className="mt-px shrink-0" />
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
          {!tasks.length && <EmptyState icon={<IconRocket size={20} />} title="No tasks in these versions" description="None of the versions in between had tasks linked to them." />}

          {span.some((v) => v.store_notes) && (
            <section className="overflow-hidden rounded-xl border border-line bg-surface">
              <header className="border-b border-line/80 bg-canvas/50 px-4 py-2.5">
                <h2 className="truncate text-[14px] font-semibold text-ink">What users were told</h2>
              </header>
              <div className="divide-y divide-line/70">
                {[...span].reverse().filter((v) => v.store_notes).map((v) => (
                  <StoreNotes key={v.id} v={v} />
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}

function VersionPill({ v }: { v: CompareVersion }) {
  return (
    <span className="flex min-w-0 flex-col">
      <span className="truncate text-[15px] font-bold tabular-nums text-ink">{v.version_name}</span>
      <span className="truncate text-[11.5px] text-ink-subtle">{v.released ? `Live ${fmtYmd(v.day, { year: true })}` : "Not live yet"}</span>
    </span>
  );
}

function Stat({ label, value, className }: { label: string; value: number; className?: string }) {
  return (
    <div className={cn("min-w-0 rounded-xl border border-line bg-surface px-3.5 py-2.5", className)}>
      <div className="truncate text-[12px] font-medium text-ink-muted">{label}</div>
      <div className="mt-1 text-[22px] font-bold leading-none tabular-nums text-ink">{value}</div>
    </div>
  );
}

function StoreNotes({ v }: { v: CompareVersion }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="px-4 py-2.5">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full min-w-0 items-center gap-2 text-left" aria-expanded={open}>
        <span className="min-w-0 flex-1 truncate text-[13.5px] font-semibold text-ink">{v.version_name}</span>
        <span className="shrink-0 text-[12px] text-ink-subtle">{fmtYmd(v.day, { year: true })}</span>
        <IconChevronDown size={14} className={cn("shrink-0 text-ink-subtle transition-transform", open && "rotate-180")} />
      </button>
      {open && <p className="mt-2 whitespace-pre-line break-words text-[13px] leading-relaxed text-ink-muted">{v.store_notes}</p>}
    </div>
  );
}
