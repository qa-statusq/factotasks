import { describe, expect, it } from "vitest";
import {
  NO_APPS_ID,
  SHARED_KEY,
  SHARED_ORDER_ID,
  buildAgenda,
  deckRows,
  isNoApps,
  meetingWindowText,
  nameLabels,
  notesByTask,
  ownerText,
  packPeople,
  targetMatrix,
} from "@/lib/meeting-agenda";
import { normalizeScope, parseRecur, scopeForMember, defaultTitle } from "@/lib/meetings";
import type { MeetingPack } from "@/lib/types";
import { app, note, pack, packApp, target, task, user } from "../helpers/fixtures";

const A = app("aaaaaaaa-0000-4000-8000-00000000000a", "Alpha", "#aa0000");
const B = app("bbbbbbbb-0000-4000-8000-00000000000b", "Beta", "#00bb00");
const C = app("cccccccc-0000-4000-8000-00000000000c", "Gamma", "#0000cc");

const release = (a: typeof A, id: string, released_at: string | null, planned_date: string | null) =>
  ({ id, app: a, released_at, planned_date }) as unknown as MeetingPack["releases"][number];

describe("NO_APPS_ID sentinel vs empty scope", () => {
  it("isNoApps: only the sentinel (alone or repeated) means 'no apps'", () => {
    expect(isNoApps([NO_APPS_ID])).toBe(true);
    expect(isNoApps([NO_APPS_ID, NO_APPS_ID])).toBe(true);
    expect(isNoApps([])).toBe(false); // empty = every app
    expect(isNoApps(null)).toBe(false);
    expect(isNoApps(undefined)).toBe(false);
    expect(isNoApps([NO_APPS_ID, A.id])).toBe(false);
    expect(isNoApps([A.id])).toBe(false);
  });
  it("sentinels are uuid-shaped and distinct", () => {
    expect(NO_APPS_ID).not.toBe(SHARED_ORDER_ID);
    for (const id of [NO_APPS_ID, SHARED_ORDER_ID]) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  });
  it("normalizeScope: 'no apps' stands alone; anything else is kept", () => {
    expect(normalizeScope([A.id, NO_APPS_ID, B.id])).toEqual([NO_APPS_ID]);
    expect(normalizeScope([])).toEqual([]);
    expect(normalizeScope([A.id, B.id])).toEqual([A.id, B.id]);
  });
  it("scopeForMember: admins unchanged; members see only allowed apps, sentinels kept", () => {
    const row = { app_ids: [A.id, B.id], app_order: [B.id, SHARED_ORDER_ID, A.id] };
    expect(scopeForMember(row, null)).toBe(row);
    expect(scopeForMember(row, [A.id])).toEqual({ app_ids: [A.id], app_order: [SHARED_ORDER_ID, A.id], scoped: true });
    // Limited to apps the member can't see: empty list but still `scoped` (never "every app").
    expect(scopeForMember({ app_ids: [C.id] }, [A.id])).toEqual({ app_ids: [], scoped: true });
    expect(scopeForMember({ app_ids: [] }, [A.id])).toEqual({ app_ids: [], scoped: false });
    expect(scopeForMember({ app_ids: [NO_APPS_ID] }, [])).toEqual({ app_ids: [NO_APPS_ID], scoped: true });
  });
});

describe("parseRecur / defaultTitle", () => {
  it("absent -> null (no change)", () => {
    expect(parseRecur({ title: "x" })).toBeNull();
  });
  it("cleared when the weekday is null or empty", () => {
    expect(parseRecur({ recur_weekday: null })).toEqual({ recur_weekday: null, recur_time: null });
    expect(parseRecur({ recur_weekday: "", recur_time: "10:00" })).toEqual({ recur_weekday: null, recur_time: null });
  });
  it("validates the weekday and time", () => {
    expect(parseRecur({ recur_weekday: 4, recur_time: " 11:00 " })).toEqual({ recur_weekday: 4, recur_time: "11:00" });
    expect(parseRecur({ recur_weekday: "7", recur_time: "23:59" })).toEqual({ recur_weekday: 7, recur_time: "23:59" });
    expect(parseRecur({ recur_weekday: 0, recur_time: "10:00" })).toEqual({ error: "Pick a day of the week" });
    expect(parseRecur({ recur_weekday: 8, recur_time: "10:00" })).toEqual({ error: "Pick a day of the week" });
    expect(parseRecur({ recur_weekday: 1.5, recur_time: "10:00" })).toEqual({ error: "Pick a day of the week" });
    expect(parseRecur({ recur_weekday: 1, recur_time: "24:00" })).toEqual({ error: "Pick the meeting time" });
    expect(parseRecur({ recur_weekday: 1, recur_time: "9:00" })).toEqual({ error: "Pick the meeting time" });
    expect(parseRecur({ recur_weekday: 1 })).toEqual({ error: "Pick the meeting time" });
  });
  it("defaultTitle is '<series> · <India date>'", () => {
    expect(defaultTitle(new Date("2026-10-20T19:00:00Z"))).toBe("Weekly sync · 21 Oct 2026");
    expect(defaultTitle(new Date("2026-10-21T05:30:00Z"), "Design review")).toBe("Design review · 21 Oct 2026");
  });
});

