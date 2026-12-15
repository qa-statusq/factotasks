import { NextResponse, after } from "next/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { logError } from "./error-log";

/* ---------------- per-request context (for the error log) ---------------- */

interface RouteContext {
  /** "METHOD /path" of the request being answered. */
  route: string;
  /** The signed-in caller, once a guard has resolved them. */
  userId: string | null;
}
const routeContext = new AsyncLocalStorage<RouteContext>();

/** Remember who is calling, so an error logged later in this request names them (set by lib/guard). */
export function noteCaller(uid: string) {
  const ctx = routeContext.getStore();
  if (ctx) ctx.userId = uid;
}

/** A JSON body over the cap: answered 413 by withErrors. */
export class BodyTooLargeError extends Error {
  constructor() {
    super("Request body too large");
    this.name = "BodyTooLargeError";
  }
}

/** The useful parts of anything thrown: Error, a Supabase/PostgREST error object, or a string. */
function describe(e: unknown): { message: string; stack?: string; meta?: Record<string, unknown> } {
  if (e instanceof Error) {
    const extra = e as Error & { code?: unknown; status?: unknown };
    const meta: Record<string, unknown> = { name: e.name };
    if (extra.code !== undefined) meta.code = extra.code;
    if (extra.status !== undefined) meta.status = extra.status;
    return { message: e.message || e.name, stack: e.stack, meta };
  }
  if (e && typeof e === "object") {
    const o = e as { message?: unknown; code?: unknown; details?: unknown; hint?: unknown };
    return { message: typeof o.message === "string" && o.message ? o.message : "Non-Error thrown", meta: { code: o.code, details: o.details, hint: o.hint } };
  }
  return { message: String(e) };
}

/** Store an unexpected failure in app_errors after the reply is sent (never delays or breaks the reply). */
function record(e: unknown, extraMeta?: Record<string, unknown>) {
  const ctx = routeContext.getStore();
  const d = describe(e);
  const entry = { route: ctx?.route, message: d.message, stack: d.stack, userId: ctx?.userId ?? null, meta: { ...d.meta, ...extraMeta } };
  try {
    after(() => logError("server", entry));
  } catch {
    // Outside a request scope (a script, a test): log right away.
    void logError("server", entry);
  }
}

const isTimeout = (e: unknown) => e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");

/**
 * Wrap a route handler so NOTHING escapes as an unhandled throw: every failure
 * becomes a clean JSON answer (never a stack or a provider message), unexpected
 * ones are logged to app_errors. Never answers 401 — that status means only
 * "dead session" to the client, and only the guards give it.
 *
 *   async function handleGET(req: NextRequest) { ... }
 *   export const GET = withErrors(handleGET);
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- route handlers' context arg differs per route; the wrapper must keep each one's exact type
export function withErrors<F extends (...args: any[]) => Promise<Response | undefined>>(handler: F): F {
  const wrapped = async (...args: unknown[]): Promise<Response> => {
    const req = args[0] instanceof Request ? args[0] : null;
    let path = "?";
    if (req) {
      try {
        path = new URL(req.url).pathname;
      } catch {
        /* keep "?" */
      }
    }
    const ctx: RouteContext = { route: `${req?.method ?? "?"} ${path}`, userId: null };
    return routeContext.run(ctx, async () => {
      try {
        const res = await handler(...args);
        if (res) return res;
        throw new Error("Route handler returned no response");
      } catch (e) {
        if (e instanceof BodyTooLargeError) return fail("That request is too large", 413);
        // The session store didn't answer: 503 (the client keeps the tab and retries), never 401.
        if (e instanceof Error && e.name === "AuthUnavailableError") return NextResponse.json({ error: "Temporarily unavailable. Please try again." }, { status: 503 });
        if (isTimeout(e)) {
          console.error(`[api] ${ctx.route} timed out:`, e);
          record(e, { kind: "timeout" });
          return NextResponse.json({ error: "That took too long. Please try again." }, { status: 504 });
        }
        console.error(`[api] ${ctx.route} failed:`, e);
        record(e, { kind: "unhandled" });
        return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500 });
      }
    });
  };
  return wrapped as unknown as F;
}

