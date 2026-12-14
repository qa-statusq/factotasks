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
    expect(m.text).toContain("Friday, 11 December 2026 · 4:32 PM IST");
    expect(m.html).toContain("Open in Google Play");
  });

  it("lists features, fixes, then other work, each with its tag, and escapes their text", () => {
    const m = renderReleaseMail(base);
    expect(m.text).toContain("T-412  Offline punching <sync>  [Feature]");
    expect(m.text.indexOf("T-412")).toBeLessThan(m.text.indexOf("T-421"));
    expect(m.text.indexOf("T-421")).toBeLessThan(m.text.indexOf("T-440"));
    expect(m.text).toContain("[Fix]");
    expect(m.text).toContain("[Marketing]");
    expect(m.text).toContain("Included tasks (3)");
    expect(m.html).toContain("Offline punching &lt;sync&gt;");
    expect(m.html).not.toContain("<sync>");
  });

  it("shows store, previous version, working days, task count and team; no link into the panel", () => {
    const m = renderReleaseMail(base);
    expect(m.text).toContain("Store: Google Play");
    expect(m.text).toContain("Previous version: 3.4.0");
    expect(m.text).toContain("Working days: 8 days");
    expect(m.text).toContain("Tasks: 3 shipped");
    expect(m.text).toContain("Team: Yash Parmar, Riya Shah");
    expect(m.html).not.toMatch(/hosted\.app\/(apps|releases|tasks)/);
  });

  it("shows when it went live on the store, not when the panel noticed it", () => {
    const m = renderReleaseMail({ ...base, releasedAt: "2026-12-14T10:15:08Z", markedAt: "2026-12-14T10:30:29Z" });
    expect(m.text).toContain("Monday, 14 December 2026 · 3:45 PM IST");
    expect(m.text).not.toContain("4:00 PM");
  });

  it("names both days for a back-dated release and leaves out what is missing", () => {
    const m = renderReleaseMail({ ...base, releasedAt: "2026-12-09T06:30:00Z", releasedExact: false, notes: [], previous: null, workDays: null, team: [], storeUrl: null, build: null });
    expect(m.text).toContain("Released Wednesday, 9 December 2026 · marked released 11 Dec 2026, 4:32 PM IST");
    expect(m.text).not.toContain("What's new");
    expect(m.text).toContain("Previous version: First release");
    expect(m.text).not.toContain("Team:");
    expect(m.html).not.toContain("Open in");
  });

  it("marks a test email", () => {
    expect(renderReleaseMail(base, { test: true }).subject).toMatch(/^\[Test\] /);
  });

  it("plain header: logo, title with the green store line, time; only the logo and the button arrow load, no animation, no SVG", () => {
    const { html } = renderReleaseMail(base);
    expect(html).toContain("color:#1e8e3e\">is live on Google Play</span>");
    expect(html).not.toMatch(/<(td|div|span|a|li|ul)\b[^>]* style="(?!font-family)/); // the font is on every element
    expect(html).not.toMatch(/\.gif|@keyframes|animation:|<svg/);
    expect(html.match(/<img /g)?.length).toBe(2);
    expect(html).toContain("/brand/mail-arrow.png");
    expect(renderReleaseMail({ ...base, storeUrl: null }).html.match(/<img /g)?.length).toBe(1);
  });

  it("phone first: fits a phone with no CSS; the media query only turns on the wide layout", () => {
    const { html } = renderReleaseMail(base);
    expect(html).toContain("@media only screen and (min-width:521px)");
    expect(html).not.toContain("max-width:520px");
    expect(html).toContain("display:inline-block;width:50%"); // number boxes are 2 × 2 with no CSS
    expect(html).toContain("class=\"ftd-d\"");
    expect(html).toContain("class=\"ftd-m\"");
    expect(html).toContain("class=\"ftd-btn\"");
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