describe("buildAgenda", () => {
  it("groups per app; General first; empty groups dropped", () => {
    const g1 = task();
    const a1 = task({ targets: [target(A)] });
    const p = pack({ apps: [packApp(A), packApp(B)], pending: [a1, g1] });
    const groups = buildAgenda(p);
    expect(groups.map((g) => g.key)).toEqual(["general", A.id]);
    expect(groups[0]).toMatchObject({ name: "General", color: "#94a3b8", pending: [g1] });
    expect(groups[1]).toMatchObject({ name: "Alpha", color: "#aa0000", pending: [a1] });
  });

  it("a multi-app task appears under each app, or once in 'Across apps' with dedupe", () => {
    const t = task({ targets: [target(A), target(B, "ios")] });
    const p = pack({ apps: [packApp(A), packApp(B)], pending: [t] });
    expect(buildAgenda(p).map((g) => [g.key, g.pending.length])).toEqual([
      [A.id, 1],
      [B.id, 1],
    ]);
    const d = buildAgenda(p, { dedupe: true });
    expect(d.map((g) => g.key)).toEqual([SHARED_KEY]);
    expect(d[0]).toMatchObject({ name: "Across apps", color: "#0f766e" });
  });

  it("general_apps and the legacy single app place a task too", () => {
    const ga = task({ general_apps: [B] });
    const legacy = task({ app: A });
    const groups = buildAgenda(pack({ apps: [packApp(A), packApp(B)], pending: [ga, legacy] }));
    expect(groups.find((g) => g.key === B.id)?.pending).toEqual([ga]);
    expect(groups.find((g) => g.key === A.id)?.pending).toEqual([legacy]);
  });

  it("order: General, then series app_order, then screen order, 'Across apps' last unless placed", () => {
    const tA = task({ targets: [target(A)] });
    const tB = task({ targets: [target(B)] });
    const tC = task({ targets: [target(C)] });
    const tAB = task({ targets: [target(A), target(B)] });
    const tG = task();
    const base = { apps: [packApp(A), packApp(B), packApp(C)], pending: [tA, tB, tC, tAB, tG] };
    const series = (app_order: string[]) => ({ id: "s", name: "S", color: "#000000", app_order });

    expect(buildAgenda(pack(base), { dedupe: true }).map((g) => g.name)).toEqual(["General", "Alpha", "Beta", "Gamma", "Across apps"]);
    expect(buildAgenda(pack({ ...base, series: series([C.id]) }), { dedupe: true }).map((g) => g.name)).toEqual(["General", "Gamma", "Alpha", "Beta", "Across apps"]);
    expect(buildAgenda(pack({ ...base, series: series([SHARED_ORDER_ID, B.id]) }), { dedupe: true }).map((g) => g.name)).toEqual(["General", "Across apps", "Beta", "Alpha", "Gamma"]);
  });

  it("each task counted once; pending wins over done", () => {
    const t = task({ targets: [target(A)] });
    const groups = buildAgenda(pack({ apps: [packApp(A)], pending: [t, t], done: [t] }));
    expect(groups[0].pending).toHaveLength(1);
    expect(groups[0].done).toHaveLength(0);
  });

  it("counts carried and overdue; sorts pending by carry, then overdue, then number", () => {
    const x = task({ targets: [target(A)], number: 30 });
    const y = task({ targets: [target(A)], number: 10, carry: 2 });
    const z = task({ targets: [target(A)], number: 20 });
    const w = task({ targets: [target(A)], number: 5 });
    const g = buildAgenda(pack({ apps: [packApp(A)], pending: [x, y, z, w], overdue: [z.id] }))[0];
    expect(g.carried).toBe(1);
    expect(g.overdue).toBe(1);
    expect(g.pending.map((t) => t.number)).toEqual([10, 20, 5, 30]);
  });

  it("done newest first; releases newest first and grouped by app (even an app outside scope)", () => {
    const d1 = task({ status: "done", targets: [target(A)], completed_at: "2026-11-01T00:00:00Z" });
    const d2 = task({ status: "done", targets: [target(A)], completed_at: "2026-11-05T00:00:00Z" });
    const r1 = release(A, "r1", null, "2026-11-02");
    const r2 = release(A, "r2", "2026-11-10T00:00:00Z", null);
    const rc = release(C, "rc", null, "2026-11-03");
    const groups = buildAgenda(pack({ apps: [packApp(A)], done: [d1, d2], releases: [r1, r2, rc] }));
    const ga = groups.find((g) => g.key === A.id)!;
    expect(ga.done).toEqual([d2, d1]);
    expect(ga.releases.map((r) => r.id)).toEqual(["r2", "r1"]);
    expect(groups.find((g) => g.key === C.id)?.releases.map((r) => r.id)).toEqual(["rc"]);
  });
});

