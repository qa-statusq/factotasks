import type { MeetingNote, MeetingPack, TaskCard, UserBrief } from "./types";
import type { TaskStatus } from "./domain";
import { istDate } from "./time";

export interface AgendaGroup {
  key: string;
  name: string;
  color: string;
  iconUrl: string | null;
  pending: TaskCard[];
  done: TaskCard[];
  /** The app's tasks that don't belong to this meeting (pack.others): shown apart, not counted. */
  otherPending: TaskCard[];
  otherDone: TaskCard[];
  releases: MeetingPack["releases"];
  carried: number;
  overdue: number;
}

/** Deck order inside an app: finished work first, then what is moving, then what waits. */
const DECK_STATUS_ORDER: TaskStatus[] = ["done", "partial", "in_progress", "in_review", "todo", "on_hold", "cancelled"];

type AppLike = { id: string; name: string; color: string; icon_url?: string | null };

/** Key of the deck's group for tasks that span several apps. */
export const SHARED_KEY = "shared";
/** The id that stands for the "Across apps" section inside a series' app_order (a uuid-shaped sentinel, never a real app). */
export const SHARED_ORDER_ID = "00000000-0000-4000-8000-000000000001";
/**
 * A series' / meeting's app scope that covers NO app (a meeting held for its
 * recording, notes or files). Stored as the only entry of app_ids: it matches
 * no real app, so the SQL agenda (meeting_task_ids / meeting_pack) leaves out
 * every app task and release by itself; tasks attached to the series or added
 * by hand still join. An empty list keeps meaning "every app".
 */
export const NO_APPS_ID = "00000000-0000-4000-8000-000000000002";
export const isNoApps = (ids: readonly string[] | null | undefined) => !!ids && ids.length > 0 && ids.every((id) => id === NO_APPS_ID);

/**
 * Groups a meeting pack's tasks and releases per app, General first, then
 * the series' presentation order, then the Apps screen's order (the pack's
 * apps arrive sorted by it).
 *
 * `dedupe`: a task on several apps appears ONCE — in its own "Across apps"
 * group (`SHARED_KEY`, placed last), where every app and platform it ships
 * on is shown side by side; without it the task is listed under every app
 * it targets (the editing view).
 */
export function buildAgenda(pack: MeetingPack, opts: { dedupe?: boolean } = {}): AgendaGroup[] {
  const map = new Map<string, AgendaGroup>();
  const groupFor = (app: AppLike | null, key = app?.id ?? "general") => {
    let g = map.get(key);
    if (!g) {
      const name = key === SHARED_KEY ? "Across apps" : app?.name ?? "General";
      g = { key, name, color: app?.color ?? (key === SHARED_KEY ? "#0f766e" : "#94a3b8"), iconUrl: app?.icon_url ?? null, pending: [], done: [], otherPending: [], otherDone: [], releases: [], carried: 0, overdue: 0 };
      map.set(key, g);
    }
    return g;
  };
  const appsOf = (t: TaskCard): AppLike[] => {
    const apps = new Map<string, AppLike>();
    for (const x of t.targets ?? []) apps.set(x.app.id, x.app);
    // A general task about apps sits with them too (one app: its slide; several: "Across apps").
    for (const a of t.general_apps ?? []) apps.set(a.id, a);
    if (!apps.size && t.app) apps.set(t.app.id, t.app);
    return [...apps.values()];
  };
  // Every app in scope gets a group even before any task lands on it, so the
  // order below is complete.
  for (const a of pack.apps) groupFor(a);
  const order = pack.series?.app_order ?? [];
  const screenOrder = pack.apps.map((a) => a.id);
  // General first; then the series' own order (which may place "Across apps");
  // then the Apps screen's order; "Across apps" last unless the series placed it.
  const rank = (key: string): number => {
    if (key === "general") return -1;
    const id = key === SHARED_KEY ? SHARED_ORDER_ID : key;
    const i = order.indexOf(id);
    if (i !== -1) return i;
    if (key === SHARED_KEY) return Number.MAX_SAFE_INTEGER;
    const j = screenOrder.indexOf(key);
    return order.length + (j === -1 ? screenOrder.length : j);
  };
  const groupsOf = (t: TaskCard): AgendaGroup[] => {
    const apps = appsOf(t);
    if (!apps.length) return [groupFor(null)];
    if (!opts.dedupe) return apps.map((a) => groupFor(a));
    return apps.length > 1 ? [groupFor(null, SHARED_KEY)] : [groupFor(apps[0])];
  };
  const overdueIds = new Set(pack.overdue);
  const seen = new Set<string>();
  for (const t of pack.pending) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    for (const g of groupsOf(t)) {
      g.pending.push(t);
      if ((t.carry ?? 0) > 0) g.carried++;
      if (overdueIds.has(t.id)) g.overdue++;
    }
  }
  for (const t of pack.done) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    for (const g of groupsOf(t)) g.done.push(t);
  }
  // The apps' tasks that belong to another meeting (or none): kept apart, never counted.
  for (const [list, key] of [[pack.others?.pending ?? [], "otherPending"], [pack.others?.done ?? [], "otherDone"]] as const) {
    for (const t of list) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      for (const g of groupsOf(t)) g[key].push(t);
    }
  }
  for (const r of pack.releases) groupFor(r.app).releases.push(r);
  const urgency = (t: TaskCard) => (overdueIds.has(t.id) ? 0 : 1);
  for (const g of map.values()) {
    g.pending.sort((a, b) => (b.carry ?? 0) - (a.carry ?? 0) || urgency(a) - urgency(b) || a.number - b.number);
    g.done.sort((a, b) => (b.completed_at || "").localeCompare(a.completed_at || ""));
    g.otherPending.sort((a, b) => a.number - b.number);
    g.otherDone.sort((a, b) => (b.completed_at || "").localeCompare(a.completed_at || ""));
    g.releases.sort((a, b) => (b.released_at || b.planned_date || "").localeCompare(a.released_at || a.planned_date || ""));
  }
  const groups = [...map.values()].filter((g) => g.pending.length || g.done.length || g.releases.length || g.otherPending.length || g.otherDone.length);
  return groups.sort((a, b) => rank(a.key) - rank(b.key) || a.name.localeCompare(b.name));
}

