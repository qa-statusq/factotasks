import { describe, expect, it } from "vitest";
import { WEEKDAYS, addDays, istInstant, nextOccurrence } from "@/lib/recur";

// 2026-11-30 is a Monday.
const at = (iso: string) => new Date(iso);

describe("recur helpers", () => {
  it("WEEKDAYS is Monday-first (ISO 1..7 = index + 1)", () => {
    expect(WEEKDAYS[0]).toBe("Monday");
    expect(WEEKDAYS[6]).toBe("Sunday");
    expect(WEEKDAYS).toHaveLength(7);
  });

  it("addDays crosses month / year / leap day", () => {
    expect(addDays("2026-11-30", 1)).toBe("2026-12-01");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("istInstant is the India wall-clock time as a UTC instant", () => {
    expect(istInstant("2026-12-03", "11:00").toISOString()).toBe("2026-12-03T05:30:00.000Z");
    expect(istInstant("2026-12-03", "00:00").toISOString()).toBe("2026-12-02T18:30:00.000Z");
  });
});

describe("nextOccurrence", () => {
  const monday10 = at("2026-11-30T04:30:00Z"); // Mon 10:00 IST

  it("today when it is that weekday and the time is still ahead", () => {
    expect(nextOccurrence(1, "11:00", monday10)).toBe("2026-11-30");
  });
  it("next week when today's time has passed — or is exactly now", () => {
    expect(nextOccurrence(1, "09:00", monday10)).toBe("2026-12-07");
    expect(nextOccurrence(1, "10:00", monday10)).toBe("2026-12-07");
  });
  it("the coming weekday otherwise", () => {
    expect(nextOccurrence(2, "09:00", monday10)).toBe("2026-12-01");
    expect(nextOccurrence(4, "11:00", monday10)).toBe("2026-12-03");
    expect(nextOccurrence(7, "11:00", monday10)).toBe("2026-12-06");
  });
  it("uses India's day, not UTC's, late in the UTC evening", () => {
    const tue0130 = at("2026-11-30T20:00:00Z"); // still Monday in UTC, Tuesday 01:30 in India
    expect(nextOccurrence(2, "09:00", tue0130)).toBe("2026-12-01");
    expect(nextOccurrence(2, "00:30", tue0130)).toBe("2026-12-08");
    expect(nextOccurrence(1, "23:00", tue0130)).toBe("2026-12-07");
  });
  it("an impossible weekday falls back to a week from today", () => {
    expect(nextOccurrence(0, "10:00", monday10)).toBe("2026-12-07");
    expect(nextOccurrence(8, "10:00", monday10)).toBe("2026-12-07");
  });
  it("is always within the next 7 days and on the requested weekday", () => {
    for (let wd = 1; wd <= 7; wd++) {
      for (let h = 0; h < 24; h += 5) {
        const now = new Date(Date.UTC(2026, 10, 30, h, 7));
        const d = nextOccurrence(wd, "12:00", now);
        const iso = ((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
        expect(iso).toBe(wd);
        expect(istInstant(d, "12:00").getTime()).toBeGreaterThan(now.getTime());
        expect(istInstant(d, "12:00").getTime() - now.getTime()).toBeLessThanOrEqual(7 * 86_400_000);
      }
    }
  });
});
