import { describe, expect, it } from "vitest";
import { decisionMoment, decisionsOf } from "@/lib/decisions";

const topics = [
  { at: 30, topic: "Login screen redesign", said: "New login screen with OTP" },
  { at: 610.7, topic: "iOS 14 support", said: "Dropping support for iOS 14 in the next release because few users remain" },
  { at: 1200, topic: "Play Store listing", said: "Gujarati and Hindi translations for the listing" },
];

describe("decisionMoment", () => {
  it("finds the part of the recording where the decision was discussed", () => {
    expect(decisionMoment("Support for iOS 14 will be dropped from the next release.", topics)).toBe(610);
  });
  it("gives null rather than a guess when nothing really matches", () => {
    expect(decisionMoment("Salary day moves to the 5th.", topics)).toBeNull();
    expect(decisionMoment("Anything", null)).toBeNull();
  });
});

describe("decisionsOf", () => {
  it("keeps only decisions, once each, with a full stop", () => {
    const items = [
      { kind: "task", text: "Add OTP to login" },
      { kind: "decision", text: "Rotational shift will not be added for now", app: "InOut" },
      { kind: "decision", text: "rotational shift will not be added for now" },
      { kind: "decision", text: "  " },
    ];
    const out = decisionsOf("11111111-2222-3333-4444-555555555555", items, null, null);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ text: "Rotational shift will not be added for now.", app: "InOut", at: null });
  });
});
