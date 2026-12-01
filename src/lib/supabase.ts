import { createClient, SupabaseClient } from "@supabase/supabase-js";

// The global-WebSocket polyfill supabase-js needs at construction lives in
// src/instrumentation.ts (run once at server startup), so this module stays
// plain and synchronous.

let cached: SupabaseClient | null = null;

/**
 * Ceiling for ONE database call. Every screen is a single RPC that answers in
 * well under a second; a call still waiting after this is a stuck connection,
 * and without a ceiling it would hold the request (and its instance slot) until
 * the platform kills it. The timeout surfaces as a normal `error` on the result
 * (supabase-js turns a rejected fetch into one), so every caller's existing
 * error path answers. A caller's own abortSignal() still works alongside.
 */
const DB_TIMEOUT_MS = 25_000;
/** Legacy file-bucket calls move whole files (up to the 24 MB inline limit). */
const STORAGE_TIMEOUT_MS = 120_000;

const timedFetch: typeof fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const timeout = AbortSignal.timeout(url.includes("/storage/v1/") ? STORAGE_TIMEOUT_MS : DB_TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetch(input, { ...init, signal });
};

/**
 * Server-side Supabase client using the service-role key.
 * Never import this into a Client Component.
 */
export function getSupabase(): SupabaseClient {
  if (cached) return cached;

  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error(
      "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variables."
    );
  }

  cached = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: timedFetch },
  });
  return cached;
}
