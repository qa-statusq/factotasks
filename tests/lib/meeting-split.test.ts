import { describe, expect, it } from "vitest";
import { splitPack, type TaskLink } from "@/lib/meeting-split";
import { buildAgenda, deckOtherRows, deckRows } from "@/lib/meeting-agenda";
import { app, pack, packApp, target, task, user } from "../helpers/fixtures";
import type { MeetingPack } from "@/lib/types";

const FT = app("ft", "factoTime");
const MINE = { id: "s-weekly", name: "Mobile Apps Weekly", color: "#111" };
const OTHER = { id: "s-ft", name: "factoTime Internal", color: "#222" };
const link = (series_id: string | null, extra: Partial<TaskLink> = {}): TaskLink => ({ series_id, origin_meeting_id: null, app_ids: ["ft"], assignee_ids: ["u1"], ...extra });

function setup() {
  const attached = task({ series: MINE, targets: [target(FT)], status: "in_progress", carry: 1 });
  const otherSeries = task({ series: OTHER, targets: [target(FT)] });
  const noSeries = task({ series: null, targets: [target(FT)] });
  const pinnedOther = task({ series: OTHER, targets: [target(FT)], pinned: true });
  const given = task({ series: null, targets: [target(FT)] });
  const doneOther = task({ series: null, targets: [target(FT)], status: "done", completed_at: "2026-12-12T00:00:00Z" });
  const links = new Map<string, TaskLink>([
    [attached.id, link(MINE.id)],
    [otherSeries.id, link(OTHER.id)],
    [noSeries.id, link(null)],
    [pinnedOther.id, link(OTHER.id)],
    [given.id, link(null, { origin_meeting_id: "m1" })],
    [doneOther.id, link(null)],
  ]);
  const p = pack({
    meeting: { ...pack().meeting, series_id: MINE.id } as MeetingPack["meeting"],
    pending: [attached, otherSeries, noSeries, pinnedOther, given],
    done: [doneOther],
    carried: [attached.id, otherSeries.id],
    overdue: [noSeries.id],
    new: [given.id, noSeries.id],
    people: [{ ...user("u1", "Asha"), done: 1, pending: 5, in_progress: 1, carried: 2, overdue: 1 }, { ...user("u2", "Ravi"), done: 0, pending: 1, in_progress: 0, carried: 0, overdue: 0 }],
    apps: [{ ...packApp(FT), done: 1, pending: 5, carried: 2 }],
  });
  return { p, links, attached, otherSeries, noSeries, pinnedOther, given, doneOther };
}

describe("splitPack: this meeting's tasks vs the app's others", () => {
  it("keeps attached, pinned and given tasks; moves the rest to others", () => {
    const { p, links, attached, otherSeries, noSeries, pinnedOther, given, doneOther } = setup();
    const s = splitPack(p, links, new Set(["u1"]));
    expect(s.pending!.map((t) => t.id)).toEqual([attached.id, pinnedOther.id, given.id]);
    expect(s.done).toEqual([]);
    expect(s.others?.pending.map((t) => t.id)).toEqual([otherSeries.id, noSeries.id]);
    expect(s.others?.done.map((t) => t.id)).toEqual([doneOther.id]);
  });

  it("counts only the meeting's own tasks in the figures and id lists", () => {
    const { p, links, attached, given } = setup();
    const s = splitPack(p, links, new Set(["u1"]));
    expect(s.carried).toEqual([attached.id]);
    expect(s.overdue).toEqual([]);
    expect(s.new).toEqual([given.id]);
    expect(s.apps?.[0]).toMatchObject({ done: 0, pending: 3, carried: 1 });
    // u1 is a series member (kept, recounted); u2 was listed only for a task that moved out.
    expect(s.people?.map((x) => x.id)).toEqual(["u1"]);
    expect(s.people?.[0]).toMatchObject({ done: 0, pending: 3, in_progress: 1, carried: 1, overdue: 0 });
  });

  it("leaves a one-time meeting whole", () => {
    const { p, links } = setup();
    const one = { ...p, meeting: { ...p.meeting, series_id: null } };
    const s = splitPack(one, links, null);
    expect(s.pending).toHaveLength(5);
    expect(s.others).toEqual({ pending: [], done: [] });
  });

  it("the agenda shows the others apart, per app", () => {
    const { p, links, otherSeries, noSeries, doneOther } = setup();
    const g = buildAgenda(splitPack(p, links, null) as unknown as MeetingPack, { dedupe: true }).find((x) => x.key === "ft")!;
    expect(deckRows(g)).toHaveLength(3);
    expect(deckOtherRows(g).map((t) => t.id).sort()).toEqual([otherSeries.id, noSeries.id, doneOther.id].sort());
    expect(g.pending).toHaveLength(3);
  });
});
