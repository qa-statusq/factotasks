"use client";

import { LinkedText } from "@/components/ui/rich-text";
import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { PageHeader, LoadError, Spinner, EmptyState } from "@/components/ui/misc";
import { ListSkeleton } from "@/components/ui/skeleton";
import { TaskList, RequestSummary } from "@/components/task-list";
import { AppTile, PlatformBadge, StatusBadge } from "@/components/ui/task-chips";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { useSession } from "@/components/providers/session-provider";
import { useCachedFetch, mutate, mutatePrefix, mutateWhere } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { useLatest } from "@/lib/use-latest";
import { When } from "@/components/ui/live-time";
import { taskRef } from "@/lib/domain";
import { cn } from "@/lib/cn";
import { prettyDate } from "@/components/release-format";
import { IconUserCheck, IconRocket, IconCheck } from "@/components/ui/icons";
import { DecideButtons, useVerdicts } from "@/components/decide-buttons";
import { FoldLi, Roll } from "@/components/ui/motion";
import { JugnuNap } from "@/components/jugnu";
import { markMoved, useLeaving } from "@/lib/use-leaving";
import { ReleaseRequestCard } from "@/components/release-request-card";
import { ChangeTable } from "@/components/edit-changes";
import Link from "next/link";
import { RELEASE_STATUS_META } from "@/lib/domain";
import type { Release, ReleaseRequest, TaskCard, TaskEditRequest } from "@/lib/types";

const TASKS_URL = "/api/tasks?scope=approvals&sort=updated";
const RELEASES_URL = "/api/releases?scope=requests";
const REQUESTS_URL = "/api/release-requests";
const EDITS_URL = "/api/task-edits";
const byId = (x: { id: string }) => x.id;
const editKey = (e: TaskEditRequest) => `edit:${e.task.id}`;

