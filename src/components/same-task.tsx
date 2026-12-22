"use client";

import { useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/misc";
import { StatusBadge } from "@/components/ui/task-chips";
import { IconAlert } from "@/components/ui/icons";
import { cn } from "@/lib/cn";
import { postJson } from "@/lib/http";
import { taskRef } from "@/lib/domain";
import { istDate } from "@/lib/time";
import { mutate, mutatePrefix } from "@/lib/client-cache";
import type { NewTask, SameTask } from "@/lib/task-dup";
import type { TaskCard } from "@/lib/types";

/** Which of these are already tasks (only tasks this person can open). Null = the check couldn't be made; never a reason to stop. */
export async function checkSame(items: NewTask[], waitMs = 11_000): Promise<(SameTask | null)[] | null> {
  const r = await postJson<{ matches?: (SameTask | null)[] }>("/api/tasks/similar", { items }, "POST", waitMs);
  return r.ok && Array.isArray(r.data?.matches) ? r.data.matches : null;
}

export interface UseTaskInput {
  title: string;
  description?: string | null;
  add_ids?: string[];
  meeting_id?: string | null;
  action_ref?: string;
}
/** "Use this task": the new wording goes on it as a comment, and it counts as given in the meeting. */
export async function takeTask(id: string, input: UseTaskInput): Promise<{ task?: TaskCard; error?: string }> {
  const r = await postJson<{ task?: TaskCard; error?: string }>(`/api/tasks/${id}/reuse`, input);
  if (!r.ok || !r.data?.task) return { error: r.status === 0 ? "Couldn't reach the server — check your connection." : r.data?.error || "Couldn't use that task" };
  mutatePrefix("/api/tasks");
  mutate("/api/dashboard");
  mutatePrefix("/api/meetings/");
  return { task: r.data.task };
}

const names = (xs: { name: string }[]) => xs.map((x) => x.name).join(", ");

/**
 * "Looks like T-58 is the same task": what it is, who has it, and the two ways on. `people` = those chosen for
 * the new task who aren't on the existing one; they are added only when ticked.
 */
export function SameTaskCard({
  same,
  people = [],
  busy,
  onUse,
  onCreate,
  className,
}: {
  same: SameTask;
  people?: { id: string; name: string }[];
  busy?: boolean;
  /** Left out where using it makes no sense (a task added to one version). */
  onUse?: (addIds: string[]) => void;
  /** Shown as "Create a new one anyway". */
  onCreate?: () => void;
  className?: string;
}) {
  const [addPeople, setAddPeople] = useState(false);
  const extra = people.filter((p) => !same.assignees.some((a) => a.id === p.id));
  return (
    <div className={cn("rounded-xl border border-amber-200 bg-amber-50 p-3", className)}>
      <p className="flex items-start gap-1.5 text-[12.5px] font-semibold text-amber-900">
        <IconAlert size={14} className="mt-0.5 shrink-0" />
        <span className="min-w-0">This looks like a task you already have</span>
      </p>
      <div className="mt-2 rounded-lg border border-line bg-surface px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[12px] font-semibold tabular-nums text-ink-subtle">{taskRef(same.number)}</span>
          <StatusBadge status={same.status} />
        </div>
        <Link href={`/tasks/${same.id}`} target="_blank" className="mt-1 block break-words text-[13.5px] font-medium leading-snug text-ink hover:text-brand-700" title="Open it in a new tab">
          {same.title}
        </Link>
        <p className="mt-1 break-words text-[12px] leading-snug text-ink-muted">
          {same.assignees.length ? `With ${names(same.assignees)}` : "Nobody assigned"}
          {`. Added${same.created_by ? ` by ${same.created_by.name}` : ""} on ${istDate(same.created_at)}`}
          {same.status === "done" && same.completed_at ? `, done on ${istDate(same.completed_at)}` : ""}.
        </p>
      </div>
      {onUse && extra.length > 0 && (
        <label className="mt-2.5 flex cursor-pointer select-none items-start gap-2 text-[12.5px] leading-snug text-ink">
          <input type="checkbox" checked={addPeople} onChange={(e) => setAddPeople(e.target.checked)} className="mt-px h-4 w-4 shrink-0 accent-ink" />
          <span className="min-w-0 break-words">Also add {names(extra)} to it</span>
        </label>
      )}
      {/* type="button": the card sits inside the task form, where a plain button would also submit it. */}
      <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        {onUse && (
          <Button type="button" size="sm" onClick={() => onUse(addPeople ? extra.map((p) => p.id) : [])} disabled={busy}>
            {busy ? <Spinner /> : null} Use {taskRef(same.number)}
          </Button>
        )}
        {onCreate && (
          <Button type="button" size="sm" variant="secondary" onClick={onCreate} disabled={busy}>
            Create a new one anyway
          </Button>
        )}
      </div>
      {onUse && <p className="mt-2 text-[11.5px] leading-snug text-ink-muted">Using it creates nothing new. Anything extra you wrote is added to {taskRef(same.number)} as a comment.</p>}
    </div>
  );
}
