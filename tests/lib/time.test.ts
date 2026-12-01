import { afterEach, describe, expect, it, vi } from "vitest";
import { ago, dateTimeParts, fmtDateTime, fmtYmd, istDate, istTime } from "@/lib/time";

afterEach(() => vi.useRealTimers());

describe("istDate", () => {
  it("formats the India calendar date", () => {
    expect(istDate("2026-06-15T00:00:00Z")).toBe("15 Jun 2026");
  });
  it("uses the India day near midnight, whatever the machine zone", () => {
    // 19:00 UTC on the 14th is 00:30 on the 15th in India.
    expect(istDate("2026-06-14T19:00:00Z")).toBe("15 Jun 2026");
    expect(istDate("2026-06-14T18:29:00Z")).toBe("14 Jun 2026");
  });
});

describe("istTime", () => {
  it("is to the second and says IST", () => {
    expect(istTime("2026-06-15T09:00:45Z")).toMatch(/^15 Jun 2026, 02:30:45 pm IST$/i);
  });
  it("is empty for empty or invalid input", () => {
    expect(istTime(null)).toBe("");
    expect(istTime(undefined)).toBe("");
    expect(istTime("")).toBe("");
    expect(istTime("nope")).toBe("");
  });
});

describe("fmtDateTime / dateTimeParts", () => {
  it("writes '27 Oct 2026, 11:05 am' in India time", () => {
    expect(fmtDateTime("2026-10-27T05:35:00Z")).toBe("27 Oct 2026, 11:05 am");
    expect(dateTimeParts("2026-10-27T05:35:00Z")).toEqual({ date: "27 Oct 2026", time: "11:05 am" });
  });
  it("afternoon is pm and lower-cased", () => {
    expect(fmtDateTime("2026-10-27T12:00:00Z")).toBe("27 Oct 2026, 5:30 pm");
  });
  it("rolls the date at India midnight", () => {
    expect(dateTimeParts("2026-10-27T18:45:00Z")?.date).toBe("28 Oct 2026");
  });
  it("is empty / null for empty or invalid input", () => {
    expect(fmtDateTime(null)).toBe("");
    expect(fmtDateTime("bad")).toBe("");
    expect(dateTimeParts(undefined)).toBeNull();
    expect(dateTimeParts("bad")).toBeNull();
  });
});

describe("ago", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  const run = (msAgo: number) => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    return ago(new Date(now.getTime() - msAgo).toISOString());
  };

  it.each([
    [0, "just now"],
    [44_999, "just now"],
    [-44_999, "just now"],
    [45_000, "1m ago"],
    [5 * 60_000, "5m ago"],
    [59 * 60_000, "59m ago"],
    [60 * 60_000, "1h ago"],
    [3 * 3600_000, "3h ago"],
    [23 * 3600_000, "23h ago"],
    [2 * 86_400_000, "2d ago"],
    [-2 * 86_400_000, "in 2d"],
    [-5 * 60_000, "in 5m"],
    [29 * 86_400_000, "29d ago"],
    [30 * 86_400_000, ""],
    [-30 * 86_400_000, ""],
  ])("%i ms ago -> %j", (ms, want) => {
    expect(run(ms)).toBe(want);
  });

  it("is empty for empty or invalid input", () => {
    expect(ago(null)).toBe("");
    expect(ago("")).toBe("");
    expect(ago("bad")).toBe("");
  });
});

describe("fmtYmd", () => {
  it("default is day + short month", () => {
    expect(fmtYmd("2026-10-24")).toBe("24 Oct");
  });
  it("with year", () => {
    expect(fmtYmd("2026-10-24", { year: true })).toBe("24 Oct 2026");
    expect(fmtYmd("2026-10-24", { year: "2-digit" })).toBe("24 Oct 26");
  });
  it("with weekday (a calendar day: no zone shift)", () => {
    const s = fmtYmd("2026-10-24", { weekday: true, year: true });
    expect(s).toMatch(/Sat/);
    expect(s).toMatch(/24 Oct/);
    expect(s).toMatch(/2026/);
  });
  it("a month (YYYY-MM)", () => {
    expect(fmtYmd("2026-10", { month: "long", year: true })).toBe("October 2026");
    expect(fmtYmd("2026-10")).toBe("Oct");
  });
  it("is empty for empty or invalid input", () => {
    expect(fmtYmd("")).toBe("");
    expect(fmtYmd("2026-99-99")).toBe("");
  });
  it("caches formatters per shape without mixing them", () => {
    expect(fmtYmd("2026-01-05", { year: true })).toBe("5 Jan 2026");
    expect(fmtYmd("2026-01-05")).toBe("5 Jan");
    expect(fmtYmd("2026-01-05", { year: true })).toBe("5 Jan 2026");
  });
});
