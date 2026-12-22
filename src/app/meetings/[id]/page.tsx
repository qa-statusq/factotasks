"use client";

import { LinkedText } from "@/components/ui/rich-text";
import Link from "next/link";
import { useMemo, useState, useRef, useEffect } from "react";
import { useParams, useRouter } from "next/navigation";
import { useLeave } from "@/lib/nav-history";
import { Button, buttonClass } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input, Textarea } from "@/components/ui/field";
import { Sheet } from "@/components/ui/sheet";
import { Breadcrumb, LoadError, Spinner, EmptyState } from "@/components/ui/misc";
import { PanelSkeleton } from "@/components/ui/skeleton";
import { Avatar } from "@/components/ui/avatar";
import { ReleaseStatusBadge, PlatformBadge, PriorityBadge, AppTile, TargetChips, ReleaseProgress, StatusBadge } from "@/components/ui/task-chips";
import { StatusMenu } from "@/components/status-menu";
import { DueChip, PILL_WIDTH } from "@/components/task-list";
import { NoteComposer, NoteList } from "@/components/meeting-notes";
import { MeetingRecordingsCard, TranscriptSheet } from "@/components/recordings";
import { RecordingDialog } from "@/components/recording-dialog";
import { MeetingFilesCard } from "@/components/task-attachments";
import { StickyAside } from "@/components/ui/sticky-aside";
import { RecordButton, canRecordMeeting } from "@/components/recording-controls";
import { AddTaskSheet } from "@/components/add-task-sheet";
import { MeetingFollowUp } from "@/components/meeting-given";
import { VoiceTasksButton } from "@/components/meeting-voice-button";
import type { GivenPack } from "@/app/api/meetings/[id]/given/route";
import { SectionBoundary } from "@/components/section-boundary";
import { SeriesBadge, ScopeLabel, MeetingStatusBadge } from "@/components/meeting-series";
import { useToast } from "@/components/ui/toast";
import { ClampedText } from "@/components/ui/clamped-text";
import { prettyDate } from "@/components/release-format";
import { tabMemSet } from "@/lib/compat";
import { useDialog } from "@/components/ui/dialog";
import { useSession } from "@/components/providers/session-provider";
import { useCachedFetch, mutate, dropEverywhere, settleDelete } from "@/lib/client-cache";
import { useDocumentTitle } from "@/lib/use-document-title";
import { buildAgenda, notesByTask, nameLabels, packPeople, ownerText, isNoApps, type AgendaGroup } from "@/lib/meeting-agenda";
import { postJson, deleteJson } from "@/lib/http";
import { When } from "@/components/ui/live-time";
import { DateInput, istLocalToIso, isoToIstLocal } from "@/components/ui/date-input";
import { istDate } from "@/lib/time";
import { cn } from "@/lib/cn";
import { LIMITS, taskRef } from "@/lib/domain";
import { useOnChange } from "@/lib/use-on-change";
import { IconChat, IconMaximize, IconPrint, IconCheck, IconTrash, IconEdit, IconPresentation, IconChevronDown, IconPlus, IconX, IconLink, IconPlay } from "@/components/ui/icons";
import { istDayKey } from "@/lib/ist";
import type { AppOverview, DeckPack, Meeting, MeetingNote, MeetingPack, MeetingSeries, Recording, TaskCard } from "@/lib/types";
import { useTaskComposer } from "@/components/task-composer";
import { PeoplePicker } from "@/components/ui/people-picker";
import type { UserBrief } from "@/lib/types";

/** Separator glued to the word before it, so a wrapped line never opens with "·". */
const SEP = "\u00a0· ";

export default function MeetingPage() {
  const { id } = useParams<{ id: string }>();
  const leave = useLeave();
  const key = `/api/meetings/${id}`;
  const { toast } = useToast();
  const { data, loading, error, refresh } = useCachedFetch<DeckPack>(key, {
    onError: (e) => {
      if ((e as { status?: number }).status === 404) {
        toast("That meeting no longer exists", "error");
        leave([`/meetings/${id}`], "/meetings");
      }
    },
  });
  // The meeting's own parts load together with the meeting itself (the cards below read these same
  // cache entries), and the page shows once they are all in: a long MOM or the recordings arriving
  // later would otherwise push everything around while someone is already reading or scrolling.
  // A slow part never holds the page for more than PARTS_WAIT_MS after the meeting itself.
  const given = useCachedFetch(`/api/meetings/${id}/given`);
  const mom = useCachedFetch(`/api/meetings/${id}/mom`);
  const recs = useCachedFetch(`/api/meetings/${id}/recordings`);
  const files = useCachedFetch(`/api/meetings/${id}/attachments`);
  const partsIn = [given, mom, recs, files].every((p) => p.data !== undefined || !!p.error);
  const [waited, setWaited] = useState(false);
  const haveMeeting = !!data;
  useEffect(() => {
    if (!haveMeeting) return;
    const t = setTimeout(() => setWaited(true), PARTS_WAIT_MS);
    return () => clearTimeout(t);
  }, [haveMeeting]);
  useDocumentTitle(data ? `${data.meeting.title} · FactoTasks` : "Meeting · FactoTasks");
  if (loading || (data && !partsIn && !waited)) return <PanelSkeleton />;
  if (error && !data) return <LoadError title="Couldn't load this meeting" onRetry={refresh} />;
  if (!data) return null;
  return <MeetingScreen pack={data} cacheKey={key} />;
}

/** Longest the page waits for the meeting's parts after the meeting itself has arrived. */
const PARTS_WAIT_MS = 1500;

