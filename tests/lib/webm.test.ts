import { describe, expect, it } from "vitest";
import { patchWebmHead } from "@/lib/webm-duration";
import { buildCues, cuesLength, scanWebm, type WebmSeekIndex } from "@/lib/webm-cues";

/* ----------------------- a tiny EBML writer for fixtures ----------------------- */

const idBytes = (id: number): number[] => {
  const out: number[] = [];
  for (let v = id; v > 0; v = Math.floor(v / 256)) out.unshift(v & 0xff);
  return out;
};
/** EBML size field: shortest form, or `len` bytes when forced. */
const sizeBytes = (n: number, len?: number): number[] => {
  let l = len ?? 1;
  if (len === undefined) while (n >= 2 ** (7 * l) - 1) l++;
  const out: number[] = [];
  let v = n;
  for (let i = 0; i < l; i++) {
    out.unshift(v % 256);
    v = Math.floor(v / 256);
  }
  out[0] |= 0x80 >> (l - 1);
  return out;
};
const UNKNOWN = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
const cat = (...parts: (number[] | Uint8Array)[]) => Uint8Array.from(parts.flatMap((p) => Array.from(p)));
const el = (id: number, ...payload: (number[] | Uint8Array)[]) => {
  const body = cat(...payload);
  return cat(idBytes(id), sizeBytes(body.length), body);
};
const elUnknown = (id: number, ...payload: (number[] | Uint8Array)[]) => cat(idBytes(id), UNKNOWN, cat(...payload));
const uint = (v: number, len = 1) => sizeBytes(0, len).map((_, i) => Math.floor(v / 256 ** (len - 1 - i)) % 256);
const text = (s: string) => Array.from(new TextEncoder().encode(s));

const EBML = 0x1a45dfa3, SEGMENT = 0x18538067, INFO = 0x1549a966, TIMECODE_SCALE = 0x2ad7b1, DURATION = 0x4489, MUXING_APP = 0x4d80;
const TRACKS = 0x1654ae6b, TRACK_ENTRY = 0xae, TRACK_NUMBER = 0xd7, TRACK_TYPE = 0x83, CLUSTER = 0x1f43b675, TIMECODE = 0xe7;
const SIMPLE_BLOCK = 0xa3, BLOCK_GROUP = 0xa0, BLOCK = 0xa1, CUES = 0x1c53bb6b;

const ebmlHeader = el(EBML, el(0x4282, text("webm")));
const info = (...extra: Uint8Array[]) => el(INFO, el(TIMECODE_SCALE, uint(1_000_000, 3)), el(MUXING_APP, text("Chrome")), ...extra);

/** Read the Duration float back out of a patched head. */
function durationIn(head: Uint8Array): number | null {
  for (let i = 0; i + 11 <= head.length; i++) {
    if (head[i] === 0x44 && head[i + 1] === 0x89 && head[i + 2] === 0x88) return new DataView(head.buffer, head.byteOffset + i + 3, 8).getFloat64(0, false);
  }
  return null;
}

/* --------------------------------- patchWebmHead -------------------------------- */

