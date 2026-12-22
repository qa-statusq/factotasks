"use client";

import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { useSubmitShortcut } from "@/lib/use-submit-shortcut";
import { useDiscardGuard, same } from "@/lib/use-discard-guard";
import { Button } from "@/components/ui/button";
import { Field, Input, Textarea, controlClass } from "@/components/ui/field";
import { Dropdown } from "@/components/ui/dropdown";
import { Sheet } from "@/components/ui/sheet";
import { PeoplePicker } from "@/components/ui/people-picker";
import { DateInput } from "@/components/ui/date-input";
import { prettyDate } from "@/components/release-format";
import { LabelChip, AppTile, ZohoChip } from "@/components/ui/task-chips";
import { Spinner, LoadError } from "@/components/ui/misc";
import { useSession } from "@/components/providers/session-provider";
import { useNeedsApproval } from "@/lib/use-policy";
import { useToast } from "@/components/ui/toast";
import { useCachedFetch } from "@/lib/client-cache";
import { usePref } from "@/lib/use-pref";
import { SameTaskCard, checkSame } from "@/components/same-task";
import type { SameTask } from "@/lib/task-dup";
import { cn } from "@/lib/cn";
import { TITLE_INPUT_MAX, LIMITS, PRIORITIES, PRIORITY_META, TASK_TYPES, TYPE_META, type Priority, type TaskType } from "@/lib/domain";
import { IconAndroid, IconApple, IconCheck, IconSearch, IconSparkle } from "@/components/ui/icons";
import { postJson } from "@/lib/http";
import { ZOHO_MAX, zohoIdOf } from "@/lib/zoho";
import { Segmented } from "@/components/ui/segmented";
import type { AppOverview, UserBrief } from "@/lib/types";

/** One place a task must ship: an app on a platform. */
export interface TargetRef {
  app_id: string;
  platform: "android" | "ios";
}

export interface TaskFormValues {
  title: string;
  description: string;
  /** Empty = general task. */
  targets: TargetRef[];
  /** A general task's apps — no platform, never released (empty for app tasks). */
  general_app_ids: string[];
  type: TaskType;
  priority: Priority;
  assignee_ids: string[];
  due_date: string | null;
  labels: string[];
  /** (063) Zoho task IDs (FH-T245), optional. */
  zoho_ids?: string[];
  estimate_hours: number | null;
  /** Meeting series the task is attached to; null = none. */
  series_id: string | null;
  /** Its name, so the field can show it even to someone outside that series. */
  series_name?: string | null;
  /** (041) The meeting this task was given in; null = none. */
  origin_meeting_id?: string | null;
  /** Its title, so the field can show it even once it is out of the recent list. */
  origin_meeting_title?: string | null;
}

const TYPE_OPTIONS = TASK_TYPES.map((t) => ({ value: t, label: TYPE_META[t].label }));
const PRIORITY_OPTIONS = PRIORITIES.map((p) => ({ value: p, label: PRIORITY_META[p].label }));

/**
 * Where a task ships. First an explicit choice — General task (no app) or App
 * task — so nobody has to guess how to make a general one. App tasks then get
 * a compact picker that stays tidy with a dozen apps: selected targets as
 * removable chips, a search box, "all Android / all iOS" shortcuts, and a
 * scrolling list with an Android and an iOS toggle per app.
 */
