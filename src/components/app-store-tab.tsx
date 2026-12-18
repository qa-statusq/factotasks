"use client";

import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { LoadError, EmptyState, StatCard } from "@/components/ui/misc";
import { ListSkeleton } from "@/components/ui/skeleton";
import { PlatformGlyph } from "@/components/ui/task-chips";
import { useToast } from "@/components/ui/toast";
import { useSession } from "@/components/providers/session-provider";
import { useTaskComposer } from "@/components/task-composer";
import { useCachedFetch, mutate } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { fmtDateTime } from "@/lib/time";
import { cn } from "@/lib/cn";
import { IconAlert, IconPlus, IconRefresh, IconX } from "@/components/ui/icons";
import type { AppOverview } from "@/lib/types";
import type { StorePack, StoreReview, StoreVersion } from "@/app/api/apps/[id]/store/route";
import { fmtYmd } from "@/lib/time";

const pct = (x: number | null) => (x == null ? "—" : `${(x * 100).toFixed(2)}%`);
const avg = (x: number | null) => (x == null ? "—" : x.toFixed(1));

function Stars({ n, size = 12 }: { n: number; size?: number }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-px" aria-label={`${n} of 5 stars`}>
      {[1, 2, 3, 4, 5].map((i) => (
        <svg key={i} width={size} height={size} viewBox="0 0 24 24" className={i <= n ? (n <= 2 ? "fill-red-500" : n === 3 ? "fill-amber-500" : "fill-emerald-500") : "fill-line"} aria-hidden>
          <path d="M12 2.5l2.9 6 6.6.8-4.9 4.6 1.3 6.6L12 17.3l-5.9 3.2 1.3-6.6L2.5 9.3l6.6-.8z" />
        </svg>
      ))}
    </span>
  );
}

