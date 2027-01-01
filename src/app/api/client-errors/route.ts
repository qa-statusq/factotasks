import { NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { readCappedBody, withErrors } from "@/lib/api";
import { rateLimited } from "@/lib/rate-limit";
import { browserOf } from "@/lib/sessions";
import { logError } from "@/lib/error-log";

export const dynamic = "force-dynamic";

/** Largest report accepted; anything bigger is refused unread. */
const MAX_BYTES = 16 * 1024;

const str = (v: unknown, max: number): string | undefined =>
  typeof v === "string" && v.trim() ? v.slice(0, max) : undefined;

/**
 * Browser-side crashes (an error boundary catching a render error, an uncaught
 * `error` / `unhandledrejection`), reported by components/error-reporter. Signed-in
 * sessions only; the body is small and every field is cut to size. Always 204 for a
 * well-formed call — the reporter never reads the answer and must never retry.
 */
async function handlePOST(req: Request) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;

  const limited = await rateLimited(u.uid, "client-errors", 60, 600);
  if (limited) return limited;

  const buf = await readCappedBody(req, MAX_BYTES);
  if (!buf) return NextResponse.json({ error: "Too large" }, { status: 413 });
  let body: Record<string, unknown> = {};
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(buf));
    if (v && typeof v === "object" && !Array.isArray(v)) body = v as Record<string, unknown>;
  } catch {
    /* malformed — answered below */
  }
  const message = str(body.message, 1000);
  if (!message) return NextResponse.json({ error: "message is required" }, { status: 400 });

  const meta: Record<string, unknown> = {};
  const kind = str(body.kind, 40);
  if (kind) meta.kind = kind;
  const where = str(body.where, 120);
  if (where) meta.where = where;
  const digest = str(body.digest, 120);
  if (digest) meta.digest = digest;
  const ua = browserOf(req, body.ua);
  if (ua) meta.ua = ua;

  try {
    await logError("client", {
      route: str(body.route, 300),
      message,
      stack: str(body.stack, 8000),
      userId: u.uid,
      meta,
    });
  } catch {
    /* logging is best-effort; the browser never hears about it */
  }
  return new NextResponse(null, { status: 204 });
}

export const POST = withErrors(handlePOST);
