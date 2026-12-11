// Draws public/brand/mail-arrow.png: the white "→" on the release email's store button
// (same path as the design: M5 12h14 M13 6l6 6-6 6 on a 24 grid, stroke 2.25, round caps),
// 32 × 32 shown at 16 × 16. Email apps don't show SVG, so it ships as a PNG. Run: node scripts/make-mail-arrow.mjs
import { writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const N = 32, S = N / 24, W = 2.25 / 2, SS = 8;
const segs = [[5, 12, 19, 12], [13, 6, 19, 12], [19, 12, 13, 18]];
const dist = (px, py, [ax, ay, bx, by]) => {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};
const raw = Buffer.alloc(N * (N * 4 + 1));
for (let y = 0; y < N; y++) {
  raw[y * (N * 4 + 1)] = 0;
  for (let x = 0; x < N; x++) {
    let hit = 0;
    for (let sy = 0; sy < SS; sy++)
      for (let sx = 0; sx < SS; sx++) {
        const gx = (x + (sx + 0.5) / SS) / S, gy = (y + (sy + 0.5) / SS) / S;
        if (segs.some((s) => dist(gx, gy, s) <= W)) hit++;
      }
    const o = y * (N * 4 + 1) + 1 + x * 4;
    raw[o] = raw[o + 1] = raw[o + 2] = 255;
    raw[o + 3] = Math.round((hit / (SS * SS)) * 255);
  }
}
const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (const v of b) c = crcT[(c ^ v) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const t = Buffer.from(type); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, c]); };
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4); ihdr[8] = 8; ihdr[9] = 6;
writeFileSync("public/brand/mail-arrow.png", Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
console.log("public/brand/mail-arrow.png written");
