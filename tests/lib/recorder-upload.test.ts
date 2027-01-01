import { describe, expect, it, vi } from "vitest";
import { FileUpload, type UploadEvents, type UploadIo, type Waiting } from "@/lib/recorder/file-upload";
import type { PutResult } from "@/lib/recorder/upload";
import type { Recording } from "@/lib/types";

const KB256 = 256 * 1024;
const piece = (n: number, fill = 1) => new Blob([new Uint8Array(n).fill(fill)]);

/** A server holding uploads like the real one: whole 256 KiB pieces at the right offset, 409 once closed. */
function server() {
  const rows = new Map<string, { bytes: number[]; closed: boolean }>();
  const s = {
    rows,
    online: true,
    signedIn: true,
    loseAnswers: 0,
    createStatus: 200,
    created: 0,
    waits: [] as number[],
    onWait: (() => undefined) as (n: number) => void,
    clock: 0,
    maxPiece: 0,
  };
  const rec = (id: string) => ({ id, size_bytes: rows.get(id)!.bytes.length }) as Recording;
  const io: UploadIo = {
    create: async () => {
      if (!s.online) return { status: 0 };
      if (s.createStatus !== 200) return { status: s.createStatus, error: "Meeting not found" };
      const id = `r${++s.created}`;
      rows.set(id, { bytes: [], closed: false });
      return { status: 200, recording: rec(id) };
    },
    put: async (id, body, at, total): Promise<PutResult> => {
      if (!s.online) return { ok: false, status: 0 };
      if (!s.signedIn) return { ok: false, status: 401 };
      const row = rows.get(id);
      if (!row) return { ok: false, status: 404, error: "Recording not found" };
      if (row.closed) return { ok: false, status: 409 };
      const data = new Uint8Array(await body.arrayBuffer());
      s.maxPiece = Math.max(s.maxPiece, data.length);
      const last = total != null && at + data.length === total;
      if (!last && data.length % KB256) return { ok: false, status: 400, error: "multiple of 256 KiB" };
      if (at === row.bytes.length) for (const b of data) row.bytes.push(b);
      if (last && row.bytes.length === total) row.closed = true;
      if (s.loseAnswers > 0) {
        s.loseAnswers--;
        return { ok: false, status: 0 };
      }
      return row.closed ? { ok: true, status: 200, done: true, recording: rec(id) } : { ok: true, status: 200, done: false, received: row.bytes.length };
    },
    status: async (id) => {
      if (!s.online) return { ok: false, status: 0 };
      const row = rows.get(id);
      if (!row) return { ok: false, status: 404 };
      return row.closed ? { ok: true, status: 200, done: true, recording: rec(id) } : { ok: true, status: 200, done: false, received: row.bytes.length };
    },
    discard: (id) => void rows.delete(id),
    wait: async (ms) => {
      s.waits.push(ms);
      s.clock += ms;
      s.onWait(s.waits.length);
      await new Promise((r) => setTimeout(r, 0));
    },
    now: () => s.clock,
  };
  return { s, io };
}
function upload(io: UploadIo, from?: ConstructorParameters<typeof FileUpload>[4]) {
  const waiting: Waiting[] = [];
  const ev = { onDone: vi.fn(), onRefused: vi.fn(), onEmpty: vi.fn(), onRow: vi.fn(), onWaiting: (w: Waiting) => void waiting.push(w) } satisfies UploadEvents;
  return { up: new FileUpload(io, ev, "audio/webm", () => 1, from), ev, waiting };
}
const settle = () => new Promise((r) => setTimeout(r, 80));

