import { getSupabase } from "./supabase";

/**
 * Error log (table `app_errors`, migration 043): unexpected server failures
 * (the 5xx path of the API routes) and browser crashes (POST /api/client-errors).
 *
 * Best-effort by design: it NEVER throws (a failing log must not turn an error
 * answer into a second error), it scrubs anything that looks like a credential,
 * and it caps itself per process so an error loop can't flood the database.
 */

const MAX_MESSAGE = 2000;
const MAX_STACK = 8000;
const MAX_ROUTE = 300;
const MAX_META_JSON = 4000;
/** Inserts allowed per process per minute; the rest are only printed. */
const PER_MINUTE = 30;
/** One insert may not hold a request (or an `after()` task) for longer than this. */
const INSERT_TIMEOUT_MS = 5000;

let windowStart = 0;
let windowCount = 0;
let droppedInWindow = 0;

function allow(): boolean {
  const now = Date.now();
  if (now - windowStart >= 60_000) {
    if (droppedInWindow) console.error(`[error-log] ${droppedInWindow} error(s) not stored (over ${PER_MINUTE}/min)`);
    windowStart = now;
    windowCount = 0;
    droppedInWindow = 0;
  }
  if (windowCount >= PER_MINUTE) {
    droppedInWindow++;
    return false;
  }
  windowCount++;
  return true;
}

// Secret-looking things, replaced before anything is stored.
const SECRET_PATTERNS: [RegExp, string][] = [
  // JWTs (session tokens, service-role keys).
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/g, "[jwt]"],
  // Authorization headers / bearer tokens.
  [/\b(bearer|basic)\s+[\w\-.~+/=]{8,}/gi, "$1 [redacted]"],
  // key=value / "key": "value" pairs whose name says secret.
  [/((?:api[_-]?key|apikey|secret|token|password|passwd|pwd|authorization|cookie|session|private[_-]?key|access[_-]?key|client[_-]?secret|signature|sig|assertion|key)["']?\s*[:=]\s*["']?)[^\s"'&,;}]{4,}/gi, "$1[redacted]"],
  // PEM private keys.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[private key]"],
  // Google API keys, OAuth access tokens.
  [/\bAIza[\w-]{30,}\b/g, "[google key]"],
  [/\bya29\.[\w\-.]{10,}/g, "[google token]"],
  // Resumable-upload session ids and other long opaque query values.
  [/([?&](?:upload_id|key|token|access_token|sig|signature)=)[^&\s"']+/gi, "$1[redacted]"],
  // Any other long unbroken token-ish run (hex / base64url) of 40+ characters. No "/" in the
  // class, so file paths in a stack trace stay readable.
  [/\b[A-Za-z0-9+_-]{40,}={0,2}/g, "[long token]"],
];

function scrub(s: string): string {
  let out = s;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  // Exact values of configured secrets, wherever they appear.
  for (const name of ["SUPABASE_SERVICE_ROLE_KEY", "AUTH_SECRET", "CRON_SECRET", "VAPID_PRIVATE_KEY", "SUPABASE_JWT_SECRET", "SMTP_PASS", "APP_PASSWORD", "ADMIN_PASSWORD"]) {
    const v = process.env[name];
    if (v && v.length >= 8) out = out.split(v).join("[redacted]");
  }
  for (const k of (process.env.GEMINI_API_KEY || "").split(",")) {
    const v = k.trim();
    if (v.length >= 8) out = out.split(v).join("[redacted]");
  }
  return out;
}

const cut = (s: string | undefined | null, max: number): string | null => {
  if (!s) return null;
  const t = scrub(String(s));
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

function cleanMeta(meta: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!meta || typeof meta !== "object") return null;
  try {
    const json = scrub(JSON.stringify(meta));
    if (json.length <= MAX_META_JSON) return JSON.parse(json) as Record<string, unknown>;
    return { truncated: json.slice(0, MAX_META_JSON) };
  } catch {
    return null;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function logError(
  source: "server" | "client",
  e: { route?: string; message: string; stack?: string; userId?: string | null; meta?: Record<string, unknown> }
): Promise<void> {
  try {
    const message = cut(e?.message || "(no message)", MAX_MESSAGE) ?? "(no message)";
    if (!allow()) return;
    const row = {
      source: source === "client" ? "client" : "server",
      route: cut(e.route, MAX_ROUTE),
      message,
      stack: cut(e.stack, MAX_STACK),
      user_id: e.userId && UUID.test(e.userId) ? e.userId : null,
      meta: cleanMeta(e.meta),
    };
    const { error } = await getSupabase().from("app_errors").insert(row).abortSignal(AbortSignal.timeout(INSERT_TIMEOUT_MS));
    if (error) console.error("[error-log] could not store an error:", error.message);
  } catch (err) {
    console.error("[error-log] could not store an error:", err instanceof Error ? err.message : err);
  }
}
