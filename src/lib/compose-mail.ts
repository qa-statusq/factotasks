"use client";

/**
 * Open a new mail with the people, subject and text filled in — in the Gmail APP on a phone, in Gmail
 * on the web on a computer.
 *
 *   iPhone / iPad: the Gmail app's own link (googlegmail://co?…); if the app isn't there, the phone's
 *                  mail app (mailto:) — which is Gmail too when it is set as the default mail app.
 *   Android:       mailto: — opens Gmail (the default mail app on Android) or asks which app to use.
 *   Computer:      Gmail's web compose window in a new tab.
 *
 * Links carry plain text only (no bold / underline): the caller also puts the formatted mail on the
 * clipboard so it can be pasted over it. A very long mail is left out of the link (browsers and Gmail
 * refuse very long addresses) — then it is pasted from the clipboard.
 */
export type MailDraft = { to: string[]; subject: string; body: string };
export type MailTarget = "gmail-app" | "mail-app" | "gmail-web";

/** Longest link we build with the text in it; past this the text goes by the clipboard. */
const MAX_URL = 7000;

const enc = encodeURIComponent;
/** Mail links want CRLF line breaks. */
const crlf = (s: string) => s.replace(/\r?\n/g, "\r\n");
const addresses = (to: string[]) => to.map((e) => e.trim()).filter((e) => /^[^\s@,;]+@[^\s@,;]+$/.test(e));

export function devicePlatform(): "ios" | "android" | "desktop" {
  if (typeof navigator === "undefined") return "desktop";
  const ua = navigator.userAgent || "";
  if (/Android/i.test(ua)) return "android";
  // iPadOS reports itself as a Mac: tell it apart by touch.
  if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && (navigator.maxTouchPoints ?? 0) > 1)) return "ios";
  return "desktop";
}

function build(d: MailDraft, withBody: boolean) {
  const to = addresses(d.to);
  const body = withBody ? crlf(d.body) : "";
  return {
    gmailWeb: `https://mail.google.com/mail/?view=cm&fs=1&to=${enc(to.join(","))}&su=${enc(d.subject)}${body ? `&body=${enc(body)}` : ""}`,
    gmailApp: `googlegmail://co?to=${enc(to.join(","))}&subject=${enc(d.subject)}${body ? `&body=${enc(body)}` : ""}`,
    mailto: `mailto:${to.map((e) => e.replace(/[^\w.@+-]/g, (c) => enc(c))).join(",")}?subject=${enc(d.subject)}${body ? `&body=${enc(body)}` : ""}`,
  };
}

/**
 * Open the mail. MUST be called straight from the click (a new tab opened later is blocked as a pop-up).
 * Returns whether the text is in the mail (false = too long, it has to be pasted) and where it opened.
 */
export function openMail(d: MailDraft): { bodyIncluded: boolean; target: MailTarget } {
  const p = devicePlatform();
  let links = build(d, true);
  const longest = p === "desktop" ? links.gmailWeb.length : Math.max(links.gmailApp.length, links.mailto.length);
  const bodyIncluded = longest <= MAX_URL;
  if (!bodyIncluded) links = build(d, false);

  if (p === "desktop") {
    // NOT the "noopener" feature: with it window.open always returns null (by spec), which read as
    // "pop-up blocked" and opened Gmail a second time in this tab. Cut the link back by hand instead.
    const w = window.open(links.gmailWeb, "_blank");
    if (w) w.opener = null;
    // Really blocked: open it in this tab instead of doing nothing.
    else window.location.href = links.gmailWeb;
    return { bodyIncluded, target: "gmail-web" };
  }
  if (p === "android") {
    window.location.href = links.mailto;
    return { bodyIncluded, target: "mail-app" };
  }
  // iPhone / iPad: the Gmail app if it is installed; otherwise (the page is still in front after a
  // moment) the phone's mail app.
  let left = false;
  const onHide = () => {
    if (document.visibilityState === "hidden") left = true;
  };
  document.addEventListener("visibilitychange", onHide);
  window.addEventListener("pagehide", onHide);
  window.location.href = links.gmailApp;
  window.setTimeout(() => {
    document.removeEventListener("visibilitychange", onHide);
    window.removeEventListener("pagehide", onHide);
    if (!left && document.visibilityState === "visible") window.location.href = links.mailto;
  }, 1500);
  return { bodyIncluded, target: "gmail-app" };
}
