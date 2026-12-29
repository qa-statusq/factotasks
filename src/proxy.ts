import { NextRequest, NextResponse } from "next/server";
// jose SUBPATH imports, never the "jose" barrel: the barrel re-exports JWE,
// whose deflate helper needs CompressionStream — absent in some runtimes — and
// we only ever verify a JWS here. JWTPayload is a TYPE-only import.
import { jwtVerify } from "jose/jwt/verify";
import { SignJWT } from "jose/jwt/sign";
import type { JWTPayload } from "jose";

/** A task's or meeting's file: /api/{tasks|meetings}/<id>/attachments/<attachment> (not the large-upload endpoint beside it). */
const ATTACHMENT_FILE = /^\/api\/(?:tasks|meetings|chats)\/[^/]+\/attachments\/(?!upload$)[^/]+$/;

const COOKIE = "ft_session";

// Hoisted: same key bytes every request; no need to re-encode per call.
const SECRET = new TextEncoder().encode(process.env.AUTH_SECRET);

/** A sign-in lasts 7 days from its LAST use: a token older than this is re-issued on the next request. */
const RENEW_AFTER_S = 12 * 60 * 60;
const SESSION_S = 7 * 24 * 60 * 60;

/**
 * Rolling sign-in. Tokens used to expire 7 days after sign-in whatever the person was doing — one
 * ran out in the middle of a recorded meeting, the tab was signed out and the recording stopped.
 * Now any request with a token older than 12 h gets a fresh 7-day one (same claims), so a session
 * ends only after 7 days of not using the panel. Whether the session is still VALID (revoked,
 * password changed, deactivated) is still checked against the database on every API call.
 */
async function renewed(payload: JWTPayload, res: NextResponse): Promise<NextResponse> {
  const iat = typeof payload.iat === "number" ? payload.iat : 0;
  if (Date.now() / 1000 - iat < RENEW_AFTER_S) return res;
  // A token that names no recorded sign-in can't be ended one by one: it runs out instead of rolling on.
  if (typeof payload.sid !== "string") return res;
  try {
    const claims: Record<string, unknown> = { uid: payload.uid, role: payload.role, email: payload.email, tv: payload.tv, mc: payload.mc, sid: payload.sid };
    const token = await new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("7d").sign(SECRET);
    res.cookies.set(COOKIE, token, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/", maxAge: SESSION_S });
  } catch {
    /* keep the current token; it is still valid */
  }
  return res;
}

async function decode(token: string | undefined): Promise<JWTPayload | null> {
  // Fail closed on a missing / short key (lib/auth.ts refuses one too).
  if (!token || SECRET.length < 32) return null;
  try {
    // Pin the algorithm so a future key-type refactor can't open an alg-confusion hole.
    const { payload } = await jwtVerify(token, SECRET, { algorithms: ["HS256"] });
    return typeof payload.uid === "string" && payload.uid ? payload : null;
  } catch {
    return null;
  }
}

/**
 * Next 16's "proxy" file convention (the rename of middleware). It is the one
 * request gate: mints the CSP nonce, hardens every dynamically-rendered
 * response, and performs the auth redirect before any route runs.
 */

/**
 * Per-request Content-Security-Policy. In production scripts are locked to a
 * one-time nonce + 'strict-dynamic' (NO 'unsafe-inline') — the strongest
 * practical XSS defense for Next.js. In development script-src is relaxed so
 * HMR / React Fast Refresh keep working.
 */
/** " wss://<project>.supabase.co" for chat's live channel (Realtime only — the database stays server-side). */
function realtimeOrigin(): string {
  try {
    const host = new URL(process.env.SUPABASE_URL || "").host;
    return host ? ` wss://${host}/realtime/` : "";
  } catch {
    return "";
  }
}

/**
 * A file run from an attachment (`?run=1`, an HTML report with its own scripts): the page is put in
 * a SANDBOX by this header (an opaque origin even when opened in a tab of its own), so its scripts
 * can't read the panel, its storage or the sign-in cookie, nor call the API as the viewer (the cookie
 * is SameSite=Strict and never sent from an opaque origin). Inside the box anything goes: inline
 * scripts, CDN libraries, charts, outside data. Only the panel's own pages may frame it.
 */
const REPORT_CSP = [
  "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads",
  "default-src * data: blob: 'unsafe-inline' 'unsafe-eval'",
  "frame-ancestors 'self'",
].join("; ");

function buildCsp(nonce: string): string {
  const isProd = process.env.NODE_ENV === "production";
  const scriptSrc = isProd
    ? `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`
    : "script-src 'self' 'unsafe-inline' 'unsafe-eval'";
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    // Attachment previews are loaded straight from the private bucket via
    // short-lived signed URLs; blob: covers client-side image downscaling.
    // Store-listing app icons come straight from Google's and Apple's CDNs.
    "img-src 'self' data: blob: https://*.supabase.co https://play-lh.googleusercontent.com https://*.mzstatic.com",
    "media-src 'self' blob: https://*.supabase.co",
    "font-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    scriptSrc,
    // The browser talks to our own API routes — Supabase is reached server-side
    // — and to ONE Google path: a large attachment's bytes go straight to the
    // Shared Drive upload session the panel opened (Drive's upload endpoint
    // only; nothing else at Google is reachable from a page). Chat's live channel
    // is the project's Realtime socket (wss), private channels only (049).
    `connect-src 'self' https://www.googleapis.com/upload/drive/${realtimeOrigin()}`,
    "object-src 'none'",
    "worker-src 'self'",
  ].join("; ");
}

