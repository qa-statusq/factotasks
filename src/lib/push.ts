import type WebPush from "web-push";
import { createHash } from "node:crypto";
import { getSupabase } from "./supabase";
import { notifyPrefKey } from "./notify-kinds";

/**
 * Browser push (Web Push / VAPID). Zero-cost: the browser vendors' push
 * services deliver it; we only sign the request. Configured when the three
 * VAPID env vars are present; silently a no-op otherwise, so the panel never
 * depends on it.
 */
let configured: boolean | null = null;
// web-push (and its crypto / http stack) is loaded on the first send, not with every route that can notify.
let lib: typeof WebPush | null = null;
async function ready(): Promise<typeof WebPush | null> {
  if (configured === false) return null;
  if (configured && lib) return lib;
  const pub = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT || "mailto:admin@example.com";
  if (!pub || !priv) {
    configured = false;
    return null;
  }
  try {
    const webpush = (await import("web-push")).default;
    webpush.setVapidDetails(subject, pub, priv);
    lib = webpush;
    configured = true;
  } catch (e) {
    console.error("[push] bad VAPID configuration:", e);
    configured = false;
  }
  return lib;
}

/** One push service request may take this long; a stalled one must not hold the fan-out. */
const SEND_TIMEOUT_MS = 10_000;

interface PushPayload {
  title: string;
  body: string;
  /** Where a tap lands (same-origin path). */
  url?: string;
  /** Collapses repeated notifications about the same thing (on the device and at the push service). */
  tag?: string;
  /** The notification kind (task.assigned …) — shown to the service worker, not used for routing. */
  kind?: string;
  /** Show the system notification whatever the person is looking at (the Profile test). */
  always?: boolean;
}

interface PushOptions {
  /** Preference category (lib/notify-kinds): people who turned it off are skipped. */
  category?: string;
  /** Actionable (assignment, approval, comment, reminder) → delivered at once even to a sleeping phone. */
  urgent?: boolean;
}

interface PushResult {
  /** Devices the push service accepted the message for. */
  sent: number;
  /** Devices it refused for a passing reason (network, rate limit). */
  failed: number;
  /** Subscriptions it said can never work again — removed. */
  removed: number;
}

/** Web Push `Topic`: an undelivered message with the same topic is REPLACED at the push service, so a
 * phone that was off receives only the latest news about a task, not every step. ≤ 32 URL-safe chars. */
function topicFor(tag: string): string {
  return createHash("sha256").update(tag).digest("base64url").slice(0, 32);
}

/** Send to every subscription of the given users. People who turned the payload's
 * category off are skipped. Subscriptions the push service rejects for good (expired
 * 404/410, or signed for another key 401/403) are removed — the device re-registers
 * itself on its next visit. Successful deliveries stamp last_used. Never throws. */
export async function pushToUsers(userIds: string[], payload: PushPayload, opts: PushOptions = {}): Promise<PushResult> {
  const result: PushResult = { sent: 0, failed: 0, removed: 0 };
  if (!userIds.length) return result;
  try {
    const webpush = await ready();
    if (!webpush) return result;
    const sb = getSupabase();
    // Devices and their owner's choices in one read.
    const { data: rows } = await sb.from("push_subscriptions").select("id, endpoint, p256dh, auth, user:users(prefs)").in("user_id", userIds);
    const prefKey = opts.category ? notifyPrefKey(opts.category) : null;
    const subs = (rows ?? []).filter((r) => {
      if (!prefKey) return true;
      const owner = (Array.isArray(r.user) ? r.user[0] : r.user) as { prefs?: Record<string, unknown> | null } | null;
      return owner?.prefs?.[prefKey] !== false;
    });
    if (!subs.length) return result;
    const body = JSON.stringify({ ...payload, ts: Date.now() });
    const options = { TTL: 60 * 60 * 24, timeout: SEND_TIMEOUT_MS, urgency: (opts.urgent === false ? "normal" : "high") as "normal" | "high", ...(payload.tag ? { topic: topicFor(payload.tag) } : {}) };
    const dead: string[] = [];
    const delivered: string[] = [];
    // A few at a time: one instance should never hold hundreds of sockets open.
    const queue = [...subs];
    const worker = async () => {
      for (let s = queue.shift(); s; s = queue.shift()) {
        try {
          await webpush.sendNotification({ endpoint: s.endpoint as string, keys: { p256dh: s.p256dh as string, auth: s.auth as string } }, body, options);
          delivered.push(s.id as string);
        } catch (e) {
          const code = (e as { statusCode?: number }).statusCode;
          if (code === 404 || code === 410 || code === 401 || code === 403) dead.push(s.id as string);
          else {
            result.failed++;
            console.error("[push] send failed:", code ?? e);
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));
    result.sent = delivered.length;
    result.removed = dead.length;
    await Promise.all([
      dead.length ? sb.from("push_subscriptions").delete().in("id", dead) : null,
      delivered.length ? sb.from("push_subscriptions").update({ last_used: new Date().toISOString() }).in("id", delivered) : null,
    ]);
  } catch (e) {
    console.error("[push] fan-out failed:", e);
  }
  return result;
}
