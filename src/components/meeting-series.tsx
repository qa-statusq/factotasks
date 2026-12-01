"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { closeForNavigation } from "@/components/ui/use-modal-chrome";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Field, Input } from "@/components/ui/field";
import { Sheet } from "@/components/ui/sheet";
import { Dropdown } from "@/components/ui/dropdown";
import { DateInput, istNowLocal, istLocalToIso } from "@/components/ui/date-input";
import { Spinner, LoadError } from "@/components/ui/misc";
import { AppTile } from "@/components/ui/task-chips";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { useCachedFetch, mutate } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { useOnChange } from "@/lib/use-on-change";
import { useSubmitShortcut } from "@/lib/use-submit-shortcut";
import { cn } from "@/lib/cn";
import { IconCheck, IconPresentation } from "@/components/ui/icons";
import type { AppOverview, Meeting, MeetingSeries } from "@/lib/types";
import { NO_APPS_ID, isNoApps } from "@/lib/meeting-agenda";
import { PeoplePicker } from "@/components/ui/people-picker";
import { LIMITS } from "@/lib/domain";
import type { UserBrief } from "@/lib/types";

const NEW = "__new__";

/** Small pill naming the series, with its (automatic) colour. */
export function SeriesBadge({ series, className }: { series: { name: string; color: string } | null | undefined; className?: string }) {
  if (!series) return null;
  return (
    <span className={cn("inline-flex min-w-0 max-w-full items-center gap-1.5 whitespace-nowrap rounded-md bg-surface px-1.5 py-[1px] text-[11px] font-semibold text-ink ring-1 ring-inset ring-line", className)} title={`${series.name} — meeting series`}>
      <IconPresentation size={12} className="tint-fg shrink-0" style={{ "--tint": series.color } as React.CSSProperties} />
      <span className="min-w-0 truncate">{series.name}</span>
    </span>
  );
}

/** Open (still gathering) or Closed (minutes locked) — the same badge on every screen. */
export function MeetingStatusBadge({ status, className }: { status: "open" | "finalized"; className?: string }) {
  const open = status === "open";
  return (
    <Badge tone={open ? "success" : "neutral"} className={cn("gap-1 rounded-full", className)} title={open ? "Open — figures keep updating until it is closed" : "Closed — minutes are locked"}>
      {open && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />}
      {open ? "Open" : "Closed"}
    </Badge>
  );
}

export interface Scope {
  app_ids: string[];
  /** Limited to some apps even when none of them is listed (a member's copy lists only their own). */
  scoped?: boolean;
}

/** What a meeting covers: "Everything", or the chosen apps. */
export function ScopeLabel({ scope, apps, className, size = "sm" }: { scope: Partial<Scope> | undefined; apps: AppOverview[] | undefined; className?: string; size?: "sm" | "md" }) {
  const ids = scope?.app_ids ?? [];
  if (isNoApps(ids)) return <span className={cn("text-ink-subtle", className)}>No apps</span>;
  if (!ids.length) return <span className={cn("text-ink-subtle", className)}>{scope?.scoped ? "Selected apps" : "All apps"}</span>;
  const chosen = ids.map((id) => apps?.find((a) => a.id === id)).filter((a): a is AppOverview => !!a);
  return (
    <span className={cn("inline-flex max-w-full flex-wrap items-center gap-1.5", className)}>
      {chosen.map((a) => (
        <span key={a.id} className="inline-flex min-w-0 max-w-full items-center gap-1 text-ink-muted" title={a.name}>
          <AppTile name={a.name} color={a.color} iconUrl={a.icon_url} className={size === "sm" ? "h-4 w-4 rounded-[4px] text-[8px]" : "h-5 w-5 rounded-[5px] text-[9px]"} />
          {chosen.length <= 4 && <span className="min-w-0 truncate">{a.name}</span>}
        </span>
      ))}
      {chosen.length > 4 && <span className="text-ink-subtle">{ids.length} apps</span>}
      {chosen.length <= 4 && chosen.length < ids.length && <span className="text-ink-subtle">+{ids.length - chosen.length}</span>}
    </span>
  );
}

/** Toggle chips: every app, a subset, or no app at all (a meeting held for its
 * recording, notes or files). General tasks join a meeting only when attached
 * to the series (task form → Meeting) or added by hand. */
