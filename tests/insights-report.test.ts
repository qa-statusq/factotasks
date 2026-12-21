import { describe, expect, it } from "vitest";
import { agg, crashVerdict, findBreak, monthsBetween, statusOf, windows, type DayEntry } from "@/lib/insights/report";
import { rangeLabel, rupeesShort } from "@/lib/insights/format";

const day = (date: string, o: Partial<DayEntry> = {}): DayEntry => ({ date, sub: 100, ads: 200, spend: 50, gpu: 0, net: 250, imps: 3000, adInst: 2, dau: 1000, inst: 40, uninst: 10, d1: 30, mau: 9000, ...o });
const ymd = (n: number) => new Date(Date.UTC(2026, 9, 1) + n * 86_400_000).toISOString().slice(0, 10);

describe("windows", () => {
  it("compares month to date with the same days of the month before", () => {
    const w = windows("2026-12-20");
    expect(w.current).toBe(true);
    expect(w.D).toEqual(["2026-12-01", "2026-12-20"]);
    expect(w.N).toEqual(["2026-11-01", "2026-11-20"]);
    expect(w.P1).toEqual(["2026-11-01", "2026-11-30"]);
    expect(w.P2).toEqual(["2026-10-01", "2026-10-31"]);
    expect(w.forecast).toBeCloseTo(31 / 20);
  });
  it("clips the day to a shorter month before", () => {
    expect(windows("2026-03-31").N).toEqual(["2026-02-01", "2026-02-28"]);
  });
  it("uses whole months for a past month and across the year", () => {
    const w = windows("2026-12-20", "2026-01");
    expect(w.current).toBe(false);
    expect(w.D).toEqual(["2026-01-01", "2026-01-31"]);
    expect(w.N).toEqual(["2025-12-01", "2025-12-31"]);
    expect(w.forecast).toBeNull();
  });
  it("ignores a month in the future", () => {
    expect(windows("2026-12-20", "2027-02").month).toBe("2026-12");
  });
  it("lists months newest first", () => {
    expect(monthsBetween("2026-10-05", "2026-12-20")).toEqual(["2026-12", "2026-11", "2026-10"]);
  });
});

describe("agg", () => {
  const list = [day("2026-12-01"), day("2026-12-02", { dau: null, inst: null }), day("2026-11-30")];
  it("adds money only for admins", () => {
    const a = agg(list, ["2026-12-01", "2026-12-31"], true);
    expect(a.days).toBe(2);
    expect(a.net).toBe(500);
    expect(a.dauDays).toBe(1);
    expect(a.instDays).toBe(1);
    const m = agg(list, ["2026-12-01", "2026-12-31"], false);
    for (const k of ["sub", "ads", "spend", "gpu", "net", "adInst"]) expect(k in m).toBe(false);
  });
});

describe("statusOf", () => {
  const A = (dau: number, net?: number) => ({ ...agg([day("2026-12-01", { dau, net: net ?? 0 })], ["2026-12-01", "2026-12-01"], net != null) });
  it("members: by daily users", () => {
    expect(statusOf(A(700), A(1000), false)).toBe("falling");
    expect(statusOf(A(900), A(1000), false)).toBe("watch");
    expect(statusOf(A(1000), A(1000), false)).toBe("steady");
    expect(statusOf(A(1200), A(1000), false)).toBe("growing");
    expect(statusOf(A(100), A(1000), false)).toBe("small");
  });
  it("admins: by net earnings", () => {
    expect(statusOf(A(1000, 5000), A(1000, 10000), true)).toBe("falling");
    expect(statusOf(A(1000, 9000), A(1000, 10000), true)).toBe("watch");
    expect(statusOf(A(1000, 20000), A(1000, 10000), true)).toBe("growing");
  });
});

describe("findBreak", () => {
  it("finds the day ads per user fell and the levels around it", () => {
    const s = Array.from({ length: 40 }, (_, i) => day(ymd(i), { imps: i < 25 ? 3000 : 100 }));
    const b = findBreak(s, (e) => (e.dau ? (e.imps ?? 0) / e.dau : null), 0.5)!;
    expect(b.day).toBe(ymd(25));
    expect(b.before).toBeCloseTo(3);
    expect(b.after).toBeCloseTo(0.1);
  });
  it("ignores a short dip that recovers", () => {
    const s = Array.from({ length: 40 }, (_, i) => day(ymd(i), { imps: i >= 20 && i < 23 ? 100 : 3000 }));
    expect(findBreak(s, (e) => (e.dau ? (e.imps ?? 0) / e.dau : null), 0.5)).toBeNull();
  });
});

describe("crashVerdict", () => {
  it("grades a new version against the previous one", () => {
    expect(crashVerdict({ users: 200, crashed: 50 }, null)).toBe("early");
    expect(crashVerdict({ users: 10000, crashed: 3 }, { users: 10000, crashed: 3 })).toBe("healthy");
    expect(crashVerdict({ users: 10000, crashed: 7 }, { users: 10000, crashed: 4 })).toBe("watch");
    expect(crashVerdict({ users: 10000, crashed: 15 }, { users: 10000, crashed: 3 })).toBe("issue");
  });
});

describe("format", () => {
  it("labels ranges and short rupees", () => {
    expect(rangeLabel(["2026-12-01", "2026-12-20"])).toBe("1–20 Dec");
    expect(rangeLabel(["2026-12-01", "2026-12-31"])).toBe("December");
    expect(rupeesShort(698000)).toMatch(/6\.98\s?L/);
  });
});
