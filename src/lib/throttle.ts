import { getSupabase } from "./supabase";

const MAX_FAILS = 5; // wrong passwords for ONE e-mail from ONE address before that pair is locked
const ACCOUNT_FAILS = 25; // wrong passwords for one e-mail from ANY address (spread-out guessing) before the account is
const BASE_LOCK_MIN = 15; // first lockout duration (minutes), escalates

/**
 * Two keys per sign-in (see accountKeys): the tight cap is per e-mail AND address, so someone who
 * only knows a teammate's e-mail can lock that pair — their own connection — but not the teammate;
 * the account-wide cap is a backstop that only guessing from many addresses at once reaches.
 */
const capFor = (key: string) => (key.includes("|ip:") ? MAX_FAILS : ACCOUNT_FAILS);

/** The throttle keys for one sign-in attempt. */
export function accountKeys(mail: string, ip: string): string[] {
  return [`email:${mail}|ip:${ip}`, `email:${mail}`];
}

interface ThrottleState {
  locked: boolean;
  retryAfterSec: number;
}

/* ---- client address behind proxies ---- */

/** IPv4 dotted quad → 32-bit number (null for anything else). */
function ipv4(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  if (o.some((x) => x > 255)) return null;
  return ((o[0] << 24) >>> 0) + (o[1] << 16) + (o[2] << 8) + o[3];
}

/** "a.b.c.d/n" or a single address → a matcher. IPv6 entries match exactly (lower-cased). */
function matcher(spec: string): (ip: string) => boolean {
  const [base, bits] = spec.trim().toLowerCase().split("/");
  const b = ipv4(base);
  if (b === null) return (ip) => ip.toLowerCase() === base;
  const n = bits === undefined ? 32 : Math.max(0, Math.min(32, Number(bits) || 0));
  const mask = n === 0 ? 0 : (0xffffffff << (32 - n)) >>> 0;
  return (ip) => {
    const v = ipv4(ip);
    return v !== null && ((v & mask) >>> 0) === ((b & mask) >>> 0);
  };
}

/**
 * Hops that are never the visitor: private / loopback networks, Google's load-balancer and
 * health-check ranges, and whatever XFF_TRUSTED_PROXIES lists (comma-separated addresses or
 * CIDRs — e.g. the app's own load-balancer address if the hosting appends it).
 */
const PROXY_SPECS = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "169.254.0.0/16", "35.191.0.0/16", "130.211.0.0/22", "::1",
  // Google's own front ends (not its cloud customers): App Hosting appends theirs, so every visitor used to look like Google.
  "64.233.160.0/19", "66.102.0.0/20", "66.249.64.0/19", "72.14.192.0/18", "74.125.0.0/16", "108.177.0.0/17", "142.250.0.0/15", "172.217.0.0/16", "172.253.0.0/16", "173.194.0.0/16", "192.178.0.0/15", "209.85.128.0/17", "216.58.192.0/19", "216.239.32.0/19"];
let proxyMatchers: ((ip: string) => boolean)[] | null = null;
function isProxy(ip: string): boolean {
  if (!proxyMatchers) {
    const extra = (process.env.XFF_TRUSTED_PROXIES || "").split(",").map((s) => s.trim()).filter(Boolean);
    proxyMatchers = [...PROXY_SPECS, ...extra].map(matcher);
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80:")) return true; // IPv6 private / link-local
  return proxyMatchers.some((m) => m(ip));
}

let shapeLogged = false;
/**
 * Best-effort client IP from proxy headers. The FIRST x-forwarded-for entry is client-supplied and
 * trivially spoofable (an attacker rotating fake first entries could bypass every IP-keyed limit), so
 * the chain is read from the RIGHT — the end written by trusted infrastructure — skipping hops that
 * are proxies (isProxy). If the hosting appends a public load-balancer address that isn't in a known
 * range, name it in XFF_TRUSTED_PROXIES, or set XFF_TRUSTED_HOPS to the number of trailing hops to drop.
 */
export function clientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (!shapeLogged && parts.length) {
      // Once per instance, no addresses: lets an admin confirm in the logs how many hops arrive.
      shapeLogged = true;
      console.info(`[throttle] x-forwarded-for carries ${parts.length} entr${parts.length === 1 ? "y" : "ies"}`);
    }
    const hops = Math.max(0, Math.min(5, Number(process.env.XFF_TRUSTED_HOPS) || 0));
    let i = parts.length - 1 - hops;
    while (i > 0 && isProxy(parts[i])) i--;
    const pick = parts[Math.max(0, i)];
    if (pick) return pick;
  }
  return req.headers.get("x-real-ip") || "unknown";
}