function TargetPicker({ apps, value, onChange, general, onGeneral }: { apps: AppOverview[]; value: TargetRef[]; onChange: (v: TargetRef[]) => void; general: string[]; onGeneral: (ids: string[]) => void }) {
  const [mode, setMode] = useState<"general" | "app">(value.length ? "app" : "general");
  const [q, setQ] = useState("");
  const has = (appId: string, platform: "android" | "ios") => value.some((t) => t.app_id === appId && t.platform === platform);
  const toggle = (appId: string, platform: "android" | "ios") => onChange(has(appId, platform) ? value.filter((t) => !(t.app_id === appId && t.platform === platform)) : [...value, { app_id: appId, platform }]);
  const platformsOf = (a: AppOverview) => (["android", "ios"] as const).filter((p) => (p === "android" ? a.has_android : a.has_ios));
  const toggleApp = (a: AppOverview) => {
    const plats = platformsOf(a);
    const all = plats.every((p) => has(a.id, p));
    onChange(all ? value.filter((t) => t.app_id !== a.id) : [...value.filter((t) => t.app_id !== a.id), ...plats.map((platform) => ({ app_id: a.id, platform }))]);
  };
  const live = apps.filter((a) => a.status !== "archived" || value.some((t) => t.app_id === a.id));
  const byId = new Map(live.map((a) => [a.id, a]));
  const needle = q.trim().toLowerCase();
  const list = needle ? live.filter((a) => a.name.toLowerCase().includes(needle)) : live;
  const appCount = new Set(value.map((t) => t.app_id)).size;
  const chip = (on: boolean, disabled?: boolean) => cn("inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12px] font-semibold ring-1 ring-inset transition-colors", on ? "bg-ink text-on-ink ring-ink" : "bg-surface text-ink-muted ring-line hover:text-ink", disabled && "cursor-not-allowed opacity-40 hover:text-ink-muted");

  return (
    <div className="flex flex-col gap-2.5">
      <Segmented
        value={mode}
        onChange={(m) => {
          setMode(m);
          // One or the other: switching clears what the other kind had picked.
          if (m === "general") onChange([]);
          else onGeneral([]);
        }}
        options={[
          { value: "general", label: "General task" },
          { value: "app", label: "App task" },
        ]}
        aria-label="Task kind"
        className="self-start"
      />
      {mode === "general" ? (
        <GeneralAppsPicker apps={live} value={general} onChange={onGeneral} />
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-surface">
          {/* Summary line: fixed height, so ticking an app never pushes the list down */}
          <div className="flex h-9 items-center gap-2 border-b border-line/70 bg-canvas/60 px-3 text-[12px]">
            {value.length === 0 ? (
              <span className="text-ink-subtle">Nothing picked yet — tick the apps and platforms below.</span>
            ) : (
              <>
                <span className="font-medium text-ink">
                  {value.length} target{value.length === 1 ? "" : "s"} · {appCount} app{appCount === 1 ? "" : "s"}
                </span>
                <span className="inline-flex min-w-0 flex-1 items-center gap-1 overflow-hidden" title={[...new Set(value.map((t) => byId.get(t.app_id)?.name ?? ""))].filter(Boolean).join(", ")}>
                  {[...new Map(value.map((t) => [t.app_id, byId.get(t.app_id)])).values()].filter((a): a is AppOverview => !!a).slice(0, 8).map((a) => (
                    <AppTile key={a.id} name={a.name} color={a.color} iconUrl={a.icon_url} className="h-4 w-4 rounded-[4px] text-[7px]" />
                  ))}
                  {appCount > 8 && <span className="text-ink-subtle">+{appCount - 8}</span>}
                </span>
                <button type="button" onClick={() => onChange([])} className="ml-auto shrink-0 text-[11.5px] font-medium text-ink-subtle hover:text-ink">
                  Clear
                </button>
              </>
            )}
          </div>
          {/* Search + shortcuts */}
          <div className="px-3 py-2">
            <div className="relative">
              <IconSearch size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-subtle" />
              <input data-nested-input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search apps" className={cn(controlClass, "h-8 pl-7 text-[12.5px]")} aria-label="Search apps" />
            </div>
          </div>
          {/* App list */}
          {live.length === 0 ? (
            <p className="px-3 pb-3 text-[13px] text-ink-subtle">No apps yet. Add one under Apps, or make this a general task.</p>
          ) : list.length === 0 ? (
            <p className="px-3 pb-3 text-[13px] text-ink-subtle">No app matches.</p>
          ) : (
            <ul className="max-h-52 divide-y divide-line/60 overflow-y-auto border-t border-line/70">
              {list.map((a) => {
                const anyOn = value.some((t) => t.app_id === a.id);
                return (
                  <li key={a.id} className={cn("flex items-center gap-2.5 px-3 py-1.5", anyOn && "bg-emerald-50/40")}>
                    <button type="button" onClick={() => toggleApp(a)} className="flex min-w-0 flex-1 items-center gap-2.5 text-left" title="Toggle every platform of this app">
                      <span className={cn("flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[5px] ring-1 ring-inset", anyOn ? "bg-emerald-600 text-white ring-emerald-600" : "bg-surface ring-line")}>{anyOn && <IconCheck size={12} />}</span>
                      <AppTile name={a.name} color={a.color} iconUrl={a.icon_url} className="h-6 w-6 rounded-md text-[9px]" />
                      <span className="line-clamp-2 min-w-0 break-words text-[13px] font-medium leading-snug text-ink">{a.name}</span>
                    </button>
                    <div className="flex shrink-0 items-center gap-1">
                      <button type="button" onClick={() => a.has_android && toggle(a.id, "android")} disabled={!a.has_android} className={chip(has(a.id, "android"), !a.has_android)} aria-pressed={has(a.id, "android")} title={a.has_android ? "Android" : "Not on Android"}>
                        <IconAndroid size={12} /> Android
                      </button>
                      <button type="button" onClick={() => a.has_ios && toggle(a.id, "ios")} disabled={!a.has_ios} className={chip(has(a.id, "ios"), !a.has_ios)} aria-pressed={has(a.id, "ios")} title={a.has_ios ? "iOS" : "Not on iOS"}>
                        <IconApple size={12} /> iOS
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="border-t border-line/70 px-3 py-2 text-[11.5px] text-ink-subtle">Every app and platform this task must land on. Each one ships through its own version, on its own date.</p>
        </div>
      )}
    </div>
  );
}

/**
 * A general task's apps: names only — no platforms, nothing to release. None = a
 * team-wide task (the first slide of a meeting); one app = that app's tasks; several =
 * "Across apps". Members of those apps see it and their meetings carry it.
 */
function GeneralAppsPicker({ apps, value, onChange }: { apps: AppOverview[]; value: string[]; onChange: (ids: string[]) => void }) {
  const [q, setQ] = useState("");
  const live = apps.filter((a) => a.status !== "archived" || value.includes(a.id));
  const needle = q.trim().toLowerCase();
  const list = needle ? live.filter((a) => a.name.toLowerCase().includes(needle)) : live;
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  const picked = live.filter((a) => value.includes(a.id));
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface">
      <div className="flex min-h-9 items-center gap-2 border-b border-line/70 bg-canvas/60 px-3 py-1.5 text-[12px]">
        {picked.length === 0 ? (
          <span className="text-ink-subtle">No app — a team-wide task. Or tick the apps it is about.</span>
        ) : (
          <>
            <span className="font-medium text-ink">
              About {picked.length} app{picked.length === 1 ? "" : "s"}
            </span>
            <span className="min-w-0 flex-1 truncate text-ink-muted">{picked.map((a) => a.name).join(", ")}</span>
            <button type="button" onClick={() => onChange([])} className="ml-auto shrink-0 text-[11.5px] font-medium text-ink-subtle hover:text-ink">
              Clear
            </button>
          </>
        )}
      </div>
      {live.length > 6 && (
        <div className="px-3 pt-2">
          <div className="relative">
            <IconSearch size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-subtle" />
            <input data-nested-input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search apps" className={cn(controlClass, "h-8 pl-7 text-[12.5px]")} aria-label="Search apps" />
          </div>
        </div>
      )}
      {live.length === 0 ? (
        <p className="px-3 py-3 text-[13px] text-ink-subtle">No apps yet.</p>
      ) : list.length === 0 ? (
        <p className="px-3 py-3 text-[13px] text-ink-subtle">No app matches.</p>
      ) : (
        <ul className="mt-1 max-h-48 divide-y divide-line/60 overflow-y-auto border-t border-line/70">
          {list.map((a) => {
            const on = value.includes(a.id);
            return (
              <li key={a.id}>
                <button type="button" onClick={() => toggle(a.id)} aria-pressed={on} className={cn("flex w-full items-center gap-2.5 px-3 py-1.5 text-left", on && "bg-emerald-50/40")}>
                  <span className={cn("flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[5px] ring-1 ring-inset", on ? "bg-emerald-600 text-white ring-emerald-600" : "bg-surface ring-line")}>{on && <IconCheck size={12} />}</span>
                  <AppTile name={a.name} color={a.color} iconUrl={a.icon_url} className="h-6 w-6 rounded-md text-[9px]" />
                  <span className="min-w-0 truncate text-[13px] font-medium text-ink" title={a.name}>{a.name}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <p className="border-t border-line/70 px-3 py-2 text-[11.5px] text-ink-subtle">Not released per platform. No app: shown first in a meeting. One app: with that app&rsquo;s tasks. Several: under &ldquo;Across apps&rdquo;.</p>
    </div>
  );
}

/**
 * The one task form, used by the global composer (create) and the task page
 * (edit). `onSubmit` returns an error message to show, or null on success;
 * the caller owns navigation / cache invalidation / toasts.
 */
export function TaskFormSheet({
  mode,
  initial,
  onClose,
  onSubmit,
  secondaryLabel,
  onSecondary,
  onUseExisting,
}: {
  mode: "create" | "edit";
  initial?: Partial<TaskFormValues>;
  onClose: () => void;
  /** `another`: the person ticked "Create another" — the caller keeps the sheet open. */
  onSubmit: (values: TaskFormValues, opts?: { another: boolean }) => Promise<string | null>;
  /** Optional second submit (e.g. "Create & open"). */
  secondaryLabel?: string;
  onSecondary?: (values: TaskFormValues) => Promise<string | null>;
  /** Creating: the task already exists — use that one. Absent = the hint only points to it. */
  onUseExisting?: (same: SameTask, values: { title: string; description: string }, addIds: string[]) => Promise<string | null>;
}) {
  const { me } = useSession();
  const { toast } = useToast();
  const { data: usersData, error: usersErr, refresh: usersRetry } = useCachedFetch<{ users: UserBrief[] }>("/api/users");
  const { data: appsData, error: appsErr, refresh: appsRetry } = useCachedFetch<{ apps: AppOverview[] }>("/api/apps");
  const allUsers = useMemo(() => usersData?.users ?? [], [usersData]);
  const apps = useMemo(() => appsData?.apps ?? [], [appsData]);

  const [title, setTitle] = useState(initial?.title ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [rawTargets, setTargets] = useState<TargetRef[]>(initial?.targets ?? []);
  const [generalApps, setGeneralApps] = useState<string[]>(initial?.general_app_ids ?? []);
  // Only platforms the app really has: a form opened with an app pre-selected (a meeting's or
  // an app page's "New task") may name both, and the server refuses a platform the app lacks.
  const targets = useMemo(
    () => (appsData ? rawTargets.filter((t) => apps.some((a) => a.id === t.app_id && (t.platform === "android" ? a.has_android : a.has_ios))) : rawTargets),
    [appsData, apps, rawTargets]
  );
  const [type, setType] = useState<TaskType>(initial?.type ?? "feature");
  const [priority, setPriority] = useState<Priority>(initial?.priority ?? "medium");
  const [assignees, setAssignees] = useState<string[]>(initial?.assignee_ids ?? []);
  // Only members of the target app(s) can be assigned; a general task is open
  // to everyone. Changing the targets prunes anyone who no longer qualifies.
  const eligibleFor = useCallback(
    (t: TargetRef[]) => {
      if (!t.length) return allUsers;
      const ok = new Set<string>();
      for (const a of apps) if (t.some((x) => x.app_id === a.id)) for (const m of a.members) ok.add(m.user.id);
      return allUsers.filter((u) => ok.has(u.id));
    },
    [allUsers, apps]
  );
  // The apps the task is on: where it ships, or a general task's apps (same people rule for both).
  const onApps = useMemo<TargetRef[]>(() => (targets.length ? targets : generalApps.map((app_id) => ({ app_id, platform: "android" as const }))), [targets, generalApps]);
  const users = useMemo(() => eligibleFor(onApps), [eligibleFor, onApps]);
  // Creating: only people who can be assigned (a default — the creator — not on the chosen app is left out
  // instead of failing on save). Editing keeps the list as it is; the server explains any problem.
  const listsReady = !!usersData && !!appsData;
  const pickedAssignees = useMemo(() => (mode === "create" && listsReady ? assignees.filter((id) => users.some((u) => u.id === id)) : assignees), [mode, listsReady, assignees, users]);
  const targetAppNames = useMemo(() => apps.filter((a) => onApps.some((t) => t.app_id === a.id)).map((a) => a.name), [apps, onApps]);
  const prune = (on: TargetRef[]) => {
    if (!usersData || !appsData) return; // lists still loading: nothing to prune against yet
    const ok = new Set(eligibleFor(on).map((u) => u.id));
    setAssignees((a) => a.filter((id) => ok.has(id)));
  };
  const changeTargets = (t: TargetRef[]) => {
    setTargets(t);
    prune(t.length ? t : generalApps.map((app_id) => ({ app_id, platform: "android" as const })));
  };
  const changeGeneral = (ids: string[]) => {
    setGeneralApps(ids);
    prune(targets.length ? targets : ids.map((app_id) => ({ app_id, platform: "android" as const })));
  };
  const [due, setDue] = useState(initial?.due_date ?? "");
  // A member's edit saves at once; only moving a due date that is set goes to an admin (068).
  const editAsks = useNeedsApproval() && mode === "edit";
  // Saved at once, a due date, once set, is the admins' to move (the server enforces it too): members may add one, not change it.
  const dueLocked = mode === "edit" && !!initial?.due_date && me?.role !== "admin" && !editAsks;
  const [labels, setLabels] = useState<string[]>(initial?.labels ?? []);
  const [labelDraft, setLabelDraft] = useState("");
  const [zoho, setZoho] = useState<string[]>(initial?.zoho_ids ?? []);
  const [zohoDraft, setZohoDraft] = useState("");
  const [estimate, setEstimate] = useState(initial?.estimate_hours != null ? String(initial.estimate_hours) : "");
  const [seriesId, setSeriesId] = useState<string>(initial?.series_id ?? "");
  const { data: seriesData } = useCachedFetch<{ series: { id: string; name: string; color: string }[] }>("/api/meeting-series");
  const seriesOptions = useMemo(() => {
    const list = (seriesData?.series ?? []).map((s) => ({ value: s.id, label: s.name }));
    // A task already attached to a series this person is not part of keeps showing it (unchanged on save).
    if (initial?.series_id && !list.some((o) => o.value === initial.series_id)) list.push({ value: initial.series_id, label: initial.series_name || "Its current meeting series" });
    return [{ value: "", label: "Not attached to a series" }, ...list];
  }, [seriesData, initial?.series_id, initial?.series_name]);
  // Nothing to choose from: no field at all (admins always see it once a series exists).
  const showSeries = seriesOptions.length > 1;
  // (041) The meeting a task was given in is never a field here: it comes from the meeting page's
  // "Add a task", or the server sets it when the task is attached to a series above (see lib/tasks autoOrigin).
  // An edit just carries the value through unchanged.
  const originId = initial?.origin_meeting_id ?? "";
  const [busy, setBusy] = useState<false | "primary" | "secondary" | "same">(false);
  // Validation and save problems surface as error toasts, not inline text.
  const setError = (m: string) => {
    if (m) toast(m, "error");
  };
  const titleRef = useRef<HTMLInputElement>(null);
  // "Create another" (create mode): after saving, the form stays open with everything but the
  // title and description, ready for the next task — the way Jira and Linear do it. Remembered.
  const [another, setAnother] = usePref<boolean>("task.createAnother", false);

  useEffect(() => {
    const t = window.setTimeout(() => titleRef.current?.focus(), 30);
    return () => window.clearTimeout(t);
  }, []);

  function addLabel(raw: string) {
    const l = raw.trim().replace(/^#/, "").toLowerCase().slice(0, LIMITS.label);
    if (!l) return;
    setLabels((cur) => (cur.includes(l) || cur.length >= LIMITS.labelsPerTask ? cur : [...cur, l]));
    setLabelDraft("");
  }

  /** A typed or pasted Zoho ID / link → the ID; false when it can't be one. */
  function addZoho(raw: string): boolean {
    const v = raw.trim();
    if (!v) return true;
    const id = zohoIdOf(v);
    if (!id) {
      toast(`“${v.slice(0, 40)}” isn't a Zoho task ID`, "error");
      return false;
    }
    setZoho((cur) => (cur.includes(id) || cur.length >= ZOHO_MAX ? cur : [...cur, id]));
    setZohoDraft("");
    return true;
  }

  function collect(): TaskFormValues | null {
    const t = title.trim();
    if (!t) {
      setError("Give the task a title.");
      titleRef.current?.focus();
      return null;
    }
    if (t.length > LIMITS.title) {
      setError(`The title is too long (${t.length} of ${LIMITS.title}) — tap “Make title & details” to split it, or shorten it.`);
      titleRef.current?.focus();
      return null;
    }
    const pending = labelDraft.trim().replace(/^#/, "").toLowerCase();
    const allLabels = pending && !labels.includes(pending) ? [...labels, pending] : labels;
    const pendingZoho = zohoDraft.trim() ? zohoIdOf(zohoDraft) : null;
    if (zohoDraft.trim() && !pendingZoho) {
      toast(`“${zohoDraft.trim().slice(0, 40)}” isn't a Zoho task ID`, "error");
      return null;
    }
    const allZoho = pendingZoho && !zoho.includes(pendingZoho) ? [...zoho, pendingZoho].slice(0, ZOHO_MAX) : zoho;
    return {
      title: t,
      description,
      targets,
      general_app_ids: targets.length ? [] : generalApps,
      type,
      priority,
      assignee_ids: pickedAssignees,
      due_date: due || null,
      labels: allLabels,
      zoho_ids: allZoho,
      estimate_hours: estimate ? Number(estimate) : null,
      series_id: seriesId || null,
      origin_meeting_id: originId || null,
    };
  }

  // What "unchanged" means: the opening values, or — after "Create another" — the choices
  // carried over to the next task (closing then asks nothing unless something new was typed).
  const [base, setBase] = useState(() => ({
    targets: initial?.targets ?? [],
    general: initial?.general_app_ids ?? [],
    type: initial?.type ?? "feature",
    priority: initial?.priority ?? "medium",
    assignees: initial?.assignee_ids ?? [],
    due: initial?.due_date ?? "",
    labels: initial?.labels ?? [],
    zoho: initial?.zoho_ids ?? [],
    estimate: initial?.estimate_hours != null ? String(initial.estimate_hours) : "",
    seriesId: initial?.series_id ?? "",
    originId: initial?.origin_meeting_id ?? "",
    title: initial?.title ?? "",
    description: initial?.description ?? "",
  }));
  const dirty =
    !same(title, base.title) ||
    !same(description, base.description) ||
    !same(rawTargets.map((t) => `${t.app_id}:${t.platform}`), base.targets.map((t) => `${t.app_id}:${t.platform}`)) ||
    !same(generalApps, base.general) ||
    type !== base.type ||
    priority !== base.priority ||
    !same(assignees, base.assignees) ||
    !same(due, base.due) ||
    !same(labels, base.labels) ||
    !same(zoho, base.zoho) ||
    !!zohoDraft.trim() ||
    !same(estimate, base.estimate) ||
    !same(seriesId, base.seriesId) ||
    !same(originId, base.originId);
  const close = useDiscardGuard(dirty && !busy, onClose);

  // Is this already a task? Checked when the title is left (or came filled in), and once more on Create for a
  // title not checked yet. It only ever suggests: a slow or failed check lets the task through.
  const [found, setFound] = useState<{ key: string; task: SameTask } | null>(null);
  const checks = useRef(new Map<string, Promise<SameTask | null>>());
  const allowed = useRef(new Set<string>());
  const sameRef = useRef<HTMLDivElement>(null);
  const titleKeyOf = (t: string) => t.trim().toLowerCase().replace(/\s+/g, " ");
  const lookForSame = (): Promise<SameTask | null> => {
    const key = titleKeyOf(title);
    if (mode !== "create" || key.split(" ").length < 2 || allowed.current.has(key)) return Promise.resolve(null);
    const running = checks.current.get(key);
    if (running) return running;
    const p = checkSame([{ title: title.trim(), description, app_ids: [...new Set(onApps.map((a) => a.app_id))] }]).then((m) => {
      if (!m) checks.current.delete(key); // couldn't be checked: asked again on Create
      const task = m?.[0] ?? null;
      if (task) setFound({ key, task });
      return task;
    });
    checks.current.set(key, p);
    return p;
  };
  const sameNow = found && found.key === titleKeyOf(title) ? found.task : null;
  const createAnyway = () => {
    allowed.current.add(titleKeyOf(title));
    setFound(null);
  };
  useEffect(() => {
    if (!initial?.title) return;
    const t = window.setTimeout(() => void lookForSame(), 200);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  async function takeExisting(addIds: string[]) {
    if (!sameNow || !onUseExisting || busy) return;
    setBusy("same");
    const err = await onUseExisting(sameNow, { title: title.trim(), description }, addIds);
    if (err) {
      setBusy(false);
      setError(err);
    }
  }
  useSubmitShortcut(() => void run("primary"));

  async function run(which: "primary" | "secondary") {
    if (busy) return;
    const values = collect();
    if (!values) return;
    setBusy(which);
    setError("");
    if (mode === "create") {
      if (sameNow) createAnyway(); // the hint is on screen and Create was pressed all the same
      else if (await lookForSame()) {
        setBusy(false);
        window.setTimeout(() => sameRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 50);
        return;
      }
    }
    const keepOpen = mode === "create" && which === "primary" && another;
    const err = await (which === "secondary" && onSecondary ? onSecondary(values) : onSubmit(values, { another: keepOpen }));
    if (err) {
      setBusy(false);
      setError(err);
      return;
    }
    if (keepOpen) {
      // Next task: same apps, people, meeting, priority, due date and labels; a fresh title.
      setTitle("");
      setDescription("");
      setLabelDraft("");
      // Zoho IDs belong to one task: the next one starts without.
      setZoho([]);
      setZohoDraft("");
      setBase({ targets: rawTargets, general: generalApps, type, priority, assignees: pickedAssignees, due, labels: values.labels, zoho: [], estimate, seriesId, originId, title: "", description: "" });
      setLabels(values.labels);
      setBusy(false);
      titleRef.current?.focus();
    }
    // Otherwise the caller closes the sheet; keep the spinner until unmount.
  }

  const footer = (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {mode === "create" && (
        <label className="mr-auto flex cursor-pointer select-none items-center gap-2 text-[12.5px] text-ink-muted" title="After saving, keep the form open for the next task">
          <input type="checkbox" checked={another} onChange={(e) => setAnother(e.target.checked)} className="h-4 w-4 accent-ink" />
          Create another
        </label>
      )}
      {!sameNow && (
        <span className={cn("hidden text-[11px] text-ink-subtle sm:inline", mode !== "create" && "mr-auto")}>
          <kbd className="rounded border border-line bg-canvas px-1 py-0.5 font-sans">Ctrl</kbd>+<kbd className="rounded border border-line bg-canvas px-1 py-0.5 font-sans">Enter</kbd> to save
        </span>
      )}
      {secondaryLabel && onSecondary && (
        <Button variant="secondary" onClick={() => void run("secondary")} disabled={!!busy}>
          {busy === "secondary" ? <Spinner /> : secondaryLabel}
        </Button>
      )}
      <Button onClick={() => void run("primary")} disabled={!!busy}>
        {busy === "primary" ? <Spinner /> : mode === "create" ? (sameNow ? "Create anyway" : "Create task") : "Save changes"}
      </Button>
    </div>
  );

  return (
    <Sheet
      title={mode === "create" ? "New task" : "Edit task"}
      description={mode === "create" ? "Describe the work, pick where it ships and who's on it." : "Status is changed from the task page, not here."}
      onClose={close}
      footer={footer}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run("primary");
        }}
        className="flex flex-col gap-4"
      >
        <Field label="Title">
          <Input
            ref={titleRef}
            value={title}
            onChange={(e) => {
              setTitle(e.target.value);
            }}
            onBlur={() => void lookForSame()}
            placeholder="e.g. Fix crash when opening the share sheet — or type the whole task and tap Make title & details"
            maxLength={TITLE_INPUT_MAX}
            className={cn("h-11 text-[15px]", title.trim().length > LIMITS.title && "border-amber-400")}
          />
        </Field>
        {sameNow && (
          <div ref={sameRef}>
            <SameTaskCard
              same={sameNow}
              people={allUsers.filter((x) => pickedAssignees.includes(x.id)).map((x) => ({ id: x.id, name: x.name }))}
              busy={busy === "same"}
              onUse={onUseExisting ? (ids) => void takeExisting(ids) : undefined}
              onCreate={createAnyway}
            />
          </div>
        )}
        <Field label="Description" hint="Steps, links, acceptance criteria. Plain text — links and T-12 references become clickable.">
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={5} placeholder="What needs to happen?" maxLength={LIMITS.description} />
        </Field>
        <FixWording
          title={title}
          description={description}
          type={type}
          onUse={(t, d, ty) => {
            setTitle(t);
            setDescription(d);
            if (ty) setType(ty);
          }}
        />

        <Field label="Where it ships">
          {appsData ? <TargetPicker apps={apps} value={targets} onChange={changeTargets} general={generalApps} onGeneral={changeGeneral} /> : appsErr ? <LoadError title="Couldn't load the apps" onRetry={appsRetry} /> : <div className={cn(controlClass, "flex h-10 items-center gap-2 text-ink-subtle")}><Spinner className="h-3.5 w-3.5" /> Loading apps…</div>}
        </Field>

        {showSeries && (
          <Field label="Meeting" hint={onApps.length ? "Optional: tasks on apps already reach the meetings that cover their apps." : "A team-wide task reaches a meeting only when attached here. It then shows on that series' meetings until it's done."}>
            <Dropdown value={seriesId} onChange={setSeriesId} options={seriesOptions} />
          </Field>
        )}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Type">
            <Dropdown value={type} onChange={(v) => setType(v as TaskType)} options={TYPE_OPTIONS} />
          </Field>
          <Field label="Priority">
            <Dropdown value={priority} onChange={(v) => setPriority(v as Priority)} options={PRIORITY_OPTIONS} />
          </Field>
        </div>

        <Field label="Assignees">
          {!usersData && usersErr ? <LoadError title="Couldn't load teammates" onRetry={usersRetry} /> : <PeoplePicker users={users} value={pickedAssignees} onChange={setAssignees} max={LIMITS.assigneesPerTask} placeholder={!usersData ? "Loading teammates…" : onApps.length && !users.length ? "No one is on this app yet" : "Assign teammates…"} />}
          {onApps.length > 0 && <p className="text-[11.5px] text-ink-subtle">Members of {targetAppNames.join(" / ") || "the chosen app"} only. An admin adds people from the app&rsquo;s Members tab.</p>}
          {me && !pickedAssignees.includes(me.id) && users.some((u) => u.id === me.id) && (
            <button type="button" onClick={() => setAssignees((a) => [...a, me.id])} className="self-start text-xs font-medium text-brand-700 hover:text-brand-800">
              + Assign to me
            </button>
          )}
        </Field>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Due date" hint={dueLocked ? "Set — only an admin can change it." : editAsks && !!initial?.due_date && me?.role !== "admin" ? "A new date goes to an admin for approval." : undefined}>
            {dueLocked ? <Input value={prettyDate(due)} readOnly disabled aria-readonly title="Only an admin can change the due date once it is set" /> : <DateInput value={due} onChange={setDue} />}
          </Field>
          <Field label="Estimate (hours)">
            <Input type="number" inputMode="decimal" min={0} max={9999} step={0.5} value={estimate} onChange={(e) => setEstimate(e.target.value)} placeholder="optional" />
          </Field>
        </div>

        <Field label="Labels" hint="Press Enter or comma to add. Up to 10.">
          <div className={cn(controlClass, "flex min-h-10 flex-wrap items-center gap-1.5 py-1.5 focus-within:border-ink focus-within:ring-2 focus-within:ring-ink/15")}>
            {labels.map((l) => (
              <LabelChip key={l} label={l} onRemove={() => setLabels((cur) => cur.filter((x) => x !== l))} />
            ))}
            <input
              data-nested-input
              value={labelDraft}
              onChange={(e) => setLabelDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === ",") {
                  e.preventDefault();
                  addLabel(labelDraft);
                } else if (e.key === "Backspace" && !labelDraft && labels.length) {
                  setLabels((cur) => cur.slice(0, -1));
                }
              }}
              onBlur={() => labelDraft && addLabel(labelDraft)}
              placeholder={labels.length ? "" : "e.g. crash, onboarding"}
              className="min-w-[120px] flex-1 bg-transparent text-sm placeholder:text-ink-subtle/80"
              maxLength={LIMITS.label}
            />
          </div>
        </Field>

        <Field label="Zoho task ID (optional)" hint="Type the ID or paste the Zoho link. Press Enter or comma to add more.">
          <div className={cn(controlClass, "flex min-h-10 flex-wrap items-center gap-1.5 py-1.5 focus-within:border-ink focus-within:ring-2 focus-within:ring-ink/15")}>
            {zoho.map((z) => (
              <ZohoChip key={z} id={z} onRemove={() => setZoho((cur) => cur.filter((x) => x !== z))} />
            ))}
            <input
              data-nested-input
              value={zohoDraft}
              onChange={(e) => setZohoDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === ",") {
                  e.preventDefault();
                  addZoho(zohoDraft);
                } else if (e.key === "Backspace" && !zohoDraft && zoho.length) {
                  setZoho((cur) => cur.slice(0, -1));
                }
              }}
              onPaste={(e) => {
                const text = e.clipboardData.getData("text");
                if (/^https?:\/\//i.test(text.trim())) {
                  e.preventDefault();
                  addZoho(text);
                }
              }}
              onBlur={() => zohoDraft && addZoho(zohoDraft)}
              placeholder={zoho.length ? "" : "e.g. FH-T245"}
              className="min-w-[120px] flex-1 bg-transparent text-sm placeholder:text-ink-subtle/80"
              maxLength={300}
            />
          </div>
        </Field>

        <button type="submit" className="hidden" aria-hidden tabIndex={-1} />
      </form>
    </Sheet>
  );
}

/**
 * "Fix wording": the title and description in clear, simple English (Gujarati / mixed text is fine),
 * shown next to the original — nothing changes until "Use this".
 */
function FixWording({ title, description, type, onUse }: { title: string; description: string; type: TaskType; onUse: (title: string, description: string, type: TaskType | null) => void }) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const [offer, setOffer] = useState<{ title: string; description: string; type: TaskType | null; from: string; split: boolean } | null>(null);
  const source = `${title}\u0000${description}`;
  // An offer for text that has since been edited is out of date: dropped.
  const shown = offer && offer.from === source ? offer : null;
  const empty = !title.trim() && !description.trim();
  // The whole task typed into the title: the button makes a short title and the details.
  const split = !description.trim() && title.trim().length > 70;
  const tooLong = title.trim().length > LIMITS.title;

  async function fix() {
    setBusy(true);
    const r = await postJson<{ title?: string; description?: string; type?: TaskType | null; error?: string }>("/api/tasks/polish", { title, description }, "POST", 45_000);
    setBusy(false);
    if (!r.ok || typeof r.data?.title !== "string") return toast(r.data?.error || "Couldn't fix the wording — try again", "error");
    const t = r.data.title;
    const d = r.data.description ?? "";
    const ty = r.data.type ?? null;
    if (t === title.trim() && d === description.trim() && (!ty || ty === type)) return toast("The wording already reads well");
    // Long enough to be the whole task: show it even if only a little changed.
    setOffer({ title: t, description: d, type: ty, from: source, split });
  }

  if (shown)
    return (
      <div className="-mt-1 overflow-hidden rounded-lg border border-line bg-canvas/50">
        <div className="flex items-center gap-1.5 border-b border-line/70 px-3 py-2 text-[12px] font-semibold text-ink">
          <IconSparkle size={13} className="text-ink-muted" /> {shown.split ? "Title and details" : "Suggested wording"}
        </div>
        <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 px-3 py-2.5 text-[13px]">
          <dt className="text-[12px] text-ink-subtle">Title</dt>
          <dd className="min-w-0 font-semibold text-ink">{shown.title}</dd>
          <dt className="text-[12px] text-ink-subtle">Description</dt>
          <dd className={cn("min-w-0 whitespace-pre-line", shown.description ? "text-ink-muted" : "italic text-ink-subtle")}>{shown.description || "None needed"}</dd>
          {shown.type && (
            <>
              <dt className="text-[12px] text-ink-subtle">Type</dt>
              <dd className="min-w-0">
                <span className="inline-flex items-center rounded-md bg-surface px-1.5 py-0.5 text-[12px] font-medium text-ink ring-1 ring-inset ring-line">{TYPE_META[shown.type].label}</span>
                {shown.type !== type && <span className="ml-2 text-[11.5px] text-ink-subtle">was {TYPE_META[type].label}</span>}
              </dd>
            </>
          )}
        </dl>
        <div className="flex justify-end gap-2 border-t border-line/70 px-3 py-2">
          <Button type="button" variant="secondary" size="sm" onClick={() => setOffer(null)}>
            Keep mine
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => {
              onUse(shown.title, shown.description, shown.type);
              setOffer(null);
            }}
          >
            <IconCheck size={13} /> {shown.split ? "Add to the form" : "Use this"}
          </Button>
        </div>
      </div>
    );
  return (
    <div className="-mt-2 flex items-center justify-end gap-3">
      {tooLong && <p className="min-w-0 flex-1 text-[12px] text-amber-700">Too long for a title ({title.trim().length}/{LIMITS.title}) — make a title and details from it.</p>}
      <button
        type="button"
        onClick={fix}
        disabled={busy || empty}
        title={empty ? "Write the task first" : split ? "Make a short title and a description from what you typed — you choose whether to use it" : "Rewrite the title and description in clear, simple English — you choose whether to use it"}
        className={cn(
          "tap inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[12px] font-medium transition-colors disabled:opacity-50 disabled:hover:bg-transparent",
          split ? "bg-ink text-on-ink hover:bg-ink-hover" : "text-ink-muted hover:bg-canvas hover:text-ink",
        )}
      >
        {busy ? <Spinner /> : <IconSparkle size={13} />} {busy ? (split ? "Making…" : "Fixing…") : split ? "Make title & details" : "Fix wording"}
      </button>
    </div>
  );
}
