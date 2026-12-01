import { describe, expect, it } from "vitest";
import { NAME_MAX, cleanName, displayName, nameInitials } from "@/lib/name";

describe("cleanName", () => {
  it("trims and collapses whitespace; controls separate words", () => {
    expect(cleanName("  Ravi \t  Shah ")).toBe("Ravi Shah");
    expect(cleanName("Ravi\nShah")).toBe("Ravi Shah");
    expect(cleanName("Ravi\u0000Shah")).toBe("Ravi Shah");
  });
  it("strips invisible / bidi characters (spoofing)", () => {
    expect(cleanName("‮nimda")).toBe("nimda");
    expect(cleanName("Ra​vi﻿")).toBe("Ravi");
    expect(cleanName("A⁧B⁩")).toBe("AB");
  });
  it("keeps ZWJ / ZWNJ (load-bearing in Indic scripts and emoji)", () => {
    expect(cleanName("क्‍ष")).toBe("क्‍ष");
    expect(cleanName("\u{1F468}‍\u{1F4BB} Dev")).toBe("\u{1F468}‍\u{1F4BB} Dev");
  });
  it("a name of only blank glyphs / joiners is empty", () => {
    expect(cleanName("ㅤ")).toBe("");
    expect(cleanName("⠀⠀")).toBe("");
    expect(cleanName("‍‌")).toBe("");
    expect(cleanName("᠎")).toBe("");
    expect(cleanName("   ")).toBe("");
  });
  it("caps at NAME_MAX without leaving half an emoji", () => {
    expect(cleanName("a".repeat(200))).toHaveLength(NAME_MAX);
    expect(cleanName(`${"a".repeat(NAME_MAX - 1)}\u{1F600}`)).toBe("a".repeat(NAME_MAX - 1));
  });
  it("nullish / non-string input", () => {
    expect(cleanName(null)).toBe("");
    expect(cleanName(undefined)).toBe("");
    expect(cleanName(42)).toBe("42");
  });
  it("keeps markup-looking text verbatim (rendering escapes it)", () => {
    expect(cleanName("<b>Ravi</b>")).toBe("<b>Ravi</b>");
  });
});

describe("displayName", () => {
  it("joins first and last", () => {
    expect(displayName("Ravi", "Shah")).toBe("Ravi Shah");
    expect(displayName(" Ravi ", null)).toBe("Ravi");
    expect(displayName(null, "Shah")).toBe("Shah");
  });
  it("null when no name", () => {
    expect(displayName()).toBeNull();
    expect(displayName("", "  ")).toBeNull();
  });
});

describe("nameInitials", () => {
  it("first + last initials, upper-cased", () => {
    expect(nameInitials("ravi", "shah")).toBe("RS");
    expect(nameInitials("Ravi", null)).toBe("R");
  });
  it("falls back to the email, then '?'", () => {
    expect(nameInitials(null, null, "neel@x.com")).toBe("N");
    expect(nameInitials("", "", "")).toBe("?");
    expect(nameInitials()).toBe("?");
  });
  it("is code-point safe (never half an emoji)", () => {
    expect(nameInitials("\u{1F600}x", "\u{1F680}")).toBe("\u{1F600}\u{1F680}");
  });
});