export function AppScopePicker({ apps, value, onChange, allowNone = false }: { apps: AppOverview[]; value: Scope; onChange: (s: Scope) => void; /** (038) Offer "No apps" — one-time meetings only; a series is about apps. */ allowNone?: boolean }) {
  const none = isNoApps(value.app_ids);
  const all = value.app_ids.length === 0;
  const chip = "inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium ring-1 ring-inset transition-colors";
  const on = "bg-ink text-on-ink ring-ink";
  const off = "bg-surface text-ink-muted ring-line hover:text-ink";
  const toggleApp = (id: string) => {
    const cur = none ? [] : value.app_ids;
    const app_ids = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
    onChange({ app_ids });
  };
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap gap-1.5">
        <button type="button" onClick={() => onChange({ app_ids: [] })} className={cn(chip, all ? on : off)} aria-pressed={all}>
          {all && <IconCheck size={13} />} Everything
        </button>
        {(allowNone || none) && (
          <button type="button" onClick={() => onChange({ app_ids: [NO_APPS_ID] })} className={cn(chip, none ? on : off)} aria-pressed={none} title="No app tasks or releases — for a meeting held for its recording, notes or files">
            {none && <IconCheck size={13} />} No apps
          </button>
        )}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {apps
          .filter((a) => a.status !== "archived" || value.app_ids.includes(a.id))
          .map((a) => {
            const sel = value.app_ids.includes(a.id);
            return (
              <button key={a.id} type="button" onClick={() => toggleApp(a.id)} className={cn(chip, "min-w-0 max-w-full", sel ? on : off)} aria-pressed={sel} title={a.name}>
                <AppTile name={a.name} color={a.color} iconUrl={a.icon_url} className="h-4.5 w-4.5 rounded-[4px] text-[8px]" />
                <span className="min-w-0 truncate">{a.name}</span>
              </button>
            );
          })}
      </div>
      {none && <p className="text-[12px] text-ink-subtle">No app tasks or releases on the agenda — record, take notes and add files. Tasks attached to the series or added by hand still show.</p>}
    </div>
  );
}

/* ----------------------------- New meeting -------------------------------- */

