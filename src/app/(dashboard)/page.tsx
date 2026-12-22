"use client";

import { UnreleasedWorkBanner } from "@/components/release-banners";
import { StandupDashboardCard } from "@/components/standup-card";

import Link from "next/link";
import { useState } from "react";
import { Button, buttonClass } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { LoadError, EmptyState } from "@/components/ui/misc";
import { ListSkeleton } from "@/components/ui/skeleton";
import { TaskList, RequestSummary } from "@/components/task-list";
import { PlatformBadge, ReleaseStatusBadge, AppTile } from "@/components/ui/task-chips";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { useSession } from "@/components/providers/session-provider";
import { useTaskComposer } from "@/components/task-composer";
import { DashStat } from "@/components/dash-stat";
import { DecideButtons, useVerdicts } from "@/components/decide-buttons";
import { FoldLi, Roll } from "@/components/ui/motion";
import { useLeaving } from "@/lib/use-leaving";
import { cn } from "@/lib/cn";
import { useCachedFetch } from "@/lib/client-cache";
import { usePref } from "@/lib/use-pref";
import { reviewTask } from "@/lib/task-actions";
import { displayName } from "@/lib/name";
import { taskRef } from "@/lib/domain";
import { IconPlus, IconCheckCircle, IconArrowRight, IconTasks, IconPlay, IconCalendar, IconAlert, IconUserCheck } from "@/components/ui/icons";
import type { DashboardPack, TaskCard } from "@/lib/types";
import { IST_MS } from "@/lib/ist";

