/**
 * "This meeting's tasks" vs the app's other tasks.
 *
 * meeting_pack lists every task of the apps a meeting covers. In a SERIES meeting only the tasks
 * that belong to it stay in the pack's main lists — attached to its series, given in this meeting
 * (origin_meeting_id), or pinned to it by hand. Every other task of those apps (attached to another
 * series, or to none) moves to `others`: the meeting page and the deck show them apart, the figures
 * (people, apps, carried, new, overdue) count only the meeting's own, and the MOM leaves them out
 * unless asked. A one-time meeting has no series to attach to: it keeps everything.
 */
import { getSupabase } from "./supabase";
import type { TaskCard } from "./types";

export interface TaskLink {
  series_id: string | null;
  origin_meeting_id: string | null;
  app_ids: string[] | null;
  assignee_ids: string[] | null;
}

type Counts = { id: string };
export interface SplittablePack {
  meeting: { id: string; series_id?: string | null };
  pending?: TaskCard[];
  done?: TaskCard[];
  carried?: string[];
  new?: string[];
  overdue?: string[];
  people?: Counts[];
  apps?: Counts[];
  others?: { pending: TaskCard[]; done: TaskCard[] };
}

/** True when the task belongs to this meeting (see the file comment). */
export function belongsToMeeting(t: TaskCard, link: TaskLink | undefined, m: { id: string; series_id?: string | null }): boolean {
  if (!m.series_id) return true;
  if (t.pinned) return true;
  if (t.series?.id === m.series_id) return true;
  if (!link) return true; // unknown (a read raced a delete): never hide it
  return link.series_id === m.series_id || link.origin_meeting_id === m.id;
}

/** The split itself, on a pack already read (pure: links and series members are passed in). */
export function splitPack<P extends SplittablePack>(pack: P, links: Map<string, TaskLink>, seriesMembers: Set<string> | null): P {
  const m = pack.meeting;
  if (!m?.series_id) return { ...pack, others: { pending: [], done: [] } };
  const mine = (t: TaskCard) => belongsToMeeting(t, links.get(t.id), m);
  const pending = pack.pending ?? [];
  const done = pack.done ?? [];
  const keepP = pending.filter(mine);
  const keepD = done.filter(mine);
  const others = { pending: pending.filter((t) => !mine(t)), done: done.filter((t) => !mine(t)) };
  if (!others.pending.length && !others.done.length) return { ...pack, others };
  const openIds = new Set(keepP.map((t) => t.id));
  const onlyOpen = (ids?: string[]) => (ids ?? []).filter((id) => openIds.has(id));
  const overdue = onlyOpen(pack.overdue);
  const overdueSet = new Set(overdue);

  // The figures, counted again over the meeting's own tasks (as person_load / app_load do in SQL).
  const per = (key: "assignee_ids" | "app_ids") => {
    const out = new Map<string, { done: number; pending: number; in_progress: number; carried: number; overdue: number }>();
    const row = (id: string) => out.get(id) ?? (out.set(id, { done: 0, pending: 0, in_progress: 0, carried: 0, overdue: 0 }), out.get(id)!);
    for (const t of keepD) for (const id of new Set(links.get(t.id)?.[key] ?? [])) row(id).done++;
    for (const t of keepP)
      for (const id of new Set(links.get(t.id)?.[key] ?? [])) {
        const r = row(id);
        r.pending++;
        if (t.status === "in_progress") r.in_progress++;
        if ((t.carry ?? 0) > 0) r.carried++;
        if (overdueSet.has(t.id)) r.overdue++;
      }
    return out;
  };
  const zero = { done: 0, pending: 0, in_progress: 0, carried: 0, overdue: 0 };
  let people = pack.people;
  if (people?.length) {
    const load = per("assignee_ids");
    people = people
      .map((p) => ({ ...p, ...(load.get(p.id) ?? zero) }))
      // Someone listed only for a task that moved to "other" (not one of the series' people) drops out.
      .filter((p) => load.has(p.id) || !seriesMembers || seriesMembers.has(p.id));
  }
  let apps = pack.apps;
  if (apps?.length) {
    const load = per("app_ids");
    apps = apps.map((a) => {
      const l = load.get(a.id) ?? zero;
      return { ...a, done: l.done, pending: l.pending, carried: l.carried };
    });
  }
  return { ...pack, pending: keepP, done: keepD, carried: onlyOpen(pack.carried), new: onlyOpen(pack.new), overdue, people, apps, others } as P;
}

/** Reads what the split needs and applies it. On a read failure the pack is returned whole (nothing hidden). */
export async function splitMeetingPack<P extends SplittablePack>(pack: P): Promise<P> {
  const m = pack.meeting;
  if (!m?.series_id) return { ...pack, others: { pending: [], done: [] } };
  const ids = [...new Set([...(pack.pending ?? []), ...(pack.done ?? [])].map((t) => t.id))];
  if (!ids.length) return { ...pack, others: { pending: [], done: [] } };
  const sb = getSupabase();
  const links = new Map<string, TaskLink>();
  const reads: PromiseLike<unknown>[] = [];
  for (let i = 0; i < ids.length; i += 300) {
    reads.push(
      sb.from("tasks").select("id, series_id, origin_meeting_id, app_ids, assignee_ids").in("id", ids.slice(i, i + 300)).then(({ data, error }) => {
        if (error) throw error;
        for (const r of (data ?? []) as (TaskLink & { id: string })[]) links.set(r.id, r);
      })
    );
  }
  let members: Set<string> | null = null;
  if (pack.people?.length)
    reads.push(
      sb.from("meeting_series_members").select("user_id").eq("series_id", m.series_id).then(({ data, error }) => {
        if (!error) members = new Set((data ?? []).map((r) => r.user_id as string));
      })
    );
  try {
    await Promise.all(reads);
  } catch (e) {
    console.error("[meeting-split] read failed:", e);
    return { ...pack, others: { pending: [], done: [] } };
  }
  return splitPack(pack, links, members);
}
