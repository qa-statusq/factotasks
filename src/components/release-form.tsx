"use client";

import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, Input, Textarea } from "@/components/ui/field";
import { Dropdown } from "@/components/ui/dropdown";
import { Sheet } from "@/components/ui/sheet";
import { DateInput } from "@/components/ui/date-input";
import { Spinner, LoadError } from "@/components/ui/misc";
import { PriorityBadge, StatusBadge } from "@/components/ui/task-chips";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { useSession } from "@/components/providers/session-provider";
import { useNeedsApproval } from "@/lib/use-policy";
import { useSubmitShortcut } from "@/lib/use-submit-shortcut";
import { useDiscardGuard, same } from "@/lib/use-discard-guard";
import { useCachedFetch } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { cn } from "@/lib/cn";
import { LIMITS, RELEASE_STATUSES, RELEASE_STATUS_META, PLATFORM_META, taskRef, type ReleaseStatus } from "@/lib/domain";
import { IconCheck } from "@/components/ui/icons";
import type { AppOverview, Release, TaskCard } from "@/lib/types";
import { invalidateReleases, reportSave } from "@/components/release-actions";

const STATUS_OPTIONS = RELEASE_STATUSES.map((s) => ({ value: s, label: RELEASE_STATUS_META[s].label }));

/* ------------------------------ Task picker ------------------------------- */