// Hand-formatted (no Intl): server and browser ICU builds punctuate dates
// differently, which showed up as a hydration mismatch on this one line.
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
function todayLabel(): string {
  const d = new Date(Date.now() + IST_MS); // IST wall clock as UTC fields
  return `${WEEKDAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

function greeting(): string {
  const h = Number(new Date(Date.now() + IST_MS).toISOString().slice(11, 13));
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}

export default function DashboardPage() {
  const { me, isAdmin } = useSession();
  const composer = useTaskComposer();
  const { data, loading, error, refresh } = useCachedFetch<DashboardPack>("/api/dashboard");
  const name = displayName(me?.first_name, me?.last_name)?.split(" ")[0];
  const [tab, setTab] = usePref<"mine" | "team">("dashboard.tab", "mine");

  return (
    <div className="flex flex-col gap-6 animate-fade-in">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="break-words text-[20px] font-bold leading-tight tracking-[-0.02em] text-ink sm:text-[24px]">{name ? `${greeting()}, ${name}` : "Dashboard"}</h1>
          <p className="mt-1 text-[13px] text-ink-muted">{todayLabel()}</p>
        </div>
        <Button onClick={() => composer.open()}>
          <IconPlus size={16} /> New task
        </Button>
      </div>

      <StandupDashboardCard />

      {loading ? (
        <ListSkeleton rows={6} />
      ) : error && !data ? (
        <LoadError title="Couldn't load your dashboard" onRetry={refresh} />
      ) : data ? (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <DashStat href="/tasks?scope=mine" query="scope=mine&sort=priority" label="My open" value={data.counts.my_open} icon={<IconTasks size={15} />} hint={`${data.counts.my_done_week} done by you this week`} />
            <DashStat href="/tasks?status=in_progress" query="status=in_progress" label="In progress" value={data.counts.team_in_progress} icon={<IconPlay size={15} />} hint={`team · ${data.counts.team_open} open in total`} />
            <DashStat href="/tasks?scope=mine&due=week" query="scope=mine&due=week&sort=due" label="Due this week" value={data.counts.my_due_week} icon={<IconCalendar size={15} />} hint={data.counts.my_overdue ? `${data.counts.my_overdue} of yours overdue` : "nothing overdue for you"} />
            {isAdmin ? (
              <DashStat href="/approvals" query="scope=approvals" label="Needs approval" value={data.counts.approvals} icon={<IconUserCheck size={15} />} hint={`team overdue · ${data.counts.team_overdue}`} />
            ) : (
              <DashStat href="/tasks?scope=mine&due=overdue" query="scope=mine&due=overdue&sort=due" label="Overdue" value={data.counts.my_overdue} icon={<IconAlert size={15} />} hint={data.counts.my_awaiting ? `${data.counts.my_awaiting} awaiting approval` : "nothing awaiting approval"} />
            )}
          </div>

          {isAdmin && <Approvals tasks={data.approvals} total={data.counts.approvals} />}

          <section className="overflow-hidden rounded-xl border border-line bg-surface">
            <header className="flex items-center gap-2 border-b border-line/80 px-3 py-2">
              <Segmented
                size="sm"
                value={tab}
                onChange={setTab}
                options={[
                  { value: "mine", label: `My tasks · ${data.counts.my_open}` },
                  // Phones: "Team · this week" keeps the tabs and the "All" link on one line.
                  {
                    value: "team",
                    label: (
                      <>
                        Team<span className="hidden min-[400px]:inline"> due</span> this week · {data.due_soon.length}
                      </>
                    ),
                  },
                ]}
                aria-label="Dashboard list"
              />
              <Link href={tab === "mine" ? "/tasks?scope=mine" : "/tasks?due=week"} className="ml-auto inline-flex shrink-0 items-center gap-1 px-1 text-xs font-medium text-ink-muted hover:text-ink">
                All <IconArrowRight size={12} />
              </Link>
            </header>
            {tab === "mine" ? (
              data.my_tasks.length ? (
                <>
                  <TaskList tasks={data.my_tasks.slice(0, DASH_PEEK)} />
                  {data.my_tasks.length > DASH_PEEK && <SeeAll href="/tasks?scope=mine" label={`See all ${data.my_tasks.length >= 60 ? "your" : data.my_tasks.length} tasks`} />}
                </>
              ) : (
                <EmptyState
                  icon={<IconCheckCircle size={20} />}
                  title="Nothing assigned to you"
                  description="Create a task or pick one from the team's open list."
                  action={
                    <div className="flex flex-wrap justify-center gap-2">
                      <Button size="sm" onClick={() => composer.open()}>
                        New task
                      </Button>
                      <Link href="/tasks" className={buttonClass("secondary", "sm")}>
                        Open tasks
                      </Link>
                    </div>
                  }
                />
              )
            ) : (
              <>
                <TaskList tasks={data.due_soon.slice(0, DASH_PEEK)} empty="Nothing on the team is due this week" />
                {data.due_soon.length > DASH_PEEK && <SeeAll href="/tasks?due=week" label={`See all ${data.due_soon.length} due this week`} />}
              </>
            )}
          </section>

          <UnreleasedWorkBanner compact />
          {data.releases.some((r) => r.status === "released" || r.status === "testing") && (
            <section>
              <h2 className="mb-2 px-1 text-[12px] font-medium text-ink-muted">Releases</h2>
              <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
                {/* Shipped and under test only — planned versions wait on the Releases screen. */}
                {data.releases.filter((r) => r.status === "released" || r.status === "testing").map((r) => (
                  <li key={r.id} className="min-w-0">
                    <Link href={`/apps/${r.app.id}?tab=releases`} className="flex h-full items-center gap-2.5 rounded-xl border border-line bg-surface px-3 py-2 transition-colors hover:bg-canvas">
                      <AppTile name={r.app.name} color={r.app.color} iconUrl={r.app.icon_url} androidIconUrl={r.app.icon_android_url} iosIconUrl={r.app.icon_ios_url} platform={r.platform} className="h-8 w-8 text-xs" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium text-ink" title={r.app.name}>{r.app.name}</span>
                        <span className="flex items-center gap-1.5 text-[12px] text-ink-muted">
                          <span className="tabular-nums">v{r.version_name}</span>
                          <PlatformBadge platform={r.platform} label={false} />
                        </span>
                      </span>
                      <ReleaseStatusBadge status={r.status} className="shrink-0" />
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {data.recent_done.length > 0 && (
            <section className="overflow-hidden rounded-xl border border-line bg-surface">
              <header className="flex items-center justify-between border-b border-line/80 px-4 py-2">
                <span className="text-[13px] font-semibold text-ink">
                  Done this week <span className="font-normal text-ink-subtle">{data.counts.team_done_week}</span>
                </span>
                <Link href="/tasks?scope=done" className="text-xs font-medium text-brand-700 hover:text-brand-800">
                  All done
                </Link>
              </header>
              <TaskList tasks={data.recent_done.slice(0, 6)} />
            </section>
          )}
        </>
      ) : null}
    </div>
  );
}

function Approvals({ tasks, total }: { tasks: TaskCard[]; total: number }) {
  const { toast } = useToast();
  const { prompt } = useDialog();
  const [busy, setBusy] = useState<string | null>(null);
  const rows = useLeaving(tasks.slice(0, 5), (t) => t.id);
  const [verdicts, setVerdict] = useVerdicts(rows.map((r) => r.id));
  // The request as it was asked: the quick repaint after a decision clears it from the task at once.
  const [asked, setAsked] = useState<TaskCard | null>(null);

  async function decide(t: TaskCard, action: "approve" | "reject") {
    if (busy) return;
    let note: string | null = null;
    if (action === "reject") {
      note = await prompt({ title: `Send ${taskRef(t.number)} back`, message: "Tell them what to fix (optional).", placeholder: "e.g. Also test on Android 10", confirmLabel: "Send back" });
      if (note === null) return;
    }
    setBusy(t.id);
    setAsked(t);
    const res = await reviewTask(t, action, note);
    setBusy(null);
    if (res.ok) setVerdict(t.id, action === "approve" ? "ok" : "back");
    toast(res.ok ? (action === "approve" ? `${taskRef(t.number)} approved` : `${taskRef(t.number)} sent back`) : res.error || "Failed", res.ok ? "success" : "error");
  }

  if (!rows.length) return null;
  return (
    <section className="overflow-hidden rounded-xl border border-amber-200 bg-surface">
      <header className="flex items-center justify-between border-b border-amber-100 bg-amber-50/60 px-4 py-2">
        <span className="text-[13px] font-semibold text-amber-900">
          Needs your approval <Roll value={total} className="font-normal text-amber-700" />
        </span>
        <Link href="/approvals" className="text-xs font-medium text-brand-700 hover:text-brand-800">
          All
        </Link>
      </header>
      <ul className="divide-y divide-line/70">
        {rows.map(({ item, id, leaving }) => {
          const t = asked?.id === id && (busy === id || verdicts[id] || leaving) ? asked : item;
          return (
          <FoldLi key={id} leaving={leaving} className={cn("flex flex-col gap-2 px-4 py-2.5 transition-colors duration-300 sm:flex-row sm:items-center sm:gap-3", verdicts[id] && `row-${verdicts[id]}`)}>
            <Link href={`/tasks/${t.id}`} className="min-w-0 flex-1">
              <div className="break-words text-sm font-medium text-ink">
                <span className="mr-1.5 text-xs whitespace-nowrap text-ink-subtle">{taskRef(t.number)}</span>
                {t.title}
              </div>
              <RequestSummary task={t} className="mt-1" />
            </Link>
            <div className="flex shrink-0 gap-2">
              <DecideButtons busy={busy === id} verdict={verdicts[id]} onDecide={(a) => decide(t, a)} />
            </div>
          </FoldLi>
          );
        })}
      </ul>
    </section>
  );
}

/** The dashboard shows the first few; the full list is one tap away. */
const DASH_PEEK = 10;

function SeeAll({ href, label }: { href: string; label: string }) {
  return (
    <Link href={href} className="flex items-center justify-center gap-1 border-t border-line/70 px-4 py-2 text-[12.5px] font-medium text-ink-muted hover:bg-canvas hover:text-ink">
      {label} <IconArrowRight size={12} />
    </Link>
  );
}
