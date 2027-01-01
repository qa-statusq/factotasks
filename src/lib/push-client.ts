"use client";

import { postJson } from "@/lib/http";
import { clientDevice } from "@/lib/client-device";
import { timeoutSignal } from "@/lib/compat";

/**
 * Browser-side half of push: permission, subscription, and the server sync.
 *
 * A device receives pushes only when its subscription is registered to the
 * signed-in account. Browser permission alone is not enough, so every signed-in
 * load runs `syncPush()`: where notifications are already allowed it registers
 * (or re-registers) this device silently. Turning notifications off on the
 * Profile screen leaves a per-device, per-account opt-out the sync respects.
 */
export function pushSupported(): boolean {
  return typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

/** iPhone/iPad Safari outside the Home Screen: push exists only once the panel is added there. */
export function needsHomeScreen(): boolean {
  if (typeof navigator === "undefined" || typeof window === "undefined") return false;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia?.("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return ios && !standalone;
}

export function pushConfigured(): boolean {
  return !!process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
}

function urlB64ToUint8Array(b64: string): Uint8Array {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

const TIMED_OUT = Symbol("timed out");
/** A browser call that can stay pending forever (quiet permission UI, an unreachable
 * push service, a blocked worker), bounded so no button spins for ever. */
function bounded<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  return Promise.race([p, new Promise<typeof TIMED_OUT>((r) => setTimeout(() => r(TIMED_OUT), ms))]);
}

/**
 * Notification.requestPermission, made safe everywhere:
 *  - old Safari takes a callback and returns undefined (no promise);
 *  - phone Chrome often shows a QUIET prompt (a bell in the address bar) and the
 *    promise stays pending until that bell is tapped — possibly never.
 * Returns the decision, or TIMED_OUT; a decision that arrives later still
 * registers this device in the background (see enablePush).
 */
function askPermission(): Promise<NotificationPermission> {
  return new Promise<NotificationPermission>((resolve) => {
    try {
      const p = Notification.requestPermission((v) => resolve(v));
      if (p && typeof p.then === "function") p.then(resolve, () => resolve(Notification.permission));
    } catch {
      resolve(Notification.permission);
    }
  });
}

/** serviceWorker.ready never settles where the worker is blocked (private
 * windows, some corporate policies): bound it so the UI can say so. */
async function readyWorker(ms = 6000): Promise<ServiceWorkerRegistration | null> {
  return Promise.race([navigator.serviceWorker.ready, new Promise<null>((r) => setTimeout(() => r(null), ms))]);
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  const reg = await readyWorker();
  if (!reg) return null;
  const sub = await bounded(reg.pushManager.getSubscription(), 6000).catch(() => null);
  return sub === TIMED_OUT ? null : sub;
}

/* ---- per-device, per-account choices (localStorage can throw: always guarded) ---- */
const OFF_KEY = (uid: string) => `ft_push_off:${uid}`;
const PROMPT_KEY = (uid: string) => `ft_push_prompt:${uid}`;
/** "<endpoint>|<ms>": this device was confirmed registered to this account at that time. */
const OK_KEY = (uid: string) => `ft_push_ok:${uid}`;
const RECHECK_MS = 24 * 3600_000;
function lsGet(k: string): string | null {
  try {
    return window.localStorage.getItem(k);
  } catch {
    return null;
  }
}
function lsSet(k: string, v: string | null): void {
  try {
    if (v === null) window.localStorage.removeItem(k);
    else window.localStorage.setItem(k, v);
  } catch {
    /* blocked storage: the choice simply isn't remembered */
  }
}

/** The person turned notifications off on this device: the silent sync leaves it alone. */
export function pushOptedOut(uid: string): boolean {
  return lsGet(OFF_KEY(uid)) === "1";
}

/** "Not now" on the prompt hides it for two weeks on this device. */
export function pushPromptSnoozed(uid: string): boolean {
  const t = Number(lsGet(PROMPT_KEY(uid)) || 0);
  return Number.isFinite(t) && Date.now() < t;
}
export function snoozePushPrompt(uid: string): void {
  lsSet(PROMPT_KEY(uid), String(Date.now() + 14 * 86_400_000));
}

/** Was this subscription made with the server's current key? (After a key change, old ones are refused for good.) */
function madeWithKey(sub: PushSubscription, key: string): boolean {
  const have = sub.options?.applicationServerKey;
  if (!have) return true; // the browser does not say: assume it matches
  const a = new Uint8Array(have);
  const b = urlB64ToUint8Array(key);
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

async function subscribeAndRegister(reg: ServiceWorkerRegistration, uid?: string, fresh = false): Promise<string | null> {
  const key = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  if (!key) return "Notifications aren't configured on the server yet.";
  const existing = await bounded(reg.pushManager.getSubscription(), 8000);
  if (existing === TIMED_OUT) return "The browser didn't answer — check the connection and try again.";
  let sub = existing;
  // A subscription the push service refused for good (or one made with an old key) is
  // never re-sent as it is: drop it and make a new one.
  if (sub && (fresh || !madeWithKey(sub, key))) {
    await bounded(sub.unsubscribe().catch(() => false), 5000);
    sub = null;
  }
  if (!sub) {
    // Chromium answers "Registration failed - push service error" (AbortError) when it can't register with
    // its push service. Often passing — right after notifications are allowed, or after the computer wakes,
    // the browser's push connection isn't up yet — so try again a few times, clearing any half-made
    // subscription in between. What's left after that is the browser's set-up or the network: say which.
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3 && !sub; attempt++) {
      if (attempt) {
        await new Promise((r) => setTimeout(r, attempt * 2000));
        const half = await bounded(reg.pushManager.getSubscription(), 4000).catch(() => null);
        if (half && half !== TIMED_OUT) await bounded(half.unsubscribe().catch(() => false), 4000);
      }
      try {
        // Cast: lib.dom types ArrayBuffer-backed views, which Uint8Array satisfies at runtime.
        // Bounded: where the push service can't be reached at all, subscribe() never settles.
        const made = await bounded(reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8Array(key) as unknown as ArrayBuffer }), 15000);
        if (made === TIMED_OUT) return "This device couldn't reach its notification service — check the connection (or the browser's background data) and try again.";
        sub = made;
      } catch (e) {
        lastErr = e;
        // Refusals that won't change on a retry.
        const name = (e as { name?: string })?.name;
        if (name === "NotAllowedError" || name === "NotSupportedError" || name === "InvalidAccessError") break;
      }
    }
    if (!sub) return subscribeFailure(lastErr);
  }
  const json = sub.toJSON();
  const { ok, data } = await postJson("/api/push", { endpoint: json.endpoint, keys: json.keys, device: clientDevice() });
  if (ok && uid) lsSet(OK_KEY(uid), `${sub.endpoint}|${Date.now()}`);
  return ok ? null : data?.error || "Couldn't save the subscription.";
}

