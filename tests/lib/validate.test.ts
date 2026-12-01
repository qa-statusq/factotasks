import { describe, expect, it } from "vitest";
import {
  EMAIL_RE,
  cleanLine,
  cleanText,
  cleanUrl,
  isHexColor,
  isNoData,
  isPackageId,
  isUniqueViolation,
  isUuid,
  oneOf,
  parseDate,
  parseLabels,
  parseNumber,
  parseUuidList,
} from "@/lib/validate";
import { LIMITS, TASK_STATUSES } from "@/lib/domain";

const U1 = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
const U2 = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

describe("isUuid / isHexColor / EMAIL_RE", () => {
  it("isUuid accepts canonical uuids in any case only", () => {
    expect(isUuid(U1)).toBe(true);
    expect(isUuid(U1.toUpperCase())).toBe(true);
    expect(isUuid(`${U1} `)).toBe(false);
    expect(isUuid(U1.replace(/-/g, ""))).toBe(false);
    expect(isUuid("' OR 1=1 --")).toBe(false);
    expect(isUuid(123)).toBe(false);
    expect(isUuid(null)).toBe(false);
    expect(isUuid(`${U1}\n`)).toBe(false);
  });
  it("isHexColor accepts #rrggbb only", () => {
    expect(isHexColor("#4f46E5")).toBe(true);
    expect(isHexColor("#fff")).toBe(false);
    expect(isHexColor("4f46e5")).toBe(false);
    expect(isHexColor("#4f46e5ff")).toBe(false);
    expect(isHexColor("#zzzzzz")).toBe(false);
    expect(isHexColor("red;background:url(x)")).toBe(false);
    expect(isHexColor(undefined)).toBe(false);
  });
  it("EMAIL_RE is a basic shape check", () => {
    expect(EMAIL_RE.test("a@b.co")).toBe(true);
    expect(EMAIL_RE.test("first.last+tag@company.co.in")).toBe(true);
    expect(EMAIL_RE.test("a@b")).toBe(false);
    expect(EMAIL_RE.test("a b@c.com")).toBe(false);
    expect(EMAIL_RE.test("@c.com")).toBe(false);
    expect(EMAIL_RE.test("a@@c.com")).toBe(false);
  });
});

describe("cleanText (multi-line)", () => {
  it("empty / nullish -> ''", () => {
    expect(cleanText(null, 10)).toBe("");
    expect(cleanText(undefined, 10)).toBe("");
    expect(cleanText("   \n\t  ", 10)).toBe("");
  });
  it("keeps newlines and tabs, normalises CRLF / CR", () => {
    expect(cleanText("a\r\nb\rc\td", 100)).toBe("a\nb\nc\td");
  });
  it("strips other control characters", () => {
    expect(cleanText("a\u0000b\u0007c\u001bd\u007f", 100)).toBe("abcd");
  });
  it("strips invisible / bidi-override characters (Trojan Source) but keeps ZWJ/ZWNJ", () => {
    expect(cleanText("x‮y​z﻿­⁦w", 100)).toBe("xyzw");
    expect(cleanText("क‍्‌ष", 100)).toBe("क‍्‌ष");
  });
  it("drops trailing spaces per line and caps blank lines at two", () => {
    expect(cleanText("a   \nb\t\n\n\n\n\n\nc", 100)).toBe("a\nb\n\n\nc");
  });
  it("trims and caps to max", () => {
    expect(cleanText("  hello world  ", 5)).toBe("hello");
    expect(cleanText("x".repeat(LIMITS.description + 50), LIMITS.description)).toHaveLength(LIMITS.description);
  });
  it("re-trims after the cap", () => {
    expect(cleanText("abcd efgh", 5)).toBe("abcd");
  });
  it("never leaves half an emoji at the cap", () => {
    const s = cleanText("abcd\u{1F600}", 5);
    expect(s).toBe("abcd");
  });
  it("stringifies non-strings", () => {
    expect(cleanText(42, 10)).toBe("42");
    expect(cleanText({}, 100)).toBe("[object Object]");
  });
  it("leaves markup as plain text (React escapes it on render)", () => {
    expect(cleanText("<script>alert(1)</script>", 100)).toBe("<script>alert(1)</script>");
    expect(cleanText("'; drop table tasks; --", 100)).toBe("'; drop table tasks; --");
  });

  // Was a bug (fixed): only a high surrogate left dangling AT THE CAP is removed. An unpaired
  // surrogate anywhere else (JSON bodies may carry "\ud800") passes straight through
  // into the database, where Postgres json/jsonb refuses it -> 500 instead of clean text.
  it("removes unpaired surrogates anywhere, not only at the cap", () => {
    expect(cleanText("a\ud800b", 100)).not.toMatch(/[\ud800-\udfff]/);
    expect(cleanLine("\udc00title", 100)).not.toMatch(/[\ud800-\udfff]/);
  });
});

