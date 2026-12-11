import { describe, expect, it } from "vitest";
import { renderReleaseMail, isEmail, type ReleaseMailData } from "@/lib/release-mail";

const base: ReleaseMailData = {
  app: "InOut X factoHR Admin",
  version: "3.4.1",
  build: "341",
  platform: "android",
  markedAt: "2026-12-11T11:02:00Z", // 4:32 PM IST
  releasedAt: "2026-12-11T11:02:00Z",
  storeUrl: "https://play.google.com/store/apps/details?id=com.example",
  notes: ["Jio users now receive the login OTP without delay."],
  tasks: [
    { number: 421, title: "Login OTP not reaching Jio numbers", type: "bug" },
    { number: 412, title: "Offline punching <sync>", type: "feature" },
    { number: 440, title: "Store listing video", type: "marketing" },
  ],
  previous: { version: "3.4.0", at: "2026-11-24T06:00:00Z" },
  workDays: 8,
  team: ["Yash Parmar", "Riya Shah"],
  to: ["a@versionsystems.com"],
};

describe("renderReleaseMail", () => {
  it("states the app, version, store and the exact time in IST", () => {
    const m = renderReleaseMail(base);
    expect(m.subject).toBe("InOut X factoHR Admin 3.4.1 is live on Android");
    expect(m.text).toContain("InOut X factoHR Admin 3.4.1 is live on Google Play");
    expect(m.text).toContain("Released on Friday, 11 December 2026 at 4:32 PM IST.");
    expect(m.html).toContain("Open in Google Play");
  });

  it("groups the tasks (features, fixes, other work) and escapes their text", () => {
    const m = renderReleaseMail(base);
    expect(m.text.indexOf("Features")).toBeLessThan(m.text.indexOf("Fixes"));
    expect(m.text.indexOf("Fixes")).toBeLessThan(m.text.indexOf("Other work"));
    expect(m.text).toContain("Included tasks (3)");
    expect(m.html).toContain("Offline punching &lt;sync&gt;");
    expect(m.html).not.toContain("<sync>");
  });

  it("shows previous version, development time and team; no link into the panel", () => {
    const m = renderReleaseMail(base);
    expect(m.text).toContain("Platform: Android (build 341)");
    expect(m.text).toContain("Previous version: 3.4.0, released 24 Nov 2026");
    expect(m.text).toContain("Development: 8 working days");
    expect(m.text).toContain("Team: Yash Parmar, Riya Shah");
    expect(m.html).not.toMatch(/hosted\.app\/(apps|releases|tasks)/);
  });

  it("names both days for a back-dated release and leaves out what is missing", () => {
    const m = renderReleaseMail({ ...base, releasedAt: "2026-12-09T06:00:00Z", notes: [], previous: null, workDays: null, team: [], storeUrl: null, build: null });
    expect(m.text).toContain("Released on Wednesday, 9 December 2026 (marked released on 11 Dec 2026 at 4:32 PM IST).");
    expect(m.text).not.toContain("What's new");
    expect(m.text).not.toContain("Previous version");
    expect(m.html).not.toContain("Open in");
  });

  it("marks a test email", () => {
    expect(renderReleaseMail(base, { test: true }).subject).toMatch(/^\[Test\] /);
  });

  it("plain header: green line, title and time; nothing to load but the logo, no animation", () => {
    const { html } = renderReleaseMail(base);
    expect(html).toContain("background:#1e8e3e");
    expect(html).toContain("is live on Google Play");
    expect(html).not.toMatch(/\.gif|@keyframes|animation:/);
    expect(html.match(/<img /g)?.length).toBe(1);
  });
});

describe("isEmail", () => {
  it("accepts plain addresses only", () => {
    expect(isEmail("qa@versionsystems.com")).toBe(true);
    expect(isEmail("Name <qa@x.com>")).toBe(false);
    expect(isEmail("qa@x")).toBe(false);
    expect(isEmail("a,b@x.com")).toBe(false);
  });
  it("Zoho: a 'Mark these done in Zoho' table only when tasks carry IDs; no 'not linked' line", () => {
    const none = renderReleaseMail(base);
    expect(none.html).not.toContain("Zoho");
    const withZ = renderReleaseMail({ ...base, tasks: [{ ...base.tasks[0], zoho: ["FH-T245"] }, ...base.tasks.slice(1)] });
    expect(withZ.html).toContain("Mark these done in Zoho");
    expect(withZ.html).toContain("FH-T245");
    expect(withZ.html).not.toMatch(/Not linked|For QA/i);
    expect(withZ.text).toContain(`FH-T245  —  T-${base.tasks[0].number}`);
  });
});
