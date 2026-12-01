"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Sheet } from "@/components/ui/sheet";
import { PlatformBadge, AppTile, PlatformGlyph } from "@/components/ui/task-chips";
import { useSession } from "@/components/providers/session-provider";
import { useCachedFetch } from "@/lib/client-cache";
import { cn } from "@/lib/cn";
import { PLATFORM_META, taskRef } from "@/lib/domain";
import { IconRocket } from "@/components/ui/icons";
import type { AppOverview, TaskCard, TaskTarget } from "@/lib/types";

// The release form loads on first use: the banners sit on the dashboard and task pages, where it is rarely opened.
const ReleaseFormSheet = dynamic(() => import("@/components/release-form").then((m) => m.ReleaseFormSheet));

/* --------------------------- Pending release ------------------------------ */

/**
 * On a task page: which of its targets still have no release. One click
 * opens a pre-filled New release for the chosen app + platform with the task
 * already ticked; only the version and dates are left to type.
 */
/**
 * Work in progress that no version is carrying yet, grouped by app × platform.
 * One click opens New release pre-filled with the app, platform and tasks;
 * the person adds the version and the rest. Members see only their apps.
 */
export function UnreleasedWorkBanner({ className, compact = false }: { className?: string; compact?: boolean }) {
  const { me, isAdmin } = useSession();
  const { data: unreleased } = useCachedFetch<{ groups: { app_id: string; platform: "android" | "ios"; tasks: { id: string; number: number }[] }[] }>("/api/releases/unreleased");
  const { data: appsData } = useCachedFetch<{ apps: AppOverview[] }>("/api/apps");
  const [form, setForm] = useState<{ app: AppOverview; platform: "android" | "ios"; task_ids: string[] } | null>(null);
  const apps = appsData?.apps ?? [];
  const groups = useMemo(() => (unreleased?.groups ?? []).map((g) => ({ appId: g.app_id, platform: g.platform, tasks: g.tasks })), [unreleased]);
  const canManage = (app: AppOverview) => isAdmin || app.members.some((mm) => mm.user.id === me?.id);
  const visible = groups.map((g) => ({ ...g, app: apps.find((a) => a.id === g.appId) })).filter((g): g is typeof g & { app: AppOverview } => !!g.app && g.app.status !== "archived" && canManage(g.app));
  if (!visible.length) return null;
  const total = new Set(visible.flatMap((g) => g.tasks.map((t) => t.id))).size;
  return (
    <>
      <div className={cn("flex flex-wrap items-center gap-3 rounded-xl bg-amber-50 px-4 py-3 ring-1 ring-inset ring-amber-100", className)}>
        <IconRocket size={16} className="shrink-0 text-amber-700" />
        {/* Phones: the button drops under the sentence instead of squeezing it. */}
        <div className="min-w-0 flex-1 basis-[14rem] text-[13px] text-amber-900">
          <p className="font-semibold">
            {total} task{total === 1 ? "" : "s"} in progress {total === 1 ? "isn't" : "aren't"} in any release yet.
            {compact ? " " : " Create the version now and they ride along:"}
            {compact && (
              <Link href="/releases" className="font-semibold underline-offset-2 hover:underline">
                Create release
              </Link>
            )}
          </p>
          {!compact && (
            <p className="mt-1 flex flex-wrap items-center gap-1.5">
              {visible.map((g) => (
                <button key={`${g.appId}:${g.platform}`} type="button" onClick={() => setForm({ app: g.app, platform: g.platform, task_ids: g.tasks.map((t) => t.id) })} className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md bg-surface px-1.5 py-0.5 text-[12px] font-medium text-ink ring-1 ring-inset ring-amber-200 hover:ring-ink" title={`New ${PLATFORM_META[g.platform].label} release for ${g.app.name} with ${g.tasks.map((t) => taskRef(t.number)).join(", ")}`}>
                  <AppTile name={g.app.name} color={g.app.color} iconUrl={g.app.icon_url} androidIconUrl={g.app.icon_android_url} iosIconUrl={g.app.icon_ios_url} platform={g.platform} className="h-4 w-4 rounded-[4px] text-[7px]" />
                  <span className="min-w-0 truncate">{g.app.name}</span>
                  <PlatformGlyph platform={g.platform} size={12} />
                  <span className="shrink-0 text-ink-subtle">· {g.tasks.length}</span>
                </button>
              ))}
            </p>
          )}
        </div>
        {!compact && visible.length === 1 && (
          <Button size="sm" onClick={() => setForm({ app: visible[0].app, platform: visible[0].platform, task_ids: visible[0].tasks.map((t) => t.id) })} className="ml-7 shrink-0 sm:ml-0">
            <IconRocket size={14} /> Create release
          </Button>
        )}
      </div>
      {form && <ReleaseFormSheet apps={apps} appId={form.app.id} initial={{ platform: form.platform, task_ids: form.task_ids }} onClose={() => setForm(null)} />}
    </>
  );
}

