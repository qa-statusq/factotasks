import { CHUNK, FLUSH_MS, GRAIN, type PutResult } from "./upload";
import type { Recording } from "@/lib/types";

/** What the outside world does for an upload (the server calls, the clock) — passed in, so the rules below are tested alone. */
export interface UploadIo {
  /** Opens the upload on the server: the new recording's row. */
  create: () => Promise<{ status: number; recording?: Recording; error?: string }>;
  put: (id: string, body: Blob, at: number, total: number | null, seconds: number | null) => Promise<PutResult>;
  /** Where the upload stands on the server. */
  status: (id: string) => Promise<PutResult>;
  /** Takes back a row that never got a byte. */
  discard: (id: string) => void;
  /** Resolves after `ms`, or sooner when the internet or the page comes back. */
  wait: (ms: number) => Promise<void>;
  now: () => number;
}

/** Why nothing is going up at the moment (the recording itself goes on). */
export type Waiting = "network" | "signin" | null;

export interface UploadEvents {
  onRow?: (id: string) => void;
  onProgress?: () => void;
  onWaiting?: (w: Waiting) => void;
  onDone?: (r: Recording | null) => void;
  /** Nothing was captured at all. */
  onEmpty?: () => void;
  /** The server refused it for good. The bytes are still here (blob()). */
  onRefused?: (error: string) => void;
}

const KEEP_UP_TO = 1024 ** 3;
const MAX_RESTARTS = 3;
/** 1.5 s, 3 s, 6 s … at most 30 s between tries. */
const pause = (n: number) => Math.min(30_000, 1500 * 2 ** Math.min(n, 5));
/** No answer, too busy, a server error: worth trying again. Anything else is an answer. */
const passing = (status: number) => status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;

/**
 * One recording file on its way to the server, piece by piece, while it is still being recorded.
 *
 * The rule everything here follows: SAVING NEVER STOPS RECORDING. No internet, an ended sign-in, a restarted
 * server — bytes pile up here (and in the device's own copy) and go up when it works again, for as long as it takes.
 * Bytes leave the queue only when the server has confirmed them. If the server lost or closed the upload
 * meanwhile, the whole file starts again from the kept copy.
 */
export class FileUpload {
  id: string | null;
  /** Bytes the server has confirmed. */
  sent = 0;
  /** Bytes captured so far (only grows). */
  recorded = 0;
  state: "open" | "done" | "refused" = "open";
  waiting: Waiting = null;
  private queue: Blob[] = [];
  private queued = 0;
  private all: Blob[] = [];
  /** Every byte from the start is still in `all`. */
  private whole = true;
  private ended = false;
  private seconds: number | null = null;
  private running = false;
  private lastSend: number;
  private restarts = 0;

  constructor(
    private io: UploadIo,
    private ev: UploadEvents,
    private mime: string,
    private elapsed: () => number,
    /** A file that exists already (kept on the device, or tried again), and how much of it the server has. */
    from?: { id: string | null; blobs: Blob[]; sent: number }
  ) {
    this.id = from?.id ?? null;
    this.lastSend = io.now();
    if (from) {
      this.all = from.blobs;
      this.queue = [...from.blobs];
      this.queued = this.recorded = from.blobs.reduce((n, b) => n + b.size, 0);
      this.confirm(from.sent);
    }
  }

  push(b: Blob) {
    if (!b.size || this.ended) return;
    this.recorded += b.size;
    this.queue.push(b);
    this.queued += b.size;
    if (this.whole) {
      if (this.recorded > KEEP_UP_TO) {
        this.whole = false;
        this.all = [];
      } else this.all.push(b);
    }
    void this.pump();
  }

  /** The recorder stopped; `seconds` is the file's own length. */
  finish(seconds: number): Promise<void> {
    this.seconds ??= seconds;
    this.ended = true;
    return this.pump();
  }

  /** The whole file, while it is still all here. */
  blob(): Blob | null {
    return this.whole && this.all.length ? new Blob(this.all, { type: this.mime }) : null;
  }

