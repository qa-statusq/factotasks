import type { Metadata } from "next";
import { headers } from "next/headers";
import { publicLimited } from "@/lib/rate-limit";
import { shareView, type ShareVersion } from "@/lib/share-links";
import { AppTile, PlatformGlyph } from "@/components/ui/task-chips";
import { fmtYmd } from "@/lib/time";
import { istDayKey } from "@/lib/ist";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Release status", robots: { index: false, follow: false } };

const PLATFORM = { android: "Android", ios: "iOS" } as const;
const STATUS: Record<string, string> = { planned: "Planned", in_progress: "In development", testing: "Testing", submitted: "Submitted to the store" };
const day = (iso: string | null) => (iso ? fmtYmd(istDayKey(iso), { month: "long" }) : "");

function Notes({ text }: { text: string }) {
  const lines = text.split("\n").map((l) => l.replace(/^\s*[-•*]\s*/, "").trim()).filter(Boolean);
  return (
    <ul className="mt-2 flex flex-col gap-1 border-l-2 border-line pl-3">
      {lines.slice(0, 12).map((l, i) => (
        <li key={i} className="break-words text-[13px] leading-snug text-ink-muted">{l}</li>
      ))}
    </ul>
  );
}

function VersionCard({ v }: { v: ShareVersion }) {
  return (
    <div className="min-w-0 rounded-xl border border-line bg-surface p-4">
      <div className="flex min-w-0 items-center gap-2">
        <PlatformGlyph platform={v.platform} size={16} />
        <span className="min-w-0 truncate text-[15px] font-semibold text-ink">{PLATFORM[v.platform]} {v.version}</span>
        <span className="ml-auto shrink-0 rounded-full bg-emerald-50 px-2 py-0.5 text-[11.5px] font-medium text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">Live</span>
      </div>
      <p className="mt-0.5 text-[12.5px] text-ink-subtle">Released {day(v.released_at)}</p>
      {v.notes && <Notes text={v.notes} />}
    </div>
  );
}

/** Read-only release status for a client or stakeholder (no sign-in). */
export default async function SharePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const view = publicLimited(await headers(), "share", 240) ? null : await shareView(token);
  if (!view) {
    return (
      <main className="grid min-h-dvh place-items-center bg-canvas px-6">
        <div className="max-w-sm text-center">
          <h1 className="text-[18px] font-semibold text-ink">This link isn&apos;t active</h1>
          <p className="mt-2 text-[13.5px] text-ink-muted">It may have been switched off. Ask the person who shared it for a new one.</p>
        </div>
      </main>
    );
  }
  const { app } = view;
  const older = view.history.filter((h) => !view.latest.some((l) => l.platform === h.platform && l.version === h.version));
  return (
    <main className="min-h-dvh bg-canvas px-4 py-8 sm:py-12">
      <div className="mx-auto flex max-w-3xl flex-col gap-6">
        <header className="flex min-w-0 items-center gap-4">
          <AppTile name={app.name} color={app.color ?? "#64748b"} iconUrl={app.icon_url} className="h-14 w-14 shrink-0 text-xl" />
          <div className="min-w-0">
            <h1 className="truncate text-[22px] font-bold tracking-[-0.02em] text-ink sm:text-[26px]">{app.name}</h1>
            <p className="truncate text-[13px] text-ink-subtle">Release status{view.label ? ` · ${view.label}` : ""}</p>
          </div>
          <div className="ml-auto hidden shrink-0 items-center gap-2 sm:flex">
            {app.play_url && (
              <a href={app.play_url} target="_blank" rel="noopener noreferrer" className="rounded-lg border border-line bg-surface px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-ink/[0.03]">Google Play</a>
            )}
            {app.appstore_url && (
              <a href={app.appstore_url} target="_blank" rel="noopener noreferrer" className="rounded-lg border border-line bg-surface px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-ink/[0.03]">App Store</a>
            )}
          </div>
        </header>

        <section className="flex flex-col gap-3">
          <h2 className="text-[13px] font-semibold uppercase tracking-wide text-ink-subtle">Live now</h2>
          {view.latest.length ? <div className="grid gap-3 sm:grid-cols-2">{view.latest.map((v) => <VersionCard key={v.platform} v={v} />)}</div> : <p className="text-[13.5px] text-ink-muted">No version is live yet.</p>}
        </section>

        {view.next.length > 0 && (
          <section className="flex flex-col gap-3">
            <h2 className="text-[13px] font-semibold uppercase tracking-wide text-ink-subtle">Coming next</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              {view.next.map((n) => {
                const p = n.total ? Math.round((n.done / n.total) * 100) : 0;
                return (
                  <div key={n.platform} className="min-w-0 rounded-xl border border-line bg-surface p-4">
                    <div className="flex min-w-0 items-center gap-2">
                      <PlatformGlyph platform={n.platform} size={16} />
                      <span className="min-w-0 truncate text-[15px] font-semibold text-ink">{PLATFORM[n.platform]} {n.version}</span>
                      <span className="ml-auto shrink-0 rounded-full bg-sky-50 px-2 py-0.5 text-[11.5px] font-medium text-sky-700 dark:bg-sky-500/15 dark:text-sky-300">{STATUS[n.status] ?? n.status}</span>
                    </div>
                    <p className="mt-0.5 text-[12.5px] text-ink-subtle">{n.planned_date ? `Planned for ${fmtYmd(n.planned_date, { month: "long" })}` : "Date not fixed yet"}</p>
                    {n.total > 0 && (
                      <div className="mt-3">
                        <div className="flex items-center justify-between text-[12px] text-ink-muted">
                          <span>{n.done} of {n.total} items done</span>
                          <span className="tabular-nums">{p}%</span>
                        </div>
                        <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-line/70">
                          <div className="h-full rounded-full bg-emerald-500" style={{ width: `${p}%` }} />
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {older.length > 0 && (
          <section className="flex flex-col gap-3">
            <h2 className="text-[13px] font-semibold uppercase tracking-wide text-ink-subtle">Earlier versions</h2>
            <ul className="overflow-hidden rounded-xl border border-line bg-surface">
              {older.map((v) => (
                <li key={`${v.platform}-${v.version}`} className="border-b border-line/70 px-4 py-3 last:border-b-0">
                  <details className="group">
                    <summary className="flex min-w-0 cursor-pointer list-none items-center gap-2">
                      <PlatformGlyph platform={v.platform} size={14} />
                      <span className="min-w-0 truncate text-[13.5px] font-medium text-ink">{PLATFORM[v.platform]} {v.version}</span>
                      <span className="ml-auto shrink-0 text-[12px] text-ink-subtle">{day(v.released_at)}</span>
                    </summary>
                    {v.notes ? <Notes text={v.notes} /> : <p className="mt-2 text-[12.5px] text-ink-subtle">No notes for this version.</p>}
                  </details>
                </li>
              ))}
            </ul>
          </section>
        )}
        <footer className="pt-2 text-center text-[11.5px] text-ink-subtle">Updated live · read-only view</footer>
      </div>
    </main>
  );
}