export default function ApprovalsPage() {
  const router = useRouter();
  const { me, isAdmin, loading: sessionLoading, error: sessionError, refresh: sessionRefresh } = useSession();
  const { data, loading, error, refresh } = useCachedFetch<{ tasks: TaskCard[] }>(isAdmin ? TASKS_URL : null);
  const { data: rd, loading: rLoading, error: rError, refresh: rRefresh } = useCachedFetch<{ releases: Release[] }>(isAdmin ? RELEASES_URL : null);
  const { data: qd, loading: qLoading, error: qError, refresh: qRefresh } = useCachedFetch<{ requests: ReleaseRequest[] }>(isAdmin ? REQUESTS_URL : null);
  const { data: ed, loading: eLoading, error: eError, refresh: eRefresh } = useCachedFetch<{ edits: TaskEditRequest[] }>(isAdmin ? EDITS_URL : null);
  const { toast } = useToast();
  const { prompt, confirm } = useDialog();
  const [busy, setBusy] = useState<string | null>(null);
  const tasks = data?.tasks ?? [];
  const edits = ed?.edits ?? [];
  const releases = rd?.releases ?? [];
  const requests = qd?.requests ?? [];
  // A decided row says so, then folds away (the cards go a touch before the rows' own cleanup).
  const taskRows = useLeaving(tasks, byId, 10);
  const editRows = useLeaving(edits, editKey, 10);
  const releaseRows = useLeaving(releases, byId, 10);
  const requestRows = useLeaving(requests, byId, 10);
  const [verdicts, setVerdict] = useVerdicts([taskRows, editRows, releaseRows, requestRows].flatMap((l) => l.map((r) => r.id)));

  // Members are sent home from an effect, never from render (React warns about
  // updating the Router while this component renders).
  useEffect(() => {
    if (!sessionLoading && me && !isAdmin) router.replace("/");
  }, [sessionLoading, me, isAdmin, router]);
  // Stable row renderers: rows re-draw when `busy` changes, not on every live refresh (the TaskRow memo holds).
  const decideLatest = useLatest(decide);
  const renderBelow = useCallback(
    (t: TaskCard) => (
      <div className="mt-1.5 flex flex-col gap-2 pl-[22px]">
        <RequestSummary task={t} />
        <div className="flex items-center gap-2 sm:hidden">
          <DecideButtons busy={busy === t.id} verdict={verdicts[t.id]} onDecide={(a) => decideLatest.current(t, a)} />
        </div>
      </div>
    ),
    [busy, decideLatest, verdicts]
  );
  const renderTrailing = useCallback(
    (t: TaskCard) => (
      <span className="hidden items-center gap-2 sm:flex">
        <DecideButtons busy={busy === t.id} verdict={verdicts[t.id]} onDecide={(a) => decideLatest.current(t, a)} />
      </span>
    ),
    [busy, decideLatest, verdicts]
  );

  if (sessionError) return <LoadError title="Couldn't check who you are" onRetry={sessionRefresh} />;
  if (!sessionLoading && !isAdmin) return null;

  /** Decided: the row shows the answer and leaves the queue here at once; the server's lists follow. */
  function settle(url: string, field: string, id: string, idOf: (x: never) => string, action: "approve" | "reject") {
    setVerdict(id, action === "approve" ? "ok" : "back");
    markMoved(id);
    mutateWhere(url, (d, key) => {
      const list = key === url ? (d as Record<string, unknown> | undefined)?.[field] : undefined;
      return Array.isArray(list) ? { ...(d as object), [field]: list.filter((x) => idOf(x as never) !== id) } : undefined;
    });
  }
  const settleTask = (t: TaskCard, a: "approve" | "reject") => settle(TASKS_URL, "tasks", t.id, byId, a);
  const settleEdit = (e: TaskEditRequest, a: "approve" | "reject") => settle(EDITS_URL, "edits", editKey(e), editKey, a);
  const settleRelease = (r: Release, a: "approve" | "reject") => settle(RELEASES_URL, "releases", r.id, byId, a);
  const settleRequest = (q: ReleaseRequest, a: "approve" | "reject") => settle(REQUESTS_URL, "requests", q.id, byId, a);

  function done() {
    mutatePrefix("/api/tasks");
    mutatePrefix("/api/releases");
    mutate("/api/release-requests");
    mutate("/api/task-edits");
    mutate("/api/dashboard");
    mutate("/api/notifications?limit=1");
  }

  async function decide(t: TaskCard, action: "approve" | "reject") {
    if (busy) return;
    let note: string | null = null;
    if (action === "reject") {
      note = await prompt({ title: `Send ${taskRef(t.number)} back`, message: "Tell them what to fix (optional).", placeholder: "e.g. Also test on Android 10", confirmLabel: "Send back" });
      if (note === null) return;
    }
    setBusy(t.id);
    const { ok, data: res } = await postJson(`/api/tasks/${t.id}/review`, { action, note, seen: t.requested_at });
    setBusy(null);
    if (ok) {
      settleTask(t, action);
      toast(action === "approve" ? `${taskRef(t.number)} approved` : `${taskRef(t.number)} sent back`);
      done();
    } else toast(res?.error || "Couldn't update the task", "error");
  }

  async function decideRelease(r: Release, action: "approve" | "reject") {
    if (busy) return;
    const open = (r.tasks ?? []).filter((t) => !t.released_at);
    let note: string | null = null;
    if (action === "reject") {
      note = await prompt({ title: `Send v${r.version_name} back`, message: "Tell them what to fix (optional).", placeholder: "e.g. Wait for the store review", confirmLabel: "Send back" });
      if (note === null) return;
    } else if (!(await confirm({ title: `Approve ${r.app?.name ?? ""} v${r.version_name} as released?`, message: open.length ? `${open.length} task${open.length === 1 ? "" : "s"} will be marked shipped here (open ones become done): ${open.map((t) => taskRef(t.number)).join(", ")}.` : "No tasks are linked to this version; only its status changes.", confirmLabel: "Approve & release" }))) return;
    setBusy(r.id);
    const { ok, data: res } = await postJson<{ error?: string; closed?: number }>(`/api/releases/${r.id}/review`, { action, note });
    setBusy(null);
    if (ok) {
      settleRelease(r, action);
      if (action === "approve") toast(`v${r.version_name} released`, "success", res?.closed ? `${res.closed} task${res.closed === 1 ? "" : "s"} marked done.` : undefined);
      else toast("Release request sent back");
      done();
    } else toast(res?.error || "Couldn't update the release", "error");
  }

  /** A member's new version or task-list change: approve = created / relinked exactly as asked. */
  async function decideRequest(r: ReleaseRequest, action: "approve" | "reject") {
    if (busy) return;
    let note: string | null = null;
    const what = r.kind === "create" ? `${r.app?.name ?? ""} v${r.version_name}` : `the task changes of v${r.version_name}`;
    if (action === "reject") {
      note = await prompt({ title: `Send ${what} back`, message: "Tell them what to fix (optional).", placeholder: "e.g. Version code should be 245", confirmLabel: "Send back" });
      if (note === null) return;
    }
    setBusy(r.id);
    const { ok, data: res } = await postJson<{ error?: string; closed?: number }>(`/api/release-requests/${r.id}`, { action, note, seen: r.requested_at });
    setBusy(null);
    if (ok) {
      settleRequest(r, action);
      if (action === "approve") toast(r.kind === "create" ? `v${r.version_name} added` : `v${r.version_name} tasks updated`, "success", res?.closed ? `${res.closed} task${res.closed === 1 ? "" : "s"} marked done.` : undefined);
      else toast("Request sent back");
      done();
    } else toast(res?.error || "Couldn't decide the request", "error");
  }

  /** A member's task edit: approve = applied as asked. */
  async function decideEdit(e: TaskEditRequest, action: "approve" | "reject") {
    if (busy) return;
    let note: string | null = null;
    if (action === "reject") {
      note = await prompt({ title: `Send the edit of ${taskRef(e.task.number)} back`, message: "Tell them what to fix (optional).", placeholder: "e.g. Keep the due date as it is", confirmLabel: "Send back" });
      if (note === null) return;
    }
    setBusy(editKey(e));
    const { ok, data: res } = await postJson<{ error?: string }>(`/api/task-edits/${e.task.id}`, { action, note, seen: e.requested_at });
    setBusy(null);
    if (ok) {
      settleEdit(e, action);
      toast(action === "approve" ? `${taskRef(e.task.number)} updated` : "Edit sent back");
      done();
    } else toast(res?.error || "Couldn't decide the edit", "error");
  }

  const nothing = taskRows.length + releaseRows.length + requestRows.length + editRows.length === 0;
  const total = tasks.length + releases.length + requests.length + edits.length;

  /** Every request at once, in order: tasks, then releases (each release also ships its linked tasks). */
  async function approveAll() {
    if (busy || total < 2) return;
    const shipping = releases.reduce((n, r) => n + (r.tasks ?? []).filter((t) => !t.released_at).length, 0);
    const parts = [
      edits.length ? `${edits.length} task edit${edits.length === 1 ? "" : "s"} will be applied.` : "",
      requests.length ? `${requests.length} release request${requests.length === 1 ? "" : "s"} (new versions / task changes) will be applied.` : "",
      tasks.length ? `${tasks.length} task status change${tasks.length === 1 ? "" : "s"} will be applied.` : "",
      releases.length ? `${releases.length} release${releases.length === 1 ? "" : "s"} will be marked released${shipping ? `, shipping ${shipping} linked task${shipping === 1 ? "" : "s"}` : ""}.` : "",
    ].filter(Boolean);
    if (!(await confirm({ title: `Approve all ${total} requests?`, message: parts.join(" "), confirmLabel: "Approve all" }))) return;
    setBusy("all");
    let ok = 0;
    const failed: string[] = [];
    for (const e of edits) {
      const res = await postJson(`/api/task-edits/${e.task.id}`, { action: "approve", note: null, seen: e.requested_at });
      if (res.ok) {
        ok++;
        settleEdit(e, "approve");
      } else failed.push(`${taskRef(e.task.number)} edit`);
    }
    for (const q of requests) {
      const res = await postJson(`/api/release-requests/${q.id}`, { action: "approve", note: null, seen: q.requested_at });
      if (res.ok) {
        ok++;
        settleRequest(q, "approve");
      } else failed.push(`${q.app?.name ?? "App"} v${q.version_name}`);
    }
    for (const t of tasks) {
      const r = await postJson(`/api/tasks/${t.id}/review`, { action: "approve", note: null, seen: t.requested_at });
      if (r.ok) {
        ok++;
        settleTask(t, "approve");
      } else failed.push(taskRef(t.number));
    }
    for (const r of releases) {
      const res = await postJson(`/api/releases/${r.id}/review`, { action: "approve", note: null });
      if (res.ok) {
        ok++;
        settleRelease(r, "approve");
      } else failed.push(`${r.app?.name ?? "App"} v${r.version_name}`);
    }
    setBusy(null);
    done();
    if (failed.length) toast(`${ok} approved · couldn't approve ${failed.join(", ")}`, "error");
    else toast(`${ok} request${ok === 1 ? "" : "s"} approved`, "success");
  }

  return (
    <div className="flex flex-col gap-5 animate-fade-in">
      <PageHeader
        title="Approvals"
        description="Status changes, task edits, new versions and release changes your teammates have requested. Approving applies them; sending back clears the request with your note."
        actions={
          total > 1 || busy === "all" ? (
            <Button onClick={approveAll} disabled={!!busy}>
              {busy === "all" ? <Spinner /> : <IconCheck size={15} />} <span>
                {busy === "all" ? "Approving" : "Approve all"} · <Roll value={total} />
              </span>
            </Button>
          ) : undefined
        }
      />
      {loading || rLoading || qLoading || eLoading || sessionLoading ? (
        <ListSkeleton rows={5} />
      ) : (error && !data) || (rError && !rd) || (qError && !qd) || (eError && !ed) ? (
        <LoadError title="Couldn't load the queue" onRetry={() => { refresh(); rRefresh(); qRefresh(); eRefresh(); }} />
      ) : nothing ? (
        <EmptyState art={<JugnuNap />} title="Nothing waiting for you" description="When a teammate marks a task done or a version released, it shows up here for a quick review." />
      ) : (
        <>
          {editRows.length > 0 && (
            <Card className="overflow-hidden">
              <header className="flex items-center gap-2 border-b border-line/80 px-4 py-2 text-[13px] font-semibold text-ink">
                <IconUserCheck size={15} className="text-ink-subtle" /> Task edits <Roll value={edits.length} className="font-normal text-ink-subtle" />
              </header>
              <ul className="divide-y divide-line/70">
                {editRows.map(({ item: e, id: rowId, leaving }) => {
                  const who = e.requested_by ? [e.requested_by.first_name, e.requested_by.last_name].filter(Boolean).join(" ") || e.requested_by.email : "a teammate";
                  const isBusy = busy === rowId;
                  return (
                    <FoldLi key={rowId} leaving={leaving} className={cn("flex flex-col gap-2 px-4 py-3 transition-colors duration-300", verdicts[rowId] && `row-${verdicts[rowId]}`)}>
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <Link href={`/tasks/${e.task.id}`} className="break-words text-sm font-semibold text-ink hover:underline">
                            <span className="tabular-nums text-ink-subtle">{taskRef(e.task.number)}</span> {e.task.title}
                          </Link>
                          <p className="mt-0.5 break-words text-[12px] text-ink-muted">
                            Edit by {who}
                            {"\u00a0· "}
                            <When iso={e.requested_at} />
                            {e.note && <>{"\u00a0"}· “<LinkedText text={e.note} />”</>}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <DecideButtons busy={isBusy} verdict={verdicts[rowId]} approve="Approve edit" onDecide={(a) => decideEdit(e, a)} />
                        </div>
                      </div>
                      <ChangeTable changes={e.changes} />
                    </FoldLi>
                  );
                })}
              </ul>
            </Card>
          )}
          {requestRows.length > 0 && (
            <Card className="overflow-hidden">
              <header className="flex items-center gap-2 border-b border-line/80 px-4 py-2 text-[13px] font-semibold text-ink">
                <IconRocket size={15} className="text-ink-subtle" /> New versions & task changes <Roll value={requests.length} className="font-normal text-ink-subtle" />
              </header>
              <ul className="divide-y divide-line/70">
                {requestRows.map(({ item: q, leaving }) => (
                  <ReleaseRequestCard key={q.id} r={q} leaving={leaving} verdict={verdicts[q.id]} busy={busy === q.id} onDecide={decideRequest} />
                ))}
              </ul>
            </Card>
          )}
          {releaseRows.length > 0 && (
            <Card className="overflow-hidden">
              <header className="flex items-center gap-2 border-b border-line/80 px-4 py-2 text-[13px] font-semibold text-ink">
                <IconRocket size={15} className="text-ink-subtle" /> Releases <Roll value={releases.length} className="font-normal text-ink-subtle" />
              </header>
              <ul className="divide-y divide-line/70">
                {releaseRows.map(({ item: r, leaving }) => {
                  const open = (r.tasks ?? []).filter((t) => !t.released_at);
                  return (
                    <FoldLi key={r.id} leaving={leaving} className={cn("px-4 py-3 transition-colors duration-300", verdicts[r.id] && `row-${verdicts[r.id]}`)}>
                      <div className="flex flex-wrap items-start gap-3">
                        {r.app && <AppTile name={r.app.name} color={r.app.color} iconUrl={r.app.icon_url} className="h-9 w-9 text-sm" />}
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span className="min-w-0 break-words text-sm font-semibold text-ink">
                              {r.app?.name} v{r.version_name}
                            </span>
                            <PlatformBadge platform={r.platform} />
                            <span className="text-[12px] text-ink-subtle">
                              Status {RELEASE_STATUS_META[r.status].label} → <b className="font-medium text-ink">Released</b>
                              {r.planned_date ? ` · ${prettyDate(r.planned_date)}` : ""}
                            </span>
                          </div>
                          <p className="mt-0.5 break-words text-[12px] text-ink-muted">
                            Requested by {r.requested_by?.name ?? "a teammate"}
                            {r.requested_at && (
                              <>
                                {"\u00a0· "}
                                <When iso={r.requested_at} />
                              </>
                            )}
                            {r.request_note && <>{"\u00a0"}· “<LinkedText text={r.request_note} />”</>}
                          </p>
                          {open.length ? (
                            <div className="mt-2 rounded-lg bg-canvas/70 px-3 py-2">
                              <p className="mb-1 text-[12px] font-medium text-ink-muted">On approval, marked shipped · {open.length}</p>
                              <ul className="flex flex-col gap-0.5">
                                {open.map((t) => (
                                  <li key={t.id} className="flex items-baseline gap-1.5 text-[12.5px]">
                                    <span className="shrink-0 tabular-nums whitespace-nowrap text-ink-subtle">{taskRef(t.number)}</span>
                                    <span className="min-w-0 flex-1">
                                      <span className="break-words text-ink">{t.title}</span>
                                      {t.description?.trim() && <span className="mt-0.5 line-clamp-2 block whitespace-pre-wrap text-[11.5px] leading-snug text-ink-muted">{t.description.trim()}</span>}
                                      {/* Phones: the status sits under the title, which keeps the full width. */}
                                      <span className="mt-1 block sm:hidden">
                                        <StatusBadge status={t.status} />
                                      </span>
                                    </span>
                                    <span className="ml-auto hidden shrink-0 sm:block">
                                      <StatusBadge status={t.status} />
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ) : (
                            <p className="mt-1 text-[12px] text-ink-subtle">No tasks are linked to this version; only its status changes.</p>
                          )}
                        </div>
                        {/* Phones: the buttons drop under the text instead of squeezing it to a sliver. */}
                        <div className={cn("flex shrink-0 basis-full items-center gap-2 sm:basis-auto sm:pl-0", r.app && "pl-12")}>
                          <DecideButtons busy={busy === r.id} verdict={verdicts[r.id]} approve="Approve & release" onDecide={(a) => decideRelease(r, a)} />
                        </div>
                      </div>
                    </FoldLi>
                  );
                })}
              </ul>
            </Card>
          )}
          {taskRows.length > 0 && (
            <Card className="overflow-hidden">
              {releaseRows.length > 0 && (
                <header className="flex items-center gap-2 border-b border-line/80 px-4 py-2 text-[13px] font-semibold text-ink">
                  <IconUserCheck size={15} className="text-ink-subtle" /> Tasks <Roll value={tasks.length} className="font-normal text-ink-subtle" />
                </header>
              )}
              <TaskList
                tasks={tasks}
                renderBelow={renderBelow}
                renderTrailing={renderTrailing}
                tintOf={(t) => verdicts[t.id]}
              />
            </Card>
          )}
        </>
      )}
    </div>
  );
}