  /** Send whatever is due. Safe to call any time; only one run is ever going. */
  async pump(): Promise<void> {
    if (this.running || this.state !== "open") return;
    this.running = true;
    let tries = 0;
    try {
      while (this.state === "open") {
        const final = this.ended;
        if (final && !this.recorded) {
          this.state = "done";
          if (this.id) this.io.discard(this.id);
          this.ev.onEmpty?.();
          return;
        }
        if (!this.id) {
          const r = await this.io.create();
          if (r.recording) {
            this.id = r.recording.id;
            this.hold(null);
            tries = 0;
            this.ev.onRow?.(this.id);
          } else if (r.status === 401 || passing(r.status)) {
            this.hold(r.status === 401 ? "signin" : "network");
            await this.io.wait(pause(tries++));
          } else return this.refuse(r.error || "the server refused it");
          continue;
        }
        const due = this.queued >= CHUNK || (this.queued >= GRAIN && this.io.now() - this.lastSend > FLUSH_MS);
        if (!final && !due) return;
        // Whole GRAINs, except the very last piece of the file.
        const last = final && this.queued <= CHUNK;
        const size = last ? this.queued : Math.floor(Math.min(this.queued, CHUNK) / GRAIN) * GRAIN;
        const total = final ? this.sent + this.queued : null;
        this.lastSend = this.io.now();
        const at = this.sent;
        const r = await this.io.put(this.id, this.peek(size), at, total, final ? this.seconds : this.elapsed());
        if (r.ok) {
          tries = 0;
          this.hold(null);
          if (r.done) return this.finished(r.recording ?? null);
          // Normally at + size; less when the storage kept only part of it.
          if (!this.confirm(typeof r.received === "number" ? r.received : at + size) && !(await this.startAgain())) return;
          continue;
        }
        if (r.status === 401) {
          this.hold("signin");
          await this.io.wait(10_000);
          continue;
        }
        if (r.status === 413) return this.refuse(r.error || "it is too large");
        if (passing(r.status)) {
          this.hold("network");
          await this.io.wait(pause(tries++));
        }
        // The answer may have been lost on the way back: ask where the upload really stands.
        const s = await this.io.status(this.id);
        if (s.ok && s.done) {
          // The server closed it itself (nothing came for over an hour) before the end of the file?
          if (s.recording && s.recording.size_bytes < this.recorded && (await this.startAgain())) continue;
          if (this.state !== "open") return;
          return this.finished(s.recording ?? null);
        }
        if (s.ok && typeof s.received === "number" && s.received > 0 && this.confirm(s.received)) {
          // Refused although the upload still stands: slowly, and not for ever.
          if (passing(r.status)) continue;
          await this.io.wait(pause(tries++));
          if (tries < 6) continue;
        }
        if (passing(r.status) && (!s.ok ? passing(s.status) || s.status === 401 : at === 0)) continue;
        // The row or the storage's session is gone: everything again, as a new recording.
        if (!(await this.startAgain(r.error))) return;
      }
    } finally {
      this.running = false;
    }
  }

  private hold(w: Waiting) {
    if (this.waiting === w) return;
    this.waiting = w;
    this.ev.onWaiting?.(w);
  }

  private peek(size: number): Blob {
    const parts: Blob[] = [];
    let have = 0;
    for (const b of this.queue) {
      if (have >= size) break;
      const part = have + b.size <= size ? b : b.slice(0, size - have);
      parts.push(part);
      have += part.size;
    }
    return new Blob(parts, { type: this.mime });
  }

  /** The server holds `received` bytes: those leave the queue. False when it holds less than it once confirmed. */
  private confirm(received: number): boolean {
    let n = received - this.sent;
    if (n < 0 || n > this.queued) return false;
    this.sent = received;
    this.queued -= n;
    while (n > 0) {
      const b = this.queue[0];
      if (b.size <= n) {
        n -= b.size;
        this.queue.shift();
      } else {
        this.queue[0] = b.slice(n);
        n = 0;
      }
    }
    this.ev.onProgress?.();
    return true;
  }

  private async startAgain(why?: string): Promise<boolean> {
    if (!this.whole || this.restarts >= MAX_RESTARTS) {
      this.refuse(why || "the server lost the upload");
      return false;
    }
    await this.io.wait(pause(this.restarts++));
    this.id = null;
    this.sent = 0;
    this.queue = [...this.all];
    this.queued = this.recorded;
    return true;
  }

  private finished(r: Recording | null) {
    this.state = "done";
    this.sent = this.recorded;
    this.queue = [];
    this.all = [];
    this.hold(null);
    this.ev.onDone?.(r);
  }

  private refuse(error: string) {
    this.state = "refused";
    this.hold(null);
    this.ev.onRefused?.(error);
  }
}