/** Tick the tasks that ship in this version: the app's open tasks plus whatever is already linked. */
function ReleaseTaskPicker({ appId, platform, releaseId, value, onChange }: { appId: string; platform: "android" | "ios"; releaseId?: string; value: string[]; onChange: (ids: string[]) => void }) {
  // Only tasks with a target on THIS app + platform that hasn't shipped yet
  // (and isn't already in another version) — an Android fix never shows up
  // in the iOS release, and a task released on one app stays available for
  // the other apps it targets.
  const { data: openData, error: openErr, refresh: openRetry } = useCachedFetch<{ tasks: TaskCard[] }>(appId ? `/api/tasks?app=${appId}&platform=${platform}&scope=all&limit=100&sort=number` : null);
  const { data: linkedData, error: linkedErr, refresh: linkedRetry } = useCachedFetch<{ tasks: TaskCard[] }>(releaseId ? `/api/tasks?release=${releaseId}&scope=all&limit=100&sort=number` : null);
  const [q, setQ] = useState("");
  const tasks = useMemo(() => {
    const map = new Map<string, TaskCard>();
    for (const t of linkedData?.tasks ?? []) map.set(t.id, t);
    for (const t of openData?.tasks ?? []) if (!map.has(t.id)) map.set(t.id, t);
    const eligible = [...map.values()].filter((t) => {
      const target = (t.targets ?? []).find((x) => x.app.id === appId && x.platform === platform);
      if (!target) return false;
      // Already in THIS version (shipped or not): always listed, so an edit
      // shows the full contents. Otherwise only unreleased, unassigned targets.
      // (A new release has no id yet — undefined must never match a target that is in no version.)
      if (releaseId && target.release?.id === releaseId) return true;
      // A cancelled task ships nowhere, so it is never offered for a version.
      if (t.status === "cancelled") return false;
      return !target.released_at && !target.release;
    });
    const list = eligible.sort((a, b) => a.number - b.number);
    const needle = q.trim().toLowerCase();
    return needle ? list.filter((t) => t.title.toLowerCase().includes(needle) || taskRef(t.number).toLowerCase().includes(needle)) : list;
  }, [openData, linkedData, q, appId, platform, releaseId]);
  const loading = (!openData && !openErr) || (releaseId && !linkedData && !linkedErr);
  const failed = (!openData && !!openErr) || (releaseId && !linkedData && !!linkedErr);
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter tasks…" className="h-9 text-[13px]" />
        <span className="shrink-0 text-[12px] text-ink-subtle">
          {value.length} selected
        </span>
      </div>
      <div className="max-h-64 overflow-y-auto rounded-xl border border-line bg-surface">
        {failed ? (
          <LoadError title="Couldn't load tasks" onRetry={() => { openRetry(); linkedRetry(); }} />
        ) : loading ? (
          <div className="flex justify-center py-6">
            <Spinner />
          </div>
        ) : tasks.length === 0 ? (
          <p className="px-3 py-5 text-center text-[13px] text-ink-subtle">{q ? "No tasks match." : `No unreleased ${PLATFORM_META[platform].label} tasks for this app.`}</p>
        ) : (
          <ul className="divide-y divide-line/70">
            {tasks.map((t) => {
              const on = value.includes(t.id);
              return (
                <li key={t.id}>
                  <button type="button" onClick={() => toggle(t.id)} className={cn("flex w-full items-start gap-2.5 px-3 py-2 text-left transition-colors hover:bg-canvas/70", on && "bg-emerald-50/50")} aria-pressed={on}>
                    <span className={cn("mt-px flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[5px] ring-1 ring-inset", on ? "bg-emerald-600 text-white ring-emerald-600" : "bg-surface ring-line")}>{on && <IconCheck size={12} />}</span>
                    <PriorityBadge priority={t.priority} compact className="mt-0.5 shrink-0" />
                    <span className="shrink-0 text-[12px] tabular-nums whitespace-nowrap text-ink-subtle">{taskRef(t.number)}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block break-words text-[13px] font-medium text-ink">{t.title}</span>
                      {t.description && <span className="mt-0.5 line-clamp-2 block whitespace-pre-wrap text-[12px] leading-snug text-ink-muted">{t.description}</span>}
                    </span>
                    {(t.targets?.length ?? 0) > 1 && <span className="shrink-0 text-[10.5px] text-ink-subtle" title="This task also ships elsewhere">+{(t.targets?.length ?? 1) - 1} more target{(t.targets?.length ?? 1) - 1 === 1 ? "" : "s"}</span>}
                    {(t.targets ?? []).some((x) => x.app.id === appId && x.platform === platform && x.released_at) && <span className="inline-flex shrink-0 items-center gap-0.5 text-[10.5px] font-semibold text-emerald-700"><IconCheck size={11} /> shipped</span>}
                    <StatusBadge status={t.status} className="shrink-0" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

/* --------------------------------- Form ----------------------------------- */

/** Create / edit a release. `apps` lets the global page pick the app; an app
 * page passes a fixed `appId`. */
export function ReleaseFormSheet({ release, apps, appId, initial, onClose }: { release?: Release | null; apps: AppOverview[]; appId?: string; initial?: { platform?: "android" | "ios"; task_ids?: string[] }; onClose: () => void }) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const { isAdmin } = useSession();
  const needsApproval = useNeedsApproval();
  const [app, setApp] = useState(release?.app_id ?? appId ?? apps[0]?.id ?? "");
  const current = apps.find((a) => a.id === app) || null;
  const [platform, setPlatform] = useState<"android" | "ios">(release?.platform ?? initial?.platform ?? (current?.has_android === false ? "ios" : "android"));
  const [version, setVersion] = useState(release?.version_name ?? "");
  const [build, setBuild] = useState(release?.build_number ?? "");
  const [status, setStatus] = useState<ReleaseStatus>(release?.status ?? "planned");
  const [planned, setPlanned] = useState(release?.planned_date ?? "");
  const [description, setDescription] = useState(release?.description ?? "");
  const [notes, setNotes] = useState(release?.notes ?? "");
  const [taskIds, setTaskIds] = useState<string[]>(release ? (release.tasks ?? []).map((t) => t.id) : (initial?.task_ids ?? []));
  const [busy, setBusy] = useState(false);
  // What the sheet opened with — the diff base for saves and the dirty check.
  const [snapshot] = useState(() => ({ app_id: release?.app_id ?? appId ?? apps[0]?.id ?? "", platform: release?.platform ?? initial?.platform ?? "android", version_name: release?.version_name ?? "", build_number: release?.build_number ?? "", status: release?.status ?? "planned", planned_date: release?.planned_date ?? null, description: release?.description ?? "", notes: release?.notes ?? "", task_ids: release ? (release.tasks ?? []).map((t) => t.id) : (initial?.task_ids ?? []) }));
  const dirty = !same(version.trim(), snapshot.version_name) || !same(build, snapshot.build_number) || status !== snapshot.status || !same(planned || null, snapshot.planned_date) || !same(description, snapshot.description) || !same(notes, snapshot.notes) || !same(taskIds, snapshot.task_ids) || (release ? platform !== snapshot.platform : false);
  const close = useDiscardGuard(dirty && !busy, onClose);
  // Validation and save problems surface as error toasts, not inline text.
  const setError = (m: string) => {
    if (m) toast(m, "error");
  };

  const platformOptions = [
    ...(current?.has_android !== false ? [{ value: "android", label: PLATFORM_META.android.label }] : []),
    ...(current?.has_ios ? [{ value: "ios", label: PLATFORM_META.ios.label }] : []),
  ];
  const shipping = status === "released" && release?.status !== "released";
  const willAsk = shipping && !isAdmin && needsApproval;
  // A member's new version, or change to a version's task list, waits for an admin.
  const asksNew = !release && !isAdmin && needsApproval;
  const asksTasks = !!release && !isAdmin && needsApproval && !same(taskIds, snapshot.task_ids);

  async function save() {
    if (busy) return;
    if (!app) return setError("Pick an app.");
    if (!version.trim()) return setError("Enter the version name.");
    if (shipping && !willAsk) {
      const n = taskIds.length;
      if (!(await confirm({ title: `Mark v${version.trim()} as released?`, message: n ? `${n} linked task${n === 1 ? "" : "s"} will be marked shipped here, open ones done on the release date.` : "No tasks are linked to this version; only its status changes.", confirmLabel: "Release" }))) return;
    }
    const full = { app_id: app, platform, version_name: version.trim(), build_number: build, status, planned_date: planned || null, description, notes, task_ids: taskIds };
    // Editing sends ONLY the fields that changed since the sheet opened, so a
    // teammate's change meanwhile (say, marking it released) is never undone
    // by a stale copy of the whole form.
    const body: Record<string, unknown> = release ? Object.fromEntries(Object.entries(full).filter(([k, v]) => k !== "app_id" && !same(v, snapshot[k as keyof typeof full]))) : full;
    if (release && Object.keys(body).length === 0) {
      toast("Nothing changed");
      onClose();
      return;
    }
    setBusy(true);
    setError("");
    const { ok, data } = release ? await postJson<{ error?: string; mode?: string; closed?: number; asked?: number; skipped?: string[]; kept?: string[]; tasks_requested?: boolean }>(`/api/releases/${release.id}`, body, "PATCH") : await postJson<{ error?: string; mode?: string; closed?: number; pending?: boolean }>("/api/releases", body);
    if (!ok) {
      setBusy(false);
      setError(data?.error || "Couldn't save the release.");
      return;
    }
    reportSave(toast, data, version.trim(), release ? "Release updated" : "Release added");
    invalidateReleases(app);
    onClose();
  }
  useSubmitShortcut(() => void save());

  return (
    <Sheet
      title={release ? `Edit v${release.version_name}` : `New release${appId ? ` · ${apps.find((a) => a.id === appId)?.name ?? ""}` : ""}`}
      description="One entry per version per platform. Tick the tasks that ship in it; marking it released closes them."
      onClose={close}
      wide
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="mr-auto hidden text-[11px] text-ink-subtle sm:inline">
            <kbd className="rounded border border-line bg-canvas px-1 py-0.5 font-sans">Ctrl</kbd>+<kbd className="rounded border border-line bg-canvas px-1 py-0.5 font-sans">Enter</kbd> to save
          </span>
          <Button variant="secondary" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy}>
            {busy ? <Spinner /> : asksNew ? "Send for approval" : shipping ? (willAsk ? "Request release" : "Save & release") : release ? (asksTasks ? "Save & request task changes" : "Save changes") : "Add release"}
          </Button>
        </div>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        className="flex flex-col gap-4"
      >
        {!release && !appId && (
          <Field label="App">
            <Dropdown value={app} onChange={(v) => { setApp(v); setTaskIds([]); }} options={apps.map((a) => ({ value: a.id, label: a.name }))} placeholder="Pick an app" />
          </Field>
        )}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Platform">
            <Dropdown value={platform} onChange={(v) => { setPlatform(v as "android" | "ios"); if (!release) setTaskIds([]); }} options={platformOptions.length ? platformOptions : [{ value: platform, label: PLATFORM_META[platform].label }]} />
          </Field>
          <Field label="Status">
            <Dropdown value={status} onChange={(v) => setStatus(v as ReleaseStatus)} options={STATUS_OPTIONS} />
          </Field>
          <Field label="Version name">
            <Input value={version} onChange={(e) => setVersion(e.target.value)} placeholder="2.4.0" maxLength={LIMITS.versionName} autoFocus />
          </Field>
          <Field label={platform === "android" ? "Version code" : "Build number"}>
            <Input value={build} onChange={(e) => setBuild(e.target.value)} placeholder="240" maxLength={LIMITS.buildNumber} />
          </Field>
          <Field label="Release date" hint="The day it goes live. Used as the completion date of the tasks it closes.">
            <DateInput value={planned} onChange={setPlanned} />
          </Field>
        </div>
        {app ? (
          <Field label={`Tasks in this ${PLATFORM_META[platform].label} version`} hint="Only tasks that target this app on this platform and haven't shipped here yet. They appear under the version in meetings and minutes.">
            <ReleaseTaskPicker appId={app} platform={platform} releaseId={release?.id} value={taskIds} onChange={setTaskIds} />
          </Field>
        ) : null}
        {(asksNew || asksTasks) && (
          <p className="rounded-lg bg-amber-50 px-3 py-2 text-[13px] text-amber-800 ring-1 ring-inset ring-amber-100">
            {asksNew
              ? `A new version needs an admin's approval. They'll see every detail and the ${taskIds.length} task${taskIds.length === 1 ? "" : "s"} you picked; it's created once they approve.`
              : "Changing the tasks in this version needs an admin's approval. Version name, version code and the other details save now; the task list changes once they approve."}
          </p>
        )}
        {shipping && !asksNew && (
          <p className={cn("rounded-lg px-3 py-2 text-[13px] ring-1 ring-inset", willAsk ? "bg-amber-50 text-amber-800 ring-amber-100" : "bg-emerald-50 text-emerald-800 ring-emerald-100")}>
            {willAsk
              ? `Marking it released needs an admin's approval. They'll see the ${taskIds.length} linked task${taskIds.length === 1 ? "" : "s"} that will be marked done when they approve.`
              : `Saving will mark the release as released and close the ${taskIds.length} linked task${taskIds.length === 1 ? "" : "s"} that ${taskIds.length === 1 ? "is" : "are"} still open.`}
          </p>
        )}
        <Field label="Release notes" hint="Anything beyond the task list — highlights, known issues, migration steps. Shown in meetings and minutes.">
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} maxLength={LIMITS.releaseText} placeholder="- Faster sync on slow networks&#10;- Known issue: dark-mode icons on Android 10" />
        </Field>
        <Field label="Internal notes" hint="Rollout %, store review remarks, hotfix plans…">
          <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} maxLength={LIMITS.releaseText} />
        </Field>
        <button type="submit" className="hidden" aria-hidden tabIndex={-1} />
      </form>
    </Sheet>
  );
}
