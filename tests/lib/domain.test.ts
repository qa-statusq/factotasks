import { describe, expect, it } from "vitest";
import {
  APP_COLORS,
  APP_ROLES,
  APP_ROLE_META,
  DEPARTMENTS,
  DEPARTMENT_META,
  LIMITS,
  NOTE_KINDS,
  NOTE_KIND_META,
  OPEN_STATUSES,
  PLATFORM_META,
  PRIORITIES,
  PRIORITY_META,
  RELEASE_STATUSES,
  RELEASE_STATUS_META,
  STATUS_META,
  TASK_STATUSES,
  TASK_TYPES,
  TYPE_META,
  USER_COLORS,
  appRoleForDepartment,
  formatWorkDuration,
  isTaskStatus,
  taskRef,
} from "@/lib/domain";
import { isHexColor } from "@/lib/validate";

describe("vocabulary tables", () => {
  it("every value has its meta entry and nothing extra", () => {
    const pairs: [readonly string[], Record<string, unknown>][] = [
      [TASK_STATUSES, STATUS_META],
      [PRIORITIES, PRIORITY_META],
      [TASK_TYPES, TYPE_META],
      [DEPARTMENTS, DEPARTMENT_META],
      [APP_ROLES, APP_ROLE_META],
      [RELEASE_STATUSES, RELEASE_STATUS_META],
      [NOTE_KINDS, NOTE_KIND_META],
    ];
    for (const [values, meta] of pairs) expect(Object.keys(meta).sort()).toEqual([...values].sort());
    expect(Object.keys(PLATFORM_META).sort()).toEqual(["android", "both", "ios"]);
  });

  it("open statuses are everything but done and cancelled", () => {
    expect([...OPEN_STATUSES].sort()).toEqual(TASK_STATUSES.filter((s) => s !== "done" && s !== "cancelled").sort());
  });

  it("priority ranks are 0..3 with urgent first", () => {
    expect(PRIORITIES.map((p) => PRIORITY_META[p].rank).sort()).toEqual([0, 1, 2, 3]);
    expect(PRIORITY_META.urgent.rank).toBe(0);
    expect(PRIORITY_META.low.rank).toBe(3);
  });

  it("isTaskStatus", () => {
    for (const s of TASK_STATUSES) expect(isTaskStatus(s)).toBe(true);
    expect(isTaskStatus("DONE")).toBe(false);
    expect(isTaskStatus("")).toBe(false);
    expect(isTaskStatus(null)).toBe(false);
    expect(isTaskStatus(1)).toBe(false);
  });

  it("palettes are valid, distinct hex colours", () => {
    for (const pal of [USER_COLORS, APP_COLORS]) {
      for (const c of pal) expect(isHexColor(c)).toBe(true);
      expect(new Set(pal).size).toBe(pal.length);
    }
    expect(USER_COLORS).toHaveLength(12);
  });
});

describe("appRoleForDepartment", () => {
  it.each([
    ["android", "developer"],
    ["ios", "developer"],
    ["flutter", "developer"],
    ["web", "developer"],
    ["design", "designer"],
    ["qa", "qa"],
    ["backend", "backend"],
    ["marketing", "marketing"],
    ["management", "lead"],
    ["other", "other"],
    ["", "other"],
    [null, "other"],
    [undefined, "other"],
    ["nonsense", "other"],
  ])("%s -> %s", (d, role) => {
    expect(appRoleForDepartment(d)).toBe(role);
  });
  it("always yields a valid app role", () => {
    for (const d of DEPARTMENTS) expect(APP_ROLES).toContain(appRoleForDepartment(d));
  });
});

describe("LIMITS", () => {
  it("attachment sizes respect the host's 32 MiB request/response cap", () => {
    expect(LIMITS.attachmentInlineBytes).toBeLessThan(32 * 1024 * 1024);
    expect(LIMITS.servePieceBytes).toBeLessThan(32 * 1024 * 1024);
    expect(LIMITS.attachmentBytes).toBe(500 * 1024 * 1024);
    expect(LIMITS.attachmentInlineBytes).toBeLessThan(LIMITS.attachmentBytes);
  });
  it("all limits are positive integers", () => {
    for (const [k, v] of Object.entries(LIMITS)) {
      expect(Number.isInteger(v), k).toBe(true);
      expect(v, k).toBeGreaterThan(0);
    }
  });
});

describe("taskRef", () => {
  it("T-<n>", () => {
    expect(taskRef(123)).toBe("T-123");
    expect(taskRef("7")).toBe("T-7");
  });
});

describe("formatWorkDuration (1d = 9h)", () => {
  const H = 3600;
  it.each([
    [null, "0m"],
    [undefined, "0m"],
    [0, "0m"],
    [-500, "0m"],
    [Number.NaN, "0m"],
    [1, "<1m"],
    [59, "<1m"],
    [59.6, "1m"],
    [60, "1m"],
    [3599, "59m"],
    [H, "1h"],
    [H + 60, "1h 1m"],
    [2 * H + 15 * 60, "2h 15m"],
    [8 * H + 59 * 60, "8h 59m"],
    [9 * H, "1d"],
    [9 * H + 30 * 60, "1d"], // minutes are dropped once days show
    [10 * H, "1d 1h"],
    [3 * 9 * H + 4 * H, "3d 4h"],
    [100 * 9 * H, "100d"],
  ])("%s s -> %s", (s, want) => {
    expect(formatWorkDuration(s as number | null | undefined)).toBe(want);
  });
});
