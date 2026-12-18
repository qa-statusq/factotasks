"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { PageHeader, LoadError, EmptyState, Breadcrumb } from "@/components/ui/misc";
import { ListSkeleton } from "@/components/ui/skeleton";
import { Dropdown } from "@/components/ui/dropdown";
import { StatusBadge } from "@/components/ui/task-chips";
import { useToast } from "@/components/ui/toast";
import { useSession } from "@/components/providers/session-provider";
import { useCachedFetch } from "@/lib/client-cache";
import { useDocumentTitle } from "@/lib/use-document-title";
import { postJson } from "@/lib/http";
import { fmtYmd } from "@/lib/time";
import { cn } from "@/lib/cn";
import { IconChevronDown, IconUsers } from "@/components/ui/icons";
import type { TaskStatus } from "@/lib/domain";
import type { PersonLoad } from "@/lib/workload";

type Person = PersonLoad & { name: string; color: string; title: string | null; typical: number | null };
type Filter = "all" | "over" | "free";

const hrs = (h: number) => (h >= 10 ? `${Math.round(h)} h` : `${Math.round(h * 10) / 10} h`);
/** Over = more than fits; busy = most of it; else room to spare. */
const level = (p: Person) => (p.ratio > 1 ? "over" : p.ratio >= 0.7 ? "busy" : "free");
const TONE = {
  over: { bar: "bg-red-500", text: "text-red-700 dark:text-red-400", label: "Overloaded" },
  busy: { bar: "bg-amber-500", text: "text-amber-700 dark:text-amber-400", label: "Busy" },
  free: { bar: "bg-emerald-500", text: "text-emerald-700 dark:text-emerald-400", label: "Has room" },
} as const;

