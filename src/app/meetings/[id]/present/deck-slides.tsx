"use client";

import { LinkedText } from "@/components/ui/rich-text";
import { buildAgenda, notesByTask, deckRows, deckOtherRows, nameLabels, packPeople, SHARED_KEY, meetingWindowText, isNoApps } from "@/lib/meeting-agenda";
import { istDate, fmtDateTime } from "@/lib/time";
import { cn } from "@/lib/cn";
import type { DeckPack, TaskCard } from "@/lib/types";
import { GroupTile, Frame, Tile, PANEL, TaskTable, ReleaseCards, MinutesTable, AttachmentsTable } from "./deck-parts";
import type { Slide, DeckFileItem } from "./deck-parts";

// Re-exported for page.tsx (the parts live in ./deck-parts).
export { Mark, DeckTaskContext } from "./deck-parts";
export type { Slide, DeckFileItem } from "./deck-parts";


/**
 * The slides of a meeting deck: what each section shows and the parts it is built from
 * (tables, release cards, owners, platform marks). Every measurement is in cqw — 1cqw = 1% of
 * the 16:9 stage width — so proportions never change with the screen. The deck frame (keys,
 * strip, chrome, recording) lives in page.tsx.
 */
/** Cover title as lines: the name, then the date on its own line (no separator dot). */
function titleParts(title: string, heldAt: string): string[] {
  const i = title.lastIndexOf(" · ");
  if (i > 0) return [title.slice(0, i).trim(), title.slice(i + 3).trim()];
  const day = istDate(heldAt);
  return title.includes(day) ? [title] : [title, day];
}

