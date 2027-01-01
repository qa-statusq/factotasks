/**
 * The device's own copy of a recording while it is being made (IndexedDB). A phone may close the app to save
 * battery, a laptop may run flat, the browser may crash: whatever had not gone up yet is still here, and the
 * next time the panel opens in this browser it is sent and the recording is closed properly.
 *
 * Best effort: without storage (private window, full disk) recording works exactly as before. Removed the
 * moment the recording is saved; anything left behind is dropped after a week.
 */
const DB = "ft-recorder";
const KEEP_DAYS = 7;

export interface LocalRecording {
  key: string;
  /** Who was recording: on a shared computer nobody else's sign-in ever sends it. */
  uid: string;
  meetingId: string;
  title: string;
  mode: "screen" | "audio";
  mime: string;
  /** The server's row, once it exists. */
  recordingId: string | null;
  seconds: number;
  /** A write failed: the copy has a hole and can't be used. */
  broken: boolean;
  updated: number;
}

let opening: Promise<IDBDatabase | null> | null = null;
function open(): Promise<IDBDatabase | null> {
  return (opening ??= new Promise((resolve) => {
    try {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore("recordings", { keyPath: "key" });
        r.result.createObjectStore("parts", { keyPath: ["key", "seq"] });
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => resolve(null);
      r.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  }));
}

async function run<T>(mode: IDBTransactionMode, fn: (t: IDBTransaction) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await open();
  if (!db) throw new Error("no local storage");
  return new Promise<T | undefined>((resolve, reject) => {
    const t = db.transaction(["recordings", "parts"], mode);
    const r = fn(t);
    t.oncomplete = () => resolve(r ? r.result : undefined);
    t.onerror = t.onabort = () => reject(t.error ?? new Error("storage failed"));
  });
}

const partsOf = (key: string) => IDBKeyRange.bound([key, 0], [key, Number.MAX_SAFE_INTEGER]);
const lockName = (key: string) => `ft-recording:${key}`;

/** One recording's copy, written as it is made. */
export class LocalCopy {
  private seq = 0;
  private free: () => void = () => undefined;
  private row: LocalRecording;
  private last: Promise<unknown>;

  constructor(r: Pick<LocalRecording, "uid" | "meetingId" | "title" | "mode" | "mime">) {
    this.row = { ...r, key: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`, recordingId: null, seconds: 0, broken: false, updated: Date.now() };
    // Held while this tab lives: another tab sees the recording is being made and leaves it alone.
    try {
      void navigator.locks?.request(lockName(this.row.key), () => new Promise<void>((done) => (this.free = done))).catch(() => undefined);
    } catch {
      /* no locks: `updated` tells */
    }
    this.last = this.save();
  }

  /** The bytes are safe on this device. */
  get ok() {
    return !this.row.broken;
  }

  private save() {
    this.row.updated = Date.now();
    const row = { ...this.row };
    return run("readwrite", (t) => void t.objectStore("recordings").put(row)).catch(() => undefined);
  }

  setRow(id: string) {
    this.row.recordingId = id;
    void this.save();
  }

  add(data: Blob, seconds: number) {
    if (this.row.broken) return;
    const seq = this.seq++;
    this.row.seconds = Math.max(this.row.seconds, seconds);
    this.row.updated = Date.now();
    const row = { ...this.row };
    this.last = run("readwrite", (t) => {
      t.objectStore("parts").put({ key: row.key, seq, data });
      t.objectStore("recordings").put(row);
    }).catch(() => {
      // Full disk or no storage: stop copying and give the space back.
      if (this.row.broken) return;
      this.row.broken = true;
      void removeLocal(row.key);
    });
  }

  /** Saved on the server: the copy goes. */
  async remove() {
    this.row.broken = true; // nothing is written after this
    await this.last;
    await removeLocal(this.row.key);
    this.free();
  }
}

export async function removeLocal(key: string): Promise<void> {
  await run("readwrite", (t) => {
    t.objectStore("parts").delete(partsOf(key));
    t.objectStore("recordings").delete(key);
  }).catch(() => undefined);
}

/** Is this leftover this person's to send? */
export const isMine = (r: Pick<LocalRecording, "uid">, uid: string) => !!uid && r.uid === uid;

/**
 * Recordings this person was making in this browser when it was closed. `send` gets each with its bytes, one at a time, under
 * the recording's lock (so two open tabs never both send it); it returns true when the copy may go.
 */
export async function leftBehind(uid: string, send: (r: LocalRecording, blobs: Blob[]) => Promise<boolean>): Promise<void> {
  const rows = (await run<LocalRecording[]>("readonly", (t) => t.objectStore("recordings").getAll()).catch(() => undefined)) ?? [];
  for (const r of rows) {
    const go = async () => {
      if (r.broken || Date.now() - r.updated > KEEP_DAYS * 86_400_000) return removeLocal(r.key);
      if (!isMine(r, uid)) return;
      const parts = (await run<{ seq: number; data: Blob }[]>("readonly", (t) => t.objectStore("parts").getAll(partsOf(r.key))).catch(() => undefined)) ?? [];
      // Every part from the first on, in order; the file is only readable up to a hole.
      const blobs: Blob[] = [];
      for (const p of parts) {
        if (p.seq !== blobs.length) break;
        blobs.push(p.data);
      }
      if (await send(r, blobs)) await removeLocal(r.key);
    };
    if (navigator.locks) await navigator.locks.request(lockName(r.key), { ifAvailable: true }, async (l) => (l ? go() : undefined)).catch(() => undefined);
    else if (Date.now() - r.updated > 60_000) await go().catch(() => undefined);
  }
}
