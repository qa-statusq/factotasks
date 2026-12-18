"use client";

import { Suspense, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { PageHeader, LoadError, EmptyState } from "@/components/ui/misc";
import { ListSkeleton } from "@/components/ui/skeleton";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/field";
import { Segmented } from "@/components/ui/segmented";
import { useToast } from "@/components/ui/toast";
import { useSession } from "@/components/providers/session-provider";
import { useCachedFetch, mutate } from "@/lib/client-cache";
import { useDocumentTitle } from "@/lib/use-document-title";
import { useOnChange } from "@/lib/use-on-change";
import { postJson } from "@/lib/http";
import { fmtYmd } from "@/lib/time";
import { cn } from "@/lib/cn";
import { IconAlert, IconCheck, IconCheckCircle, IconUsers } from "@/components/ui/icons";

type T = { id: string; number: number; title: string; status: string; due_date: string | null };
type Answer = { today_task_ids: string[]; today_note: string | null; done_task_ids: string[]; done_note: string | null; blocker: string | null; updated_at: string };
type TeamRow = { id: string; name: string; color: string; answered: boolean; today: { number: number; title: string }[]; today_note: string | null; blocker: string | null; done: { number: number; title: string }[]; done_note: string | null };
type Data = { day: string; on: boolean; answer: Answer | null; open: T[]; done: T[]; team: TeamRow[] | null };

export default function StandupPage() {
  return (
    <Suspense fallback={<ListSkeleton rows={4} />}>
      <Standup />
    </Suspense>
  );
}

function Standup() {
  useDocumentTitle("Standup · FactoTasks");
  const { isAdmin } = useSession();
  const sp = useSearchParams();
  const router = useRouter();
  const view = isAdmin && sp.get("view") === "team" ? "team" : "mine";
  const { data, loading, error, refresh } = useCachedFetch<Data>("/api/standup");

  return (
    <div className="flex flex-col gap-5 animate-fade-in">
      <PageHeader
        title="Standup"
        description={data ? `${fmtYmd(data.day, { weekday: true, month: "long" })} — what you're on today, anything in your way, what got done. Your app groups see it at 11:30.` : "What you're on today, in 20 seconds."}
        actions={
          isAdmin ? (
            <Segmented
              value={view}
              onChange={(v) => router.replace(v === "team" ? "/standup?view=team" : "/standup")}
              options={[
                { value: "mine", label: "Mine" },
                { value: "team", label: "Team today" },
              ]}
              aria-label="Whose standup"
            />
          ) : undefined
        }
      />
      {loading && !data ? (
        <ListSkeleton rows={4} />
      ) : error && !data ? (
        <LoadError onRetry={refresh} />
      ) : !data ? null : view === "team" ? (
        <TeamView rows={data.team ?? []} />
      ) : (
        <>
          {!data.on && <p className="rounded-xl border border-line bg-canvas px-4 py-2.5 text-[12.5px] text-ink-muted">The daily standup isn&apos;t switched on{isAdmin ? " (Settings → Tasks)" : ""}, so nothing is posted to the groups — you can still note your day here.</p>}
          <MyStandup data={data} onSaved={refresh} />
        </>
      )}
    </div>
  );
}

function MyStandup({ data, onSaved }: { data: Data; onSaved: () => void }) {
  const { toast } = useToast();
  const a = data.answer;
  const [today, setToday] = useState<string[]>(a?.today_task_ids ?? data.open.filter((t) => t.status === "in_progress").map((t) => t.id).slice(0, 6));
  const [todayNote, setTodayNote] = useState(a?.today_note ?? "");
  const [done, setDone] = useState<string[]>(a?.done_task_ids ?? data.done.map((t) => t.id).slice(0, 8));
  const [doneNote, setDoneNote] = useState(a?.done_note ?? "");
  const [blocker, setBlocker] = useState(a?.blocker ?? "");
  const [busy, setBusy] = useState(false);
  useOnChange(a?.updated_at ?? null, () => {
    if (!a) return;
    setToday(a.today_task_ids);
    setTodayNote(a.today_note ?? "");
    setDone(a.done_task_ids);
    setDoneNote(a.done_note ?? "");
    setBlocker(a.blocker ?? "");
  });
  const toggle = (list: string[], set: (v: string[]) => void, id: string) => set(list.includes(id) ? list.filter((x) => x !== id) : list.length >= 12 ? list : [...list, id]);
  const empty = !today.length && !todayNote.trim() && !done.length && !doneNote.trim() && !blocker.trim();

  const save = async () => {
    if (busy || empty) return;
    setBusy(true);
    const r = await postJson<{ error?: string }>("/api/standup", { today_task_ids: today, today_note: todayNote, done_task_ids: done, done_note: doneNote, blocker });
    setBusy(false);
    if (!r.ok) return toast(r.data?.error || "Couldn't save your standup", "error");
    toast(a ? "Standup updated" : "Standup sent — thanks!", "success");
    mutate("/api/standup");
    onSaved();
  };

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Today I&apos;m on</CardTitle>
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
          {data.open.length ? <TaskPicker tasks={data.open} picked={today} onToggle={(id) => toggle(today, setToday, id)} /> : <p className="text-[13px] text-ink-muted">You have no open tasks — write what you&apos;re on below.</p>}
          <Textarea rows={1} value={todayNote} onChange={(e) => setTodayNote(e.target.value)} maxLength={500} placeholder="Anything else? (optional)" aria-label="Anything else you're on today" />
        </CardBody>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Anything blocking you?</CardTitle>
        </CardHeader>
        <CardBody>
          <Input value={blocker} onChange={(e) => setBlocker(e.target.value)} maxLength={300} placeholder="e.g. Waiting for the API docs from the backend team" aria-label="What is blocking you" />
          <p className="mt-1.5 text-[12px] text-ink-subtle">Leave empty if nothing. Admins are told at once.</p>
        </CardBody>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Done since the last working day</CardTitle>
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
          {data.done.length ? <TaskPicker tasks={data.done} picked={done} onToggle={(id) => toggle(done, setDone, id)} /> : <p className="text-[13px] text-ink-muted">No task of yours was marked done since then.</p>}
          <Textarea rows={1} value={doneNote} onChange={(e) => setDoneNote(e.target.value)} maxLength={500} placeholder="Other things you finished (optional)" aria-label="Other things you finished" />
        </CardBody>
      </Card>
      <div className="sticky bottom-[calc(var(--bottom-bar-h,0px)+0.75rem)] z-10 flex items-center justify-end gap-3 rounded-xl border border-line bg-surface/95 px-4 py-2.5 shadow-pop backdrop-blur">
        <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink-muted">{a ? "Sent — you can change it until 11:30." : `${today.length} task${today.length === 1 ? "" : "s"} for today`}</span>
        <Button onClick={() => void save()} disabled={busy || empty}>
          <IconCheck size={15} /> {busy ? "Saving…" : a ? "Update" : "Send standup"}
        </Button>
      </div>
    </div>
  );
}