describe("saving never stops a recording", () => {
  it("sends while recording and closes with exactly the bytes recorded", async () => {
    const { s, io } = server();
    const { up, ev } = upload(io);
    for (let i = 0; i < 10; i++) up.push(piece(300_000, i));
    await settle();
    expect(up.sent).toBeGreaterThan(0);
    await up.finish(10);
    await vi.waitFor(() => expect(ev.onDone).toHaveBeenCalledOnce());
    const row = s.rows.get("r1")!;
    expect(row.bytes.length).toBe(3_000_000);
    expect([0, 300_000, 2_999_999].map((i) => row.bytes[i])).toEqual([0, 1, 9]);
  });
  it("offline for an hour: nothing is refused, everything arrives once it is back", async () => {
    const { s, io } = server();
    const { up, ev, waiting } = upload(io);
    up.push(piece(KB256 * 9));
    await settle();
    s.online = false;
    s.onWait = (n) => {
      up.push(piece(200_000, 2));
      if (n === 30) s.online = true;
    };
    up.push(piece(KB256 * 9));
    await vi.waitFor(() => expect(s.waits.length).toBeGreaterThanOrEqual(30), 4000);
    s.onWait = () => undefined;
    await up.finish(3600);
    await vi.waitFor(() => expect(ev.onDone).toHaveBeenCalledOnce());
    expect(ev.onRefused).not.toHaveBeenCalled();
    expect(s.rows.get("r1")!.bytes.length).toBe(up.recorded);
    expect(waiting).toEqual(expect.arrayContaining(["network", null]));
    // A long backlog goes up in normal pieces (one huge last piece was refused as too large).
    expect(s.maxPiece).toBeLessThanOrEqual(2 * 1024 * 1024);
  });
  it("no connection when it starts: the upload is opened later", async () => {
    const { s, io } = server();
    const { up, ev } = upload(io);
    s.online = false;
    s.onWait = (n) => void (n === 5 && (s.online = true));
    up.push(piece(50_000));
    await up.pump();
    await up.finish(4);
    await vi.waitFor(() => expect(ev.onDone).toHaveBeenCalledOnce());
    expect(s.rows.get("r1")!.bytes.length).toBe(50_000);
  });
  it("an answer lost on the way is not sent twice, the last one included", async () => {
    const { s, io } = server();
    const { up, ev } = upload(io);
    s.loseAnswers = 1;
    up.push(piece(KB256 * 10));
    await settle();
    s.loseAnswers = 1;
    await up.finish(9);
    await vi.waitFor(() => expect(ev.onDone).toHaveBeenCalledOnce());
    expect(s.created).toBe(1);
    expect(s.rows.get("r1")!.bytes.length).toBe(KB256 * 10);
  });
  it("the row was taken away (or closed) meanwhile: the whole file goes up again as a new one", async () => {
    for (const how of ["gone", "closed"]) {
      const { s, io } = server();
      const { up, ev } = upload(io);
      up.push(piece(KB256 * 9, 7));
      await settle();
      if (how === "gone") s.rows.delete("r1");
      else s.rows.get("r1")!.closed = true;
      up.push(piece(KB256 * 9, 8));
      await settle();
      await up.finish(20);
      await settle();
      expect(ev.onRefused).not.toHaveBeenCalled();
      expect(s.rows.get("r2")!.bytes.length).toBe(KB256 * 18);
      expect(s.rows.get("r2")!.closed).toBe(true);
    }
  });
  it("a sign-in that ended: waits, then goes on", async () => {
    const { s, io } = server();
    const { up, ev, waiting } = upload(io);
    up.push(piece(KB256));
    await settle();
    s.signedIn = false;
    s.onWait = (n) => void (n === 4 && (s.signedIn = true));
    await up.finish(5);
    await vi.waitFor(() => expect(ev.onDone).toHaveBeenCalledOnce());
    expect(waiting).toEqual(["signin", null]);
  });
  it("a real refusal is said once and the file can still be downloaded", async () => {
    const { s, io } = server();
    s.createStatus = 404;
    const { up, ev } = upload(io);
    up.push(piece(1000));
    await settle();
    expect(ev.onRefused).toHaveBeenCalledWith("Meeting not found");
    up.push(piece(1000));
    expect(up.blob()!.size).toBe(2000);
  });
  it("nothing captured: the empty row is taken back", async () => {
    const { s, io } = server();
    const { up, ev } = upload(io);
    await up.pump();
    await up.finish(0);
    expect(ev.onEmpty).toHaveBeenCalledOnce();
    expect(s.rows.size).toBe(0);
  });
  it("a file kept on the device goes on from where the server stands", async () => {
    const { s, io } = server();
    s.rows.set("old", { bytes: new Array(KB256).fill(3), closed: false });
    const { up, ev } = upload(io, { id: "old", blobs: [piece(200_000, 3), piece(200_000, 3), piece(5, 4)], sent: KB256 });
    await up.finish(40);
    await vi.waitFor(() => expect(ev.onDone).toHaveBeenCalledOnce());
    expect(s.created).toBe(0);
    expect(s.rows.get("old")!.bytes.length).toBe(400_005);
  });
});
