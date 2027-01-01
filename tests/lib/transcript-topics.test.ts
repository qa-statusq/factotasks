import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase", () => ({ getSupabase: () => ({}) }));
import { busyWaitSec, clockSeconds, mergeSame, partsAtOnce, skippedThrough } from "@/lib/transcript/run";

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

describe("mergeSame", () => {
  const t = (text: string, extra = {}) => ({ kind: "task" as const, text, app: null, owner: null, due: null, ...extra });
  const items = [t("Get the price"), t("Get the price of Attendo", { description: "From the BD team." }), { ...t("Price stays"), kind: "decision" as const }, t("Get price", { due: "Friday" }), t("Hide fields")];
  it("repeats become one, with what the others knew; the rest stays in order", () => {
    const out = mergeSame(items, { groups: [{ keep: 2, same: [1, 4, 3] }] });
    expect(out.map((x) => x.text)).toEqual(["Get the price of Attendo", "Price stays", "Hide fields"]);
    expect(out[0]).toMatchObject({ due: "Friday", description: "From the BD team." });
  });
  it("a bad answer loses nothing", () => {
    for (const raw of [null, {}, { groups: [{ keep: 99, same: [1] }, { keep: 1, same: [1, 77] }, null] }]) expect(mergeSame(items, raw)).toHaveLength(5);
    const many = Array.from({ length: 9 }, (_, i) => t(`P${i}`));
    expect(mergeSame(many, { groups: [{ keep: 1, same: [2, 3, 4, 5, 6, 7, 8, 9] }] })).toHaveLength(9);
  });
});

it("a crowded AI service: fewer parts at once, longer waits", () => {
  expect([1, 2, 3, 9].map(partsAtOnce)).toEqual([4, 2, 1, 1]);
  expect([1, 2, 3, 4, 5, 9].map(busyWaitSec)).toEqual([45, 90, 180, 360, 600, 600]);
});

it("skippedThrough: too little written down, or talk without a single point", () => {
  const heard = (words: number) => ({ heard: [Array(words).fill("w").join(" ")] });
  expect(skippedThrough(heard(400), 5, 4)).toBe(false);
  expect(skippedThrough(heard(60), 5, 4)).toBe(true);
  expect(skippedThrough(heard(400), 0, 4)).toBe(true);
  expect(skippedThrough(heard(5), 0, 4)).toBe(false); // silence
  expect(skippedThrough(heard(5), 1, 1)).toBe(false); // a short last part
});
