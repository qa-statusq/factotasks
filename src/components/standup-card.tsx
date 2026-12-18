"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { useSession } from "@/components/providers/session-provider";
import { useCachedFetch, mutate } from "@/lib/client-cache";
import { useOnChange } from "@/lib/use-on-change";
import { postJson } from "@/lib/http";
import { cn } from "@/lib/cn";
import { IconAlert, IconCheck, IconCheckCircle, IconPlus, IconX } from "@/components/ui/icons";

export type StandupTask = { id: string; number: number; title: string; status: string; due_date: string | null };
export type StandupAnswer = { today_task_ids: string[]; today_note: string | null; done_task_ids: string[]; done_note: string | null; blocker: string | null; updated_at: string };
export type StandupTeamRow = { id: string; name: string; color: string; answered: boolean; today: { number: number; title: string }[]; today_note: string | null; blocker: string | null; done: { number: number; title: string }[]; done_note: string | null };
export type StandupData = { day: string; weekday: boolean; on: boolean; answer: StandupAnswer | null; open: StandupTask[]; done: StandupTask[]; team: StandupTeamRow[] | null };

const MAX = 12;
const SEEN_KEY = "ft_standup_shown";
const SHOWN = 8;

/** Dashboard: today's standup at the top (weekdays, when switched on). Sent = one quiet line with Edit. */
export function StandupDashboardCard() {
  const { isAdmin } = useSession();
  const { data, refresh } = useCachedFetch<StandupData>("/api/standup");
  const [editing, setEditing] = useState(false);
  // Remember whether standup was on, so a fresh tab (nothing cached yet) keeps the card's place
  // while it loads instead of the page jumping down when it arrives.
  const [wasOn] = useState(() => typeof window !== "undefined" && localStorage.getItem(SEEN_KEY) === "1");
  useEffect(() => {
    if (data) localStorage.setItem(SEEN_KEY, data.on && data.weekday ? "1" : "0");
  }, [data]);
  if (!data) return wasOn ? <div aria-hidden className="h-[64px] animate-pulse rounded-2xl border border-line bg-surface" /> : null;
  if (!data.on || !data.weekday) return null;
  const a = data.answer;

  if (a && !editing) {
    const n = a.today_task_ids.length + (a.today_note ? 1 : 0);
    return (
      <div className="flex min-w-0 items-center gap-3 rounded-2xl border border-line bg-surface px-4 py-3">
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-emerald-50 text-emerald-600 dark:text-emerald-400">
          <IconCheck size={16} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13.5px] font-semibold text-ink">Standup sent</div>
          <div className="truncate text-[12.5px] text-ink-muted">
            {n} thing{n === 1 ? "" : "s"} for today{a.blocker ? " · blocked" : ""} · your app groups see it at 11:30
          </div>
        </div>
        {isAdmin && (
          <Link href="/standup?view=team" className="hidden shrink-0 text-[12.5px] font-medium text-ink-muted hover:text-ink sm:inline">
            Team today
          </Link>
        )}
        <Button variant="secondary" size="sm" onClick={() => setEditing(true)}>
          Edit
        </Button>
      </div>
    );
  }

  return (
    <section className="rounded-2xl border border-line bg-surface">
      <header className="flex min-w-0 items-center gap-3 border-b border-line px-4 py-3 sm:px-5">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[15px] font-semibold text-ink">Your standup</h2>
          <p className="truncate text-[12.5px] text-ink-muted">20 seconds — your app groups see it at 11:30</p>
        </div>
        {editing && (
          <button type="button" onClick={() => setEditing(false)} aria-label="Close" className="tap grid h-8 w-8 shrink-0 place-items-center rounded-lg text-ink-muted hover:bg-canvas hover:text-ink">
            <IconX size={16} />
          </button>
        )}
      </header>
      <StandupForm
        data={data}
        onSaved={() => {
          setEditing(false);
          refresh();
        }}
      />
    </section>
  );
}

