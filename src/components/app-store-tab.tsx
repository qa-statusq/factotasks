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
import type { StorePack, StoreReview } from "@/app/api/apps/[id]/store/route";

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
    const r = await postJson<{ reviews?: number; vitals?: number; play?: string | null; error?: string }>(url, {});
    setSyncing(false);
    if (!r.ok) return toast(r.data?.error || "Couldn't sync", "error");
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
        <p className="min-w-0 flex-1 truncate text-[12.5px] text-ink-subtle">{data.last_sync ? `Synced ${fmtDateTime(data.last_sync.at)} · daily` : "Not synced yet — it happens daily after 08:00"}</p>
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

        <section className="min-w-0 rounded-xl border border-line bg-surface">
          <h3 className="px-4 pt-4 text-[13px] font-semibold text-ink">By version</h3>
          {data.versions.length ? (
            <div className="overflow-x-auto overscroll-x-contain">
              <table className="w-full min-w-[440px] text-[12.5px]">
                <thead>
                  <tr className="text-left text-[11.5px] text-ink-subtle">
                    <th className="px-4 py-2 font-medium">Version</th>
                    <th className="px-2 py-2 text-right font-medium">Rating</th>
                    <th className="px-2 py-2 text-right font-medium">Crashes</th>
                    <th className="px-2 py-2 text-right font-medium">ANRs</th>
                    <th className="px-4 py-2 text-right font-medium">Users</th>
                  </tr>
                </thead>
                <tbody>
                  {data.versions.map((v) => (
                    <tr key={v.id} className="border-t border-line/70">
                      <td className="max-w-0 px-4 py-2">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <PlatformGlyph platform={v.platform} size={13} />
                          <span className="truncate font-medium text-ink">{v.version_name}</span>
                          {v.alerted && <IconAlert size={12} className="shrink-0 text-red-600" aria-label="Less stable than the version before" />}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums text-ink-muted">{v.avg == null ? "—" : `${avg(v.avg)} ★ · ${v.reviews}`}</td>
                      <td className={cn("whitespace-nowrap px-2 py-2 text-right tabular-nums", v.alerted ? "font-semibold text-red-700 dark:text-red-400" : "text-ink-muted")}>{v.platform === "ios" ? "—" : pct(v.crash)}</td>
                      <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums text-ink-muted">{v.platform === "ios" ? "—" : pct(v.anr)}</td>
                      <td className="whitespace-nowrap px-4 py-2 text-right tabular-nums text-ink-subtle">{v.users ? v.users.toLocaleString("en-IN") : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="px-4 pb-4 pt-2 text-[12.5px] text-ink-muted">No released version yet.</p>
          )}
        </section>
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