/** Why subscribe() failed, in words the person can act on (and logged with the browser, to see patterns). */
async function subscribeFailure(e: unknown): Promise<string> {
  const name = (e as { name?: string })?.name ?? "";
  const msg = e instanceof Error ? e.message : String(e ?? "");
  const nav = navigator as Navigator & { brave?: { isBrave?: () => Promise<boolean> } };
  const brave = !!(await nav.brave?.isBrave?.().catch(() => false));
  try {
    const { reportClientError } = await import("@/components/error-reporter");
    reportClientError(new Error(`Push subscribe failed: ${name} ${msg}${brave ? " (Brave)" : ""}`), "push.subscribe");
  } catch {
    /* logging is best effort */
  }
  if (name === "NotAllowedError") return "Notifications were blocked — allow them in the browser's site settings, then try again.";
  if (brave) return "Brave blocks notifications from websites by default. Open brave://settings/privacy, turn on “Use Google services for push messaging”, restart Brave, then press Turn on again.";
  if (/push service|registration failed|AbortError/i.test(`${name} ${msg}`)) {
    const mac = /Macintosh|Mac OS X/.test(navigator.userAgent);
    return `The browser couldn't register with its notification service. Quit the browser completely${mac ? " (⌘Q)" : ""} and reopen it, then press Turn on again. If it still fails, the network is blocking it (a VPN, firewall or office network — the browser needs to reach Google's push service on port 5228), or try Chrome or Safari.`;
  }
  return `This browser refused the subscription${msg ? ` (${msg})` : ""}.`;
}

