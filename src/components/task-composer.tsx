"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { closeForNavigation } from "@/components/ui/use-modal-chrome";
import type { TaskFormValues, TargetRef } from "@/components/task-form";
import { useToast } from "@/components/ui/toast";
import { useSession } from "@/components/providers/session-provider";
import { mutate, mutatePrefix } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import type { Platform, Priority, TaskType } from "@/lib/domain";
import type { TaskCard } from "@/lib/types";
import type { SameTask } from "@/lib/task-dup";
import { takeTask } from "@/components/same-task";

interface ComposerDefaults {
  /** Pre-select an app; with `platform` one target, with "both"/none every platform the app has. */
  app_id?: string | null;
  platform?: Platform | null;
  /** Explicit targets win over app_id/platform. */
  targets?: TargetRef[];
  /** A general task about these apps (no platforms). */
  general_app_ids?: string[];
  assignee_ids?: string[];
  type?: TaskType;
  priority?: Priority;
  /** Link the matching target to this version right after creation. */
  release_id?: string | null;
  /** Attach to this meeting series (a meeting's "New task"): it joins that series' meetings. */
  series_id?: string | null;
  series_name?: string | null;
  /** (041) The meeting the task was given in (the meeting page's "New task", an action item). */
  origin_meeting_id?: string | null;
  origin_meeting_title?: string | null;
  /** Prefill (e.g. an action item heard in the meeting's transcript). */
  title?: string;
  description?: string;
  /** Prefill the due date (YYYY-MM-DD), e.g. a deadline written in a chat message. */
  due_date?: string | null;
  /** Prefill Zoho task IDs (e.g. written in a chat message). */
  zoho_ids?: string[];
  /** Made from a recording's action item: which one (it notes the task it became). */
  action_ref?: string;
  action_meeting_id?: string;
  /** Called with the created task — or the existing one used instead of a duplicate. */
  onCreated?: (task: TaskCard) => void;
}

// The form is in every page's shell but opened on demand: its code is fetched in idle time
// after the page has loaded (so "New task" still opens at once) instead of with the first paint.
const loadTaskForm = () => import("@/components/task-form");
const TaskFormSheet = dynamic(() => loadTaskForm().then((m) => m.TaskFormSheet));

const Ctx = createContext<{ open: (d?: ComposerDefaults) => void }>({ open: () => {} });

/** Open the global "New task" sheet from anywhere (sidebar, pages, the `c` key). */
export function useTaskComposer() {
  return useContext(Ctx);
}

export function TaskComposerProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<{ key: number; defaults: ComposerDefaults } | null>(null);
  const open = useCallback((defaults: ComposerDefaults = {}) => setState((s) => ({ key: (s?.key ?? 0) + 1, defaults })), []);
  const value = useMemo(() => ({ open }), [open]);
  useEffect(() => {
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
    const go = () => void loadTaskForm().catch(() => {});
    if (w.requestIdleCallback) {
      const id = w.requestIdleCallback(go, { timeout: 5000 });
      return () => w.cancelIdleCallback?.(id);
    }
    const t = window.setTimeout(go, 2500);
    return () => window.clearTimeout(t);
  }, []);
  return (
    <Ctx.Provider value={value}>
      {children}
      {state && <Composer key={state.key} defaults={state.defaults} onClose={() => setState(null)} />}
    </Ctx.Provider>
  );
}

function initialTargets(d: ComposerDefaults): TargetRef[] {
  if (d.targets) return d.targets;
  if (!d.app_id) return [];
  if (d.platform === "android" || d.platform === "ios") return [{ app_id: d.app_id, platform: d.platform }];
  // "both" / unknown: the server trims to the platforms the app really has.
  return [
    { app_id: d.app_id, platform: "android" },
    { app_id: d.app_id, platform: "ios" },
  ];
}

function Composer({ defaults, onClose }: { defaults: ComposerDefaults; onClose: () => void }) {
  const router = useRouter();
  const { toast } = useToast();
  const { me } = useSession();

  async function create(values: TaskFormValues, open: boolean, another = false): Promise<string | null> {
    const { ok, data } = await postJson<{ task?: TaskCard; error?: string }>("/api/tasks", { ...values, release_id: defaults.release_id ?? null, ...(defaults.action_ref ? { action_ref: defaults.action_ref, action_meeting_id: defaults.action_meeting_id } : {}) });
    if (!ok || !data?.task) return data?.error || "Couldn't create the task.";
    // Every list that could contain it, plus the dashboard counts.
    mutatePrefix("/api/tasks");
    mutatePrefix("/api/releases");
    mutate("/api/dashboard");
    mutatePrefix("/api/apps"); // the app pages' counts too
    mutatePrefix("/api/meetings/"); // a series task joins open meetings (and a closed one's follow-up list)
    defaults.onCreated?.(data.task);
    toast(`Task T-${data.task.number} created`);
    if (another) return null; // "Create another": the form stays open for the next one
    if (open) closeForNavigation();
    onClose();
    if (open) router.push(`/tasks/${data.task.id}`);
    return null;
  }

  // It was a task already: nothing is created, the new wording goes on that one.
  async function takeExisting(same: SameTask, values: { title: string; description: string }, addIds: string[]): Promise<string | null> {
    const r = await takeTask(same.id, { ...values, add_ids: addIds, meeting_id: defaults.origin_meeting_id ?? defaults.action_meeting_id ?? null, action_ref: defaults.action_ref });
    if (!r.task) return r.error ?? "Couldn't use that task";
    defaults.onCreated?.(r.task);
    toast(`Using T-${same.number} — no new task was made`);
    onClose();
    return null;
  }

  return (
    <TaskFormSheet
      mode="create"
      initial={{
        targets: initialTargets(defaults),
        general_app_ids: defaults.general_app_ids ?? [],
        // The person creating it is assigned by default (the form drops them if they can't be — not on the task's app).
        assignee_ids: defaults.assignee_ids ?? (me ? [me.id] : []),
        type: defaults.type,
        priority: defaults.priority,
        series_id: defaults.series_id ?? null,
        series_name: defaults.series_name ?? null,
        origin_meeting_id: defaults.origin_meeting_id ?? null,
        origin_meeting_title: defaults.origin_meeting_title ?? null,
        title: defaults.title,
        description: defaults.description,
        due_date: defaults.due_date ?? undefined,
        zoho_ids: defaults.zoho_ids ?? [],
      }}
      onClose={onClose}
      onSubmit={(v, o) => create(v, false, o?.another)}
      secondaryLabel="Create & open"
      onSecondary={(v) => create(v, true)}
      // Added to one version: the existing task would not go into it, so the hint only points to it.
      onUseExisting={defaults.release_id ? undefined : takeExisting}
    />
  );
}
