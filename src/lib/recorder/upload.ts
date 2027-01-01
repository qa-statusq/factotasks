import type { Recording } from "@/lib/types";

/** One piece sent at a time; every piece but the last must be a multiple of GRAIN (the storage's rule). */
export const CHUNK = 2 * 1024 * 1024;
export const GRAIN = 256 * 1024;
/** Send what has piled up at least this often, so very little is ever only on the device. */
export const FLUSH_MS = 5000;
/** How long the server leaves an upload open while nothing arrives (a sign-in that ended, no internet). */
export const SIGN_IN_WAIT_MS = 60 * 60_000;

export interface PutResult {
  ok: boolean;
  done?: boolean;
  received?: number;
  recording?: Recording | null;
  error?: string;
  /** 0 = no answer (offline, dropped, stalled). */
  status: number;
}

/** A connection that moves nothing for this long is dead: give it up and go on with a new one. */
const STALL_MS = 30_000;
/** Everything is sent and the storage is still closing the file. */
const ANSWER_MS = 90_000;

/**
 * PUT one piece. XHR, because it reports upload progress: a phone that changes from Wi-Fi to mobile data
 * leaves the old connection hanging without an error, and waiting out a long timeout stalled the upload.
 */
export function putChunk(recordingId: string, body: Blob, at: number, total: number | null, seconds: number | null): Promise<PutResult> {
  return new Promise((resolve) => {
    const x = new XMLHttpRequest();
    let timer = 0;
    const end = (r: PutResult) => {
      window.clearTimeout(timer);
      resolve(r);
    };
    const watch = (ms: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        end({ ok: false, status: 0 });
        x.abort();
      }, ms);
    };
    x.open("PUT", `/api/recordings/${recordingId}/chunk`);
    x.withCredentials = true;
    x.setRequestHeader("content-type", "application/octet-stream");
    x.setRequestHeader("x-chunk-offset", String(at));
    x.setRequestHeader("x-chunk-total", total == null ? "*" : String(total));
    if (seconds != null) x.setRequestHeader("x-duration-sec", String(Math.round(seconds)));
    x.upload.onprogress = () => watch(STALL_MS);
    x.upload.onload = () => watch(ANSWER_MS);
    x.onload = () => {
      let j: Partial<PutResult> = {};
      try {
        j = JSON.parse(x.responseText || "{}");
      } catch {
        /* not json */
      }
      end({ ...j, ok: x.status >= 200 && x.status < 300, status: x.status });
    };
    x.onerror = () => end({ ok: false, status: 0 });
    x.onabort = () => end({ ok: false, status: 0 });
    watch(STALL_MS);
    x.send(body);
  });
}