function MeetingScreen({ pack, cacheKey }: { pack: DeckPack; cacheKey: string }) {
  const leave = useLeave();
  const { toast } = useToast();
  const { confirm } = useDialog();
  const { isAdmin } = useSession();
  const composer = useTaskComposer();
  const m = pack.meeting;
  const { data: sd } = useCachedFetch<{ series: MeetingSeries[] }>("/api/meeting-series");
  // The pack carries the agenda; the meeting row (list endpoint) carries the closing rule.
  const { data: ml } = useCachedFetch<{ meetings: Meeting[] }>("/api/meetings");
  const row = ml?.meetings.find((x) => x.id === m.id);
  const seriesClose = sd?.series.find((x) => x.id === m.series_id)?.auto_close ?? true;
  const closesItself = row?.auto_close ?? seriesClose;
  const finalized = m.status === "finalized";
  // Closed = locked for everyone (an admin reopens to change anything), so the copy stays true.
  // Members of the series write minutes and the agenda & remarks, present, print, record and add
  // tasks while the meeting is open (each edits their own minute lines); the rest is the admins'.
  const readOnly = finalized;
  const canUnpin = isAdmin && !finalized;
  const canAdd = !finalized;
  // Voice tasks: once the meeting has started (tasks are then given in it), for admins and its MOM editors.
  const [started, setStarted] = useState(false);
  useEffect(() => {
    const left = Date.parse(m.held_at) - Date.now();
    if (left > 12 * 3600_000) return; // too far: opening the page later shows it
    const t = window.setTimeout(() => setStarted(true), Math.max(0, left + 500));
    return () => window.clearTimeout(t);
  }, [m.held_at]);
  const { data: given } = useCachedFetch<GivenPack>(started && canAdd ? `/api/meetings/${m.id}/given` : null);
  const canVoice = started && canAdd && (isAdmin || !!given?.can_check);
  const [noteTask, setNoteTask] = useState<TaskCard | null>(null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const { data: ad } = useCachedFetch<{ apps: AppOverview[] }>("/api/apps");
  const agenda = useMemo(() => buildAgenda(pack), [pack]);
  const labels = useMemo(() => nameLabels(packPeople(pack)), [pack]);
  const notes = useMemo(() => notesByTask(pack.notes), [pack.notes]);
  const general = pack.notes.filter((n) => !n.task_id);

  async function patch(body: Record<string, unknown>, okMsg: string, k: string) {
    if (busy) return false;
    setBusy(k);
    const { ok, data } = await postJson(cacheKey, body, "PATCH");
    setBusy(null);
    if (ok) {
      toast(okMsg);
      mutate(cacheKey);
      mutate("/api/meetings");
      return true;
    }
    toast(data?.error || "Couldn't update", "error");
    return false;
  }
  async function finalize() {
    if (!(await confirm({ title: "Close this meeting?", message: "Closing locks the minutes as they stand right now. Open tasks are not affected — they simply carry into the next meeting.", confirmLabel: "Close meeting" }))) return;
    await patch({ status: "finalized" }, "Meeting closed", "fin");
  }
  const [editing, setEditing] = useState(false);
  // The meeting's recordings (the same cached list the Recordings card reads — no extra request):
  // a shortcut in the header, so they never look lost below a long agenda.
  const { data: recs } = useCachedFetch<{ recordings: Recording[] }>(`/api/meetings/${m.id}/recordings`);
  const recCount = recs?.recordings.length ?? 0;
  const playable = (recs?.recordings ?? []).filter((r) => r.status === "ready");
  const [playing, setPlaying] = useState<Recording | null>(null);
  const withPoints = playable.filter((r) => r.transcript_status === "done");
  const hasPoints = withPoints.length > 0;
  const [pointsOf, setPointsOf] = useState<Recording | null>(null);
  async function remove() {
    if (!(await confirm({ title: "Delete this meeting?", message: "Its minutes go too, and its files and recordings are deleted permanently. Tasks are untouched.", confirmLabel: "Delete", tone: "danger" }))) return;
    // Goes at once — out of every list, and off this page; the server catches up in the
    // background and the meeting comes back only if that fails.
    dropEverywhere(m.id, ["/api/meetings", "/api/recordings"]);
    toast("Meeting deleted");
    leave([`/meetings/${m.id}`], "/meetings");
    const { ok, data } = await deleteJson(cacheKey);
    settleDelete(m.id);
    mutate("/api/meetings");
    if (!ok) toast(data?.error ? `Couldn't delete the meeting: ${data.error}` : "Couldn't delete the meeting — it is back", "error");
  }

  const totalPending = pack.pending.length;
  return (
    <div className="flex flex-col gap-5 animate-fade-in">
      <Breadcrumb items={[{ label: "Meetings", href: "/meetings" }, { label: m.title }]} />

      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="min-w-0 break-words text-[20px] font-bold leading-tight tracking-[-0.02em] text-ink sm:text-[24px]">{m.title}</h1>
          <MeetingStatusBadge status={m.status} />
          <SeriesBadge series={pack.series} />
          {isAdmin && (
            <button type="button" onClick={() => setEditing(true)} className="tap rounded p-1 text-ink-subtle hover:text-ink" aria-label="Edit meeting" title="Edit meeting">
              <IconEdit size={14} />
            </button>
          )}
        </div>
        <p className="text-[13px] text-ink-muted">
          <When iso={m.held_at} />
          {SEP}covering{" "}
          {pack.previous_meeting ? (
            <>
              since the previous {pack.series ? pack.series.name : "meeting"} (<When iso={pack.previous_meeting} />)
            </>
          ) : (
            "the previous 7 days"
          )}
          {!finalized && (closesItself ? `${SEP}live until the end of its day` : `${SEP}live until closed by hand`)}
          {SEP}
          <ScopeLabel scope={m} apps={ad?.apps} className="align-middle" />
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Link href={`/meetings/${m.id}/present`} onClick={() => tabMemSet("ft_deck_from", m.id)} className={buttonClass("primary", "sm")}>
            <IconMaximize size={14} /> Present
          </Link>
          <Link href={`/meetings/${m.id}/print`} target="_blank" rel="noopener" className={buttonClass("secondary", "sm")} title="Minutes as an A4 document — print or save as PDF" aria-label="Print minutes">
            <IconPrint size={14} /> <span className="hidden sm:inline">Print</span>
          </Link>
          <DiscussInChat meetingId={m.id} />
          {canRecordMeeting(m) && <RecordButton meetingId={m.id} title={m.title} />}
          {recCount > 0 && (
            <Button
              variant="secondary"
              size="sm"
              title={playable.length === 1 ? "Play this meeting's recording" : "Show this meeting's recordings"}
              onClick={() => {
                // One recording: play it right here. Several: bring the Recordings box into view (it sits below a long agenda on narrower screens).
                if (playable.length === 1) setPlaying(playable[0]);
                else document.getElementById("recordings")?.scrollIntoView({ behavior: "smooth", block: "start" });
              }}
            >
              <IconPlay size={13} /> {playable.length === 1 ? "Play recording" : `${recCount} recordings`}
            </Button>
          )}
          {hasPoints && (
            <button
              type="button"
              onClick={() => (withPoints.length === 1 ? setPointsOf(withPoints[0]) : document.getElementById("recordings")?.scrollIntoView({ behavior: "smooth", block: "start" }))}
              className={buttonClass("success", "sm")}
              title={withPoints.length === 1 ? "Open the action items heard in the recording" : "Several recordings have action items — pick one in Recordings"}
            >
              <IconCheck size={13} /> Action items
            </button>
          )}
          {canAdd && (
            <Button
              variant="secondary"
              size="sm"
              title="A new task on this meeting's series — it joins this meeting and the next ones until it's done"
              onClick={() =>
                composer.open({
                  series_id: m.series_id ?? null,
                  series_name: pack.series?.name ?? null,
                  // A meeting about one app: the task ships on it (both platforms; trimmed to what the app has).
                  app_id: m.app_ids?.length === 1 && !isNoApps(m.app_ids) ? m.app_ids[0] : null,
                  // (041) Made from the meeting page once it has started: given in this meeting (counts in its
                  // task check). Before it starts, the task is an agenda item for it, through its series.
                  ...(Date.parse(m.held_at) <= Date.now() ? { origin_meeting_id: m.id, origin_meeting_title: m.title } : {}),
                  onCreated: () => {
                    mutate(cacheKey);
                    mutate(`/api/meetings/${m.id}/given`);
                  },
                })
              }
            >
              <IconPlus size={14} /> New task
            </Button>
          )}
          {canVoice && (
            <VoiceTasksButton
              meeting={m}
              seriesName={pack.series?.name ?? null}
              onCreated={() => {
                mutate(cacheKey);
                mutate(`/api/meetings/${m.id}/given`);
              }}
            />
          )}
          {canAdd && (
            <Button variant="secondary" size="sm" onClick={() => setAdding(true)} title="Pin a task that already exists to this meeting's agenda (to discuss it). A task given in this meeting: use New task.">
              <IconLink size={14} /> Pin existing
            </Button>
          )}
          {isAdmin && !finalized && (
            <Button variant="secondary" size="sm" onClick={finalize} disabled={!!busy}>
              {busy === "fin" ? <Spinner /> : <IconCheck size={14} />} Close meeting
            </Button>
          )}
          {isAdmin && finalized && (
            <Button variant="secondary" size="sm" onClick={() => patch({ status: "open" }, "Reopened", "open")} disabled={!!busy}>
              Reopen
            </Button>
          )}
          {isAdmin && (
            <Button variant="danger" size="sm" onClick={remove} aria-label="Delete meeting" title="Delete meeting" className="ml-auto">
              <IconTrash size={14} />
            </Button>
          )}
        </div>
      </div>

      {/* Numbers strip */}
      <div className="grid grid-cols-3 gap-px overflow-hidden rounded-xl border border-line bg-line/70 sm:grid-cols-6 [&>*]:bg-surface">
        <Stat label="Done" value={pack.done.length} tone="success" />
        <Stat label="Open" value={totalPending} />
        <Stat label="Carried" value={pack.carried.length} tone={pack.carried.length ? "warning" : undefined} />
        <Stat label="New" value={pack.new.length} />
        <Stat label="Overdue" value={pack.overdue.length} tone={pack.overdue.length ? "danger" : undefined} />
        <Stat label="Approvals" value={pack.approvals.length} tone={pack.approvals.length ? "warning" : undefined} />
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-4">
          <MeetingFollowUp meeting={m} seriesName={pack.series?.name ?? null} />
          {agenda.length === 0 ? (
            <EmptyState icon={<IconPresentation size={20} />} title="Nothing to discuss yet" description="Tasks created or completed and releases since the last meeting show up here, app by app." />
          ) : (
            agenda.map((g) => <AppSection key={g.key} group={g} notes={notes} labels={labels} cacheKey={cacheKey} readOnly={readOnly} canUnpin={canUnpin} onNote={setNoteTask} meetingId={m.id} canPin={isAdmin || !finalized} />)
          )}

        </div>

        {/* Pinned beside the agenda only while it fits on the screen — never hiding Recordings / People. */}
        <StickyAside from="xl">
          <section className="rounded-xl border border-line bg-surface p-4">
            <h2 className="mb-2 text-[13px] font-semibold text-ink">Minutes</h2>
            {!readOnly && <NoteComposer meetingId={m.id} cacheKey={cacheKey} task={noteTask} onClear={() => setNoteTask(null)} autoFocus={!!noteTask} />}
            {general.length ? (
              <div className={cn(!readOnly && "mt-3 border-t border-line/70 pt-3")}>
                <NoteList notes={[...general].reverse()} cacheKey={cacheKey} readOnly={readOnly} />
              </div>
            ) : !readOnly ? (
              <p className="mt-2 text-[12px] text-ink-subtle">Decisions, action items and blockers. Use <b>Note</b> on a task to pin one to it.</p>
            ) : (
              <p className="text-[12px] text-ink-subtle">No minutes were written.</p>
            )}
          </section>

          <GeneralMinutes pack={pack} cacheKey={cacheKey} canEdit={isAdmin || !finalized} />

          <MeetingFilesCard meetingId={m.id} />

          <SectionBoundary name="meeting-recordings">
            <MeetingRecordingsCard meetingId={m.id} />
          </SectionBoundary>

          {pack.people.length > 0 && (
            <section className="overflow-hidden rounded-xl border border-line bg-surface">
              <header className="border-b border-line/80 px-4 py-2 text-[13px] font-semibold text-ink">People</header>
              {/* Fixed layout: a long name truncates inside its column instead of pushing the numbers out of the box. */}
              <table className="w-full table-fixed text-[13px]">
                <thead className="text-[12px] text-ink-muted">
                  <tr>
                    <th className="px-4 py-1.5 text-left font-medium"><span className="sr-only">Person</span></th>
                    <th className="w-12 px-1 py-1.5 text-right font-medium">Done</th>
                    <th className="w-12 px-1 py-1.5 text-right font-medium">Open</th>
                    <th className="w-[4.5rem] py-1.5 pl-1 pr-4 text-right font-medium">Overdue</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/60">
                  {pack.people.map((p) => (
                    <tr key={p.id}>
                      <td className="px-4 py-1.5">
                        <Link href={`/tasks?assignee=${p.id}`} className="flex min-w-0 items-center gap-2 hover:text-brand-700" title={p.name}>
                          <Avatar user={p} size="xs" className="shrink-0" /> <span className="min-w-0 truncate">{p.name}</span>
                        </Link>
                      </td>
                      <td className="px-1 py-1.5 text-right tabular-nums text-emerald-700">{p.done}</td>
                      <td className="px-1 py-1.5 text-right tabular-nums">{p.pending}</td>
                      <td className={cn("py-1.5 pl-1 pr-4 text-right tabular-nums", p.overdue > 0 && "text-red-600")}>{p.overdue}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
        </StickyAside>
      </div>
      {editing && (
        <EditMeetingSheet
          title={m.title}
          heldAt={m.held_at}
          autoClose={row?.auto_close ?? null}
          seriesName={pack.series?.name ?? null}
          seriesAutoClose={seriesClose}
          memberIds={m.series_id ? null : (m.member_ids ?? [])}
          momEditorIds={m.mom_editor_ids ?? []}
          busy={busy === "edit"}
          onClose={() => setEditing(false)}
          onSave={async (body) => {
            // Moving a recorded meeting to another day: say plainly that its recordings stay with it.
            const movedDay = typeof body.held_at === "string" && istDayKey(body.held_at) !== istDayKey(m.held_at);
            if (movedDay && recCount > 0 && !(await confirm({ title: "Move this meeting to another day?", message: `Its ${recCount === 1 ? "recording stays" : `${recCount} recordings stay`} with this meeting (under Recordings), and its agenda moves to the new date. Recording again is possible from the new day.`, confirmLabel: "Move meeting" }))) return;
            if (await patch(body, "Meeting updated", "edit")) setEditing(false);
          }}
        />
      )}
      {playing && <RecordingDialog r={playing} onClose={() => setPlaying(null)} />}
      {pointsOf && <TranscriptSheet r={pointsOf} onClose={() => setPointsOf(null)} />}
      {adding && <AddTaskSheet meetingId={m.id} cacheKey={cacheKey} pinned={pack.pinned ?? []} onClose={() => setAdding(false)} />}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: "success" | "warning" | "danger" }) {
  return (
    <div className="px-3 py-2.5 sm:px-4">
      <div className={cn("text-[20px] font-semibold leading-none tabular-nums", tone === "success" ? "text-emerald-700" : tone === "warning" ? "text-amber-700" : tone === "danger" ? "text-red-600" : "text-ink")}>{value}</div>
      <div className="mt-1 text-[12px] font-medium text-ink-muted">{label}</div>
    </div>
  );
}

function AppSection({ group: g, notes, labels, cacheKey, readOnly, canUnpin, onNote, meetingId, canPin }: { group: AgendaGroup; notes: Map<string, MeetingNote[]>; labels: Map<string, string>; cacheKey: string; readOnly: boolean; canUnpin: boolean; onNote: (t: TaskCard) => void; meetingId: string; canPin: boolean }) {
  const [showDone, setShowDone] = useState(g.done.length <= 5);
  const [allOpen, setAllOpen] = useState(false);
  const OPEN_PEEK = 10;
  const pendingShown = allOpen ? g.pending : g.pending.slice(0, OPEN_PEEK);
  return (
    <section className="overflow-hidden rounded-xl border border-line bg-surface">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line/80 bg-canvas/60 px-3 py-2 sm:px-4">
        <AppTile name={g.name} color={g.color} iconUrl={g.iconUrl} className="h-7 w-7 text-xs" />
        <span className="min-w-0 break-words text-[14px] font-semibold text-ink">{g.name}</span>
        <span className="text-[12px] text-ink-subtle">
          {g.pending.length} open{g.carried ? `${SEP}${g.carried} carried` : ""}
          {g.overdue ? <span className="text-red-600">{SEP}{g.overdue} overdue</span> : null}
          {SEP}
          <span className="text-emerald-700">{g.done.length} done</span>
          {g.releases.length ? `${SEP}${g.releases.length} release${g.releases.length === 1 ? "" : "s"}` : ""}
          {g.otherPending.length + g.otherDone.length ? <span className="text-ink-subtle">{SEP}+{g.otherPending.length + g.otherDone.length} other</span> : null}
        </span>
      </header>
      {g.releases.length > 0 && (
        <ul className="divide-y divide-line/60 border-b border-line/70 bg-canvas/40">
          {g.releases.map((r) => (
            <ReleaseRow key={r.id} release={r} />
          ))}
        </ul>
      )}
      {g.pending.length > 0 && (
        <ul className="divide-y divide-line/70">
          {pendingShown.map((t) => (
            <AgendaRow key={t.id} task={t} notes={notes.get(t.id) || []} labels={labels} cacheKey={cacheKey} readOnly={readOnly} canUnpin={canUnpin} onNote={onNote} meetingId={meetingId} />
          ))}
        </ul>
      )}
      {g.pending.length > OPEN_PEEK && (
        <button type="button" onClick={() => setAllOpen((v) => !v)} className="flex w-full items-center gap-1.5 border-t border-line/70 px-4 py-1.5 text-[12px] font-medium text-ink-muted hover:bg-canvas hover:text-ink">
          <IconChevronDown size={13} className={cn("transition-transform", allOpen && "rotate-180")} />
          {allOpen ? "Show fewer open tasks" : `Show all ${g.pending.length} open tasks`}
        </button>
      )}
      {g.done.length > 0 && (
        <>
          <button type="button" onClick={() => setShowDone((v) => !v)} className="flex w-full items-center gap-1.5 border-t border-line/70 bg-emerald-50/40 px-4 py-1.5 text-[12px] font-medium text-emerald-800 hover:bg-emerald-50">
            <IconChevronDown size={13} className={cn("transition-transform", !showDone && "-rotate-90")} /> Done since last meeting · {g.done.length}
          </button>
          {showDone && (
            <ul className="divide-y divide-line/70 border-t border-line/70">
              {g.done.map((t) => (
                <AgendaRow key={t.id} task={t} notes={notes.get(t.id) || []} labels={labels} cacheKey={cacheKey} readOnly={readOnly} canUnpin={canUnpin} onNote={onNote} meetingId={meetingId} />
              ))}
            </ul>
          )}
        </>
      )}
      <OtherTasks group={g} labels={labels} cacheKey={cacheKey} meetingId={meetingId} canPin={canPin} />
    </section>
  );
}

/**
 * The app's tasks that don't belong to this meeting (attached to another meeting series, or to
 * none): folded under the meeting's own, never counted. "Pin" brings one into this meeting.
 */
function OtherTasks({ group: g, labels, cacheKey, meetingId, canPin }: { group: AgendaGroup; labels: Map<string, string>; cacheKey: string; meetingId: string; canPin: boolean }) {
  const [open, setOpen] = useState(false);
  const [pinning, setPinning] = useState<string | null>(null);
  const { toast } = useToast();
  const rows = [...g.otherPending, ...g.otherDone];
  if (!rows.length) return null;
  async function pin(t: TaskCard) {
    setPinning(t.id);
    const r = await postJson(`/api/meetings/${meetingId}/tasks`, { task_id: t.id });
    setPinning(null);
    if (r.ok) {
      mutate(cacheKey);
      toast(`${taskRef(t.number)} pinned to this meeting`);
    } else toast(r.data?.error || "Couldn't pin it", "error");
  }
  return (
    <>
      <button type="button" onClick={() => setOpen((v) => !v)} className="flex w-full items-center gap-1.5 border-t border-line/70 bg-canvas/50 px-4 py-1.5 text-left text-[12px] font-medium text-ink-muted hover:bg-canvas hover:text-ink">
        <IconChevronDown size={13} className={cn("shrink-0 transition-transform", !open && "-rotate-90")} />
        <span className="min-w-0">
          {rows.length} other {g.name} task{rows.length === 1 ? "" : "s"}
          <span className="font-normal text-ink-subtle"> · not attached to this meeting</span>
        </span>
      </button>
      {open && (
        <ul className="divide-y divide-line/60 border-t border-line/70 bg-canvas/30">
          {rows.map((t) => (
            <li key={t.id} className="flex flex-col gap-1.5 px-3 py-2 sm:flex-row sm:items-center sm:gap-3 sm:px-4">
              <div className="min-w-0 sm:flex-1">
                <Link href={`/tasks/${t.id}`} className="break-words text-[13px] text-ink-muted hover:text-brand-700">
                  <span className="mr-1.5 text-[11.5px] whitespace-nowrap text-ink-subtle">{taskRef(t.number)}</span>
                  {t.title}
                </Link>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink-subtle">
                  <span className="min-w-0 break-words">{ownerText(t.assignees, labels) || "unassigned"}</span>
                  {t.series ? <SeriesBadge series={t.series} /> : <span className="rounded-full bg-canvas px-1.5 ring-1 ring-inset ring-line">No meeting</span>}
                </div>
              </div>
              <div className="flex items-center gap-2 sm:shrink-0">
                <StatusBadge status={t.status} />
                {canPin && (
                  <button type="button" onClick={() => pin(t)} disabled={pinning === t.id} className="tap inline-flex items-center gap-1 text-[11.5px] font-medium text-brand-700 [--tap:28px] hover:text-brand-800 disabled:opacity-50" title="Add it to this meeting's own tasks">
                    <IconLink size={12} /> Pin to this meeting
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function ReleaseRow({ release: r }: { release: MeetingPack["releases"][number] }) {
  const desc = r.description?.trim();
  const [allTasks, setAllTasks] = useState(false);
  const TASK_PEEK = 5;
  const when =
    r.status === "released" && r.released_at ? (
      <>
        Released <When iso={r.released_at} />
      </>
    ) : r.planned_date ? (
      `Release date ${prettyDate(r.planned_date)}`
    ) : (
      "No date yet"
    );
  return (
    <li className="px-3 py-2.5 sm:px-4">
      <div className="flex items-start gap-3">
        <PlatformBadge platform={r.platform} label={false} className="mt-0.5 h-7 w-7 shrink-0 justify-center rounded-lg px-0 py-0" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Link href={`/apps/${r.app.id}?tab=releases`} className="text-[14px] font-semibold tabular-nums text-ink hover:text-brand-700">
              v{r.version_name}
              {r.build_number ? <span className="ml-1 text-[12px] font-normal text-ink-subtle">({r.build_number})</span> : null}
            </Link>
            <ReleaseStatusBadge status={r.status} />
            <span className="text-[11.5px] text-ink-subtle">{when}</span>
          </div>
          {r.tasks && r.tasks.length > 0 && (
            <ul className="mt-1.5 divide-y divide-line/60 rounded-lg bg-surface ring-1 ring-inset ring-line/70">
              {(allTasks ? r.tasks : r.tasks.slice(0, TASK_PEEK)).map((t) => (
                <li key={t.id} className="px-2.5 py-1.5">
                  <div className="flex items-baseline gap-1.5 text-[12.5px]">
                    <span className="shrink-0 tabular-nums whitespace-nowrap text-ink-subtle">{taskRef(t.number)}</span>
                    <div className="min-w-0 flex-1">
                      <Link href={`/tasks/${t.id}`} className="break-words font-medium text-ink hover:text-brand-700">
                        {t.title}
                      </Link>
                      {/* Phones: the status sits under the title, which keeps the full width. */}
                      <div className="mt-1 sm:hidden">
                        <StatusBadge status={t.status} />
                      </div>
                    </div>
                    <span className="ml-auto hidden shrink-0 sm:block">
                      <StatusBadge status={t.status} />
                    </span>
                  </div>
                  <ClampedText text={t.description} lines={2} className="mt-0.5 text-[12px] text-ink-muted" />
                </li>
              ))}
              {r.tasks.length > TASK_PEEK && (
                <li>
                  <button type="button" onClick={() => setAllTasks((v) => !v)} className="w-full px-2.5 py-1.5 text-left text-[12px] font-medium text-ink-muted hover:text-ink">
                    {allTasks ? "Show fewer" : `Show all ${r.tasks.length} tasks in this version`}
                  </button>
                </li>
              )}
            </ul>
          )}
          {desc ? <ClampedText text={desc} lines={3} className="mt-1.5 text-[12.5px] leading-relaxed text-ink-muted" /> : !r.tasks?.length && <p className="mt-0.5 text-[12px] text-ink-subtle">No release notes.</p>}
        </div>
      </div>
    </li>
  );
}

/** Title and closing rule of one meeting. The closing rule follows the series unless set here. */
function EditMeetingSheet({ title, heldAt, autoClose, seriesName, seriesAutoClose, memberIds, momEditorIds, busy, onClose, onSave }: { title: string; heldAt: string; autoClose: boolean | null; seriesName: string | null; seriesAutoClose: boolean; /** (038) A one-time meeting's people; null for a series meeting. */ memberIds: string[] | null; /** (041) Its MOM editors. */ momEditorIds: string[]; busy: boolean; onClose: () => void; onSave: (body: Record<string, unknown>) => Promise<void> }) {
  const oneTime = memberIds !== null;
  const { data: ud } = useCachedFetch<{ users: (UserBrief & { role?: string })[] }>(oneTime ? "/api/users" : null);
  const people = (ud?.users ?? []).filter((x) => x.is_active !== false && x.role !== "admin");
  const [members, setMembers] = useState<string[]>(memberIds ?? []);
  const peopleChanged = oneTime && [...members].sort().join() !== [...(memberIds ?? [])].sort().join();
  const [editors, setEditors] = useState<string[]>(momEditorIds);
  const keptEditors = editors.filter((x) => members.includes(x));
  const editorsChanged = oneTime && [...keptEditors].sort().join() !== [...momEditorIds].sort().join();
  const [name, setName] = useState(title);
  // When it is held, as the India wall clock the date picker shows (YYYY-MM-DDTHH:MM).
  const startWhen = isoToIstLocal(heldAt);
  const [when, setWhen] = useState(startWhen);
  // A title that is the automatic "<series> · <date>" follows the new date, unless typed over.
  const autoTitle = (iso: string) => `${seriesName || (oneTime ? "Meeting" : "Weekly sync")} · ${istDate(iso)}`;
  const followsDate = title === autoTitle(heldAt);
  const changeWhen = (v: string) => {
    setWhen(v);
    if (v && followsDate && name === title) setName(autoTitle(istLocalToIso(v)));
    else if (v && followsDate && name === autoTitle(istLocalToIso(when))) setName(autoTitle(istLocalToIso(v)));
  };
  // A one-time meeting has no series to follow: unset means "closes by itself".
  const startClose = oneTime ? (autoClose ?? true) : autoClose;
  const [rule, setRule] = useState<"series" | "auto" | "manual">(startClose == null ? "series" : startClose ? "auto" : "manual");
  const next = rule === "series" ? null : rule === "auto";
  const timeChanged = !!when && when !== startWhen;
  const dirty = name.trim() !== title || next !== startClose || timeChanged || peopleChanged || editorsChanged;
  const options: { id: "series" | "auto" | "manual"; label: string; hint: string }[] = [
    { id: "series", label: `Follow the series — now: ${seriesAutoClose ? "closes by itself" : "stays open until closed"}`, hint: `Uses ${seriesName ? `the ${seriesName} setting` : "the series' setting"} (Meetings → Series → Closing). If that setting changes later, this meeting changes with it.` },
    { id: "auto", label: "Always close by itself at the end of its day", hint: "This meeting closes on its own the night after its day — even if the series is later set to stay open." },
    { id: "manual", label: "Always stay open until closed by hand", hint: "This meeting stays live, whatever the day, until an admin presses Close meeting — even if the series closes meetings by itself." },
  ];
  return (
    <Sheet
      title="Edit meeting"
      onClose={onClose}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => void onSave({ ...(name.trim() !== title ? { title: name.trim() } : {}), ...(timeChanged ? { held_at: istLocalToIso(when) } : {}), ...(next !== startClose ? { auto_close: next } : {}), ...(peopleChanged ? { member_ids: members } : {}), ...(editorsChanged ? { mom_editor_ids: keptEditors } : {}) })} disabled={busy || !dirty || !name.trim() || !when}>
            {busy ? <Spinner /> : <IconCheck size={14} />} Save
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-5">
        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-medium text-ink">Title</span>
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoFocus />
        </label>
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium text-ink">Date &amp; time</span>
          <DateInput value={when} onChange={changeWhen} withTime clearable={false} />
          <span className="text-xs text-ink-subtle">India time. The agenda covers the work since the previous meeting of the series up to this one, so it follows the new time.</span>
        </div>
        <fieldset className="flex flex-col gap-1.5">
          <legend className="text-sm font-medium text-ink">Closing</legend>
          <p className="mb-1 text-xs text-ink-subtle">How this meeting ends. Closing locks the minutes; open tasks carry into the next meeting either way. The last two options fix it for this meeting alone.</p>
          {options.filter((o) => !oneTime || o.id !== "series").map((o) => (
            <label key={o.id} className={cn("flex cursor-pointer items-start gap-3 rounded-xl border px-3 py-2.5 transition-colors", rule === o.id ? "border-ink/30 bg-canvas" : "border-line hover:bg-canvas/60")}>
              <input type="radio" name="closing" value={o.id} checked={rule === o.id} onChange={() => setRule(o.id)} className="mt-1 accent-ink" />
              <span className="flex flex-col gap-0.5">
                <span className="text-sm font-medium text-ink">{o.label}</span>
                <span className="text-xs text-ink-subtle">{o.hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {oneTime && (
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-ink">People</span>
            <PeoplePicker users={people} value={members} onChange={setMembers} placeholder="Add team members…" max={100} />
            <span className="text-xs text-ink-subtle">They see this meeting and its recordings, write minutes and the agenda & remarks, present and record. Admins always take part.</span>
          </div>
        )}
        {oneTime && members.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-ink">Can edit the MOM</span>
            <PeoplePicker users={people.filter((p) => members.includes(p.id))} value={keptEditors} onChange={setEditors} placeholder="Pick who can edit the MOM…" max={100} />
            <span className="text-xs text-ink-subtle">After an admin makes the MOM, these people can edit and finalize it. Making it and unfinalizing stay with admins.</span>
          </div>
        )}
      </div>
    </Sheet>
  );
}

function AgendaRow({ task: t, notes, labels, cacheKey, readOnly, canUnpin, onNote, meetingId }: { task: TaskCard; notes: MeetingNote[]; labels: Map<string, string>; cacheKey: string; readOnly: boolean; canUnpin: boolean; onNote: (t: TaskCard) => void; meetingId: string }) {
  const { me, isAdmin } = useSession();
  const { toast } = useToast();
  const [gone, setGone] = useState(false);
  async function unpin() {
    setGone(true); // leaves the agenda at once; comes back only if the server refuses
    const r = await postJson(`/api/meetings/${meetingId}/tasks`, { task_id: t.id }, "DELETE");
    if (r.ok) {
      mutate(cacheKey);
      mutate(`/api/tasks/${t.id}`);
      toast(`${taskRef(t.number)} removed from the meeting`);
    } else {
      setGone(false);
      toast(r.data?.error || "Couldn't remove", "error");
    }
  }
  const desc = t.description?.trim();
  if (gone) return null;
  return (
    <li className="px-3 py-2.5 sm:px-4">
      {/* Phones: the task takes the full width; the status pill and "+ Note" sit on a line beneath. */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:gap-3">
        <div className="min-w-0 sm:flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <PriorityBadge priority={t.priority} compact className="shrink-0" />
            <Link href={`/tasks/${t.id}`} className="min-w-0 break-words text-[14px] font-medium text-ink hover:text-brand-700">
              <span className="mr-1.5 text-[12px] whitespace-nowrap text-ink-subtle">{taskRef(t.number)}</span>
              {t.title}
            </Link>
            {typeof t.carry === "number" && t.carry > 0 && (
              <Badge tone={t.carry >= 3 ? "danger" : "warning"} title={`Still open after ${t.carry} earlier meeting${t.carry === 1 ? "" : "s"} of this series`}>
                {t.carry}× carried
              </Badge>
            )}
            {t.pinned && (
              <Badge tone="neutral" title="Added to this meeting by hand" className="gap-1">
                Pinned
                {canUnpin && (
                  <button type="button" onClick={unpin} className="tap -mr-0.5 rounded p-px [--tap:32px] hover:text-red-600" aria-label="Remove from meeting">
                    <IconX size={11} />
                  </button>
                )}
              </Badge>
            )}
          </div>
          <ClampedText text={desc} lines={2} className="mt-1 text-[12.5px] leading-relaxed text-ink-muted" />
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-ink-subtle">
            <span className="min-w-0 break-words">{ownerText(t.assignees, labels) || "unassigned"}</span>
            {(t.targets?.length ?? 0) > 1 || (t.general_apps?.length ?? 0) > 1 ? <TargetChips targets={t.targets} general={t.general_apps} compact /> : (t.general_apps?.length ?? 0) === 1 ? <span className="font-medium text-ink-subtle" title="General task — not released per platform">General</span> : <PlatformBadge platform={t.platform} label={false} />}
            <ReleaseProgress progress={t.release_progress} />
            <DueChip task={t} />
            {t.requested_status && <span className="text-amber-700">awaiting approval</span>}
          </div>
          {notes.length > 0 && (
            <div className="mt-2 rounded-lg bg-canvas/70 px-3 py-2">
              <NoteList notes={notes} cacheKey={cacheKey} readOnly={readOnly} compact />
            </div>
          )}
        </div>
        <div className="flex items-center gap-3 sm:shrink-0 sm:flex-col sm:items-end sm:gap-1.5">
          <StatusMenu task={t} canChange={isAdmin || t.assignees.some((a) => a.id === me?.id)} className={PILL_WIDTH} />
          {!readOnly && (
            <button type="button" onClick={() => onNote(t)} className="tap text-[11.5px] font-medium text-brand-700 [--tap:28px] hover:text-brand-800">
              + Note
            </button>
          )}
        </div>
      </div>
    </li>
  );
}

function GeneralMinutes({ pack, cacheKey, canEdit }: { pack: MeetingPack; cacheKey: string; canEdit: boolean }) {
  const { toast } = useToast();
  const [text, setText] = useState(pack.meeting.notes ?? "");
  const [saving, setSaving] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  // Another admin's save arriving through the live poll must not replace a draft being typed here.
  useOnChange(pack.meeting.notes ?? "", () => {
    if (typeof document !== "undefined" && document.activeElement === areaRef.current) return;
    setText(pack.meeting.notes ?? "");
  });
  async function save() {
    if ((pack.meeting.notes ?? "") === text) return;
    setSaving(true);
    const { ok, data } = await postJson(cacheKey, { notes: text }, "PATCH");
    setSaving(false);
    if (ok) mutate(cacheKey);
    else toast(data?.error || "Couldn't save", "error");
  }
  if (!canEdit && !pack.meeting.notes) return null;
  return (
    <section className="rounded-xl border border-line bg-surface p-4">
      <h2 className="mb-2 flex items-center justify-between text-[13px] font-semibold text-ink">
        Agenda & remarks {saving && <Spinner className="h-3 w-3 text-ink-subtle" />}
      </h2>
      {canEdit ? (
        <Textarea ref={areaRef} value={text} onChange={(e) => setText(e.target.value)} onBlur={save} rows={4} maxLength={LIMITS.meetingNotes} placeholder="Announcements, anything not tied to a task. Saves when you click away." className="text-[13px]" />
      ) : (
        <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink"><LinkedText text={pack.meeting.notes} /></p>
      )}
    </section>
  );
}

/** "Discuss in chat": the meeting's own group (made the first time, the same one afterwards). */
function DiscussInChat({ meetingId }: { meetingId: string }) {
  const router = useRouter();
  const { toast } = useToast();
  const { me } = useSession();
  const [busy, setBusy] = useState(false);
  if (me?.chat === false) return null;
  return (
    <Button
      variant="secondary"
      size="sm"
      disabled={busy}
      title="A group chat with this meeting's people"
      onClick={async () => {
        setBusy(true);
        const r = await postJson<{ id?: string; error?: string }>(`/api/meetings/${meetingId}/chat`, {});
        setBusy(false);
        if (!r.ok || !r.data?.id) return toast(r.data?.error || "Couldn't open the chat — try again", "error");
        router.push(`/chat/${r.data.id}`);
      }}
    >
      {busy ? <Spinner className="h-3.5 w-3.5" /> : <IconChat size={14} />} <span className="hidden sm:inline">Discuss in chat</span>
      <span className="sm:hidden">Chat</span>
    </Button>
  );
}