/** Who is free and who is overloaded this week (admins), with a quick way to hand a task over. */
export default function WorkloadPage() {
  useDocumentTitle("Workload · FactoTasks");
  const { isAdmin } = useSession();
  const { data, loading, error, refresh } = useCachedFetch<{ week: { monday: string; friday: string }; people: Person[] }>(isAdmin ? "/api/team/workload" : null);
  const [filter, setFilter] = useState<Filter>("all");
  const [open, setOpen] = useState<string | null>(null);

  const people = useMemo(() => [...(data?.people ?? [])].sort((a, b) => b.ratio - a.ratio || b.week_hours - a.week_hours || a.name.localeCompare(b.name)), [data]);
  const shown = people.filter((p) => filter === "all" || (filter === "over" ? level(p) === "over" : level(p) === "free"));
  const counts = { over: people.filter((p) => level(p) === "over").length, busy: people.filter((p) => level(p) === "busy").length, free: people.filter((p) => level(p) === "free").length };
  const free = people[0]?.free_hours ?? 0;

  if (isAdmin === false) return <EmptyState icon={<IconUsers size={20} />} title="Admins only" description="The team's workload is for admins." />;

  return (
    <div className="flex flex-col gap-5 animate-fade-in">
      <Breadcrumb items={[{ label: "People", href: "/team" }, { label: "Workload" }]} />
      <PageHeader
        title="Workload this week"
        description={data ? `${fmtYmd(data.week.monday)} – ${fmtYmd(data.week.friday)} · ${hrs(free)} of office time left. Work due this week (and overdue or in progress), in office hours — estimates where given, else the person's usual task size.` : "Who has room and who has too much this week."}
        className="-mt-2"
      />
      {loading && !data ? (
        <ListSkeleton rows={6} />
      ) : error && !data ? (
        <LoadError onRetry={refresh} />
      ) : !people.length ? (
        <EmptyState icon={<IconUsers size={20} />} title="No one to show" description="Active team members show here." />
      ) : (
        <>
          <div className="grid grid-cols-3 gap-2">
            {(["over", "busy", "free"] as const).map((k) => (
              <div key={k} className="min-w-0 rounded-xl border border-line bg-surface px-3.5 py-2.5">
                <div className={cn("truncate text-[12px] font-medium", TONE[k].text)}>{TONE[k].label}</div>
                <div className="mt-1 text-[22px] font-bold leading-none tabular-nums text-ink">{counts[k]}</div>
              </div>
            ))}
          </div>
          <div className="flex items-center gap-1 self-start rounded-lg border border-line bg-canvas p-0.5" role="tablist">
            {(
              [
                ["all", "Everyone"],
                ["over", "Overloaded"],
                ["free", "Has room"],
              ] as const
            ).map(([k, label]) => (
              <button key={k} type="button" role="tab" aria-selected={filter === k} onClick={() => setFilter(k)} className={cn("h-8 whitespace-nowrap rounded-md px-3 text-[12.5px] font-medium", filter === k ? "bg-surface text-ink shadow-[0_1px_2px_rgba(15,15,14,0.08)] ring-1 ring-line" : "text-ink-muted hover:text-ink")}>
                {label}
              </button>
            ))}
          </div>
          {!shown.length ? (
            <EmptyState icon={<IconUsers size={20} />} title={filter === "over" ? "No one is overloaded" : "No one has room"} />
          ) : (
            <ul className="overflow-hidden rounded-xl border border-line bg-surface">
              {shown.map((p) => (
                <PersonRow key={p.id} p={p} open={open === p.id} onToggle={() => setOpen((o) => (o === p.id ? null : p.id))} others={people} onMoved={refresh} />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

function PersonRow({ p, open, onToggle, others, onMoved }: { p: Person; open: boolean; onToggle: () => void; others: Person[]; onMoved: () => void }) {
  const lv = level(p);
  const pct = Math.min(100, p.free_hours > 0 ? (p.week_hours / p.free_hours) * 100 : p.week_hours > 0 ? 100 : 0);
  const initials = p.name.split(/\s+/).slice(0, 2).map((w) => w[0] ?? "").join("").toUpperCase();
  return (
    <li className="border-b border-line/70 last:border-b-0">
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex w-full min-w-0 items-center gap-3 px-4 py-3 text-left hover:bg-canvas/60">
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[11px] font-semibold text-white" style={{ backgroundColor: p.color }} aria-hidden>
          {initials}
        </span>
        <span className="w-28 min-w-0 shrink-0 sm:w-44">
          <span className="block truncate text-[13.5px] font-semibold text-ink">{p.name}</span>
          <span className="block truncate text-[11.5px] text-ink-subtle">{p.title || "—"}</span>
        </span>
        <span className="min-w-0 flex-1">
          <span className="block h-2 overflow-hidden rounded-full bg-canvas ring-1 ring-inset ring-line">
            <span className={cn("block h-full rounded-full", TONE[lv].bar)} style={{ width: `${pct}%` }} />
          </span>
          <span className="mt-1 flex min-w-0 items-center gap-2 text-[11.5px] text-ink-subtle">
            <span className={cn("shrink-0 font-semibold tabular-nums", TONE[lv].text)}>
              {hrs(p.week_hours)} / {hrs(p.free_hours)}
            </span>
            <span className="min-w-0 truncate">
              {[p.overdue && `${p.overdue} overdue`, p.due_week && `${p.due_week} due this week`, p.later && `${p.later} later`, p.on_hold && `${p.on_hold} on hold`].filter(Boolean).join(" · ") || "Nothing due this week"}
            </span>
          </span>
        </span>
        <IconChevronDown size={15} className={cn("shrink-0 text-ink-subtle transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div className="border-t border-line/70 bg-canvas/40 px-4 py-2">
          {!p.tasks.length ? (
            <p className="py-2 text-[12.5px] text-ink-muted">Nothing due this week.</p>
          ) : (
            <ul className="flex flex-col">
              {p.tasks.map((t) => (
                <TaskLine key={t.id} t={t} from={p} others={others} onMoved={onMoved} />
              ))}
            </ul>
          )}
          {p.typical !== null && <p className="pb-1 pt-1.5 text-[11.5px] text-ink-subtle">≈ = no estimate; counted at {p.name.split(" ")[0]}&apos;s usual task size, {hrs(p.typical)}.</p>}
        </div>
      )}
    </li>
  );
}

function TaskLine({ t, from, others, onMoved }: { t: Person["tasks"][number]; from: Person; others: Person[]; onMoved: () => void }) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const options = others
    .filter((o) => o.id !== from.id && !t.assignee_ids.includes(o.id))
    .sort((a, b) => a.ratio - b.ratio)
    .map((o) => ({ value: o.id, label: `${o.name} · ${hrs(Math.max(0, o.free_hours - o.week_hours))} free` }));
  const move = async (to: string) => {
    if (!to || busy) return;
    setBusy(true);
    const ids = [...t.assignee_ids.filter((x) => x !== from.id), to];
    const r = await postJson<{ error?: string }>(`/api/tasks/${t.id}`, { assignee_ids: ids }, "PATCH");
    setBusy(false);
    if (!r.ok) return toast(r.data?.error || "Couldn't move the task", "error");
    toast(`T-${t.number} moved to ${others.find((o) => o.id === to)?.name ?? "them"}`, "success");
    onMoved();
  };
  return (
    <li className="flex min-w-0 items-center gap-2 py-1.5">
      <Link href={`/tasks/${t.id}`} className="flex min-w-0 flex-1 items-center gap-2 hover:underline">
        <span className="shrink-0 text-[12px] font-semibold tabular-nums text-ink-subtle">T-{t.number}</span>
        <span className="min-w-0 truncate text-[13px] text-ink" title={t.title}>
          {t.title}
        </span>
      </Link>
      {t.bucket === "overdue" && <span className="hidden shrink-0 text-[11.5px] font-medium text-red-600 sm:inline">Overdue</span>}
      <StatusBadge status={t.status as TaskStatus} className="hidden shrink-0 sm:inline-flex" />
      <span className="w-12 shrink-0 text-right text-[12px] tabular-nums text-ink-muted" title={t.guessed ? "No estimate — counted at their usual task size" : "Estimate"}>
        {t.guessed ? "≈" : ""}
        {hrs(t.hours)}
      </span>
      <Dropdown fit value="" onChange={(v) => void move(v)} options={options} placeholder={busy ? "Moving…" : "Move to…"} disabled={busy || !options.length} className="w-28 shrink-0 sm:w-36 [&>button]:h-8 [&>button]:w-full [&>button]:text-[12px]" />
    </li>
  );
}