export function PendingReleaseBanner({ task, className }: { task: TaskCard; className?: string }) {
  const { data: appsData } = useCachedFetch<{ apps: AppOverview[] }>("/api/apps");
  const [choosing, setChoosing] = useState(false);
  const [form, setForm] = useState<TaskTarget | null>(null);
  const targets = task.targets ?? [];
  const pending = targets.filter((t) => !t.release && !t.released_at);
  const released = targets.filter((t) => t.released_at).length;
  const planned = targets.filter((t) => t.release && !t.released_at).length;
  // A task marked done by hand can still be waiting on a release, so only a
  // cancelled task hides this.
  if (!pending.length || task.status === "cancelled") return null;
  const apps = appsData?.apps ?? [];
  const start = (t: TaskTarget) => {
    setChoosing(false);
    setForm(t);
  };
  return (
    <>
      <div className={cn("flex flex-wrap items-center gap-3 rounded-xl bg-amber-50 px-4 py-3 ring-1 ring-inset ring-amber-100", className)}>
        <IconRocket size={16} className="shrink-0 text-amber-700" />
        <div className="min-w-0 flex-1 basis-[14rem] text-[13px] text-amber-900">
          <p className="font-semibold">
            {released ? `Released on ${released} of ${targets.length} targets.` : planned ? `Planned on ${planned} of ${targets.length} targets.` : "No release planned yet."} {pending.length} still {pending.length === 1 ? "has" : "have"} no release:
          </p>
          <p className="mt-1 flex flex-wrap items-center gap-1.5">
            {pending.map((t) => (
              <button key={`${t.app.id}:${t.platform}`} type="button" onClick={() => start(t)} className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md bg-surface px-1.5 py-0.5 text-[12px] font-medium text-ink ring-1 ring-inset ring-amber-200 hover:ring-ink" title={`Create a ${PLATFORM_META[t.platform].label} release for ${t.app.name}`}>
                <AppTile name={t.app.name} color={t.app.color} iconUrl={t.app.icon_url} androidIconUrl={t.app.icon_android_url} iosIconUrl={t.app.icon_ios_url} platform={t.platform} className="h-4 w-4 rounded-[4px] text-[7px]" />
                <span className="min-w-0 truncate">{t.app.name}</span>
                <PlatformGlyph platform={t.platform} size={12} />
              </button>
            ))}
          </p>
        </div>
        <Button size="sm" onClick={() => (pending.length === 1 ? start(pending[0]) : setChoosing(true))} className="ml-7 shrink-0 sm:ml-0">
          <IconRocket size={14} /> Create release
        </Button>
      </div>
      {choosing && (
        <Sheet title="Create a release for…" description="Pick the app and platform. The task is added to the new version automatically." onClose={() => setChoosing(false)}>
          <ul className="divide-y divide-line/70 overflow-hidden rounded-xl border border-line bg-surface">
            {pending.map((t) => (
              <li key={`${t.app.id}:${t.platform}`}>
                <button type="button" onClick={() => start(t)} className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-canvas/70">
                  <AppTile name={t.app.name} color={t.app.color} iconUrl={t.app.icon_url} className="h-8 w-8 text-xs" />
                  <span className="min-w-0 flex-1 break-words text-[13.5px] font-medium text-ink">{t.app.name}</span>
                  <PlatformBadge platform={t.platform} />
                </button>
              </li>
            ))}
          </ul>
        </Sheet>
      )}
      {form && apps.length > 0 && <ReleaseFormSheet apps={apps} appId={form.app.id} initial={{ platform: form.platform, task_ids: [task.id] }} onClose={() => setForm(null)} />}
    </>
  );
}