/** The app page's Store tab: what users say (both stores) and how stable each Android version is. */
export function StoreTab({ app }: { app: AppOverview }) {
  const { isAdmin } = useSession();
  const { toast } = useToast();
  const composer = useTaskComposer();
  const url = `/api/apps/${app.id}/store`;
  const { data, loading, error, refresh } = useCachedFetch<StorePack>(url);
  const [rating, setRating] = useState<"all" | "low" | "high">("all");
  const [platform, setPlatform] = useState<"all" | "android" | "ios">("all");
  const [topic, setTopic] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [open, setOpen] = useState<Set<string>>(new Set());

  const shown = useMemo(() => {
    let r = data?.reviews ?? [];
    if (rating === "low") r = r.filter((x) => x.rating <= 2);
    if (rating === "high") r = r.filter((x) => x.rating >= 4);
    if (platform !== "all") r = r.filter((x) => x.platform === platform);
    if (topic) r = r.filter((x) => x.topic === topic);
    return r.slice(0, 120);
  }, [data, rating, platform, topic]);

  const sync = async () => {
    setSyncing(true);
    const r = await postJson<{ reviews?: number; vitals?: number; play?: string | null; error?: string }>(url, {}, "POST", 75_000);
    setSyncing(false);
    if (!r.ok) {
      // A dropped line doesn't mean the sync failed: the server keeps going. Show whatever it saved.
      mutate(url);
      refresh();
      return toast(r.status === 0 ? "Still syncing — the numbers will update in a minute" : r.data?.error || "Couldn't sync", r.status === 0 ? "info" : "error");
    }
    const d = r.data!;
    toast(d.play === "no_access" ? "Play Console hasn't given the panel access yet — App Store reviews were read" : `${d.reviews ?? 0} new review${d.reviews === 1 ? "" : "s"}${d.vitals ? ", vitals updated" : ""}`, d.play === "no_access" ? "error" : "success");
    mutate(url);
    refresh();
  };

  /** A fix task for the app's next version (when it is for that platform), the users' words in the description. */
  const makeTask = (title: string, list: StoreReview[], plat?: "android" | "ios") => {
    const next = app.next_release && (!plat || app.next_release.platform === plat) ? app.next_release : null;
    const quotes = list.slice(0, 5).map((r) => `- ${"★".repeat(r.rating)} ${r.version ? `(v${r.version}) ` : ""}"${(r.body ?? "").replace(/\s+/g, " ").slice(0, 220)}"`);
    composer.open({
      app_id: app.id,
      platform: next?.platform ?? plat ?? null,
      release_id: next?.id ?? null,
      type: "bug",
      title: title.slice(0, 120),
      description: [`From store reviews (${list.length}):`, ...quotes].join("\n"),
    });
  };

  if (loading && !data) return <ListSkeleton rows={4} />;
  if (error && !data) return <LoadError title="Couldn't load store data" onRetry={refresh} />;
  if (!data) return null;
  const s = data.summary;
  const android = data.versions.find((v) => v.platform === "android" && (v.crash != null || v.anr != null));
  const notice = !data.platforms.android && !data.platforms.ios ? "This app has no store link yet — add the Play package name or the App Store link in Edit." : data.platforms.android && !data.setup.play ? "Google Play isn't connected (no service account)." : data.platforms.android && data.last_sync?.play === "no_access" ? "Google Play reviews and crash rates need access: in Play Console → Users and permissions, invite the panel's service account with “View app information” and “Reply to reviews” for this app." : data.platforms.ios && !data.setup.ios_link ? "Add the App Store link (with its id…) in Edit to read iOS reviews." : null;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex min-w-0 items-center gap-3">
        <p className="min-w-0 flex-1 truncate text-[12.5px] text-ink-subtle" title="Reviews, crash and ANR rates are read once a day, from 8:00 AM IST. Google reports crash rates 1–2 days late.">{data.last_sync ? `Synced ${fmtDateTime(data.last_sync.at)} · updates by itself every morning from 8:00 AM` : "Not synced yet — it updates by itself every morning from 8:00 AM"}</p>
        {isAdmin && (
          <Button variant="secondary" size="sm" onClick={() => void sync()} disabled={syncing}>
            <IconRefresh size={14} className={syncing ? "animate-spin" : undefined} /> <span className="max-[400px]:sr-only">{syncing ? "Syncing…" : "Sync now"}</span>
          </Button>
        )}
      </div>
      {notice && (
        <p className="flex items-start gap-2 rounded-xl border border-amber-300/60 bg-amber-50 px-3.5 py-2.5 text-[12.5px] text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
          <IconAlert size={14} className="mt-0.5 shrink-0" /> <span className="min-w-0">{notice}</span>
        </p>
      )}

      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <StatCard label="Rating" value={s.avg == null ? "—" : `${avg(s.avg)} ★`} hint={`${s.count} review${s.count === 1 ? "" : "s"}`} />
        <StatCard label="Last 30 days" value={s.avg30 == null ? "—" : `${avg(s.avg30)} ★`} hint={`${s.last30} review${s.last30 === 1 ? "" : "s"}`} />
        <StatCard label="Crash rate" value={pct(android?.crash ?? null)} hint={android ? `Android ${android.version_name}` : "Android vitals"} />
        <StatCard label="ANR rate" value={pct(android?.anr ?? null)} hint={android ? `Android ${android.version_name}` : "Android vitals"} />
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
        <section className="flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-surface p-4">
          <h3 className="text-[13px] font-semibold text-ink">What users talk about</h3>
          {data.topics.length ? (
            <ul className="flex flex-col gap-1">
              {data.topics.map((t) => (
                <li key={t.topic} className="flex min-w-0 items-center gap-2">
                  <button type="button" onClick={() => setTopic(topic === t.topic ? null : t.topic)} className={cn("flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors", topic === t.topic ? "bg-ink/[0.06]" : "hover:bg-ink/[0.03]")}>
                    <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{t.topic}</span>
                    {t.low > 0 && <span className="shrink-0 rounded-full bg-red-50 px-1.5 text-[11px] font-semibold tabular-nums text-red-700 dark:bg-red-500/15 dark:text-red-300">{t.low} low</span>}
                    <span className="w-8 shrink-0 text-right text-[12px] tabular-nums text-ink-subtle">{t.count}</span>
                  </button>
                  {t.low > 0 && (
                    <button type="button" title="Make a task from these reviews" onClick={() => makeTask(`Store reviews: ${t.topic}`, data.reviews.filter((r) => r.topic === t.topic && r.rating <= 3))} className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-ink-subtle hover:bg-ink/[0.05] hover:text-ink">
                      <IconPlus size={14} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[12.5px] text-ink-muted">Topics appear once reviews are read.</p>
          )}
          <div className="mt-1 flex flex-col gap-1 border-t border-line pt-3">
            {[5, 4, 3, 2, 1].map((n) => {
              const c = s.stars[n - 1];
              return (
                <div key={n} className="flex items-center gap-2 text-[12px]">
                  <span className="w-3 shrink-0 tabular-nums text-ink-subtle">{n}</span>
                  <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-line/70">
                    <span className={cn("block h-full rounded-full", n <= 2 ? "bg-red-500" : n === 3 ? "bg-amber-500" : "bg-emerald-500")} style={{ width: s.count ? `${(c / s.count) * 100}%` : 0 }} />
                  </span>
                  <span className="w-8 shrink-0 text-right tabular-nums text-ink-subtle">{c}</span>
                </div>
              );
            })}
          </div>
        </section>

        <VersionTables versions={data.versions} />
      </div>

      <section className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="mr-auto text-[13px] font-semibold text-ink">Reviews</h3>
          {topic && (
            <button type="button" onClick={() => setTopic(null)} className="inline-flex max-w-[12rem] items-center gap-1 rounded-full border border-line bg-surface px-2.5 py-1 text-[12px] text-ink">
              <span className="truncate">{topic}</span> <IconX size={11} className="shrink-0" />
            </button>
          )}
          {data.platforms.android && data.platforms.ios && <Segmented size="sm" value={platform} onChange={setPlatform} options={[{ value: "all", label: "Both" }, { value: "android", label: "Android" }, { value: "ios", label: "iOS" }]} aria-label="Store" />}
          <Segmented size="sm" value={rating} onChange={setRating} options={[{ value: "all", label: "All" }, { value: "low", label: "1–2 ★" }, { value: "high", label: "4–5 ★" }]} aria-label="Rating" />
        </div>
        {shown.length ? (
          <ul className="overflow-hidden rounded-xl border border-line bg-surface">
            {shown.map((r) => {
              const long = (r.body?.length ?? 0) > 240;
              const expanded = open.has(r.id);
              return (
                <li key={r.id} className="group flex min-w-0 flex-col gap-1 border-b border-line/70 px-4 py-3 last:border-b-0">
                  <div className="flex min-w-0 items-center gap-2 text-[12px] text-ink-subtle">
                    <Stars n={r.rating} />
                    {r.topic && <span className="min-w-0 truncate rounded-full bg-ink/[0.05] px-2 text-[11.5px] text-ink-muted">{r.topic}</span>}
                    <span className="ml-auto inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
                      <PlatformGlyph platform={r.platform} size={12} />
                      {r.version && <span className="hidden sm:inline">v{r.version} ·</span>}
                      {r.reviewed_at ? fmtDateTime(r.reviewed_at) : ""}
                    </span>
                    {r.rating <= 3 && (
                      <button type="button" title="Make a task from this review" onClick={() => makeTask(r.topic ? `Store review: ${r.topic}` : "Store review", [r], r.platform)} className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-ink-subtle hover:bg-ink/[0.05] hover:text-ink sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100">
                        <IconPlus size={13} />
                      </button>
                    )}
                  </div>
                  {r.body ? (
                    <p className={cn("whitespace-pre-line break-words text-[13px] leading-relaxed text-ink", long && !expanded && "line-clamp-3")}>{r.body}</p>
                  ) : (
                    <p className="text-[12.5px] italic text-ink-subtle">Rating only</p>
                  )}
                  <div className="flex min-w-0 items-center gap-2 text-[11.5px] text-ink-subtle">
                    {r.author && <span className="min-w-0 truncate">{r.author}</span>}
                    {long && (
                      <button type="button" className="shrink-0 font-medium text-ink-muted hover:text-ink" onClick={() => setOpen((o) => new Set(expanded ? [...o].filter((x) => x !== r.id) : [...o, r.id]))}>
                        {expanded ? "Less" : "More"}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <EmptyState title={data.summary.count ? "No review matches" : "No reviews yet"} description={data.summary.count ? "Try another filter." : "They appear here after the daily sync."} />
        )}
      </section>
    </div>
  );
}

/* Google Play's "bad behaviour" limits (user-perceived, all devices): above them Play shows the app less. */
const CRASH_BAD = 0.0109;
const ANR_BAD = 0.0047;
/** Newest first by the version's own numbers (4.4.10 after 4.4.9), then by release day. */
const byVersion = (a: StoreVersion, b: StoreVersion) => {
  const pa = a.version_name.split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = b.version_name.split(/[^0-9]+/).filter(Boolean).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pb[i] ?? 0) !== (pa[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
  return (b.released_at ?? "").localeCompare(a.released_at ?? "");
};
const compact = (n: number) => (n >= 100_000 ? `${(n / 100_000).toFixed(n >= 1_000_000 ? 0 : 1)} lakh` : n.toLocaleString("en-IN"));

/** "By version": one table per store — Android with crash / ANR rates, iOS with ratings (Apple shares no crash rates here). */
export function VersionTables({ versions }: { versions: StoreVersion[] }) {
  const android = versions.filter((v) => v.platform === "android").sort(byVersion);
  const ios = versions.filter((v) => v.platform === "ios").sort(byVersion);
  const head = "px-3 py-2 text-[11.5px] font-medium text-ink-subtle whitespace-nowrap";
  const rate = (x: number | null, bad: number, alerted = false) => (
    <td className={cn("whitespace-nowrap px-3 py-2.5 text-right tabular-nums", x == null ? "text-ink-subtle" : alerted || x > bad ? "font-semibold text-red-700 dark:text-red-400" : x > bad / 2 ? "text-amber-700 dark:text-amber-400" : "text-ink")}>{pct(x)}</td>
  );
  const versionCell = (v: StoreVersion) => (
    <td className="min-w-[8.5rem] max-w-0 py-2.5 pl-4 pr-3">
      <span className="flex min-w-0 items-center gap-1.5">
        <span data-nowrap className="truncate font-semibold text-ink">{v.version_name}</span>
        {v.alerted && <IconAlert size={12} className="shrink-0 text-red-600" aria-label="Less stable than the version before" />}
      </span>
      <span data-nowrap className="block truncate text-[11.5px] text-ink-subtle">
        {v.released_at ? fmtYmd(v.released_at.slice(0, 10)) : "Not dated"}
        {v.build_number ? ` · code ${v.build_number}` : ""}
      </span>
    </td>
  );
  const ratingCell = (v: StoreVersion) => (
    <td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums">{v.avg == null ? <span className="text-ink-subtle">—</span> : <><span className="text-ink">{avg(v.avg)} ★</span> <span className="text-ink-subtle">({v.reviews})</span></>}</td>
  );
  if (!versions.length)
    return (
      <section className="min-w-0 rounded-xl border border-line bg-surface p-4">
        <h3 className="text-[13px] font-semibold text-ink">By version</h3>
        <p className="mt-1 text-[12.5px] text-ink-muted">No released version yet.</p>
      </section>
    );
  return (
    <section className="flex min-w-0 flex-col gap-3">
      {android.length > 0 && (
        <div className="min-w-0 overflow-hidden rounded-xl border border-line bg-surface">
          <div className="flex min-w-0 items-center gap-2 px-4 pt-3.5">
            <PlatformGlyph platform="android" size={14} />
            <h3 className="text-[13px] font-semibold text-ink">Android versions</h3>
            <span className="ml-auto truncate text-[11.5px] text-ink-subtle">Google Play · last 3 weeks</span>
          </div>
          <div className="overflow-x-auto overscroll-x-contain">
            <table className="mt-1 w-full min-w-[520px] text-[12.5px]">
              <thead>
                <tr className="text-left">
                  <th className={cn(head, "pl-4")}>Version</th>
                  <th className={cn(head, "text-right")}>Rating</th>
                  <th className={cn(head, "text-right")} title="Share of daily users who saw the app crash">Crash rate</th>
                  <th className={cn(head, "text-right")} title="Share of daily users who saw 'App not responding'">ANR rate</th>
                  <th className={cn(head, "pr-4 text-right")} title="Average people a day who opened this version (Google Play)">Daily users</th>
                </tr>
              </thead>
              <tbody>
                {android.map((v) => (
                  <tr key={v.id} className="border-t border-line/70">
                    {versionCell(v)}
                    {ratingCell(v)}
                    {rate(v.crash, CRASH_BAD, v.alerted)}
                    {rate(v.anr, ANR_BAD)}
                    <td className="whitespace-nowrap py-2.5 pl-3 pr-4 text-right tabular-nums text-ink-muted">{v.daily_users ? compact(v.daily_users) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="border-t border-line/70 px-4 py-2.5 text-[11.5px] leading-relaxed text-ink-subtle">
            Crash / ANR rate = share of that day&apos;s users who hit a crash or &quot;App not responding&quot;. Red = above Google&apos;s limit (1.09% / 0.47%), where Play starts showing the app less. Daily users = people a day on that version. No numbers = too few users yet, or Google hasn&apos;t reported it (1–2 days behind).
          </p>
        </div>
      )}
      {ios.length > 0 && (
        <div className="min-w-0 overflow-hidden rounded-xl border border-line bg-surface">
          <div className="flex min-w-0 items-center gap-2 px-4 pt-3.5">
            <PlatformGlyph platform="ios" size={14} />
            <h3 className="text-[13px] font-semibold text-ink">iOS versions</h3>
            <span className="ml-auto truncate text-[11.5px] text-ink-subtle">App Store reviews</span>
          </div>
          <table className="mt-1 w-full text-[12.5px]">
            <thead>
              <tr className="text-left">
                <th className={cn(head, "pl-4")}>Version</th>
                <th className={cn(head, "pr-4 text-right")}>Rating</th>
              </tr>
            </thead>
            <tbody>
              {ios.map((v) => (
                <tr key={v.id} className="border-t border-line/70">
                  {versionCell(v)}
                  {ratingCell(v)}
                </tr>
              ))}
            </tbody>
          </table>
          <p className="border-t border-line/70 px-4 py-2.5 text-[11.5px] text-ink-subtle">Apple doesn&apos;t share crash rates outside App Store Connect, so iOS shows ratings only.</p>
        </div>
      )}
    </section>
  );
}
