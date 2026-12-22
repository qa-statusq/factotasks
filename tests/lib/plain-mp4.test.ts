import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { plainMp4 } from "@/lib/plain-mp4";

/** 1.2 s, 32 × 32, picture + tone, written in fragments with no length (as a browser's recorder does). */
const src = new Uint8Array(readFileSync(join(__dirname, "../fixtures/fragmented.mp4")));

type Box = { type: string; body: number; end: number };
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
function boxes(b: Uint8Array, from = 0, to = b.length): Box[] {
  const out: Box[] = [];
  for (let p = from; p + 8 <= to; ) {
    const size = view(b).getUint32(p);
    out.push({ type: String.fromCharCode(...b.subarray(p + 4, p + 8)), body: p + 8, end: p + size });
    p += size;
  }
  return out;
}
const inside = (b: Uint8Array, x: Box, ...path: string[]): Box => path.reduce((at, t) => boxes(b, at.body, at.end).find((k) => k.type === t)!, x);

describe("plainMp4", () => {
  const out = plainMp4(src)!;
  const v = view(out);
  const moov = boxes(out).find((x) => x.type === "moov")!;
  const traks = boxes(out, moov.body, moov.end).filter((x) => x.type === "trak");

  it("puts one index first and says the length", () => {
    expect(boxes(out).map((x) => x.type)).toEqual(["ftyp", "moov", "mdat"]);
    expect(boxes(out).at(-1)!.end).toBe(out.length);
    const mvhd = inside(out, moov, "mvhd");
    expect(v.getUint32(mvhd.body + 12)).toBe(1000);
    expect(v.getUint32(mvhd.body + 16)).toBeGreaterThanOrEqual(1200);
    expect(v.getUint32(mvhd.body + 16)).toBeLessThan(1500);
  });

  it("keeps every sample's bytes: each one is where the index says", () => {
    const counts = traks.map((t) => {
      const stbl = inside(out, t, "mdia", "minf", "stbl");
      const stsz = inside(out, stbl, "stsz");
      const stco = inside(out, stbl, "stco");
      const stsc = inside(out, stbl, "stsc");
      const n = v.getUint32(stsz.body + 8);
      const perChunk = new Map<number, number>();
      for (let i = 0; i < v.getUint32(stsc.body + 4); i++) perChunk.set(v.getUint32(stsc.body + 8 + i * 12), v.getUint32(stsc.body + 12 + i * 12));
      let k = 0;
      let per = 0;
      for (let c = 0; c < v.getUint32(stco.body + 4); c++) {
        per = perChunk.get(c + 1) ?? per;
        const at = v.getUint32(stco.body + 8 + c * 4);
        let len = 0;
        for (let i = 0; i < per; i++) len += v.getUint32(stsz.body + 12 + 4 * k++);
        expect(at + len).toBeLessThanOrEqual(out.length);
        // The very same run of bytes is in the original.
        expect(Buffer.from(src).includes(Buffer.from(out.subarray(at, at + len)))).toBe(true);
      }
      expect(k).toBe(n);
      return n;
    });
    expect(counts).toEqual([6, 11]);
  });

  it("marks the pictures one can jump to", () => {
    const stss = inside(out, traks[0], "mdia", "minf", "stbl", "stss");
    expect([v.getUint32(stss.body + 8), v.getUint32(stss.body + 12)]).toEqual([1, 4]);
  });

  it("leaves alone what isn't such a file", () => {
    expect(plainMp4(out)).toBeNull(); // already ordinary
    expect(plainMp4(src.subarray(0, src.length - 700))).toBeNull(); // cut short
    expect(plainMp4(new Uint8Array(500))).toBeNull();
    expect(plainMp4(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6]))).toBeNull();
  });
});
