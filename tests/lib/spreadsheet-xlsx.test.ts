// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { zipSync } from "fflate";
import { MAX_COLS, parseXlsx } from "@/lib/spreadsheet";

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

function xlsx(parts: Record<string, string>): Uint8Array {
  return zipSync(Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, Uint8Array.from(Buffer.from(v, "utf8"))])));
}

const workbook = (sheets: [name: string, rid: string][], pr = "") =>
  `<?xml version="1.0"?><workbook ${NS}>${pr}<sheets>${sheets.map(([n, r], i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="${r}"/>`).join("")}</sheets></workbook>`;
const rels = (map: [rid: string, target: string][]) =>
  `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${map.map(([id, t]) => `<Relationship Id="${id}" Type="x" Target="${t}"/>`).join("")}</Relationships>`;
const sheet = (cells: string, extra = "") => `<?xml version="1.0"?><worksheet ${NS}>${extra}<sheetData><row>${cells}</row></sheetData></worksheet>`;

const styles = `<?xml version="1.0"?><styleSheet ${NS}>
  <numFmts>
    <numFmt numFmtId="164" formatCode="0.00%"/>
    <numFmt numFmtId="165" formatCode="h:mm"/>
    <numFmt numFmtId="166" formatCode="dd/mm/yyyy hh:mm"/>
    <numFmt numFmtId="167" formatCode="&quot;Rs&quot; #,##0"/>
  </numFmts>
  <cellXfs>
    <xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="4"/><xf numFmtId="165"/><xf numFmtId="166"/><xf numFmtId="167"/><xf numFmtId="3"/>
  </cellXfs></styleSheet>`;

const shared = `<?xml version="1.0"?><sst ${NS}><si><t>Name</t></si><si><r><t>Hel</t></r><r><t>lo</t></r></si></sst>`;

describe("parseXlsx", () => {
  const book = () =>
    xlsx({
      "xl/workbook.xml": workbook([
        ["Data", "rId1"],
        ["Second", "rId2"],
      ]),
      "xl/_rels/workbook.xml.rels": rels([
        ["rId1", "worksheets/sheet1.xml"],
        ["rId2", "/xl/worksheets/other.xml"],
      ]),
      "xl/sharedStrings.xml": shared,
      "xl/styles.xml": styles,
      "xl/worksheets/sheet1.xml": sheet(
        [
          '<c r="A1" t="s"><v>0</v></c>',
          '<c r="B1" t="s"><v>1</v></c>',
          '<c r="C1" t="inlineStr"><is><t>inline</t></is></c>',
          '<c r="D1" t="b"><v>1</v></c>',
          '<c r="E1" t="str"><f>A1</f><v>formula text</v></c>',
          '<c r="F1" t="e"><v>#DIV/0!</v></c>',
          '<c r="A2"><v>42</v></c>',
          '<c r="B2"><v>0.30000000000000004</v></c>',
          '<c r="C2" s="1"><v>46346</v></c>',
          '<c r="D2" s="2"><v>0.1234</v></c>',
          '<c r="E2" s="3"><v>1234567.891</v></c>',
          '<c r="F2" s="4"><v>0.75</v></c>',
          '<c r="G2" s="5"><v>46346.5</v></c>',
          '<c r="H2" s="6"><v>2500</v></c>',
          '<c r="BC12"><v>7</v></c>',
          '<c r="A3"><v></v></c>',
        ].join(""),
        '<cols><col min="1" max="2" width="20"/><col min="3" max="3" width="0"/></cols>',
      ),
      "xl/worksheets/other.xml": sheet('<c r="A1"><v>1</v></c>'),
    });

  it("reads every sheet by its workbook name and relationship", () => {
    const sheets = parseXlsx(book());
    expect(sheets.map((s) => s.name)).toEqual(["Data", "Second"]);
    expect(sheets[1].rows).toEqual([["1"]]);
  });

  it("shared strings (rich runs joined), inline strings, booleans, formula results, errors", () => {
    const [s] = parseXlsx(book());
    expect(s.rows[0]).toEqual(["Name", "Hello", "inline", "TRUE", "formula text", "#DIV/0!"]);
  });

  it("numbers with their formats; dates by style", () => {
    const [s] = parseXlsx(book());
    expect(s.rows[1]).toEqual(["42", "0.3", "20 Nov 2026", "12.34%", "12,34,567.89", "18:00", "20 Nov 2026, 12:00", expect.stringMatching(/^Rs.?2,500$|^2,500$/)]);
    // numbers right-align; dates don't
    expect(s.numeric.has("1:0")).toBe(true);
    expect(s.numeric.has("1:2")).toBe(false);
    expect(s.numeric.has("1:3")).toBe(true);
  });

  it("places cells by A1 reference (BC12 -> row 11, col 54) and sizes the grid", () => {
    const [s] = parseXlsx(book());
    expect(s.rows[11][54]).toBe("7");
    expect(s.rows).toHaveLength(12);
    expect(s.cols).toBe(55);
    expect(s.rows[2]).toEqual([]); // empty cells are skipped
  });

  it("column widths where the file gives them", () => {
    const [s] = parseXlsx(book());
    expect(s.widths[0]).toBe(20);
    expect(s.widths[1]).toBe(20);
    expect(s.widths[2]).toBeUndefined();
  });

  it("the 1904 date system", () => {
    const b = xlsx({
      "xl/workbook.xml": workbook([["S", "rId1"]], '<workbookPr date1904="1"/>'),
      "xl/_rels/workbook.xml.rels": rels([["rId1", "worksheets/sheet1.xml"]]),
      "xl/styles.xml": styles,
      "xl/worksheets/sheet1.xml": sheet('<c r="A1" s="1"><v>44884</v></c>'),
    });
    expect(parseXlsx(b)[0].rows[0][0]).toBe("20 Nov 2026");
  });

  it("falls back to sheetN.xml without relationships; skips missing parts", () => {
    const b = xlsx({
      "xl/workbook.xml": workbook([
        ["One", "rId1"],
        ["Missing", "rId9"],
      ]),
      "xl/worksheets/sheet1.xml": sheet('<c r="A1" t="inlineStr"><is><t>x</t></is></c>'),
    });
    const out = parseXlsx(b);
    expect(out.map((s) => s.name)).toEqual(["One"]);
    expect(out[0].rows).toEqual([["x"]]);
  });

  it("caps columns and flags the sheet as truncated", () => {
    const b = xlsx({
      "xl/workbook.xml": workbook([["S", "rId1"]]),
      "xl/worksheets/sheet1.xml": sheet('<c r="A1"><v>1</v></c><c r="ZZ1"><v>2</v></c><c r="A20001"><v>3</v></c>'),
    });
    const [s] = parseXlsx(b);
    expect(s.truncated).toBe(true);
    expect(s.cols).toBeLessThanOrEqual(MAX_COLS);
    expect(s.rows).toEqual([["1"]]);
  });

  it("throws for a zip that isn't a workbook, or a workbook without sheets", () => {
    expect(() => parseXlsx(xlsx({ "word/document.xml": "<w/>" }))).toThrow("Not a spreadsheet");
    expect(() => parseXlsx(xlsx({ "xl/workbook.xml": workbook([]) }))).toThrow("No sheets");
    expect(() => parseXlsx(new Uint8Array([1, 2, 3]))).toThrow();
  });
});
