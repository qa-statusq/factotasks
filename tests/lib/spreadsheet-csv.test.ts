import { describe, expect, it } from "vitest";
import { MAX_COLS, MAX_ROWS, parseCsv } from "@/lib/spreadsheet";

describe("parseCsv", () => {
  it("parses a simple comma file", () => {
    const s = parseCsv("name,qty\napple,3\npear,10\n");
    expect(s.rows).toEqual([
      ["name", "qty"],
      ["apple", "3"],
      ["pear", "10"],
    ]);
    expect(s.cols).toBe(2);
    expect(s.truncated).toBe(false);
    expect(s.name).toBe("Sheet1");
    expect([...s.numeric].sort()).toEqual(["1:1", "2:1"]);
  });

  it("guesses ; and tab separators", () => {
    expect(parseCsv("a;b;c\n1;2;3").rows).toEqual([["a", "b", "c"], ["1", "2", "3"]]);
    expect(parseCsv("a\tb\n1\t2").rows).toEqual([["a", "b"], ["1", "2"]]);
    // commas inside values don't win over the real separator when ; is more common
    expect(parseCsv("x;y;z\n1,5;2,5;3").rows[1]).toEqual(["1,5", "2,5", "3"]);
  });

  it("RFC 4180 quoting: separators, escaped quotes and line breaks inside quotes", () => {
    const s = parseCsv('id,text\n1,"hello, world"\n2,"say ""hi"""\n3,"two\nlines"\n');
    expect(s.rows).toEqual([
      ["id", "text"],
      ["1", "hello, world"],
      ["2", 'say "hi"'],
      ["3", "two\nlines"],
    ]);
  });

  it("CRLF, lone CR, BOM, no trailing newline", () => {
    expect(parseCsv("﻿a,b\r\n1,2\r3,4").rows).toEqual([["a", "b"], ["1", "2"], ["3", "4"]]);
  });

  it("keeps empty fields and blank lines as rows", () => {
    expect(parseCsv("a,,c\n\n,b,").rows).toEqual([["a", "", "c"], [""], ["", "b", ""]]);
  });

  it("empty input is an empty sheet", () => {
    const s = parseCsv("");
    expect(s.rows).toEqual([]);
    expect(s.cols).toBe(0);
  });

  it.each([
    ["42", true],
    [" 42 ", true],
    ["-3", true],
    ["1,234.50", true],
    ["0.5", true],
    [".5", true],
    ["12%", true],
    ["1e5", true],
    ["-2.5E-3", true],
    ["abc", false],
    ["12abc", false],
    ["1.2.3", false],
    ["", false],
    ["--1", false],
  ])("numeric(%j) = %s", (v, num) => {
    expect(parseCsv(`h\n"${v}"`).numeric.has("1:0")).toBe(num);
  });

  it("caps columns at MAX_COLS", () => {
    const wide = Array.from({ length: MAX_COLS + 50 }, (_, i) => `c${i}`).join(",");
    const s = parseCsv(wide);
    expect(s.cols).toBe(MAX_COLS);
    expect(s.rows[0]).toHaveLength(MAX_COLS);
    expect(s.truncated).toBe(true);
  });

  it("caps rows at MAX_ROWS (and says so only when more followed)", () => {
    const exactly = "1\n".repeat(MAX_ROWS);
    const a = parseCsv(exactly);
    expect(a.rows).toHaveLength(MAX_ROWS);
    expect(a.truncated).toBe(false);
    const more = "1\n".repeat(MAX_ROWS + 5);
    const b = parseCsv(more);
    expect(b.rows).toHaveLength(MAX_ROWS);
    expect(b.truncated).toBe(true);
  });

  it("an unterminated quote swallows the rest of the file as one field", () => {
    expect(parseCsv('a,"b\nc,d').rows).toEqual([["a", "b\nc,d"]]);
  });
});
