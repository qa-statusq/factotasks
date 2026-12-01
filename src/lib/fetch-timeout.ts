/**
 * Server-side fetch with a ceiling on how long the OTHER side may take to start
 * answering. Two flavours:
 *
 *  - fetchWithin(url, init, ms): the whole exchange (headers AND body read) must
 *    finish within `ms` — for small JSON calls.
 *  - fetchHeadersWithin(url, init, ms): only the response HEADERS must arrive
 *    within `ms`; the body may then stream for as long as the reader keeps
 *    pulling — for file bytes piped to a browser (a slow viewer must not cut
 *    off a download that is flowing).
 *
 * A caller's own `init.signal` keeps working alongside the timeout. A timeout
 * rejects with a DOMException named "TimeoutError".
 */

export function fetchWithin(input: string | URL, init: RequestInit = {}, ms: number): Promise<Response> {
  const timeout = AbortSignal.timeout(ms);
  return fetch(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
}

export async function fetchHeadersWithin(input: string | URL, init: RequestInit = {}, ms: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new DOMException(`No answer within ${ms} ms`, "TimeoutError")), ms);
  try {
    return await fetch(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, ctrl.signal]) : ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** A dropped connection or a timeout (not an HTTP error answer): worth one retry for an idempotent call. */
export function isTransientFetchError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (e.name === "TimeoutError" || e.name === "AbortError") return false; // already waited long enough
  const msg = `${e.message} ${(e as { cause?: { code?: string } }).cause?.code ?? ""}`;
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR|socket|terminated|network/i.test(msg);
}