describe("patchWebmHead", () => {
  const seg = elUnknown(SEGMENT);
  const tail = cat(el(TRACKS, el(TRACK_ENTRY, el(TRACK_NUMBER, [1]))), elUnknown(CLUSTER, el(TIMECODE, [0])));

  it("adds a Duration (ms at the default 1 ms timecode scale) to the Info", () => {
    const inf = info();
    const file = cat(ebmlHeader, seg, inf, tail);
    const p = patchWebmHead(file, 75.5)!;
    expect(p).not.toBeNull();
    const infoAt = ebmlHeader.length + seg.length;
    expect(p.replaces).toBe(infoAt + inf.length);
    // Everything before the Info is untouched; the Info grew by exactly the Duration element.
    expect(Array.from(p.head.subarray(0, infoAt + 4))).toEqual(Array.from(file.subarray(0, infoAt + 4)));
    expect(p.head.length).toBe(infoAt + inf.length + 11);
    expect(p.head[infoAt + 4]).toBe(0x80 | (inf.length - 5 + 11)); // new 1-byte size
    expect(durationIn(p.head)).toBe(75_500);
    // The rest of the file follows unchanged after `replaces`.
    const whole = cat(p.head, file.subarray(p.replaces));
    expect(Array.from(whole.subarray(whole.length - tail.length))).toEqual(Array.from(tail));
  });

  it("honours a custom TimecodeScale", () => {
    const inf = el(INFO, el(TIMECODE_SCALE, uint(1000, 2)));
    const p = patchWebmHead(cat(ebmlHeader, seg, inf, tail), 2)!;
    expect(durationIn(p.head)).toBe(2_000_000);
  });

  it("widens the Info size field when the Duration makes it longer", () => {
    const big = el(INFO, el(TIMECODE_SCALE, uint(1_000_000, 3)), el(MUXING_APP, text("x".repeat(110))));
    expect(big[4]).toBeGreaterThan(0x80); // a 1-byte size today
    const p = patchWebmHead(cat(ebmlHeader, seg, big, tail), 10)!;
    const infoAt = ebmlHeader.length + seg.length;
    const newLen = big.length - 5 + 11;
    expect(newLen).toBeGreaterThanOrEqual(127);
    expect(Array.from(p.head.subarray(infoAt + 4, infoAt + 6))).toEqual(sizeBytes(newLen, 2));
    expect(durationIn(p.head)).toBe(10_000);
  });

  it("skips SeekHead/Void before the Info", () => {
    const voidEl = el(0xec, [0, 0, 0, 0]);
    const p = patchWebmHead(cat(ebmlHeader, seg, voidEl, info(), tail), 1)!;
    expect(durationIn(p.head)).toBe(1000);
  });

  it("null when there is nothing to do or it can't be done", () => {
    const withDuration = info(el(DURATION, [0x40, 0x8f, 0x40, 0, 0, 0, 0, 0]));
    expect(patchWebmHead(cat(ebmlHeader, seg, withDuration, tail), 5)).toBeNull(); // already has one
    expect(patchWebmHead(cat(ebmlHeader, seg, info(), tail), 0)).toBeNull();
    expect(patchWebmHead(cat(ebmlHeader, seg, info(), tail), -1)).toBeNull();
    expect(patchWebmHead(cat(ebmlHeader, seg, info(), tail), Number.NaN)).toBeNull();
    expect(patchWebmHead(new TextEncoder().encode("%PDF-1.7 not a webm"), 5)).toBeNull();
    expect(patchWebmHead(new Uint8Array(0), 5)).toBeNull();
    expect(patchWebmHead(cat(ebmlHeader, seg, elUnknown(CLUSTER), info()), 5)).toBeNull(); // cluster first
    const full = cat(ebmlHeader, seg, info(), tail);
    expect(patchWebmHead(full.subarray(0, ebmlHeader.length + seg.length + 6), 5)).toBeNull(); // Info cut off
    expect(patchWebmHead(cat(elUnknown(EBML), seg, info()), 5)).toBeNull(); // unknown-size header
  });
});

/* ------------------------------------ scanWebm ----------------------------------- */

const block = (track: number, rel: number, flags: number) => [0x80 | track, (rel >> 8) & 0xff, rel & 0xff, flags, 0xde, 0xad];
const tracks = (...entries: [num: number, type: number][]) => el(TRACKS, ...entries.map(([n, t]) => el(TRACK_ENTRY, el(TRACK_NUMBER, [n]), el(TRACK_TYPE, [t]))));

function streamOf(bytes: Uint8Array, chunk = 7): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(ctrl) {
      if (at >= bytes.length) return ctrl.close();
      ctrl.enqueue(bytes.slice(at, at + chunk));
      at += chunk;
    },
  });
}

