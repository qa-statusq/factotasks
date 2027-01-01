"use client";

import { useEffect } from "react";
import { clientDevice } from "@/lib/client-device";

/**
 * Sends browser-side crashes to /api/client-errors so they reach the server's error
 * log. Best-effort by design: de-duplicated, at most MAX_REPORTS per page load,
 * fire-and-forget (the answer — even a 401 — is never read, so reporting can never
 * sign a tab out, retry, or loop), and nothing in here may throw.
 */
const MAX_REPORTS = 10;
let sent = 0;
const seen = new Set<string>();

type Report = { kind: string; message: string; stack?: string; where?: string; digest?: string };

const cut = (s: unknown, max: number) => (typeof s === "string" ? s.slice(0, max) : undefined);

/** Noise every browser emits that says nothing about this app. */
const IGNORE = /ResizeObserver loop|Script error\.?$|AbortError|The user aborted a request|signal is aborted/i;

export function reportClientError(e: unknown, kind: string, where?: string) {
  try {
    if (typeof window === "undefined" || sent >= MAX_REPORTS) return;
    const err = e as { message?: unknown; stack?: unknown; name?: unknown; digest?: unknown } | null;
    const message = cut(err && typeof err === "object" ? err.message : String(e), 1000) || "Unknown error";
    if (IGNORE.test(message) || (err && err.name === "AbortError")) return;
    const sig = `${kind}|${message}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    sent++;
    const r: Report = { kind, message, stack: cut(err?.stack, 8000), where: cut(where, 120), digest: cut(err?.digest, 120) };
    const body = JSON.stringify({ ...r, route: window.location.pathname.slice(0, 300), ua: cut(clientDevice(), 300) });
    if (body.length > 15_000) return;
    void fetch("/api/client-errors", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      keepalive: true,
      body,
    }).catch(() => {});
  } catch {
    /* reporting must never become the error */
  }
}

/** Mounted once (app shell): uncaught errors and unhandled promise rejections. */
export function ErrorReporter() {
  useEffect(() => {
    const onError = (ev: ErrorEvent) => {
      // Resource load failures (img/script) arrive without an error object; skip them.
      if (!ev.error && !ev.message) return;
      reportClientError(ev.error ?? { message: ev.message, stack: `${ev.filename}:${ev.lineno}:${ev.colno}` }, "window.error");
    };
    const onRejection = (ev: PromiseRejectionEvent) => reportClientError(ev.reason, "unhandledrejection");
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);
  return null;
}
