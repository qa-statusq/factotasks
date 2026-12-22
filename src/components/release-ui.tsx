"use client";

import Link from "next/link";
import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Sheet } from "@/components/ui/sheet";
import { usePopover } from "@/components/ui/date-input";
import { Spinner, EmptyState, LoadError } from "@/components/ui/misc";
import { Avatar } from "@/components/ui/avatar";
import { LinkedText, RichText } from "@/components/ui/rich-text";
import { ReleaseStatusBadge, PlatformBadge, AppTile, PlatformGlyph } from "@/components/ui/task-chips";
import { TaskList } from "@/components/task-list";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { useSession } from "@/components/providers/session-provider";
import { useTaskComposer } from "@/components/task-composer";
import { useNeedsApproval } from "@/lib/use-policy";
import { useCachedFetch, dropEverywhere, settleDelete } from "@/lib/client-cache";
import { postJson, deleteJson } from "@/lib/http";
import { When } from "@/components/ui/live-time";
import { cn } from "@/lib/cn";
import { RELEASE_STATUSES, RELEASE_STATUS_META, PLATFORM_META, taskRef, type ReleaseStatus } from "@/lib/domain";
import { IconRocket, IconEdit, IconTrash, IconPlus, IconCheck, IconUserCheck, IconChevronDown } from "@/components/ui/icons";
import type { AppOverview, Release, TaskCard } from "@/lib/types";
import { ReleaseFormSheet } from "@/components/release-form";
import { ReleaseStoreNotes } from "@/components/release-store-notes";
import { ReleaseMailStatus } from "@/components/release-mail-status";
import { prettyDate } from "@/components/release-format";
import { ReleaseLive } from "@/components/release-live";
import { Tick } from "@/components/ui/motion";
import { applyRelease, invalidateReleases, reportSave } from "@/components/release-actions";

// Split into sibling files (same components; screens that need one piece load only that piece).
// Re-exported here so existing imports keep working.
export { prettyDate } from "@/components/release-format";
export { ReleaseFormSheet } from "@/components/release-form";
export { UnreleasedWorkBanner, PendingReleaseBanner } from "@/components/release-banners";

/* ---------------------------------- Row ----------------------------------- */

