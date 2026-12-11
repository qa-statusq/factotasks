import { describe, it, expect } from "vitest";
import { parseZohoIds, zohoIdOf, zohoIdsIn, zohoQuery } from "@/lib/zoho";

describe("Zoho task IDs", () => {
  it("keeps the ID from a typed key or a pasted link", () => {
    expect(zohoIdOf(" fh-t245 ")).toBe("FH-T245");
    expect(zohoIdOf("https://projects.zoho.in/portal/x#taskdetail/123/456/FH-T245")).toBe("FH-T245");
    expect(zohoIdOf("https://projects.zoho.in/portal/x#taskdetail/1234567/88776655443322")).toBe("88776655443322");
    expect(zohoIdOf("12345")).toBe("12345");
    expect(zohoIdOf("not an id!")).toBeNull();
  });
  it("parses lists, drops repeats, refuses junk and more than 10", () => {
    expect(parseZohoIds("FH-T1, fh-t1, FH-T2")).toEqual({ ids: ["FH-T1", "FH-T2"] });
    expect(parseZohoIds([])).toEqual({ ids: [] });
    expect("error" in parseZohoIds(["ok", "bad id!"])).toBe(true);
    expect("error" in parseZohoIds(Array.from({ length: 11 }, (_, i) => `FH-T${i}`))).toBe(true);
  });
  it("finds IDs in free text but never our own T-numbers", () => {
    expect(zohoIdsIn("Fix login crash (Zoho FH-T245), see T-412")).toEqual(["FH-T245"]);
    expect(zohoIdsIn("zoho id: 99887766 please")).toEqual(["99887766"]);
    expect(zohoIdsIn("T-412 and #413")).toEqual([]);
  });
  it("a search that is just a key", () => {
    expect(zohoQuery("fh-t245")).toBe("FH-T245");
    expect(zohoQuery("zoho FH-T9")).toBe("FH-T9");
    expect(zohoQuery("T-245")).toBeNull();
    expect(zohoQuery("login crash")).toBeNull();
  });
});
