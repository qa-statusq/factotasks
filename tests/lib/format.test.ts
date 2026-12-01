import { describe, expect, it } from "vitest";
import { compactCount, fmtBytes } from "@/lib/format";

describe("compactCount", () => {
  it.each([
    [0, "0"],
    [7, "7"],
    [999, "999"],
    [1000, "1k"],
    [1200, "1.2k"],
    [9999, "10k"],
    [10_000, "10k"],
    [12_345, "12k"],
    [999_499, "999k"],
    [999_500, "1M"], // would otherwise be "1000k"
    [1_000_000, "1M"],
    [1_500_000, "1.5M"],
    [12_000_000, "12M"],
    [999_499_999, "999M"],
    [999_500_000, "1B"],
  ])("%i -> %s", (n, s) => {
    expect(compactCount(n)).toBe(s);
  });

  it("treats null / undefined / NaN as 0", () => {
    expect(compactCount(null)).toBe("0");
    expect(compactCount(undefined)).toBe("0");
    expect(compactCount(Number.NaN)).toBe("0");
  });

  it("never exceeds 4 characters for non-negative counts below 1e12", () => {
    for (let n = 0; n < 1e12; n = Math.floor(n * 1.37) + 1) expect(compactCount(n).length).toBeLessThanOrEqual(4);
  });

  // Was a bug (fixed): every count from 999.5M upward prints "1B" — 5 billion shows as "1B".
  it("billions keep their value (5e9 -> '5B')", () => {
    expect(compactCount(5_000_000_000)).toBe("5B");
  });
});

describe("fmtBytes", () => {
  it.each([
    [0, "0 B"],
    [1023, "1023 B"],
    [1024, "1 KB"],
    [1536, "2 KB"],
    [812 * 1024, "812 KB"],
    [1024 * 1024, "1.0 MB"],
    [4.2 * 1024 * 1024, "4.2 MB"],
    [10 * 1024 * 1024, "10 MB"],
    [500 * 1024 * 1024, "500 MB"],
    [1024 ** 3, "1.00 GB"],
    [1.3 * 1024 ** 3, "1.30 GB"],
  ])("%i -> %s", (n, s) => {
    expect(fmtBytes(n)).toBe(s);
  });

  it("is empty for negative / non-finite", () => {
    expect(fmtBytes(-1)).toBe("");
    expect(fmtBytes(Number.NaN)).toBe("");
    expect(fmtBytes(Number.POSITIVE_INFINITY)).toBe("");
  });

  // Was a bug (fixed): a size just under a unit boundary rounds UP inside the
  // smaller unit and prints "1024 KB" / "1024 MB" instead of "1.0 MB" / "1.00 GB".
  it("never prints 1024 of a unit (rounding should promote to the next unit)", () => {
    expect(fmtBytes(1024 * 1024 - 1)).not.toBe("1024 KB");
    expect(fmtBytes(1024 ** 3 - 1)).not.toBe("1024 MB");
  });
});