/** Ask permission, subscribe this browser, and register it with the server.
 * Resolves with a message to show, or null on success. */
export async function enablePush(uid?: string): Promise<string | null> {
  if (!pushSupported()) return "This browser doesn't support notifications.";
  if (!pushConfigured()) return "Notifications aren't configured on the server yet.";
  try {
    const asking = Notification.permission === "granted" ? Promise.resolve<NotificationPermission>("granted") : askPermission();
    const perm = await bounded(asking, 20000);
    if (perm === TIMED_OUT) {
      // Quiet prompt nobody saw (or answered yet): say where it is, and finish the job by
      // ourselves if it is allowed later.
      void asking.then(async (p) => {
        if (p !== "granted") return;
        const reg = await readyWorker();
        if (reg && !(await subscribeAndRegister(reg, uid)) && uid) lsSet(OFF_KEY(uid), null);
      });
      return "Allow notifications from the bell or lock icon next to the address, then they turn on by themselves.";
    }
    if (perm !== "granted") return "Notifications were blocked — allow them in the browser's site settings.";
    const reg = await readyWorker();
    if (!reg) return "The browser's background worker isn't available here (private window?).";
    const err = await subscribeAndRegister(reg, uid);
    if (!err && uid) lsSet(OFF_KEY(uid), null);
    return err;
  } catch (e) {
    // Never leave a caller's button spinning on an unexpected browser error.
    return `Couldn't turn notifications on${e instanceof Error && e.message ? ` (${e.message})` : ""}.`;
  }
}

export async function disablePush(uid?: string): Promise<void> {
  if (uid) {
    lsSet(OFF_KEY(uid), "1");
    lsSet(OK_KEY(uid), null);
  }
  try {
    const sub = await currentSubscription();
    if (!sub) return;
    await postJson("/api/push", { endpoint: sub.endpoint }, "DELETE");
    await bounded(sub.unsubscribe().catch(() => false), 5000);
  } catch {
    /* best effort: the server drops a dead subscription on its next send */
  }
}

const syncing = new Map<string, Promise<void>>();
/**
 * Make sure this device is registered to this account wherever notifications
 * are already allowed — no prompt, no click. Runs once per account per page
 * load and is SHARED: every caller (the shell, the Profile card) awaits the same
 * run, so nobody reads the device state while a registration is half done.
 */
export function syncPush(uid: string): Promise<void> {
  let run = syncing.get(uid);
  if (!run) {
    run = doSync(uid);
    syncing.set(uid, run);
  }
  return run;
}

async function doSync(uid: string): Promise<void> {
  if (!pushSupported() || !pushConfigured()) return;
  if (Notification.permission !== "granted" || pushOptedOut(uid)) return;
  try {
    const reg = await readyWorker();
    if (!reg) return;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      // Confirmed for this account in the last day, on this very subscription: nothing to ask the server.
      const [endpoint, at] = (lsGet(OK_KEY(uid)) ?? "").split("|");
      if (endpoint === sub.endpoint && Date.now() - Number(at) < RECHECK_MS) return;
      const r = await fetch(`/api/push?endpoint=${encodeURIComponent(sub.endpoint)}`, { credentials: "same-origin", signal: timeoutSignal(10_000) });
      const data = r.ok ? ((await r.json()) as { subscribed?: boolean }) : null;
      if (data?.subscribed) {
        lsSet(OK_KEY(uid), `${sub.endpoint}|${Date.now()}`);
        return;
      }
      // The server once confirmed this very subscription and has since dropped it: the push
      // service refused it, so registering it again would only fail again — start fresh.
      if (data && endpoint === sub.endpoint) {
        await subscribeAndRegister(reg, uid, true);
        return;
      }
    }
    await subscribeAndRegister(reg, uid);
  } catch {
    /* best-effort: the Profile screen shows the state and a manual switch */
  }
}


/** Close this device's system notifications — those about one task (`tag`), or all of them. */
export async function closeSystemNotifications(tag?: string): Promise<void> {
  if (!pushSupported()) return;
  try {
    const reg = await readyWorker(2000);
    const list = reg ? await reg.getNotifications(tag ? { tag } : undefined) : [];
    for (const n of list) n.close();
  } catch {
    /* nothing to close */
  }
}