/** One release as a row. */
export function ReleaseRow({ r, showApp = true, onOpen }: { r: Release; showApp?: boolean; onOpen: (r: Release) => void }) {
  // The status pill is its own control, so it sits BESIDE the row button,
  // never inside it (nested buttons are invalid and misroute clicks).
  return (
    // Phones: the status pill sits under the row, so the version and dates keep the full width.
    <li className="flex flex-col gap-2 px-4 py-3 transition-colors hover:bg-canvas/70 sm:flex-row sm:items-center sm:gap-3 sm:px-5">
      <button type="button" onClick={() => onOpen(r)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
        {showApp && r.app ? <AppTile name={r.app.name} color={r.app.color} iconUrl={r.app.icon_url} androidIconUrl={r.app.icon_android_url} iosIconUrl={r.app.icon_ios_url} platform={r.platform} className="h-9 w-9 text-sm" /> : <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-canvas ring-1 ring-inset ring-line"><PlatformGlyph platform={r.platform} size={18} /></span>}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            {showApp && r.app && <span className="min-w-0 break-words text-sm font-medium text-ink">{r.app.name}</span>}
            {/* Version and build travel together when the name wraps. */}
            <span className="whitespace-nowrap">
              <span className="text-sm font-semibold tabular-nums text-ink">v{r.version_name}</span>
              {r.build_number && <span className="ml-1.5 text-xs text-ink-subtle">({r.build_number})</span>}
            </span>
            {showApp && <PlatformBadge platform={r.platform} />}
            {r.requested_status && <Badge tone="warning">Awaiting approval</Badge>}
          </div>
          {/* Flows as one sentence; the "·" stays at the end of a line, never opening the next. */}
          <div className="mt-0.5 text-[11px] text-ink-subtle">
            {r.status === "released" && r.released_at ? (
              <span>
                Released <When iso={r.released_at} />
              </span>
            ) : r.planned_date ? (
              <span>Release date {prettyDate(r.planned_date)}</span>
            ) : (
              <span>No date yet</span>
            )}
            {typeof r.task_count === "number" && r.task_count > 0 && (
              <span>
                {"\u00a0· "}
                <span className="whitespace-nowrap">
                  {r.done_count}/{r.task_count} tasks done
                </span>
              </span>
            )}
          </div>
        </div>
      </button>
      <div className="pl-12 sm:pl-0">
        <ReleaseStatusMenu release={r} />
      </div>
    </li>
  );
}

/* -------------------------------- Detail ---------------------------------- */

/** Release detail sheet: what's in it, linked tasks with quick status, release action, request review. */
export function ReleaseViewSheet({ release, apps, onClose }: { release: Release; apps: AppOverview[]; onClose: () => void }) {
  const { toast } = useToast();
  const { confirm, prompt } = useDialog();
  const { me, isAdmin } = useSession();
  const needsApproval = useNeedsApproval();
  const composer = useTaskComposer();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  // Released from this sheet just now: the line runs to Live and lists what shipped.
  const [wentLive, setWentLive] = useState<Release | null>(null);
  const key = `/api/releases/${release.id}`;
  const { data: live } = useCachedFetch<{ release: Release }>(key);
  const r = live?.release ?? release;
  const { data: tasksData, error: tasksErr, refresh: tasksRetry } = useCachedFetch<{ tasks: TaskCard[] }>(`/api/tasks?release=${r.id}&scope=all&sort=number&limit=100`);
  const app = apps.find((a) => a.id === r.app_id);
  const canManage = isAdmin || !!app?.members.some((m) => m.user.id === me?.id);
  const openTasks = (r.tasks ?? []).filter((t) => !t.released_at);
  const pending = !!r.requested_status;

  async function remove() {
    if (!(await confirm({ title: `Delete v${r.version_name}?`, message: "Linked tasks keep existing; only the release entry is removed.", confirmLabel: "Delete", tone: "danger" }))) return;
    // Goes at once from every list; comes back only if the server refuses.
    dropEverywhere(r.id, ["/api/releases", `/api/apps/${r.app_id}`]);
    toast("Release deleted");
    onClose();
    const { ok, data } = await deleteJson(key);
    settleDelete(r.id);
    invalidateReleases(r.app_id);
    if (!ok) toast(data?.error ? `Couldn't delete v${r.version_name}: ${data.error}` : `Couldn't delete v${r.version_name} — it is back`, "error");
  }

  async function markReleased() {
    if (busy) return;
    const n = openTasks.length;
    const ask = !isAdmin && needsApproval;
    const okGo = await confirm({
      title: ask ? `Request release of v${r.version_name}?` : `Mark v${r.version_name} as released?`,
      message: ask
        ? `An admin will confirm it. ${n ? `${n} linked task${n === 1 ? "" : "s"} will be marked shipped here (open ones become done): ${openTasks.map((t) => taskRef(t.number)).join(", ")}.` : "No tasks are linked to this version."}`
        : n
          ? `${n} linked task${n === 1 ? "" : "s"} will be marked shipped here, open ones done on the release date: ${openTasks.map((t) => taskRef(t.number)).join(", ")}.`
          : "No tasks are linked to this version; only its status changes.",
      confirmLabel: ask ? "Send request" : "Release",
    });
    if (!okGo) return;
    setBusy("release");
    const { ok, data } = await postJson<{ error?: string; mode?: string; closed?: number; release?: Release }>(key, { status: "released" }, "PATCH");
    setBusy(null);
    if (ok) {
      reportSave(toast, data, r.version_name, "Release updated");
      if (data?.release?.status === "released") setWentLive(data.release);
      if (data?.release) applyRelease(data.release);
      else invalidateReleases(r.app_id);
    } else toast(data?.error || "Couldn't update the release", "error");
  }

  async function review(action: "approve" | "reject" | "withdraw") {
    if (busy) return;
    let note: string | null = null;
    if (action === "reject") {
      note = await prompt({ title: "Send the release request back", message: "Tell them what to fix (optional).", placeholder: "e.g. Wait for the store review to clear", confirmLabel: "Send back" });
      if (note === null) return;
    }
    if (action === "approve") {
      const n = openTasks.length;
      if (!(await confirm({ title: `Approve v${r.version_name} as released?`, message: n ? `${n} linked task${n === 1 ? "" : "s"} will be marked shipped here: ${openTasks.map((t) => taskRef(t.number)).join(", ")}.` : "No tasks are linked to this version.", confirmLabel: "Approve & release" }))) return;
    }
    setBusy(action);
    const { ok, data } = await postJson<{ error?: string; closed?: number; release?: Release | null }>(`${key}/review`, { action, note });
    setBusy(null);
    if (ok) {
      if (action === "approve") toast(`v${r.version_name} released`, "success", data?.closed ? `${data.closed} task${data.closed === 1 ? "" : "s"} marked done.` : undefined);
      else toast(action === "reject" ? "Request sent back" : "Request withdrawn");
      if (action === "approve" && data?.release?.status === "released") setWentLive(data.release);
      if (data?.release) applyRelease(data.release);
      else invalidateReleases(r.app_id);
    } else toast(data?.error || "Couldn't update", "error");
  }

  return (
    <>
      <Sheet
        title={`${r.app?.name ?? app?.name ?? ""} v${r.version_name}`}
        description={`${PLATFORM_META[r.platform].label}${r.build_number ? ` · build ${r.build_number}` : ""}`}
        onClose={onClose}
        wide
        footer={
          canManage ? (
            <div className="flex flex-wrap items-center justify-end gap-2">
              {isAdmin && (
                <Button variant="danger" size="sm" onClick={remove}>
                  <IconTrash size={14} /> Delete
                </Button>
              )}
              {/* A version already out takes tasks through Edit (it ships them, or asks an admin): not as a quick new task. */}
              {r.status !== "released" && r.status !== "rolled_back" && (
                <Button variant="secondary" size="sm" onClick={() => composer.open({ app_id: r.app_id, platform: r.platform, release_id: r.id, type: "release" })}>
                  <IconPlus size={14} /> Task for this release
                </Button>
              )}
              <Button variant="secondary" size="sm" onClick={() => setEditing(true)}>
                <IconEdit size={14} /> Edit
              </Button>
              {r.status !== "released" && !pending && (
                <Button size="sm" onClick={markReleased} disabled={!!busy}>
                  {busy === "release" ? <Spinner /> : <IconRocket size={14} />} {!isAdmin && needsApproval ? "Request release" : "Mark as released"}
                </Button>
              )}
            </div>
          ) : undefined
        }
      >
        <div className="flex flex-col gap-5">
          {wentLive && r.status === "released" && <ReleaseLive release={wentLive} />}
          <div className="flex flex-wrap items-center gap-2">
            {canManage ? <ReleaseStatusMenu release={r} size="md" onReleased={setWentLive} /> : <ReleaseStatusBadge status={r.status} />}
            <span className="text-xs text-ink-subtle">
              {r.status === "released" && r.released_at ? (
                <>
                  Released <When iso={r.released_at} />
                </>
              ) : r.planned_date ? (
                `Release date ${prettyDate(r.planned_date)}`
              ) : (
                "No date yet"
              )}
            </span>
            {r.created_by && (
              <span className="ml-auto inline-flex min-w-0 max-w-full items-center gap-1.5 text-xs text-ink-subtle" title={r.created_by.name}>
                <Avatar user={r.created_by} size="xs" /> <span className="min-w-0 truncate">{r.created_by.name}</span>
              </span>
            )}
          </div>

          {pending && (
            <div className="rounded-xl bg-amber-50 px-4 py-3 ring-1 ring-inset ring-amber-100">
              <div className="flex items-start gap-2.5">
                <IconUserCheck size={16} className="mt-0.5 shrink-0 text-amber-700" />
                <div className="min-w-0 flex-1 text-[13px] text-amber-900">
                  <p className="font-semibold">
                    {r.requested_by?.name ?? "A teammate"} asked to mark this released
                    {r.requested_at && (
                      <span className="font-normal">
                        {"\u00a0· "}
                        <When iso={r.requested_at} />
                      </span>
                    )}
                  </p>
                  {r.request_note && <p className="mt-0.5 text-amber-800">“<LinkedText text={r.request_note} />”</p>}
                  <p className="mt-1 text-amber-800">
                    {openTasks.length ? (
                      <>
                        On approval these tasks are marked shipped here (open ones become done): <b>{openTasks.map((t) => taskRef(t.number)).join(", ")}</b>.
                      </>
                    ) : (
                      "No tasks are linked to this version; only its status changes."
                    )}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {isAdmin && (
                      <>
                        <Button size="sm" onClick={() => review("approve")} disabled={!!busy}>
                          {busy === "approve" ? <Spinner /> : "Approve & release"}
                        </Button>
                        <Button size="sm" variant="secondary" onClick={() => review("reject")} disabled={!!busy}>
                          Send back
                        </Button>
                      </>
                    )}
                    {(r.requested_by?.id === me?.id || isAdmin) && (
                      <Button size="sm" variant="secondary" onClick={() => review("withdraw")} disabled={!!busy}>
                        Withdraw
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          <section>
            <h3 className="mb-1.5 text-xs font-medium text-ink-muted">
              In this version {tasksData && <span className="font-normal normal-case">· {tasksData.tasks.length} task{tasksData.tasks.length === 1 ? "" : "s"}</span>}
            </h3>
            {tasksData ? (
              tasksData.tasks.length ? (
                <div className="overflow-hidden rounded-xl border border-line">
                  <TaskList tasks={tasksData.tasks} showApp={false} showDescription />
                </div>
              ) : (
                <EmptyState icon={<IconRocket size={18} />} title="No tasks linked yet" description="Edit the release to tick the tasks it ships, or create one for it." />
              )
            ) : tasksErr ? (
              <LoadError title="Couldn't load the linked tasks" onRetry={tasksRetry} />
            ) : (
              <div className="flex justify-center py-6">
                <Spinner />
              </div>
            )}
            {canManage && tasksData && tasksData.tasks.length > 0 && <p className="mt-1.5 text-[11.5px] text-ink-subtle">Change any task&rsquo;s status right here from its pill.</p>}
          </section>

          <section>
            <h3 className="mb-1.5 text-xs font-medium text-ink-muted">Release notes</h3>
            {r.description ? <RichText text={r.description} /> : <p className="text-sm text-ink-subtle">Nothing beyond the task list.</p>}
          </section>
          <ReleaseStoreNotes release={r} />
          {isAdmin && r.status === "released" && <ReleaseMailStatus releaseId={r.id} />}
          {r.notes && (
            <section>
              <h3 className="mb-1.5 text-xs font-medium text-ink-muted">Internal notes</h3>
              <RichText text={r.notes} />
            </section>
          )}
          {app && (
            <p className="text-xs text-ink-subtle">
              Manage all versions on the{" "}
              <Link href={`/apps/${app.id}?tab=releases`} className="font-medium text-brand-700 hover:text-brand-800" onClick={onClose}>
                {app.name} page
              </Link>
              .
            </p>
          )}
        </div>
      </Sheet>
      {editing && <ReleaseFormSheet release={r} apps={apps} onClose={() => setEditing(false)} />}
    </>
  );
}

/* ----------------------------- Quick status ------------------------------- */

/**
 * The release's status as a pill that changes it in place — the same gesture
 * as a task's status pill. Choosing Released runs the normal release flow:
 * confirmation naming the tasks it closes, or an approval request for a
 * member under the policy.
 */
function ReleaseStatusMenu({ release: r, size = "sm", className, onReleased }: { release: Release; size?: "sm" | "md"; className?: string; onReleased?: (r: Release) => void }) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const { me, isAdmin } = useSession();
  const needsApproval = useNeedsApproval();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [drawn, setDrawn] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useMemo(() => () => setOpen(false), []);
  const pos = usePopover(open, close, btnRef, menuRef, 300, 208);
  // Who may change it is enforced by the API (admin or a member of the app);
  // the pill stays interactive and reports a clear error otherwise. Moving a
  // shipped version back is an admin call, so members see a plain badge there.
  const canChange = !!me && (isAdmin || r.status !== "released");
  const meta = RELEASE_STATUS_META[r.status];
  const openTasks = (r.tasks ?? []).filter((t) => !t.released_at);

  async function pick(next: ReleaseStatus) {
    setOpen(false);
    if (next === r.status || busy) return;
    if (next === "released") {
      const ask = !isAdmin && needsApproval;
      const n = openTasks.length;
      const ok = await confirm({
        title: ask ? `Request release of v${r.version_name}?` : `Mark v${r.version_name} as released?`,
        message: ask
          ? `An admin will confirm it. ${n ? `${n} linked task${n === 1 ? "" : "s"} will be marked shipped here (open ones become done): ${openTasks.map((t) => taskRef(t.number)).join(", ")}.` : "No tasks are linked to this version."}`
          : n
            ? `${n} linked task${n === 1 ? "" : "s"} will be marked shipped here, open ones done on the release date: ${openTasks.map((t) => taskRef(t.number)).join(", ")}.`
            : "No tasks are linked to this version; only its status changes.",
        confirmLabel: ask ? "Send request" : "Release",
      });
      if (!ok) return;
    }
    setBusy(true);
    const { ok, data } = await postJson<{ error?: string; mode?: string; closed?: number; release?: Release }>(`/api/releases/${r.id}`, { status: next }, "PATCH");
    setBusy(false);
    if (ok) {
      if (next === "released") reportSave(toast, data, r.version_name, "Release updated");
      else toast(`v${r.version_name} → ${RELEASE_STATUS_META[next].label}`);
      if (next === "released" && data?.release?.status === "released") {
        setDrawn(true);
        onReleased?.(data.release);
      }
      if (data?.release) applyRelease(data.release);
      else invalidateReleases(r.app_id);
    } else toast(data?.error || "Couldn't update the release", "error");
  }

  const toneCls = { neutral: "bg-canvas text-ink-muted ring-line", brand: "bg-brand-100 text-ink ring-brand-200", info: "bg-sky-50 text-sky-700 ring-sky-200", warning: "bg-amber-50 text-amber-700 ring-amber-200", success: "bg-emerald-50 text-emerald-700 ring-emerald-200", danger: "bg-red-50 text-red-600 ring-red-200" }[meta.tone] ?? "bg-canvas text-ink-muted ring-line";
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        disabled={!canChange || busy || !!r.requested_status}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
        className={cn("inline-flex items-center gap-1 whitespace-nowrap rounded-full font-semibold ring-1 ring-inset transition-colors", size === "md" ? "px-2.5 py-1 text-[12.5px]" : "px-2 py-0.5 text-[11.5px]", toneCls, canChange && !r.requested_status && "hover:brightness-95", className)}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={r.requested_status ? "Awaiting approval" : "Change status"}
      >
        {busy ? <Spinner /> : r.status === "released" ? <Tick size={size === "md" ? 13 : 11} draw={drawn} /> : null}
        {meta.label}
        {canChange && !r.requested_status && <IconChevronDown size={12} className={cn("opacity-60 transition-transform", open && "rotate-180")} />}
      </button>
      {open &&
        pos &&
        createPortal(
          <div ref={menuRef} role="listbox" className="fixed z-[200] w-52 rounded-xl border border-line/80 bg-surface p-1 shadow-pop animate-fade-in" style={{ left: pos.left, top: pos.top, transform: pos.up ? "translateY(-100%)" : undefined }} onClick={(e) => e.stopPropagation()}>
            {RELEASE_STATUSES.map((st) => (
              <button key={st} type="button" role="option" aria-selected={st === r.status} onClick={() => pick(st)} className={cn("flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors hover:bg-canvas", st === r.status && "font-semibold text-ink")}>
                <span className={cn("h-2 w-2 rounded-full", { neutral: "bg-slate-400", brand: "bg-ink", info: "bg-sky-500", warning: "bg-amber-500", success: "bg-emerald-500", danger: "bg-red-400" }[RELEASE_STATUS_META[st].tone] ?? "bg-slate-400")} />
                {RELEASE_STATUS_META[st].label}
                {st === r.status && <IconCheck size={13} className="ml-auto text-ink-subtle" />}
              </button>
            ))}
          </div>,
          document.body
        )}
    </>
  );
}