function TaskPicker({ tasks, picked, onToggle }: { tasks: T[]; picked: string[]; onToggle: (id: string) => void }) {
  return (
    <ul className="flex flex-col gap-1.5">
      {tasks.map((t) => {
        const on = picked.includes(t.id);
        return (
          <li key={t.id}>
            <button
              type="button"
              onClick={() => onToggle(t.id)}
              aria-pressed={on}
              className={cn("flex w-full min-w-0 items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors", on ? "border-ink/30 bg-ink/[0.05]" : "border-line bg-surface hover:border-ink/20")}
            >
              <span className={cn("grid h-4 w-4 shrink-0 place-items-center rounded border", on ? "border-ink bg-ink text-on-ink" : "border-line")}>{on && <IconCheck size={11} />}</span>
              <span className="shrink-0 text-[12px] font-semibold tabular-nums text-ink-subtle">T-{t.number}</span>
              <span className="min-w-0 flex-1 truncate text-[13.5px] text-ink" title={t.title}>
                {t.title}
              </span>
              {t.status === "in_progress" && <span className="hidden shrink-0 text-[11.5px] font-medium text-sky-700 sm:inline dark:text-sky-400">In progress</span>}
              {t.status === "on_hold" && <span className="hidden shrink-0 text-[11.5px] font-medium text-ink-subtle sm:inline">On hold</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function TeamView({ rows }: { rows: TeamRow[] }) {
  const answered = rows.filter((r) => r.answered).length;
  const blocked = rows.filter((r) => r.blocker).length;
  if (!rows.length) return <EmptyState icon={<IconUsers size={20} />} title="No one to show" />;
  return (
    <div className="flex flex-col gap-3">
      <p className="text-[12.5px] text-ink-muted">
        {answered} of {rows.length} answered{blocked ? ` · ${blocked} blocked` : ""}
      </p>
      <ul className="overflow-hidden rounded-xl border border-line bg-surface">
        {rows.map((r) => (
          <li key={r.id} className="flex min-w-0 items-start gap-3 border-b border-line/70 px-4 py-3 last:border-b-0">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[11px] font-semibold text-white" style={{ backgroundColor: r.color }} aria-hidden>
              {r.name.split(/\s+/).slice(0, 2).map((w) => w[0] ?? "").join("").toUpperCase()}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 truncate text-[13.5px] font-semibold text-ink">{r.name}</span>
                {!r.answered && <span className="shrink-0 text-[11.5px] text-ink-subtle">Not answered</span>}
              </div>
              {r.blocker && (
                <p className="mt-1 flex items-start gap-1.5 break-words text-[13px] text-red-700 dark:text-red-400">
                  <IconAlert size={13} className="mt-0.5 shrink-0" /> <span className="min-w-0">{r.blocker}</span>
                </p>
              )}
              {(r.today.length > 0 || r.today_note) && (
                <ul className="mt-1 flex flex-col gap-0.5">
                  {r.today.map((t) => (
                    <li key={t.number} className="min-w-0 truncate text-[12.5px] text-ink-muted">
                      <Link href={`/tasks/${t.number}`} className="hover:underline">
                        <span className="font-semibold tabular-nums">T-{t.number}</span> {t.title}
                      </Link>
                    </li>
                  ))}
                  {r.today_note && <li className="break-words text-[12.5px] text-ink-muted">{r.today_note}</li>}
                </ul>
              )}
              {(r.done.length > 0 || r.done_note) && (
                <p className="mt-1 flex min-w-0 items-center gap-1.5 text-[12px] text-ink-subtle">
                  <IconCheckCircle size={12} className="shrink-0 text-emerald-600" />
                  <span className="min-w-0 truncate">Done: {[...r.done.map((t) => `T-${t.number}`), r.done_note].filter(Boolean).join(", ")}</span>
                </p>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
