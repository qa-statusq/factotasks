import { describe, expect, it } from "vitest";
import { cleanClipAsk, clipLength, pointEnd } from "@/lib/clip-rules";
import { clipsMissing } from "@/lib/clips";
import { flatBody, momentBody, momentIn } from "@/lib/chat/moment";

const ID = "2b0c1c1e-1111-4222-8333-444455556666";
const ORIGIN = "https://panel.example.com";

describe("a recording moment in a chat message", () => {
  it("comes back out as it went in, with and without a note", () => {
    for (const note of ["", "Please watch this part\nbefore Monday"]) {
      const body = momentBody({ note, title: "Data migration script", recordingId: ID, at: 594, to: 626 }, ORIGIN);
      expect(momentIn(body)).toEqual({ note, title: "Data migration script", recordingId: ID, at: 594, to: 626 });
    }
  });
  it("reads a plainly pasted recording link too, and nothing else", () => {
    expect(momentIn(`${ORIGIN}/recordings?play=${ID}&t=30`)).toMatchObject({ title: "Recording", at: 30, to: null, note: "" });
    expect(momentIn(`${ORIGIN}/recordings?play=${ID}`)).toMatchObject({ at: 0, whole: true });
    expect(momentIn(`${ORIGIN}/recordings?play=${ID}&t=0`)?.whole).toBeUndefined();
    expect(momentIn(`${ORIGIN}/recordings?play=nope`)).toBeNull();
    expect(momentIn(`${ORIGIN}/recordings?play=${ID}&t=30 what do you think?`)).toBeNull();
    expect(momentIn("▶ just text")).toBeNull();
  });
  it("carries the whole recording without a time", () => {
    const m = { note: "For those who missed it", title: "Weekly meeting", recordingId: ID, at: 0, to: null, whole: true };
    const body = momentBody(m, ORIGIN);
    expect(body.endsWith(`?play=${ID}`)).toBe(true);
    expect(momentIn(body)).toEqual(m);
    expect(flatBody(body)).toBe("For those who missed it ▶ Weekly meeting");
  });
  it("shows without its address in lists and notifications, even cut short", () => {
    const body = momentBody({ note: "See this", title: "Data migration", recordingId: ID, at: 5, to: 40 }, ORIGIN);
    expect(flatBody(body)).toBe("See this ▶ Data migration");
    expect(flatBody(body.slice(0, body.length - 20))).toBe("See this ▶ Data migration");
    expect(flatBody(`${ORIGIN}/recordings?play=${ID}`)).toBe("▶ Recording");
    expect(flatBody("Lots  of\nspaces and sss")).toBe("Lots of spaces and sss");
  });
});

describe("a public clip", () => {
  const ok = { title: " The  decision ", from: 594, to: 660, days: 30 };
  it("accepts a sensible part and cleans the title", () => {
    expect(cleanClipAsk(ok, 3600)).toEqual({ title: "The decision", from: 594, to: 660, days: 30, whole: false });
    expect(cleanClipAsk({ ...ok, days: 0 }, null)).toMatchObject({ days: 0 });
  });
  it.each([
    ["no title", { ...ok, title: " " }],
    ["backwards", { ...ok, to: 500 }],
    ["too short", { ...ok, to: 595 }],
    ["over 5 minutes", { ...ok, to: 594 + 302 }],
    ["before the start", { ...ok, from: -1 }],
    ["not numbers", { ...ok, from: "594" }],
    ["odd length of time", { ...ok, days: 9999 }],
    ["nothing", null],
  ])("refuses %s", (_n, v) => expect(typeof cleanClipAsk(v, 3600)).toBe("string"));
  it("takes the whole recording at its own length, whatever part is sent along", () => {
    expect(cleanClipAsk({ ...ok, whole: true }, 4080.6)).toEqual({ title: "The decision", from: 0, to: 4080, days: 30, whole: true });
    expect(typeof cleanClipAsk({ ...ok, whole: true, title: "" }, 4080)).toBe("string");
    expect(typeof cleanClipAsk({ ...ok, whole: true, days: 5 }, 4080)).toBe("string");
    // Only a plain true: anything else is a part.
    expect(cleanClipAsk({ ...ok, whole: "true" }, 3600)).toMatchObject({ whole: false, to: 660 });
  });
  it("refuses a part past the end", () => expect(typeof cleanClipAsk(ok, 600)).toBe("string"));
  it("says lengths in words", () => {
    expect(clipLength(1)).toBe("1 second");
    expect(clipLength(66)).toBe("1 min 6 sec");
    expect(clipLength(300)).toBe("5 min");
    expect(clipLength(2520)).toBe("42 min");
    expect(clipLength(4080)).toBe("1 hr 8 min");
    expect(clipLength(3590)).toBe("1 hr");
  });
  it("knows the table that isn't there yet from other failures", () => {
    expect(clipsMissing({ code: "PGRST205" })).toBe(true);
    expect(clipsMissing({ code: "57014", message: "timeout on recording_clips" })).toBe(false);
  });
});

describe("where a shared point ends", () => {
  const points = [42, 594, 626, 1206];
  it("is where the next point starts", () => {
    expect(pointEnd(points, 594, 2280)).toBe(626);
    expect(pointEnd([626, 42, 594], 42, 2280)).toBe(342); // five minutes at most
    expect(pointEnd(points, 624, 2280)).toBe(924); // the next one starts right now: on to the one after
  });
  it("never passes the end of the recording", () => {
    expect(pointEnd(points, 1206, 1250)).toBe(1250);
    expect(pointEnd([], 100, 2280)).toBe(160);
    expect(pointEnd([], 100, 120)).toBe(120);
    expect(pointEnd([], 100, null)).toBe(160);
    expect(pointEnd(points, 594, 594)).toBeGreaterThan(594);
  });
});