/** One flat list for a slide: by status (done → in progress → … → cancelled), newest first within a status. */
export function deckRows(g: Pick<AgendaGroup, "pending" | "done"> & Partial<AgendaGroup>): TaskCard[] {
  const pos = (s: TaskStatus) => {
    const i = DECK_STATUS_ORDER.indexOf(s);
    return i === -1 ? DECK_STATUS_ORDER.length : i;
  };
  return [...g.pending, ...g.done].sort((a, b) => pos(a.status) - pos(b.status) || (b.created_at || "").localeCompare(a.created_at || ""));
}

/** The app's other tasks (not this meeting's), in the same order as deckRows. */
export function deckOtherRows(g: AgendaGroup): TaskCard[] {
  return deckRows({ pending: g.otherPending, done: g.otherDone });
}

/** A task's targets grouped per app, Android before iOS — the release matrix of the deck. */
export function targetMatrix(t: TaskCard): { app: AppLike; items: TaskCard["targets"] }[] {
  const m = new Map<string, { app: AppLike; items: TaskCard["targets"] }>();
  for (const x of t.targets ?? []) {
    const g = m.get(x.app.id) ?? { app: x.app, items: [] };
    g.items.push(x);
    m.set(x.app.id, g);
  }
  for (const g of m.values()) g.items.sort((a, b) => (a.platform === b.platform ? 0 : a.platform === "android" ? -1 : 1));
  return [...m.values()];
}

type Person = Pick<UserBrief, "id" | "name"> & { first_name?: string | null; last_name?: string | null };

/**
 * Short display names that stay unambiguous: first names, plus a last initial
 * wherever two people share a first name ("Neel P.", "Neel S.").
 */
export function nameLabels(people: Iterable<Person>): Map<string, string> {
  const list = [...new Map([...people].map((p) => [p.id, p])).values()];
  const first = (p: Person) => (p.first_name || p.name.split(" ")[0] || p.name).trim();
  const last = (p: Person) => (p.last_name || p.name.split(" ").slice(1).join(" ")).trim();
  const counts = new Map<string, number>();
  for (const p of list) counts.set(first(p).toLowerCase(), (counts.get(first(p).toLowerCase()) ?? 0) + 1);
  const out = new Map<string, string>();
  for (const p of list) {
    const f = first(p);
    const l = last(p);
    out.set(p.id, (counts.get(f.toLowerCase()) ?? 0) > 1 && l ? `${f} ${l.charAt(0).toUpperCase()}.` : f);
  }
  return out;
}

/** Everyone a pack can mention: the people list, every assignee and note author. */
export function packPeople(pack: MeetingPack): Person[] {
  const all: Person[] = [...pack.people];
  for (const t of [...pack.pending, ...pack.done, ...pack.approvals]) all.push(...t.assignees);
  for (const n of pack.notes) if (n.author) all.push(n.author);
  return all;
}

export function ownerText(users: Pick<UserBrief, "id" | "name">[], labels: Map<string, string>): string {
  return users.map((u) => labels.get(u.id) ?? u.name.split(" ")[0]).join(", ");
}

export function notesByTask(notes: MeetingNote[]): Map<string, MeetingNote[]> {
  const m = new Map<string, MeetingNote[]>();
  for (const n of notes) if (n.task_id) m.set(n.task_id, [...(m.get(n.task_id) || []), n]);
  return m;
}

/** The span a meeting covers, as the deck and the printed minutes write it: "21 Oct 2026 – 28 Oct 2026". */
export function meetingWindowText(p: Pick<MeetingPack, "previous_meeting" | "meeting">): string {
  return p.previous_meeting ? `${istDate(p.previous_meeting)} – ${istDate(p.meeting.held_at)}` : `7 days to ${istDate(p.meeting.held_at)}`;
}