/** Tap tasks, say if anything blocks you, tick what got done. */
export function StandupForm({ data, onSaved }: { data: StandupData; onSaved: () => void }) {
  const { toast } = useToast();
  const a = data.answer;
  const [today, setToday] = useState<string[]>(a?.today_task_ids ?? data.open.filter((t) => t.status === "in_progress").map((t) => t.id).slice(0, 6));
  const [todayNote, setTodayNote] = useState(a?.today_note ?? "");
  const [done, setDone] = useState<string[]>(a?.done_task_ids ?? data.done.map((t) => t.id).slice(0, MAX));
  const [doneNote, setDoneNote] = useState(a?.done_note ?? "");
  const [blocked, setBlocked] = useState(!!a?.blocker);
  const [blocker, setBlocker] = useState(a?.blocker ?? "");
  const [busy, setBusy] = useState(false);
  useOnChange(a?.updated_at ?? null, () => {
    if (!a) return;
    setToday(a.today_task_ids);
    setTodayNote(a.today_note ?? "");
    setDone(a.done_task_ids);
    setDoneNote(a.done_note ?? "");
    setBlocked(!!a.blocker);
    setBlocker(a.blocker ?? "");
  });
  const toggle = (list: string[], set: (v: string[]) => void, id: string) => {
    if (list.includes(id)) return set(list.filter((x) => x !== id));
    if (list.length >= MAX) return toast(`Up to ${MAX} tasks`, "error");
    set([...list, id]);
  };
  const blockerText = blocked ? blocker.trim() : "";
  const empty = !today.length && !todayNote.trim() && !done.length && !doneNote.trim() && !blockerText;

  const save = async () => {
    if (busy || empty) return;
    if (blocked && !blockerText) return toast("Say what's blocking you — or pick No", "error");
    setBusy(true);
    const r = await postJson<{ error?: string }>("/api/standup", { today_task_ids: today, today_note: todayNote, done_task_ids: done, done_note: doneNote, blocker: blockerText });
    setBusy(false);
    if (!r.ok) return toast(r.data?.error || "Couldn't save your standup", "error");
    toast(a ? "Standup updated" : "Standup sent — thanks!", "success");
    mutate("/api/standup");
    onSaved();
  };

  return (
    <div className="flex flex-col">
      <Block step={1} title="What are you working on today?" hint="Tick your tasks for today" count={today.length}>
        {data.open.length ? null : <p className="text-[13px] text-ink-muted">You have no open tasks — add a line below.</p>}
        <Chips tasks={data.open} picked={today} tone="sky" onToggle={(id) => toggle(today, setToday, id)} note={todayNote} setNote={setTodayNote} notePlaceholder="What else are you on today?" />
      </Block>

      <Block step={2} title="Anything blocking you?" hint={blocked ? "Admins are told at once" : "Waiting on someone or something?"}>
        <div className="flex flex-wrap items-center gap-2">
          <div role="radiogroup" aria-label="Anything blocking you" className="inline-flex shrink-0 rounded-full bg-canvas p-0.5 ring-1 ring-line">
            {([false, true] as const).map((v) => (
              <button
                key={String(v)}
                type="button"
                role="radio"
                aria-checked={blocked === v}
                onClick={() => setBlocked(v)}
                className={cn(
                  "h-8 rounded-full px-4 text-[13px] font-medium transition-colors",
                  blocked === v ? (v ? "bg-red-600 text-white" : "bg-surface text-ink shadow-sm ring-1 ring-line") : "text-ink-muted hover:text-ink",
                )}
              >
                {v ? "Yes" : "No"}
              </button>
            ))}
          </div>
          {blocked && (
            <Input autoFocus value={blocker} onChange={(e) => setBlocker(e.target.value)} maxLength={300} placeholder="e.g. Waiting for the API docs" aria-label="What is blocking you" className="min-w-0 flex-1 basis-60" />
          )}
        </div>
      </Block>

      <Block step={3} title="Done since the last working day" hint={data.done.length ? "Untick anything that doesn't count" : undefined} count={done.length}>
        {data.done.length ? null : <p className="text-[13px] text-ink-muted">No task of yours was marked done since then.</p>}
        <Chips tasks={data.done} picked={done} tone="emerald" onToggle={(id) => toggle(done, setDone, id)} note={doneNote} setNote={setDoneNote} notePlaceholder="Other things you finished" />
      </Block>

      <div className="flex min-w-0 items-center gap-3 border-t border-line px-4 py-3 sm:px-5">
        <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink-muted">{a ? "Sent — you can change it until 11:30." : data.on ? "Posted to your app groups at 11:30." : "Standup is off — an admin can switch it on in Settings → Tasks."}</span>
        <Button onClick={() => void save()} disabled={busy || empty}>
          <IconCheck size={15} /> {busy ? "Saving…" : a ? "Update" : "Send"}
        </Button>
      </div>
    </div>
  );
}

function Block({ step, title, hint, count, children }: { step: number; title: string; hint?: string; count?: number; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-3 border-b border-line/70 px-4 py-4 last:border-b-0 sm:px-5">
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-ink/[0.06] text-[11.5px] font-semibold tabular-nums text-ink-muted">{step}</span>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[13.5px] font-semibold text-ink">{title}</h3>
          {hint && <p className="truncate text-[12px] text-ink-subtle">{hint}</p>}
        </div>
        {count != null && count > 0 && <span className="shrink-0 rounded-full bg-ink/[0.06] px-2 py-0.5 text-[11.5px] font-medium tabular-nums text-ink-muted">{count} selected</span>}
      </div>
      {children}
    </div>
  );
}

