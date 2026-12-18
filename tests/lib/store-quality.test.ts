import { describe, expect, it } from "vitest";
import { averageRates, worse } from "@/lib/store-quality";
import { appStoreId } from "@/lib/google-play";

describe("averageRates", () => {
  const rows = [
    { version_code: "40", day: "2026-12-01", crash_rate: 0.01, anr_rate: 0.002, users: 100 },
    { version_code: "40", day: "2026-12-02", crash_rate: 0.03, anr_rate: null, users: 300 },
    { version_code: "39", day: "2026-12-01", crash_rate: 0.5, anr_rate: 0.5, users: 10 },
  ];
  it("weights by users and keeps to the version and days asked", () => {
    const r = averageRates(rows, "40");
    expect(r.crash).toBeCloseTo(0.025);
    expect(r.anr).toBeCloseTo(0.002);
    expect(r.users).toBe(400);
    expect(averageRates(rows, "40", "2026-12-02").crash).toBeCloseTo(0.03);
    expect(averageRates(rows, "41").crash).toBeNull();
  });
});

describe("worse", () => {
  it("needs both 30% more and at least 0.1 point more", () => {
    expect(worse(0.012, 0.008)).toBe(true);
    expect(worse(0.0012, 0.0008)).toBe(false); // relative jump, tiny absolute change
    expect(worse(0.0105, 0.01)).toBe(false);
    expect(worse(null, 0.01)).toBe(false);
  });
});

describe("appStoreId", () => {
  it("reads the numeric id from an App Store link", () => {
    expect(appStoreId("https://apps.apple.com/in/app/inout/id1234567890")).toBe("1234567890");
    expect(appStoreId("https://apps.apple.com/app/id987654321?l=en")).toBe("987654321");
    expect(appStoreId(null)).toBeNull();
  });
});