describe("deckRows", () => {
  it("orders by status (done first, cancelled last), newest first within a status", () => {
    const mk = (status: "done" | "todo" | "in_progress" | "cancelled" | "on_hold", created_at: string) => task({ status, created_at });
    const old = mk("todo", "2026-01-01T00:00:00Z");
    const neu = mk("todo", "2026-02-01T00:00:00Z");
    const done = mk("done", "2026-01-01T00:00:00Z");
    const prog = mk("in_progress", "2026-01-01T00:00:00Z");
    const hold = mk("on_hold", "2026-01-01T00:00:00Z");
    const canc = mk("cancelled", "2026-01-01T00:00:00Z");
    const g = { key: "k", name: "n", color: "", iconUrl: null, pending: [old, canc, hold, neu, prog], done: [done], releases: [], carried: 0, overdue: 0 };
    expect(deckRows(g)).toEqual([done, prog, neu, old, hold, canc]);
  });
});

describe("targetMatrix", () => {
  it("groups targets per app, Android before iOS", () => {
    const t = task({ targets: [target(A, "ios"), target(B, "android"), target(A, "android")] });
    const m = targetMatrix(t);
    expect(m.map((x) => x.app.id)).toEqual([A.id, B.id]);
    expect(m[0].items.map((x) => x.platform)).toEqual(["android", "ios"]);
  });
  it("empty for a general task", () => {
    expect(targetMatrix(task())).toEqual([]);
  });
});

describe("nameLabels / ownerText / packPeople", () => {
  it("first names, with a last initial where first names clash (case-insensitive)", () => {
    const people = [user("1", "Neel Patel"), user("2", "neel Shah"), user("3", "Ravi Kumar"), user("1", "Neel Patel")];
    const labels = nameLabels(people);
    expect(labels.get("1")).toBe("Neel P.");
    expect(labels.get("2")).toBe("neel S.");
    expect(labels.get("3")).toBe("Ravi");
    expect(labels.size).toBe(3);
  });
  it("falls back to the display name when first/last fields are empty", () => {
    const labels = nameLabels([{ id: "x", name: "Asha Rao", first_name: null, last_name: null }, { id: "y", name: "Asha" }]);
    expect(labels.get("x")).toBe("Asha R.");
    expect(labels.get("y")).toBe("Asha"); // no last name to tell apart
  });
  it("ownerText joins labels, else first word of the name", () => {
    const labels = new Map([["1", "Neel P."]]);
    expect(ownerText([{ id: "1", name: "Neel Patel" }, { id: "9", name: "Zoe Q" }], labels)).toBe("Neel P., Zoe");
    expect(ownerText([], labels)).toBe("");
  });
  it("packPeople collects people, assignees and note authors", () => {
    const u1 = user("1", "A A");
    const u2 = user("2", "B B");
    const u3 = user("3", "C C");
    const u4 = user("4", "D D");
    const p = pack({
      people: [{ ...u1, done: 0, pending: 0, in_progress: 0, carried: 0, overdue: 0 }],
      pending: [task({ assignees: [u2] })],
      approvals: [task({ assignees: [u3] })],
      notes: [note({ author: u4 }), note({ author: null })],
    });
    expect(packPeople(p).map((x) => x.id)).toEqual(["1", "2", "3", "4"]);
  });
});

describe("notesByTask / meetingWindowText", () => {
  it("groups notes by task, skipping meeting-level notes", () => {
    const a = note({ task_id: "t1" });
    const b = note({ task_id: "t1" });
    const c = note({ task_id: null });
    const m = notesByTask([a, c, b]);
    expect([...m.keys()]).toEqual(["t1"]);
    expect(m.get("t1")).toEqual([a, b]);
  });
  it("window text from the previous meeting, or the last 7 days", () => {
    const p = pack();
    expect(meetingWindowText({ previous_meeting: null, meeting: p.meeting })).toBe("7 days to 26 Nov 2026");
    expect(meetingWindowText({ previous_meeting: "2026-11-19T05:30:00Z", meeting: p.meeting })).toBe("19 Nov 2026 – 26 Nov 2026");
  });
});