describe("cleanLine (single line)", () => {
  it("collapses all whitespace / controls to one space", () => {
    expect(cleanLine("  a \n\t b\u0000c  ", 100)).toBe("a b c");
    expect(cleanLine("a\r\nb", 100)).toBe("a b");
  });
  it("strips invisible characters", () => {
    expect(cleanLine("‮evil​", 100)).toBe("evil");
  });
  it("caps by LIMITS.title and handles the surrogate edge", () => {
    expect(cleanLine("t".repeat(500), LIMITS.title)).toHaveLength(LIMITS.title);
    expect(cleanLine("abcd\u{1F600}", 5)).toBe("abcd");
    expect(cleanLine("ab\u{1F600}", 4)).toBe("ab\u{1F600}");
  });
  it("nullish / blank -> ''", () => {
    expect(cleanLine(null, 10)).toBe("");
    expect(cleanLine("​‮", 10)).toBe("");
  });
});

describe("oneOf", () => {
  it("returns the value only when allowed", () => {
    expect(oneOf("done", TASK_STATUSES)).toBe("done");
    expect(oneOf("Done", TASK_STATUSES)).toBeNull();
    expect(oneOf("done ", TASK_STATUSES)).toBeNull();
    expect(oneOf(1, TASK_STATUSES)).toBeNull();
    expect(oneOf(undefined, TASK_STATUSES)).toBeNull();
    expect(oneOf("toString", TASK_STATUSES)).toBeNull();
  });
});

describe("parseDate", () => {
  it("clears on empty / null", () => {
    expect(parseDate(null)).toBeNull();
    expect(parseDate(undefined)).toBeNull();
    expect(parseDate("")).toBeNull();
  });
  it("accepts calendar-valid YYYY-MM-DD (trimmed)", () => {
    expect(parseDate("2026-12-01")).toBe("2026-12-01");
    expect(parseDate(" 2026-12-01 ")).toBe("2026-12-01");
  });
  it("rejects anything else", () => {
    expect(parseDate("2026-02-30")).toBeNull();
    expect(parseDate("01-12-2026")).toBeNull();
    expect(parseDate("2026-12-01T00:00:00Z")).toBeNull();
    expect(parseDate(20261201)).toBeNull();
  });
});

describe("parseLabels", () => {
  it("cleans, lower-cases and de-duplicates", () => {
    expect(parseLabels([" Bug ", "bug", "BUG", "UI  fix"], LIMITS.label, LIMITS.labelsPerTask)).toEqual(["bug", "ui fix"]);
  });
  it("caps each label and the count", () => {
    const many = Array.from({ length: 30 }, (_, i) => `l${i}`);
    expect(parseLabels(many, LIMITS.label, LIMITS.labelsPerTask)).toHaveLength(LIMITS.labelsPerTask);
    expect(parseLabels(["x".repeat(100)], LIMITS.label, 10)[0]).toHaveLength(LIMITS.label);
  });
  it("drops empties and non-arrays", () => {
    expect(parseLabels(["", "  ", null, "​"], 24, 10)).toEqual([]);
    expect(parseLabels("bug", 24, 10)).toEqual([]);
    expect(parseLabels(undefined, 24, 10)).toEqual([]);
  });
});