/** A checklist of the person's tasks: one row each (checkbox, T-number, title), 2 columns on wide screens. */
function Chips({ tasks, picked, tone, onToggle, note, setNote, notePlaceholder }: { tasks: StandupTask[]; picked: string[]; tone: "sky" | "emerald"; onToggle: (id: string) => void; note: string; setNote: (v: string) => void; notePlaceholder: string }) {
  const [all, setAll] = useState(false);
  const [noteOpen, setNoteOpen] = useState(!!note);
  // Picked ones always show, even past the first eight.
  const shown = all ? tasks : tasks.filter((t, i) => i < SHOWN || picked.includes(t.id));
  const more = tasks.length - shown.length;
  const row = tone === "sky" ? "border-sky-300 bg-sky-50" : "border-emerald-300 bg-emerald-50";
  const box = tone === "sky" ? "border-sky-600 bg-sky-600" : "border-emerald-600 bg-emerald-600";
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {shown.length > 0 && (
        <div className="grid min-w-0 grid-cols-1 gap-1.5 md:grid-cols-2">
          {shown.map((t) => {
            const sel = picked.includes(t.id);
            return (
              <button
                key={t.id}
                type="button"
                aria-pressed={sel}
                onClick={() => onToggle(t.id)}
                title={t.title}
                className={cn("flex min-h-11 min-w-0 items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors", sel ? row : "border-line bg-surface hover:border-ink/25 hover:bg-canvas/60")}
              >
                <span className={cn("grid h-[18px] w-[18px] shrink-0 place-items-center rounded-[5px] border-[1.5px] text-white transition-colors", sel ? box : "border-ink/25 bg-surface")}>{sel && <IconCheck size={12} />}</span>
                <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-ink-subtle">T-{t.number}</span>
                <span data-nowrap className={cn("min-w-0 flex-1 truncate text-[13px]", sel ? "font-medium text-ink" : "text-ink")}>{t.title}</span>
                {t.status === "on_hold" && <span className="shrink-0 rounded-full bg-amber-50 px-1.5 text-[10.5px] font-medium text-amber-800">On hold</span>}
              </button>
            );
          })}
        </div>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {more > 0 && (
          <button type="button" onClick={() => setAll(true)} className="h-8 shrink-0 rounded-md px-2 text-[12.5px] font-medium text-ink-muted hover:bg-canvas hover:text-ink">
            Show {more} more
          </button>
        )}
        {!noteOpen && (
          <button type="button" onClick={() => setNoteOpen(true)} className="flex h-8 shrink-0 items-center gap-1 rounded-md px-2 text-[12.5px] font-medium text-ink-muted hover:bg-canvas hover:text-ink">
            <IconPlus size={13} /> Add something else
          </button>
        )}
      </div>
      {noteOpen && <Input autoFocus={!note} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder={notePlaceholder} aria-label={notePlaceholder} />}
    </div>
  );
}

/** Admins: everyone's answer today as cards — blocked first, then answered, then not yet. */
export function StandupTeamGrid({ rows }: { rows: StandupTeamRow[] }) {
  const answered = rows.filter((r) => r.answered).length;
  const blocked = rows.filter((r) => r.blocker).length;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-2 text-[12.5px]">
        <span className="rounded-full bg-canvas px-3 py-1 text-ink ring-1 ring-line">{answered} of {rows.length} answered</span>
        {blocked > 0 && <span className="rounded-full bg-red-50 px-3 py-1 font-medium text-red-700 ring-1 ring-red-200 dark:text-red-300">{blocked} blocked</span>}
      </div>
      <ul className="grid grid-cols-1 gap-3 md:grid-cols-2 2xl:grid-cols-3">
        {rows.map((r) => (
          <li key={r.id} className={cn("flex min-w-0 flex-col gap-2 rounded-2xl border bg-surface p-4", r.blocker ? "border-red-300" : "border-line", !r.answered && "opacity-70")}>
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[11px] font-semibold text-white" style={{ backgroundColor: r.color }} aria-hidden>
                {r.name.split(/\s+/).slice(0, 2).map((w) => w[0] ?? "").join("").toUpperCase()}
              </span>
              <span className="min-w-0 flex-1 truncate text-[14px] font-semibold text-ink">{r.name}</span>
              {!r.answered && <span className="shrink-0 text-[12px] text-ink-subtle">Not answered yet</span>}
            </div>
            {r.blocker && (
              <p className="flex items-start gap-1.5 break-words rounded-lg bg-red-50 px-2.5 py-1.5 text-[12.5px] text-red-800">
                <IconAlert size={13} className="mt-0.5 shrink-0" /> <span className="min-w-0">{r.blocker}</span>
              </p>
            )}
            {(r.today.length > 0 || r.today_note) && (
              <ul className="flex flex-col gap-0.5">
                {r.today.map((t) => (
                  <li key={t.number} className="min-w-0 truncate text-[12.5px] text-ink">
                    <span className="font-semibold tabular-nums text-ink-subtle">T-{t.number}</span> {t.title}
                  </li>
                ))}
                {r.today_note && <li className="break-words text-[12.5px] text-ink-muted">{r.today_note}</li>}
              </ul>
            )}
            {(r.done.length > 0 || r.done_note) && (
              <p className="flex min-w-0 items-center gap-1.5 text-[12px] text-ink-subtle">
                <IconCheckCircle size={12} className="shrink-0 text-emerald-600" />
                <span className="min-w-0 truncate">Done: {[...r.done.map((t) => `T-${t.number}`), r.done_note].filter(Boolean).join(", ")}</span>
              </p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
