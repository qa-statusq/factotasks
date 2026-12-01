import { describe, expect, it } from "vitest";
import { releaseDay } from "@/lib/release-day";
import { safeText } from "@/lib/safe-text";
import { pickDistinctColor, SERIES_COLORS } from "@/lib/colors";
import { cn } from "@/lib/cn";
import { isHexColor } from "@/lib/validate";

describe("releaseDay", () => {
  it("is the India day it shipped", () => {
    expect(releaseDay({ released_at: "2026-11-30T19:00:00Z", planned_date: "2026-11-01", created_at: "2026-10-01T00:00:00Z" })).toBe("2026-12-01");
  });
  it("else its planned day", () => {
    expect(releaseDay({ released_at: null, planned_date: "2026-11-01", created_at: "2026-10-01T00:00:00Z" })).toBe("2026-11-01");
  });
  it("else the India day it was created", () => {
    expect(releaseDay({ released_at: null, planned_date: null, created_at: "2026-10-01T20:00:00Z" })).toBe("2026-10-02");
  });
});

describe("safeText", () => {
  it("drops NUL and control characters but keeps newline, tab and CR", () => {
    expect(safeText("a\u0000b\u0007c\u001bd\u007fe")).toBe("abcde");
    expect(safeText("line1\nline2\tx\r\n")).toBe("line1\nline2\tx\r\n");
    expect(safeText("\u000b\u000c")).toBe("");
  });
  it("repairs unpaired surrogates (no unreadable JSON)", () => {
    expect(safeText("x\ud800y")).toBe("x�y");
    expect(safeText("\udc00")).toBe("�");
    expect(safeText("ok \u{1F600}")).toBe("ok \u{1F600}");
  });
  it("leaves ordinary unicode alone", () => {
    expect(safeText("नमस्ते ₹99 — ok")).toBe("नमस्ते ₹99 — ok");
  });
});

describe("pickDistinctColor", () => {
  const P = ["#aaaaaa", "#bbbbbb", "#cccccc"] as const;
  it("first palette colour when nothing is used", () => {
    expect(pickDistinctColor([], P)).toBe("#aaaaaa");
  });
  it("first unused colour in palette order", () => {
    expect(pickDistinctColor(["#aaaaaa"], P)).toBe("#bbbbbb");
    expect(pickDistinctColor(["#bbbbbb"], P)).toBe("#aaaaaa");
  });
  it("compares case-insensitively and ignores null/undefined", () => {
    expect(pickDistinctColor(["#AAAAAA", null, undefined, "#BBBBBB"], P)).toBe("#cccccc");
  });
  it("when all are used, the least used (earliest on ties)", () => {
    expect(pickDistinctColor(["#aaaaaa", "#aaaaaa", "#bbbbbb", "#cccccc"], P)).toBe("#bbbbbb");
    expect(pickDistinctColor([...P, ...P], P)).toBe("#aaaaaa");
  });
  it("ignores colours not in the palette", () => {
    expect(pickDistinctColor(["#123456"], P)).toBe("#aaaaaa");
  });
  it("series palette is ten valid, distinct colours", () => {
    expect(SERIES_COLORS).toHaveLength(10);
    expect(new Set(SERIES_COLORS.map((c) => c.toLowerCase())).size).toBe(10);
    for (const c of SERIES_COLORS) expect(isHexColor(c)).toBe(true);
  });
});

describe("cn", () => {
  it("joins truthy parts with a space", () => {
    expect(cn("a", false, null, undefined, "", "b")).toBe("a b");
    expect(cn()).toBe("");
  });
});