/** Returns lockout state for a set of keys (e.g. email + ip). */
export async function checkThrottle(keys: string[]): Promise<ThrottleState> {
  const sb = getSupabase();
  const { data } = await sb.from("auth_throttle").select("key, locked_until").in("key", keys);
  const now = Date.now();
  let maxRetry = 0;
  for (const row of data || []) {
    if (row.locked_until) {
      const until = new Date(row.locked_until).getTime();
      if (until > now) maxRetry = Math.max(maxRetry, Math.ceil((until - now) / 1000));
    }
  }
  return { locked: maxRetry > 0, retryAfterSec: maxRetry };
}

/** Failures older than this are forgiven: without decay, 5 lifetime typos
 * (months apart) would lock a legitimate user harder on every single miss. */
const FAIL_DECAY_MS = 24 * 60 * 60 * 1000;

/** Record a failed attempt and lock the keys once the threshold is exceeded. */
export async function registerFailure(keys: string[]): Promise<void> {
  const sb = getSupabase();
  const { data } = await sb.from("auth_throttle").select("key, fails, updated_at").in("key", keys);
  const now = Date.now();
  const byKey = new Map(
    (data || []).map((r) => [
      r.key,
      // Stale counter (no failures in a day) restarts from zero.
      r.updated_at && now - new Date(r.updated_at).getTime() > FAIL_DECAY_MS ? 0 : (r.fails as number),
    ])
  );
  const nowIso = new Date().toISOString();

  // Keys are distinct (email:/ip: prefixes), so all rows go in ONE batched
  // upsert — one round trip per failed login instead of one per key.
  const rows = keys.map((key) => {
    const fails = (byKey.get(key) ?? 0) + 1;
    let locked_until: string | null = null;
    const cap = capFor(key);
    if (fails >= cap) {
      // Escalate: 15m, 30m, 60m, ... capped at 6h.
      const extra = fails - cap;
      const minutes = Math.min(BASE_LOCK_MIN * Math.pow(2, extra), 360);
      locked_until = new Date(Date.now() + minutes * 60_000).toISOString();
    }
    return { key, fails, locked_until, updated_at: nowIso };
  });
  await sb.from("auth_throttle").upsert(rows, { onConflict: "key" });
}

/**
 * Atomically reserve ONE attempt per key, BEFORE the password is checked.
 *
 * checkThrottle + registerFailure is read-then-write: N parallel guesses all
 * pass the check at fails=0 before any failure lands, so the 5-attempt cap was
 * bypassed by roughly the burst size. Here each key is incremented by the
 * atomic throttle_hit RPC (also used by the rl: limiter), so
 * the Nth concurrent attempt sees N and the (MAX_FAILS+1)th is refused before
 * any password is verified. A successful sign-in clears the keys as before.
 *
 * Returns null when the RPC is unavailable — the caller then falls
 * back to the old registerFailure path, so nothing breaks while a migration
 * lags. Counters untouched for FAIL_DECAY_MS are reset first, mirroring the
 * decay registerFailure applied.
 */
export async function reserveAttempt(keys: string[]): Promise<Map<string, number> | null> {
  const sb = getSupabase();
  const stale = new Date(Date.now() - FAIL_DECAY_MS).toISOString();
  const nowIso = new Date().toISOString();
  await Promise.all([
    sb.from("auth_throttle").delete().in("key", keys).lt("updated_at", stale),
    // A lock that has run out is over: the next attempt starts a fresh count.
    // Without this the counter stayed at the cap, so the first try after the
    // wait — even the RIGHT password — re-locked for twice as long.
    sb.from("auth_throttle").delete().in("key", keys).not("locked_until", "is", null).lt("locked_until", nowIso),
  ]);
  const counts = new Map<string, number>();
  const hits = await Promise.all(keys.map((key) => sb.rpc("throttle_hit", { p_key: key })));
  for (let i = 0; i < keys.length; i++) {
    const { data, error } = hits[i];
    if (error || typeof data !== "number") return null;
    counts.set(keys[i], data);
  }
  return counts;
}

/** True once any key's reserved attempt count is past the cap. */
export function overLimit(counts: Map<string, number>): boolean {
  return [...counts].some(([key, n]) => n > capFor(key));
}

/**
 * Lock every key whose reserved count has reached the cap. Same escalation as
 * registerFailure: 15m, 30m, 60m, … capped at 6h.
 */
export async function lockIfExceeded(counts: Map<string, number>): Promise<number> {
  const sb = getSupabase();
  let maxSec = 0;
  for (const [key, n] of counts) {
    const cap = capFor(key);
    if (n < cap) continue;
    const minutes = Math.min(BASE_LOCK_MIN * Math.pow(2, n - cap), 360);
    maxSec = Math.max(maxSec, minutes * 60);
    await sb
      .from("auth_throttle")
      .update({ locked_until: new Date(Date.now() + minutes * 60_000).toISOString() })
      .eq("key", key);
  }
  return maxSec;
}

/** Clear throttle rows after a successful sign-in. */
export async function clearThrottle(keys: string[]): Promise<void> {
  const sb = getSupabase();
  await sb.from("auth_throttle").delete().in("key", keys);
}