/** Series + when. The title is the series name and the date; the scope is the series' scope. */
export function NewMeetingSheet({ onClose, defaultSeriesId }: { onClose: () => void; defaultSeriesId?: string | null }) {
  const router = useRouter();
  const { confirm } = useDialog();
  const { toast } = useToast();
  const { data: sd, error: sErr, refresh: sRefresh } = useCachedFetch<{ series: MeetingSeries[] }>("/api/meeting-series");
  const { data: ad } = useCachedFetch<{ apps: AppOverview[] }>("/api/apps");
  const series = sd?.series ?? [];
  const [seriesId, setSeriesId] = useState<string>(defaultSeriesId || "");
  const [newName, setNewName] = useState("");
  const [newScope, setNewScope] = useState<Scope>({ app_ids: [] });
  const [when, setWhen] = useState(istNowLocal());
  // (038) Off = a ONE-TIME meeting: no series, its own title, scope (default: no apps) and people.
  const [inSeries, setInSeries] = useState(true);
  const [oneTitle, setOneTitle] = useState("");
  const [oneScope, setOneScope] = useState<Scope>({ app_ids: [NO_APPS_ID] });
  const [oneMembers, setOneMembers] = useState<string[]>([]);
  const { data: ud } = useCachedFetch<{ users: (UserBrief & { role?: string })[] }>(inSeries ? null : "/api/users");
  const people = (ud?.users ?? []).filter((x) => x.is_active !== false && x.role !== "admin");
  const [busy, setBusy] = useState(false);
  // Validation and save problems surface as error toasts, not inline text.
  const setError = (m: string) => {
    if (m) toast(m, "error");
  };

  useOnChange(series.length ? series[0].id : "", () => {
    if (!seriesId && series.length) setSeriesId(series[0].id);
  });
  const current = series.find((x) => x.id === seriesId);
  const options = [...series.map((s) => ({ value: s.id, label: s.name })), { value: NEW, label: "＋ New series…" }];

  async function create(force = false) {
    if (busy) return;
    if (!when) return setError("Pick the meeting date and time.");
    if (!inSeries) {
      setBusy(true);
      const r = await postJson<{ meeting?: Meeting; error?: string }>("/api/meetings", { one_time: true, title: oneTitle.trim() || undefined, held_at: istLocalToIso(when), app_ids: oneScope.app_ids, member_ids: oneMembers });
      setBusy(false);
      if (r.ok && r.data?.meeting) {
        mutate("/api/meetings");
        closeForNavigation();
        onClose();
        router.push(`/meetings/${r.data.meeting.id}`);
        return;
      }
      return setError(r.data?.error || "Couldn't create the meeting.");
    }
    let sid = seriesId;
    setBusy(true);
    setError("");
    if (sid === NEW) {
      const name = newName.trim();
      if (!name) {
        setBusy(false);
        return setError("Name the new series.");
      }
      const r = await postJson<{ series?: MeetingSeries; error?: string }>("/api/meeting-series", { name, app_ids: newScope.app_ids });
      if (!r.ok || !r.data?.series) {
        setBusy(false);
        return setError(r.data?.error || "Couldn't create the series.");
      }
      sid = r.data.series.id;
      setSeriesId(sid); // a failed meeting POST below must not create the series twice on retry
      mutate("/api/meeting-series");
    }
    const { ok, status, data } = await postJson<{ meeting?: Meeting; error?: string; open_id?: string }>("/api/meetings", { series_id: sid, held_at: istLocalToIso(when), force });
    setBusy(false);
    if (ok && data?.meeting) {
      mutate("/api/meetings");
      mutate("/api/meeting-series");
      closeForNavigation();
      onClose();
      router.push(`/meetings/${data.meeting.id}`);
      return;
    }
    if (status === 409 && data?.open_id) {
      if (await confirm({ title: "The previous meeting in this series is still open", message: "Create this one anyway? The open meeting stays as it is.", confirmLabel: "Create anyway" })) void create(true);
      return;
    }
    setError(data?.error || "Couldn't create the meeting.");
  }
  useSubmitShortcut(() => void create());

  return (
    <Sheet
      title="New meeting"
      description={inSeries ? "Pick the series and when you meet. The agenda covers the series' scope since its previous meeting." : "A one-time meeting: its own title, scope and people — not part of any series."}
      onClose={onClose}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="mr-auto hidden text-[11px] text-ink-subtle sm:inline">
            <kbd className="rounded border border-line bg-canvas px-1 py-0.5 font-sans">Ctrl</kbd>+<kbd className="rounded border border-line bg-canvas px-1 py-0.5 font-sans">Enter</kbd> to create
          </span>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={() => create()} disabled={busy}>
            {busy ? <Spinner /> : "Create meeting"}
          </Button>
        </div>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
        className="flex flex-col gap-4"
      >
        <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-line px-3 py-2.5 hover:bg-canvas/60">
          <input type="checkbox" checked={inSeries} onChange={(e) => setInSeries(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-ink" />
          <span className="flex flex-col gap-0.5">
            <span className="text-sm font-medium text-ink">Add to a meeting series</span>
            <span className="text-xs text-ink-subtle">{inSeries ? "A recurring meeting: it follows its series' apps and people, and open work carries forward." : "A one-time meeting — not part of any series. Pick who takes part; leave it on No apps for a meeting held for its recording, minutes or files."}</span>
          </span>
        </label>
        {!inSeries && (
          <>
            <Field label="Title" hint="Optional — defaults to “Meeting · date”.">
              <Input value={oneTitle} onChange={(e) => setOneTitle(e.target.value)} placeholder="e.g. Client call — EPFO services" maxLength={LIMITS.meetingTitle} autoFocus />
            </Field>
            <Field label="Covers">{ad ? <AppScopePicker apps={ad.apps} value={oneScope} onChange={setOneScope} allowNone /> : <span className="text-sm text-ink-subtle">Loading apps…</span>}</Field>
            <Field label="People" hint="Team members who take part: they see this meeting and its recordings, and write minutes. Admins always take part.">
              <PeoplePicker users={people} value={oneMembers} onChange={setOneMembers} placeholder="Add team members…" max={100} />
            </Field>
          </>
        )}
        {inSeries && (
        <Field label="Series" hint={current ? <ScopeLabel scope={current} apps={ad?.apps} /> : "Meetings of one kind; carry-forward is counted within the series."}>
          {!sd && sErr ? <LoadError title="Couldn't load the series" onRetry={sRefresh} /> : <Dropdown value={seriesId} onChange={setSeriesId} options={options} placeholder={sd ? "Pick a series" : "Loading…"} />}
        </Field>
        )}
        {inSeries && seriesId === NEW && (
          <>
            <Field label="Series name" hint="Becomes the meeting title, with the date.">
              <Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="e.g. FactoTime release review" maxLength={60} autoFocus />
            </Field>
            <Field label="Covers">{ad ? <AppScopePicker apps={ad.apps} value={newScope} onChange={setNewScope} /> : <span className="text-sm text-ink-subtle">Loading apps…</span>}</Field>
          </>
        )}
        <Field label="Date & time" hint="When the team actually meets (IST).">
          <DateInput value={when} onChange={setWhen} withTime clearable={false} />
        </Field>
        <button type="submit" className="hidden" aria-hidden tabIndex={-1} />
      </form>
    </Sheet>
  );
}
