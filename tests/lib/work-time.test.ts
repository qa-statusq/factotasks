import { describe, expect, it } from "vitest";
import { WORK_DAY_SECONDS, WORK_SCHEDULE_TEXT, workSeconds } from "@/lib/work-time";

// 2026-11-30 is a Monday. Times are written in India time (+05:30).
const ist = (ymd: string, hhmm: string) => `${ymd}T${hhmm}:00+05:30`;
const H = 3600;
const M = 60;

describe("workSeconds", () => {
  it("a full weekday is 9 working hours (lunch 13:00-13:45 left out)", () => {
    expect(workSeconds(ist("2026-11-30", "00:00"), ist("2026-12-01", "00:00"))).toBe(9 * H);
    expect(WORK_DAY_SECONDS).toBe(9 * H);
  });

  it("counts the morning and afternoon sessions", () => {
    expect(workSeconds(ist("2026-11-30", "09:00"), ist("2026-11-30", "13:00"))).toBe(4 * H);
    expect(workSeconds(ist("2026-11-30", "13:45"), ist("2026-11-30", "18:45"))).toBe(5 * H);
  });

  it("leaves the lunch break out", () => {
    expect(workSeconds(ist("2026-11-30", "13:00"), ist("2026-11-30", "13:45"))).toBe(0);
    expect(workSeconds(ist("2026-11-30", "12:30"), ist("2026-11-30", "14:00"))).toBe(30 * M + 15 * M);
  });

  it("is zero before 09:00 and after 18:45", () => {
    expect(workSeconds(ist("2026-11-30", "06:00"), ist("2026-11-30", "09:00"))).toBe(0);
    expect(workSeconds(ist("2026-11-30", "18:45"), ist("2026-11-30", "23:59"))).toBe(0);
  });

  it("crosses midnight: 6:30 pm to 10:00 am next morning is 1h 15m", () => {
    expect(workSeconds(ist("2026-11-30", "18:30"), ist("2026-12-01", "10:00"))).toBe(1 * H + 15 * M);
  });

  it("skips the weekend", () => {
    // Fri 17:00 -> Mon 10:00 = 1h45m (Fri) + 1h (Mon).
    expect(workSeconds(ist("2026-12-04", "17:00"), ist("2026-12-07", "10:00"))).toBe(1 * H + 45 * M + 1 * H);
    // Saturday 00:00 -> Monday 00:00
    expect(workSeconds(ist("2026-12-05", "00:00"), ist("2026-12-07", "00:00"))).toBe(0);
  });

  it("a whole week is five working days; four weeks are twenty", () => {
    expect(workSeconds(ist("2026-11-30", "00:00"), ist("2026-12-07", "00:00"))).toBe(5 * 9 * H);
    expect(workSeconds(ist("2026-11-30", "00:00"), ist("2026-12-28", "00:00"))).toBe(20 * 9 * H);
  });

  it("uses the India calendar day, not the UTC one", () => {
    // Sun 18:30 UTC is Mon 00:00 IST; Mon 05:30 UTC is Mon 11:00 IST.
    expect(workSeconds("2026-11-29T18:30:00Z", "2026-11-30T05:30:00Z")).toBe(2 * H);
    // Fri 19:00 UTC is already Saturday 00:30 in India.
    expect(workSeconds("2026-12-04T19:00:00Z", "2026-12-05T17:00:00Z")).toBe(0);
    // Fri 03:30 UTC = 09:00 IST Friday.
    expect(workSeconds("2026-12-04T03:30:00Z", "2026-12-04T04:30:00Z")).toBe(1 * H);
  });

  it("accepts epoch milliseconds", () => {
    const a = Date.parse(ist("2026-11-30", "09:00"));
    expect(workSeconds(a, a + 90 * 60_000)).toBe(90 * M);
    expect(workSeconds(a, ist("2026-11-30", "10:00"))).toBe(1 * H);
  });

  it("is 0 for missing, unparseable, equal or reversed instants", () => {
    const a = ist("2026-11-30", "09:00");
    const b = ist("2026-11-30", "12:00");
    expect(workSeconds(null, b)).toBe(0);
    expect(workSeconds(a, undefined)).toBe(0);
    expect(workSeconds("not a date", b)).toBe(0);
    expect(workSeconds(a, "garbage")).toBe(0);
    expect(workSeconds(a, a)).toBe(0);
    expect(workSeconds(b, a)).toBe(0);
  });

  it("rounds to whole seconds like the database", () => {
    const a = Date.parse(ist("2026-11-30", "10:00"));
    expect(workSeconds(a, a + 1499)).toBe(1);
    expect(workSeconds(a, a + 1500)).toBe(2);
    expect(workSeconds(a, a + 499)).toBe(0);
  });

  it("is additive and never exceeds wall-clock time (random spans)", () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const base = Date.parse("2026-01-01T00:00:00Z");
    for (let k = 0; k < 300; k++) {
      // whole seconds so the rounding can't drift
      const pts = [0, 1, 2].map(() => base + Math.floor(rnd() * 60 * 86_400) * 1000).sort((x, y) => x - y);
      const [a, b, c] = pts;
      expect(workSeconds(a, c)).toBe(workSeconds(a, b) + workSeconds(b, c));
      expect(workSeconds(a, c)).toBeLessThanOrEqual((c - a) / 1000);
    }
  });

  it("exposes the schedule text", () => {
    expect(WORK_SCHEDULE_TEXT).toMatch(/Mon.Fri/);
  });
});
