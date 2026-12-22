import { describe, expect, it } from "vitest";
import { heardOwners, heardSpeaker, readItem, saidName, withoutOwner } from "@/lib/transcript/owners";

describe("who an action item is for", () => {
  it("keeps an owner only when the quoted words name them", () => {
    expect(heardOwners("Asha Patel", "Ashaben, tame joi lejo")).toBe("Asha Patel");
    expect(heardOwners("Asha Patel", "I will do it")).toBeNull();
    expect(heardOwners("Asha Patel", null)).toBeNull();
    expect(heardOwners("Asha Patel, Ravi Shah", "Ravi will check")).toBe("Ravi Shah");
  });
  it("forgives one letter in a longer name, never in a short one", () => {
    expect(saidName("kashis kari deshe", "Kashish Shah")).toBe(true);
    expect(saidName("Jai will do it", "Jay Joshi")).toBe(false);
  });
  it("takes the owner out of the sentence", () => {
    expect(withoutOwner("Asha Patel will release the update and monitor sessions.", "Asha Patel")).toBe("Release the update and monitor sessions.");
    expect(withoutOwner("Asha and Ravi need to test the login. Asha will then report it.", "Asha Patel, Ravi Shah")).toBe("Test the login. Report it.");
    expect(withoutOwner("Tell Asha Patel about the release.", "Asha Patel")).toBe("Tell Asha Patel about the release.");
    expect(withoutOwner("Asha will not be added to the group.", "Asha Patel")).toBe("Asha will not be added to the group.");
  });
  it("an item saved before the quote existed shows no owner", () => {
    expect(readItem({ text: "Asha Patel will follow up with support.", owner: "Asha Patel" })).toMatchObject({ text: "Follow up with support.", owner: null });
  });
  it("a speaker is only a form of address, never a guessed name", () => {
    expect(heardSpeaker("Sir")).toBe("Sir");
    expect(heardSpeaker("Asha Patel")).toBeNull();
    expect(heardSpeaker(null)).toBeNull();
  });
});