describe("parseUuidList", () => {
  it("returns distinct lower-cased uuids", () => {
    expect(parseUuidList([U1, U1.toUpperCase(), U2], 10)).toEqual([U1, U2]);
    expect(parseUuidList([], 10)).toEqual([]);
  });
  it("null for non-arrays or any junk entry", () => {
    expect(parseUuidList(U1, 10)).toBeNull();
    expect(parseUuidList([U1, "x"], 10)).toBeNull();
    expect(parseUuidList([U1, 5], 10)).toBeNull();
  });
  it("allows exactly maxCount distinct ids, null beyond", () => {
    expect(parseUuidList([U1, U2], 2)).toEqual([U1, U2]);
    expect(parseUuidList([U1, U2], 1)).toBeNull();
    // duplicates don't count towards the cap
    expect(parseUuidList([U1, U1, U1], 1)).toEqual([U1]);
  });
});

describe("parseNumber", () => {
  it("rounds to 2 decimals inside [min, max]", () => {
    expect(parseNumber("2.345", 0, 10)).toBe(2.35);
    expect(parseNumber(7, 0, 10)).toBe(7);
    expect(parseNumber(0, 0, 10)).toBe(0);
    expect(parseNumber(10, 0, 10)).toBe(10);
  });
  it("null for empty, out of range or non-finite", () => {
    expect(parseNumber(null, 0, 10)).toBeNull();
    expect(parseNumber("", 0, 10)).toBeNull();
    expect(parseNumber(-0.01, 0, 10)).toBeNull();
    expect(parseNumber(10.01, 0, 10)).toBeNull();
    expect(parseNumber("abc", 0, 10)).toBeNull();
    expect(parseNumber("Infinity", 0, Infinity)).toBeNull();
    expect(parseNumber(Number.NaN, 0, 10)).toBeNull();
  });
});

describe("cleanUrl", () => {
  it("accepts http(s) and normalises", () => {
    expect(cleanUrl("https://play.google.com/store/apps/details?id=com.x")).toBe("https://play.google.com/store/apps/details?id=com.x");
    expect(cleanUrl("  HTTPS://Example.COM  ")).toBe("https://example.com/");
    expect(cleanUrl("http://example.com/a b")).toBe("http://example.com/a%20b");
  });
  it("rejects other schemes and junk", () => {
    expect(cleanUrl("javascript:alert(1)")).toBeNull();
    expect(cleanUrl("JaVaScRiPt:alert(1)")).toBeNull();
    expect(cleanUrl("data:text/html,<script>")).toBeNull();
    expect(cleanUrl("file:///etc/passwd")).toBeNull();
    expect(cleanUrl("ftp://x.com")).toBeNull();
    expect(cleanUrl("example.com")).toBeNull();
    expect(cleanUrl("")).toBeNull();
    expect(cleanUrl(null)).toBeNull();
  });
  it("hides a javascript: URL behind invisible characters? still rejected", () => {
    expect(cleanUrl("​javascript:alert(1)")).toBeNull();
  });
  it("caps before parsing", () => {
    expect(cleanUrl(`https://x.com/${"a".repeat(1000)}`, 30)).toBe(`https://x.com/${"a".repeat(16)}`);
  });
});

describe("isPackageId", () => {
  it.each([
    ["com.example.app", true],
    ["com.Example_1.app2", true],
    ["a.b", true],
    ["com", false],
    ["1com.example", false],
    ["com..example", false],
    ["com.example.", false],
    ["com.ex-ample", false],
    ["com.example app", false],
    [`a.${"b".repeat(148)}`, true],
    [`a.${"b".repeat(149)}`, false],
  ])("%s -> %s", (s, ok) => {
    expect(isPackageId(s)).toBe(ok);
  });
});

describe("error-code helpers", () => {
  it("isUniqueViolation / isNoData read the Postgres code", () => {
    expect(isUniqueViolation({ code: "23505" })).toBe(true);
    expect(isUniqueViolation({ code: "23503" })).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation(undefined)).toBe(false);
    expect(isNoData({ code: "P0002" })).toBe(true);
    expect(isNoData(new Error("x"))).toBe(false);
  });
});
