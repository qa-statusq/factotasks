import { describe, expect, it } from "vitest";
import { cleanDrafts, audioPart, withTrailingOwners, type DraftContext } from "@/lib/task-drafts";

const ctx: DraftContext = { people: ["Yash Parmar", "Kishan Vekariya"], apps: ["InOut X factoHR Admin", "factoHR ESS"], today: "2026-12-03", meetingTitle: "Weekly" };

describe("cleanDrafts", () => {
  it("keeps only names and apps from the lists, real future dates, and tidy titles", () => {
    const out = cleanDrafts(
      {
        tasks: [
          { title: "  add offline punching in InOut.  ", description: "Sync when online.", heard: "inout ma offline punching", owners: ["yash parmar"], app: "inout x factohr admin", due: "2026-12-04", type: "feature", kind: "app" },
          { title: "Compare liveness", description: "", heard: "", owners: ["Ramesh"], app: "Some App", due: "2026-11-01", type: "research", kind: "app" },
          { title: "Check report", description: "", heard: "", owners: [], app: null, due: "Friday", type: "nonsense" },
        ],
      },
      ctx,
    );
    expect(out).toHaveLength(3);
    expect(out[0]).toEqual({ title: "Add offline punching in InOut", description: "Sync when online.", heard: "inout ma offline punching", owners: ["Yash Parmar"], app: "InOut X factoHR Admin", due: "2026-12-04", type: "feature", kind: "app" });
    // Not in the lists, a past date — and an app task needs an app from the list, so it is general.
    expect(out[1]).toMatchObject({ owners: [], app: null, due: null, type: "research", kind: "general" });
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

describe("several people on one task", () => {
  const team: DraftContext = { ...ctx, people: ["Sanket Santoki", "Kashish Shah", "Neel Pandya", "Neel Shah", "Yash Parmar"] };

  it("keeps every person the AI gave, from a list or one comma string, matched like the recordings", () => {
    const [a, b] = cleanDrafts(
      {
        tasks: [
          { title: "Fix login", owners: ["Sanket", "Kashishbhai", "Neel Pandya", "Sanket Santoki", "Ramesh"] },
          { title: "Check report", owner: "Sanket Santoki, Kashish Shah and Yash" },
        ],
      },
      team,
    );
    // "Sanket" / "Kashishbhai" → the only person with that first name; repeats and strangers dropped.
    expect(a.owners).toEqual(["Sanket Santoki", "Kashish Shah", "Neel Pandya"]);
    expect(b.owners).toEqual(["Sanket Santoki", "Kashish Shah", "Yash Parmar"]);
    // "Neel" alone could be two people: never guessed.
    expect(cleanDrafts({ tasks: [{ title: "X", owners: ["Neel"] }] }, team)[0].owners).toEqual([]);
  });

  it("adds the names written after a dash at the end of a notes line to that line's task", () => {
    const drafts = cleanDrafts(
      {
        tasks: [
          { title: "Fix the OTP issue on the InOut login screen", owners: ["Sanket Santoki"] },
          { title: "Add an overtime column to the Monthly Report", owners: [] },
        ],
      },
      team,
    );
    const notes = ["inout login otp issue fix karvano - Sanket, Kashish, Neel Pandya", "monthly report ma overtime column - Yash", "Monthly report - overtime column"].join("\n");
    const out = withTrailingOwners(drafts, notes, team.people);
    expect(out[0].owners).toEqual(["Sanket Santoki", "Kashish Shah", "Neel Pandya"]);
    expect(out[1].owners).toEqual(["Yash Parmar"]);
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

describe("drafts keep Zoho task IDs", () => {
  it("from the AI's list, or written in what was heard", async () => {
    const { cleanDrafts } = await import("@/lib/task-drafts");
    const ctx = { meetingTitle: "Weekly", today: "2026-12-11", people: [], apps: [] };
    const [a, b, c] = cleanDrafts({ tasks: [
      { title: "Fix crash", description: "", heard: "", owners: [], app: null, due: null, zoho_ids: ["fh-t245", "junk id!"], type: "bug", kind: "general" },
      { title: "Login copy", description: "", heard: "login text badlo, zoho FH-T9", owners: [], app: null, due: null, zoho_ids: [], type: "feature", kind: "general" },
      { title: "Plain", description: "", heard: "", owners: [], app: null, due: null, zoho_ids: [], type: "feature", kind: "general" },
    ] }, ctx as never);
    expect(a.zoho_ids).toEqual(["FH-T245"]);
    expect(b.zoho_ids).toEqual(["FH-T9"]);
    expect(c.zoho_ids).toBeUndefined();
  });
});