export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // One nonce per request.
  const nonce = btoa(crypto.randomUUID());
  const csp = buildCsp(nonce);

  // The nonce must reach Next on the REQUEST headers so it stamps its own inline
  // scripts; the browser enforces the same policy via the RESPONSE header.
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("content-security-policy", csp);

  // Mirror next.config.mjs's securityHeaders VERBATIM: responses crafted here
  // (401 JSON, login redirects) never pass through the router, so next.config's
  // headers() doesn't reach them.
  const runFile = ATTACHMENT_FILE.test(pathname) && req.nextUrl.searchParams.get("run") === "1";
  const harden = (res: NextResponse) => {
    res.headers.set("Content-Security-Policy", runFile ? REPORT_CSP : csp);
    res.headers.set("X-Frame-Options", runFile ? "SAMEORIGIN" : "DENY");
    res.headers.set("X-Content-Type-Options", "nosniff");
    res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
    res.headers.set("Permissions-Policy", "camera=(), microphone=(self), display-capture=(self), geolocation=(), payment=(), usb=(), browsing-topics=()");
    res.headers.set("X-DNS-Prefetch-Control", "off");
    res.headers.set("X-Robots-Tag", "noindex, nofollow");
    res.headers.set("Cross-Origin-Opener-Policy", "same-origin");
    res.headers.set("Cross-Origin-Resource-Policy", "same-origin");
    res.headers.set("X-Permitted-Cross-Domain-Policies", "none");
    if (process.env.NODE_ENV === "production") {
      res.headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
    }
    // Only DYNAMIC responses pass through here (the matcher excludes static
    // assets), so a blanket no-store is correct — it keeps a logged-out Back
    // press from repainting an authed page out of the HTTP/bfcache.
    // The store-icon relay (/api/icon) sets its own long-lived cache header;
    // everything else dynamic is personal and must not be cached.
    // (Also exempt: a task attachment's file. It never changes under its id, so the route marks it
    // privately cacheable with revalidation — kept by the browser, re-checked on every open (304), so it never opens signed out.)
    if (!pathname.startsWith("/api/icon") && !ATTACHMENT_FILE.test(pathname)) res.headers.set("Cache-Control", "no-store, must-revalidate");
    res.headers.delete("x-powered-by");
    res.headers.delete("x-nextjs-cache");
    res.headers.delete("x-nextjs-prerender");
    res.headers.delete("x-nextjs-stale-time");
    res.headers.delete("x-matched-path");
    return res;
  };
  const rendered = () => harden(NextResponse.next({ request: { headers: requestHeaders } }));
  const withCsp = harden;

  // Another website may never make the browser write here. The cookie is SameSite=Strict already; this
  // refuses the request itself (sign-in included), and one from a sandboxed report too.
  if (pathname.startsWith("/api") && !/^(GET|HEAD|OPTIONS)$/.test(req.method)) {
    const from = req.headers.get("sec-fetch-site");
    if (from === "cross-site" || from === "same-site") return withCsp(NextResponse.json({ error: "Not allowed" }, { status: 403 }));
  }
  // An uploaded page runs ONLY inside the panel's viewer (an iframe). Opened as a page of its own it would
  // sit under the panel's address and could imitate the sign-in screen: there it downloads instead.
  if (runFile && req.headers.get("sec-fetch-dest") !== "iframe") {
    const url = req.nextUrl.clone();
    url.search = "?download=1";
    return withCsp(NextResponse.redirect(url));
  }

  // Public paths. /login is handled below — an authed user is bounced off it.
  // Public: sign-in, the cron hook (secret-checked inside) and the store-icon
  // relay (public artwork; its host allowlist lives in the route).
  if (pathname.startsWith("/api/auth") || pathname.startsWith("/api/cron") || pathname.startsWith("/api/icon")) {
    return rendered();
  }
  // A client's read-only release page (069 share_links): the token in the path is the key (checked by the page).
  if (pathname.startsWith("/share/")) {
    const res = rendered();
    res.headers.set("X-Robots-Tag", "noindex, nofollow");
    res.headers.set("Referrer-Policy", "no-referrer");
    return res;
  }

  const payload = await decode(req.cookies.get(COOKIE)?.value);

  // The login screen: signed-in users are redirected away, so Back can never
  // show the login form to an authenticated user.
  if (pathname === "/login") {
    // Reached BY signing out or by a session ending (lib/signout.ts): always
    // show the form and expire the cookie on this response. The logout call
    // already cleared it — this is the guarantee for a browser that kept it
    // (seen on one Mac: sign-out bounced back to the dashboard) and for a
    // REVOKED token, which still decodes and would otherwise loop / → /login.
    const sp = req.nextUrl.searchParams;
    if (sp.has("signedout") || sp.has("expired")) {
      const res = rendered();
      if (req.cookies.has(COOKIE)) {
        res.cookies.set(COOKIE, "", { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/", maxAge: 0, expires: new Date(0) });
      }
      return res;
    }
    if (payload) {
      const url = req.nextUrl.clone();
      url.pathname = payload.mc === true ? "/set-password" : "/";
      url.search = "";
      return withCsp(NextResponse.redirect(url));
    }
    return rendered();
  }

  // Not signed in.
  if (!payload) {
    if (pathname.startsWith("/api")) {
      return withCsp(NextResponse.json({ error: "Unauthorized" }, { status: 401 }));
    }
    // The session cookie is SameSite=Strict, and a page opened from OUTSIDE the site — the installed
    // app's home-screen icon, a notification, a link in another app — can arrive without it although
    // the person is signed in (that sent the installed app to the login page on every launch). Such a
    // navigation gets one tiny page that reloads the same address from the site itself, which does
    // carry the cookie. Signed out for real: the reload is same-origin, so it goes to /login below —
    // never a loop. Browsers without Fetch Metadata skip this.
    const site = req.headers.get("sec-fetch-site");
    if (req.method === "GET" && req.headers.get("sec-fetch-mode") === "navigate" && site && site !== "same-origin" && !req.cookies.has(COOKIE)) {
      return withCsp(
        new NextResponse(
          '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta http-equiv="refresh" content="0"><title>FactoTasks</title>',
          { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
        ),
      );
    }
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    // Remember where they were heading (same-origin path only) so sign-in
    // lands on the shared task/meeting link instead of the dashboard.
    const next = `${pathname}${req.nextUrl.search}`;
    url.search = next !== "/" && next.startsWith("/") && !next.startsWith("//") ? `?next=${encodeURIComponent(next)}` : "";
    return withCsp(NextResponse.redirect(url));
  }

  // Mandatory password change (first login / after a reset): block everything
  // except the set-password screen until it's done.
  if (payload.mc === true && pathname !== "/set-password") {
    if (pathname.startsWith("/api")) {
      return withCsp(NextResponse.json({ error: "Password change required" }, { status: 403 }));
    }
    const url = req.nextUrl.clone();
    const wanted = pathname + (req.nextUrl.search || "");
    url.pathname = "/set-password";
    url.search = pathname !== "/" ? `?next=${encodeURIComponent(wanted)}` : "";
    return withCsp(NextResponse.redirect(url));
  }

  return renewed(payload, rendered());
}

export const config = {
  // Skip ONLY paths that can actually BE static files: Next internals
  // (/_next/*), the /brand/* asset folder, the PDF.js runtime (/pdfjs/*: worker, fonts,
  // decoders — public library files), and ROOT-level files with a known
  // static extension ([^/]+ = no slash, so /robots.txt and /icon.png match but
  // nested paths never do). Dynamic routes must always pass through here
  // regardless of how their URL ends.
  matcher: [
    "/((?!_next|brand/|pdfjs/|[^/]+\\.(?:png|jpg|jpeg|gif|svg|ico|webp|avif|txt|xml|json|webmanifest|js|css|map|woff2?|ttf|html)$).*)",
  ],
};
