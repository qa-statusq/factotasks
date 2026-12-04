import { describe, expect, it } from "vitest";
import { cleanDrafts, audioPart, type DraftContext } from "@/lib/task-drafts";

const ctx: DraftContext = { people: ["Yash Parmar", "Kishan Vekariya"], apps: ["InOut X factoHR Admin", "factoHR ESS"], today: "2026-12-03", meetingTitle: "Weekly" };

describe("cleanDrafts", () => {
  it("keeps only names and apps from the lists, real future dates, and tidy titles", () => {
    const out = cleanDrafts(
      {
        tasks: [
          { title: "  add offline punching in InOut.  ", description: "Sync when online.", heard: "inout ma offline punching", owner: "yash parmar", app: "inout x factohr admin", due: "2026-12-04", type: "feature", kind: "app" },
          { title: "Compare liveness", description: "", heard: "", owner: "Ramesh", app: "Some App", due: "2026-11-01", type: "research", kind: "app" },
          { title: "Check report", description: "", heard: "", owner: null, app: null, due: "Friday", type: "nonsense" },
        ],
      },
      ctx,
    );
    expect(out).toHaveLength(3);
    expect(out[0]).toEqual({ title: "Add offline punching in InOut", description: "Sync when online.", heard: "inout ma offline punching", owner: "Yash Parmar", app: "InOut X factoHR Admin", due: "2026-12-04", type: "feature", kind: "app" });
    // Not in the lists, a past date — and an app task needs an app from the list, so it is general.
    expect(out[1]).toMatchObject({ owner: null, app: null, due: null, type: "research", kind: "general" });
    expect(out[2]).toMatchObject({ type: "feature", kind: "general" }); // an unknown type falls back
    expect(out[2].due).toBeNull(); // not a date
  });

  it("drops rows without a title, bounds sizes, and survives junk", () => {
    expect(cleanDrafts(null, ctx)).toEqual([]);
    expect(cleanDrafts({ tasks: "x" }, ctx)).toEqual([]);
    const out = cleanDrafts({ tasks: [{ title: "" }, 5, { title: "x".repeat(500), description: "d".repeat(5000), heard: "h".repeat(500) }] }, ctx);
    expect(out).toHaveLength(1);
    expect(out[0].title.length).toBeLessThanOrEqual(160);
    expect(out[0].description.length).toBeLessThanOrEqual(2000);
    expect(out[0].heard.length).toBeLessThanOrEqual(240);
    expect(cleanDrafts({ tasks: Array.from({ length: 60 }, (_, i) => ({ title: `T${i}` })) }, ctx)).toHaveLength(40);
  });
});

describe("audioPart", () => {
  it("refuses empty or unknown audio, passes Safari's MP4 through", async () => {
    expect(await audioPart(new Uint8Array(), "audio/webm")).toBeNull();
    expect(await audioPart(new Uint8Array([1, 2, 3]), "video/x-foo")).toBeNull();
    expect(await audioPart(new Uint8Array([1, 2, 3]), "audio/webm;codecs=opus")).toBeNull(); // not WebM inside
    expect(await audioPart(new Uint8Array([1, 2, 3]), "audio/mp4")).toEqual({ inline_data: { mime_type: "audio/mp4", data: "AQID" } });
  });
});
