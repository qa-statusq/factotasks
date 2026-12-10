import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase", () => ({ getSupabase: () => ({}) }));
import { clockSeconds } from "@/lib/transcript/run";

describe("clockSeconds", () => {
  it("reads the times the AI writes", () => {
    expect(clockSeconds("12:34")).toBe(754);
    expect(clockSeconds("1:02:03")).toBe(3723);
    expect(clockSeconds("00:05.5")).toBe(5);
    expect(clockSeconds(90)).toBe(90);
    expect(clockSeconds("90")).toBe(90);
    expect(clockSeconds("soon")).toBeNull();
    expect(clockSeconds(null)).toBeNull();
  });
});