export function buildSlides(p: DeckPack, files: DeckFileItem[] = []): Slide[] {
  const slides: Slide[] = [];
  const m = p.meeting;
  const agenda = buildAgenda(p, { dedupe: true });
  const notes = notesByTask(p.notes);
  const labels = nameLabels(packPeople(p));
  const appMeta = new Map(p.apps.map((a) => [a.id, a]));
  const windowText = meetingWindowText(p);
  const frame = (n: number, total: number) => ({ meeting: m, workspace: p.workspace_name, n, total });
  /* Minutes: every note, in the order it was written, plus the general remarks. */
  const minutes = [...p.notes].sort((a, b) => a.created_at.localeCompare(b.created_at));
  // A meeting with no apps (held for its recording, notes or files) and nothing task-side:
  // the deck is its agenda & remarks, minutes and attachments — no task figures or empty task slides.
  const notesOnly = isNoApps(m.app_ids) && agenda.length === 0 && p.pending.length === 0;
  const sections = [m.notes ? "Agenda & remarks" : "", minutes.length ? `Minutes · ${minutes.length} note${minutes.length === 1 ? "" : "s"}` : "", files.length ? `Attachments · ${files.length} item${files.length === 1 ? "" : "s"}` : ""].filter(Boolean);

  /* Cover: minimal — the title block, four plain figures, and the agenda as
     a quiet list. No panels, nothing scrolls. */
  const dense = agenda.length > 8;
  const agendaCols = agenda.length <= 4 ? 1 : dense ? 3 : 2;
  const agendaRows = Math.ceil(agenda.length / agendaCols);
  slides.push({
    key: "cover",
    jump: { label: "Cover", sub: m.title, short: "Cover", kind: "cover" },
    render: (n, total) => (
      <Frame {...frame(n, total)} bare>
        <div className="flex min-h-0 flex-1 flex-col pt-[1.2cqw]">
          <p className="text-[1.05cqw] font-semibold uppercase tracking-[0.24em] text-ink-subtle">Minutes of meeting{p.series ? ` · ${p.series.name}` : ""}</p>
          <h1 className="mt-[1cqw] max-w-[78cqw] break-words text-[4cqw] font-bold leading-[1.06] tracking-[-0.03em] text-ink">
            {titleParts(m.title, m.held_at).map((part, i) => (
              <span key={i} className={cn("block", i > 0 && "mt-[1.1cqw] text-[2.4cqw] font-semibold leading-none text-ink-muted")}>{part}</span>
            ))}
          </h1>
          <p className="mt-[1cqw] text-[1.3cqw] text-ink-muted">
            Held {fmtDateTime(m.held_at)} IST · covering {windowText} · {isNoApps(m.app_ids) ? "no apps" : (m.scoped ?? !!m.app_ids?.length) ? `${p.apps.length} app${p.apps.length === 1 ? "" : "s"}` : "every app"}{p.people.length > 0 && ` · ${p.people.length} ${p.people.length === 1 ? "person" : "people"}`}
          </p>
          <dl className="mt-[2.2cqw] flex gap-[4cqw] border-y border-line py-[1.4cqw]">
            {(notesOnly
              ? [
                  ["Notes", minutes.length, "text-ink"],
                  ["Attachments", files.length, "text-ink"],
                ]
              : [
                  ["Done", p.done.length, "text-emerald-700"],
                  ["Open", p.pending.length, "text-ink"],
                  ["Carried", p.carried.length, p.carried.length ? "text-amber-700" : "text-ink"],
                  ["Overdue", p.overdue.length, p.overdue.length ? "text-red-600" : "text-ink"],
                  ["Releases", p.releases.length, "text-ink"],
                ]
            ).map(([label, n, tone]) => (
              <div key={label as string}>
                <dt className="text-[0.95cqw] font-semibold uppercase tracking-[0.16em] text-ink-subtle">{label}</dt>
                <dd className={cn("mt-[0.3cqw] text-[3cqw] font-bold leading-none tabular-nums tracking-[-0.02em]", tone as string)}>{n as number}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-[1.8cqw] text-[0.95cqw] font-semibold uppercase tracking-[0.16em] text-ink-subtle">Agenda</p>
          {notesOnly ? (
            sections.length ? (
              <ol className="mt-[0.6cqw] grid min-h-0">
                {sections.map((s, i) => (
                  <li key={s} className="flex items-center gap-[0.8cqw] border-b border-line/60 py-[0.7cqw] text-[1.25cqw] text-ink">
                    <span className="w-[1.4cqw] shrink-0 text-right text-[0.95cqw] tabular-nums text-ink-subtle">{i + 1}</span>
                    <span className="min-w-0 flex-1 break-words font-semibold leading-tight">{s}</span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="mt-[0.8cqw] text-[1.25cqw] text-ink-muted">Nothing recorded yet — add minutes, the agenda & remarks or files on the meeting page.</p>
            )
          ) : agenda.length === 0 ? (
            <p className="mt-[0.8cqw] text-[1.25cqw] text-ink-muted">Nothing changed since the last meeting.</p>
          ) : (
            <ol className="mt-[0.6cqw] grid min-h-0 gap-x-[4cqw]" style={{ gridTemplateColumns: `repeat(${agendaCols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${agendaRows}, auto)`, gridAutoFlow: "column" }}>
              {agenda.map((g, i) => (
                <li key={g.key} className={cn("flex items-center gap-[0.8cqw] border-b border-line/60 text-ink", dense ? "py-[0.5cqw] text-[1.1cqw]" : "py-[0.7cqw] text-[1.25cqw]")}>
                  <span className="w-[1.4cqw] shrink-0 text-right text-[0.95cqw] tabular-nums text-ink-subtle">{i + 1}</span>
                  <GroupTile g={g} className={dense ? "h-[1.9cqw] w-[1.9cqw] rounded-[0.45cqw] text-[0.8cqw]" : "h-[2.2cqw] w-[2.2cqw] rounded-[0.5cqw] text-[0.9cqw]"} />
                  <span className="min-w-0 flex-1 break-words font-semibold leading-tight">{g.name}</span>
                  <span className="shrink-0 whitespace-nowrap text-[0.95em] tabular-nums text-ink-muted">
                    {[g.done.length ? `${g.done.length} done` : "", g.pending.length ? `${g.pending.length} open` : "", g.releases.length ? `${g.releases.length} release${g.releases.length === 1 ? "" : "s"}` : "", g.otherPending.length + g.otherDone.length ? `+${g.otherPending.length + g.otherDone.length} other` : ""].filter(Boolean).join(" · ") || "—"}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </div>
      </Frame>
    ),
  });

  /* One section per app: releases first, then every task on one scrolling slide. */
  for (const g of agenda) {
    const shared = g.key === SHARED_KEY;
    const meta = appMeta.get(g.key);
    const app = { group: g, platforms: meta ? { android: meta.has_android, ios: meta.has_ios } : undefined };
    const jump = { label: g.name, icon: shared || g.key === "general" ? undefined : { name: g.name, color: g.color, iconUrl: g.iconUrl }, short: shared ? "Across apps" : g.key === "general" ? "General" : undefined, kind: shared ? ("shared" as const) : g.key === "general" ? ("general" as const) : undefined, sub: `${g.pending.length} open · ${g.done.length} done${g.releases.length ? ` · ${g.releases.length} release${g.releases.length === 1 ? "" : "s"}` : ""}${g.otherPending.length + g.otherDone.length ? ` · +${g.otherPending.length + g.otherDone.length} other` : ""}` };
    let jumped = false;
    if (g.releases.length) {
      slides.push({
        key: `rel-${g.key}`,
        jump: ((jumped = true), jump),
        render: (n, total) => (
          <Frame {...frame(n, total)} app={app} section="Releases" part={`${g.releases.length} version${g.releases.length === 1 ? "" : "s"}`}>
            <ReleaseCards releases={g.releases} labels={labels} />
          </Frame>
        ),
      });
    }
    const rows: { t: TaskCard; done: boolean }[] = deckRows(g).map((t) => ({ t, done: t.status === "done" }));
    const others = deckOtherRows(g);
    if (!rows.length && !others.length) continue;
    slides.push({
      key: `app-${g.key}`,
      jump: jumped ? undefined : ((jumped = true), jump),
      render: (n, total) => (
        <Frame {...frame(n, total)} app={app} section={shared ? undefined : "Tasks"} title={shared ? "Across apps" : undefined} subtitle={shared ? "Tasks that ship on more than one app — a green tick marks a platform already released" : undefined} part={`${rows.length} task${rows.length === 1 ? "" : "s"}${others.length ? ` · ${others.length} other` : ""}`}>
          <TaskTable rows={rows} notes={notes} labels={labels} currentApp={shared ? undefined : g.key} matrix={shared} others={others} othersLabel={`Other ${shared ? "" : `${g.name} `}tasks`} />
        </Frame>
      ),
    });
  }

  if (agenda.length === 0 && !notesOnly) {
    slides.push({
      key: "empty",
      render: (n, total) => (
        <Frame {...frame(n, total)} title="Nothing on the agenda">
          <p className="flex flex-1 items-center justify-center text-[1.8cqw] text-ink-muted">No tasks were created, completed or released since the last meeting.</p>
        </Frame>
      ),
    });
  }

  /* Approvals waiting on an admin. */
  if (p.approvals.length) {
    slides.push({
      key: "approvals",
      jump: { label: "Awaiting approval", short: "Approvals", kind: "approvals", sub: `${p.approvals.length} request${p.approvals.length === 1 ? "" : "s"}` },
      render: (n, total) => (
        <Frame {...frame(n, total)} title="Awaiting approval" subtitle={`${p.approvals.length} status change${p.approvals.length === 1 ? "" : "s"} waiting for an admin`}>
          <TaskTable rows={p.approvals.map((t) => ({ t, done: false }))} notes={notes} labels={labels} showApp />
        </Frame>
      ),
    });
  }

  /* Attachments added to the meeting: one row per upload — its note as the title, a paperclip that opens its files full screen. */
  if (files.length) {
    const count = files.reduce((n, it) => n + it.files.length, 0);
    slides.push({
      key: "files",
      jump: { label: "Attachments", short: "Attachments", kind: "files", sub: `${files.length} item${files.length === 1 ? "" : "s"}` },
      render: (n, total) => (
        <Frame {...frame(n, total)} title="Attachments" subtitle="Shared for this meeting — open any of them full screen" part={`${count} file${count === 1 ? "" : "s"}`}>
          <AttachmentsTable items={files} labels={labels} />
        </Frame>
      ),
    });
  }

  if (minutes.length || m.notes) {
    slides.push({
      key: "minutes",
      jump: { label: "Minutes", short: "Minutes", kind: "minutes", sub: `${minutes.length} note${minutes.length === 1 ? "" : "s"}` },
      render: (n, total) => (
        <Frame {...frame(n, total)} title="Minutes" subtitle="Decisions, action items, blockers and notes recorded in this meeting" part={minutes.length ? `${minutes.length} note${minutes.length === 1 ? "" : "s"}` : undefined}>
          {m.notes && (
            <div className="mb-[1.2cqw] shrink-0 rounded-[0.8cqw] border border-line bg-surface px-[1.6cqw] py-[1.1cqw]">
              <p className="mb-[0.4cqw] text-[0.95cqw] font-semibold uppercase tracking-[0.18em] text-ink-subtle">Agenda & remarks</p>
              <p className="whitespace-pre-wrap break-words text-[1.3cqw] leading-relaxed text-ink"><LinkedText text={m.notes} taskLinks={false} /></p>
            </div>
          )}
          {minutes.length > 0 && <MinutesTable notes={minutes} labels={labels} />}
        </Frame>
      ),
    });
  }

  /* Next steps: everything still open, in the same table as the app slides. */
  const carried = deckRows({ key: "next", name: "Next steps", color: "", iconUrl: null, pending: p.pending, done: [], releases: [], carried: 0, overdue: 0 });
  if (notesOnly) return slides; // nothing carries forward from a meeting without tasks
  slides.push({
    key: "end",
    jump: { label: "Next steps", short: "Next steps", kind: "next", sub: `${p.pending.length} open` },
    render: (n, total) => (
      <Frame
        {...frame(n, total)}
        title="Next steps"
        subtitle={carried.length ? `${carried.length} open task${carried.length === 1 ? "" : "s"} carr${carried.length === 1 ? "ies" : "y"} into the next meeting${p.overdue.length ? ` · ${p.overdue.length} overdue` : ""}${p.carried.length ? ` · ${p.carried.length} carried before` : ""}` : "Nothing carries forward — everything is closed."}
        tiles={
          <>
            <Tile n={carried.length} label="Open" />
            <Tile n={p.carried.length} label="Carried" tone={p.carried.length ? "amber" : undefined} />
            <Tile n={p.overdue.length} label="Overdue" tone={p.overdue.length ? "red" : undefined} />
          </>
        }
      >
        {carried.length > 0 ? (
          <TaskTable rows={carried.map((t) => ({ t, done: false }))} notes={notes} labels={labels} showApp />
        ) : (
          <div className={cn(PANEL, "flex flex-1 items-center justify-center px-[2cqw] py-[3cqw] text-center")}>
            <p className="text-[2cqw] font-semibold text-emerald-700">Everything is closed. Nice work.</p>
          </div>
        )}
      </Frame>
    ),
  });

  return slides;
}
