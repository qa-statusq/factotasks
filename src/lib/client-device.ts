import { postJson } from "@/lib/http";

/** What this browser calls itself, plus what the name alone hides: the installed app, and an iPad posing as a Mac. */
export function clientDevice(): string {
  if (typeof navigator === "undefined") return "";
  let ua = navigator.userAgent;
  if (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ua = ua.replace("Macintosh", "iPad");
  const installed = window.matchMedia?.("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return `${ua.slice(0, 280)}${installed ? " FactoTasksApp" : ""}`;
}

const NAMED = "ft_device_named";
/** Once per person and browser: tells the panel which browser this sign-in is (see PATCH /api/auth/sessions). */
export function nameThisDevice(uid: string) {
  try {
    if (localStorage.getItem(NAMED) === uid) return;
    void postJson("/api/auth/sessions", { device: clientDevice() }, "PATCH").then((r) => {
      if (r.ok) localStorage.setItem(NAMED, uid);
    });
  } catch {
    /* storage blocked: the list keeps its old name */
  }
}
