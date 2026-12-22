"use client";

import { LinkedText } from "@/components/ui/rich-text";
import { DecideButtons, type Verdict } from "@/components/decide-buttons";
import { FoldLi } from "@/components/ui/motion";
import { AppTile, PlatformBadge, StatusBadge } from "@/components/ui/task-chips";
import { When } from "@/components/ui/live-time";
import { prettyDate } from "@/components/release-format";
import { RELEASE_STATUS_META, PLATFORM_META, taskRef } from "@/lib/domain";
import { cn } from "@/lib/cn";
import type { ReleaseRequest, ReleaseTaskLite } from "@/lib/types";

/** One task line: number, title, its description (2 lines), status. */
function TaskLine({ t, mark }: { t: ReleaseTaskLite; mark?: "+" | "−" }) {
  return (
    <li className="flex items-baseline gap-1.5 text-[12.5px]">
      {mark && <span className={cn("w-3 shrink-0 text-center font-semibold", mark === "+" ? "text-emerald-600" : "text-red-600")}>{mark}</span>}
      <span className="shrink-0 tabular-nums whitespace-nowrap text-ink-subtle">{taskRef(t.number)}</span>
      <span className="min-w-0 flex-1">
        <span className={cn("break-words text-ink", mark === "−" && "line-through decoration-ink-subtle/60")}>{t.title}</span>
        {t.description?.trim() && <span className="mt-0.5 line-clamp-2 block whitespace-pre-wrap text-[11.5px] leading-snug text-ink-muted">{t.description.trim()}</span>}
        <span className="mt-1 block sm:hidden">
          <StatusBadge status={t.status} />
        </span>
      </span>
      <span className="ml-auto hidden shrink-0 sm:block">
        <StatusBadge status={t.status} />
      </span>
    </li>
  );
}

function TaskBox({ title, tasks, mark, empty }: { title: string; tasks: ReleaseTaskLite[]; mark?: "+" | "−"; empty?: string }) {
  return (
    <div className="rounded-lg bg-canvas/70 px-3 py-2">
      <p className="mb-1 text-[12px] font-medium text-ink-muted">
        {title} · {tasks.length}
      </p>
      {tasks.length ? (
        <ul className="flex flex-col gap-1">
          {tasks.map((t) => (
            <TaskLine key={t.id} t={t} mark={mark} />
          ))}
        </ul>
      ) : (
        <p className="text-[12px] text-ink-subtle">{empty ?? "None"}</p>
      )}
    </div>
  );
}

/** A label + value pair in the details grid (skipped when there is no value). */
function Detail({ label, value, wide }: { label: string; value: React.ReactNode; wide?: boolean }) {
  if (value == null || value === "") return null;
  return (
    <div className={cn("min-w-0", wide && "sm:col-span-2")}>
      <dt className="text-[11px] font-medium uppercase tracking-wide text-ink-subtle">{label}</dt>
      <dd className="mt-0.5 whitespace-pre-wrap break-words text-[13px] text-ink">{value}</dd>
    </div>
  );
}

/**
 * A member's new version, or change to a version's task list, in full: every field they gave and each
 * task (with its description and status), so an admin can decide without opening anything.
 */
export function ReleaseRequestCard({ r, busy, verdict, leaving, onDecide }: { r: ReleaseRequest; busy: boolean; verdict?: Verdict; leaving?: boolean; onDecide: (r: ReleaseRequest, action: "approve" | "reject") => void }) {
  const isNew = r.kind === "create";
  const f = r.fields;
  const rel = r.release;
  const status = isNew ? (f.status ?? "planned") : rel?.status;
  const code = isNew ? f.build_number : rel?.build_number;
  const shipsNow = !isNew && rel?.status === "released" && r.added.length > 0;
  return (
    <FoldLi leaving={leaving} className={cn("px-4 py-3 transition-colors duration-300", verdict && `row-${verdict}`)}>
      <div className="flex flex-wrap items-start gap-3">
        {r.app && <AppTile name={r.app.name} color={r.app.color} iconUrl={r.app.icon_url} className="h-9 w-9 text-sm" />}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="min-w-0 break-words text-sm font-semibold text-ink">
              {r.app?.name} v{r.version_name}
            </span>
            <PlatformBadge platform={r.platform} />
            <span className={cn("rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset", isNew ? "bg-brand-50 text-brand-700 ring-brand-200" : "bg-amber-50 text-amber-700 ring-amber-200")}>{isNew ? "New version" : "Task changes"}</span>
          </div>
          <p className="mt-0.5 break-words text-[12px] text-ink-muted">
            Requested by {r.requested_by ? [r.requested_by.first_name, r.requested_by.last_name].filter(Boolean).join(" ") || r.requested_by.email : "a teammate"}
            {" · "}
            <When iso={r.requested_at} />
            {r.note && <>{" · "}“<LinkedText text={r.note} />”</>}
          </p>

          <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
            <Detail label="Version name" value={`v${r.version_name}`} />
            <Detail label={r.platform === "android" ? "Version code" : "Build number"} value={code || "—"} />
            <Detail label="Status" value={status ? RELEASE_STATUS_META[status].label : null} />
            <Detail label="Release date" value={(isNew ? f.planned_date : rel?.planned_date) ? prettyDate(isNew ? f.planned_date : rel?.planned_date) : "—"} />
            {isNew && <Detail label="Release notes" value={f.description && <LinkedText text={f.description} />} wide />}
            {isNew && <Detail label="Internal notes" value={f.notes && <LinkedText text={f.notes} />} wide />}
          </dl>

          <div className="mt-2 flex flex-col gap-2">
            {isNew ? (
              <TaskBox title={`Tasks in this ${PLATFORM_META[r.platform].label} version`} tasks={r.tasks} empty="No tasks picked — only the version is added." />
            ) : (
              <>
                {r.added.length > 0 && <TaskBox title={shipsNow ? "Adds — shipped now (version is already out)" : "Adds"} tasks={r.added} mark="+" />}
                {r.removed.length > 0 && <TaskBox title="Takes out" tasks={r.removed} mark="−" />}
                <p className="text-[12px] text-ink-subtle">
                  {rel ? `Now ${rel.tasks?.length ?? 0} task${(rel.tasks?.length ?? 0) === 1 ? "" : "s"} · after approval ${r.tasks.length}.` : "This version no longer exists."}
                </p>
              </>
            )}
            {isNew && f.status === "released" && <p className="text-[12px] text-amber-700">Asked as Released: approving also marks its open tasks done.</p>}
          </div>
        </div>
        <div className={cn("flex shrink-0 basis-full items-center gap-2 sm:basis-auto sm:pl-0", r.app && "pl-12")}>
          <DecideButtons busy={busy} verdict={verdict} approve={isNew ? (f.status === "released" ? "Approve & release" : "Approve & create") : "Approve changes"} onDecide={(a) => onDecide(r, a)} />
        </div>
      </div>
    </FoldLi>
  );
}
