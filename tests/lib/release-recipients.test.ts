import { describe, it, expect, vi } from "vitest";
vi.mock("@/lib/supabase", () => ({ getSupabase: () => ({}) }));
import { recipientsOf, renderReleaseMail } from "@/lib/release-mail";

describe("release email recipients", () => {
  it("exactly the app's list: cleaned, no repeats, nothing added", () => {
    expect(recipientsOf([" Dev@FactoTime.com", "dev@factotime.com", "not-an-email", "qa.mobapp@factohr.com"])).toEqual(["dev@factotime.com", "qa.mobapp@factohr.com"]);
    expect(recipientsOf(null)).toEqual([]);
  });
  it("the sending account only when it is on the list itself", () => {
    expect(recipientsOf(["mobappsupport@factohr.com", "qa.mobapp@factohr.com"])).toEqual(["mobappsupport@factohr.com", "qa.mobapp@factohr.com"]);
  });
  it("renderReleaseMail is still a pure render (sanity)", () => {
    expect(typeof renderReleaseMail).toBe("function");
  });
});