describe("scanWebm", () => {
  const segHead = elUnknown(SEGMENT);
  const c1 = elUnknown(CLUSTER, el(TIMECODE, uint(0, 1)), el(SIMPLE_BLOCK, block(1, 0, 0x80)), el(SIMPLE_BLOCK, block(2, 0, 0x80)));
  // first block of the cue track at +33 ms, preceded by an audio block
  const c2 = elUnknown(CLUSTER, el(TIMECODE, uint(5000, 2)), el(SIMPLE_BLOCK, block(2, 0, 0x80)), el(SIMPLE_BLOCK, block(1, 33, 0x80)));
  // not a keyframe: no cue point
  const c3 = el(CLUSTER, el(TIMECODE, uint(10_000, 2)), el(SIMPLE_BLOCK, block(1, 0, 0x00)));
  // a BlockGroup counts as a keyframe; negative relative time
  const c4 = elUnknown(CLUSTER, el(TIMECODE, uint(15_000, 2)), el(BLOCK_GROUP, el(BLOCK, block(1, -10 & 0xffff, 0))));
  const head = cat(ebmlHeader, segHead, info(), tracks([1, 1], [2, 2]));
  const file = cat(head, c1, c2, c3, c4);
  const segmentData = ebmlHeader.length + segHead.length;
  const off = (n: number) => [c1, c2, c3, c4].slice(0, n).reduce((s, c) => s + c.length, head.length);

  it.each([1, 3, 7, 64, 100_000])("indexes keyframe clusters of the video track (chunk %i)", async (chunk) => {
    const idx = await scanWebm(streamOf(file, chunk));
    expect(idx).toEqual({
      v: 1,
      track: 1,
      firstCluster: head.length,
      segmentData,
      points: [0, off(0) - segmentData, 5033, off(1) - segmentData, 14_990, off(3) - segmentData],
    });
  });

  it("uses the audio track for a sound-only recording", async () => {
    const audioOnly = cat(ebmlHeader, segHead, info(), tracks([1, 2]), c1, c2);
    const idx = await scanWebm(streamOf(audioOnly));
    expect(idx?.track).toBe(1);
    expect(idx?.points).toHaveLength(4);
  });

  it("null when the file already has Cues", async () => {
    const withCues = cat(ebmlHeader, segHead, info(), el(CUES, [0xbb, 0x80]), tracks([1, 1]), c1, c2);
    expect(await scanWebm(streamOf(withCues))).toBeNull();
  });

  it("null without any cue point or cluster; one keyframe cluster is enough", async () => {
    expect(await scanWebm(streamOf(cat(head, c3)))).toBeNull(); // a cluster, but no keyframe
    expect(await scanWebm(streamOf(head))).toBeNull();
    expect((await scanWebm(streamOf(cat(head, c1))))?.points).toEqual([0, off(0) - segmentData]);
  });

  it("null for a non-WebM, an empty stream or a truncated header", async () => {
    expect(await scanWebm(streamOf(new TextEncoder().encode("RIFF....WAVEfmt ")))).toBeNull();
    expect(await scanWebm(streamOf(new Uint8Array(0)))).toBeNull();
    expect(await scanWebm(streamOf(file.subarray(0, 3)))).toBeNull();
  });

  it("a recording cut off mid-cluster still indexes what arrived", async () => {
    const cut = file.subarray(0, off(3) + 10);
    const idx = await scanWebm(streamOf(cut));
    expect(idx?.points).toEqual([0, off(0) - segmentData, 5033, off(1) - segmentData]);
  });
});

/* ------------------------------------ buildCues ----------------------------------- */

describe("buildCues / cuesLength", () => {
  const index: WebmSeekIndex = { v: 1, track: 1, firstCluster: 500, segmentData: 40, points: [0, 460, 5033, 9000, 2 ** 40, 2 ** 33] };
  const readU = (b: Uint8Array, at: number, n: number) => Array.from(b.subarray(at, at + n)).reduce((v, x) => v * 256 + x, 0);

  it("length depends only on the number of points", () => {
    const c = buildCues(index, 0);
    expect(c.length).toBe(cuesLength(index));
    expect(c.length).toBe(12 + 3 * 27);
    expect(buildCues(index, 123_456).length).toBe(c.length);
  });

  it("writes a Cues element whose positions are shifted", () => {
    const shift = 111;
    const c = buildCues(index, shift);
    expect(Array.from(c.subarray(0, 4))).toEqual([0x1c, 0x53, 0xbb, 0x6b]);
    expect(c[4]).toBe(0x01); // 8-byte size
    expect(readU(c, 5, 7)).toBe(3 * 27);
    for (let i = 0; i < 3; i++) {
      const p = 12 + i * 27;
      expect(Array.from(c.subarray(p, p + 4))).toEqual([0xbb, 0x99, 0xb3, 0x88]);
      expect(readU(c, p + 4, 8)).toBe(index.points[i * 2]);
      expect(Array.from(c.subarray(p + 12, p + 19))).toEqual([0xb7, 0x8d, 0xf7, 0x81, 1, 0xf1, 0x88]);
      expect(readU(c, p + 19, 8)).toBe(index.points[i * 2 + 1] + shift);
    }
  });

  it("negative times clamp to 0; the track number is masked into one byte", () => {
    const c = buildCues({ ...index, track: 0x85, points: [-50, 10, 1, 2] }, 0);
    expect(readU(c, 12 + 4, 8)).toBe(0);
    expect(c[12 + 16]).toBe(0x05);
  });

  it("an empty index is just the header", () => {
    const empty = { ...index, points: [] };
    expect(buildCues(empty, 0).length).toBe(12);
    expect(cuesLength(empty)).toBe(12);
  });
});