/* ---------------- responses ---------------- */

/** Members never receive teammates' e-mail addresses: every `email` field in
 * a payload (user briefs on cards, assignees, creators, requesters) is
 * blanked before the JSON leaves. Admins get the full payload. */
function stripEmails<T>(value: T): T {
  if (Array.isArray(value)) return value.map(stripEmails) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = k === "email" && typeof v === "string" ? "" : stripEmails(v);
    return out as T;
  }
  return value;
}
export function memberJson(u: { role: string }, data: unknown, init?: ResponseInit) {
  return NextResponse.json(u.role === "admin" ? data : stripEmails(data), init);
}

/** Standard JSON success response. */
export function ok(data: Record<string, unknown> = {}) {
  return NextResponse.json({ ok: true, ...data });
}

/** Standard JSON error with a safe, client-facing message. */
export function fail(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

/**
 * For unexpected/internal errors: log the full detail server-side, return a
 * generic message so we never leak DB schema, stack traces, or secrets.
 */
export function serverError(e: unknown, fallback = "Something went wrong. Please try again.") {
  console.error(`[api] ${routeContext.getStore()?.route ?? ""} internal error:`, e);
  record(e, { kind: "server" });
  return NextResponse.json({ error: fallback }, { status: 500 });
}

/**
 * File storage failed (upload, read, rename, share…). The provider's own error
 * goes to the server log only; people see a plain message that names the action,
 * never the storage service behind it.
 */
export function storageFail(e: unknown, message: string) {
  // An expected refusal (e.g. a document too large to preview): the caller's message, no error logged.
  if ((e as { quiet?: boolean } | null)?.quiet) return fail(message, 422);
  console.error("[storage]", e);
  record(e, { kind: "storage" });
  return fail(message, 502);
}

/**
 * Parse a request body as a JSON OBJECT, never anything else. `req.json()`
 * happily returns null, a number or an array for a valid JSON body, and every
 * route then did `"x" in b` or destructured it — a 500 from a one-byte body
 * ("null"). Malformed JSON and non-objects both come back as `{}`, so the
 * route's own "x is required" validation answers 400 instead. A body over the
 * cap throws BodyTooLargeError, which withErrors answers 413.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- callers validate each field themselves
export async function readJsonObject(req: Request): Promise<Record<string, any>> {
  const buf = await readCapped(req, MAX_JSON_BYTES);
  if (buf === TOO_LARGE) throw new BodyTooLargeError();
  if (!buf || !buf.byteLength) return {};
  let v: unknown = null;
  try {
    v = JSON.parse(new TextDecoder().decode(buf));
  } catch {
    v = null;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {};
}

/** No JSON request of the panel comes near this; anything bigger is refused unread. */
const MAX_JSON_BYTES = 1024 * 1024;

const TOO_LARGE = Symbol("too-large");

/**
 * The request body, read only up to `max` bytes: null when it is larger (or
 * unreadable). A declared Content-Length over the cap is refused before a byte
 * is read, and a body without one (chunked) is cut off at the cap — so no
 * request can make the server buffer more than `max`.
 */
export async function readCappedBody(req: Request, max: number): Promise<ArrayBuffer | null> {
  const buf = await readCapped(req, max);
  return buf === TOO_LARGE ? null : buf;
}

async function readCapped(req: Request, max: number): Promise<ArrayBuffer | null | typeof TOO_LARGE> {
  const declared = Number(req.headers.get("content-length") || "");
  if (Number.isFinite(declared) && declared > max) return TOO_LARGE;
  if (!req.body) return new ArrayBuffer(0);
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => undefined);
        return TOO_LARGE;
      }
      parts.push(value);
    }
  } catch {
    return null;
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out.buffer;
}
