import { afterEach, describe, expect, it, vi } from "vitest";
import { IST_MS, isYmd, istDayKey, istDayStartUtc, istToday, shiftYmd } from "@/lib/ist";

afterEach(() => vi.useRealTimers());

describe("ist", () => {
  it("IST is UTC+5:30", () => {
    expect(IST_MS).toBe(19_800_000);
  });

  it.each([
    ["2026-02-28", true],
    ["2024-02-29", true],
    ["2026-12-31", true],
    ["2026-02-29", false], // not a leap year
    ["2026-02-31", false], // V8 would roll this over to March
    ["2026-04-31", false],
    ["2026-13-01", false],
    ["2026-00-10", false],
    ["2026-99-99", false],
    ["2026-1-01", false],
    [" 2026-01-01", false],
    ["2026-01-01 ", false],
    ["2026-01-01T00:00", false],
    ["", false],
    ["yyyy-mm-dd", false],
  ])("isYmd(%j) = %s", (s, ok) => {
    expect(isYmd(s)).toBe(ok);
  });

  it("istToday flips at 18:30 UTC (IST midnight)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-30T18:29:59.999Z"));
    expect(istToday()).toBe("2026-11-30");
    vi.setSystemTime(new Date("2026-11-30T18:30:00.000Z"));
    expect(istToday()).toBe("2026-12-01");
  });

  it("istDayKey maps an instant to the India calendar day", () => {
    expect(istDayKey("2026-11-30T18:29:59Z")).toBe("2026-11-30");
    expect(istDayKey("2026-11-30T18:30:00Z")).toBe("2026-12-01");
    expect(istDayKey("2026-12-01T00:15:00+05:30")).toBe("2026-12-01");
    expect(istDayKey("2026-12-31T20:00:00Z")).toBe("2027-01-01");
  });

  it("shiftYmd moves across month, year and leap boundaries", () => {
    expect(shiftYmd("2026-12-31", 1)).toBe("2027-01-01");
    expect(shiftYmd("2024-03-01", -1)).toBe("2024-02-29");
    expect(shiftYmd("2026-03-01", -1)).toBe("2026-02-28");
    expect(shiftYmd("2026-06-15", 0)).toBe("2026-06-15");
    expect(shiftYmd("2026-01-01", 365)).toBe("2027-01-01");
  });

  it("istDayStartUtc is IST midnight as a UTC instant", () => {
    expect(istDayStartUtc("2026-12-01")).toBe("2026-11-30T18:30:00.000Z");
    expect(istDayKey(istDayStartUtc("2026-12-01"))).toBe("2026-12-01");
  });
});
