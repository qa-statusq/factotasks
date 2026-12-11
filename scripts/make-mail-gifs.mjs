// Draws the release email's moving pictures as animated GIFs (Gmail and Outlook drop CSS animation,
// but play GIFs): public/brand/mail-confetti.gif, mail-tick.gif, mail-shine.gif.
// Plain Node, no packages: a tiny supersampled rasteriser + a GIF89a (LZW) encoder.
//   node scripts/make-mail-gifs.mjs [--png]   (--png also writes each GIF's first frame as a PNG to check)
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";

const OUT = path.join(process.cwd(), "public", "brand");
const SS = 3; // supersampling per axis (smooth edges)

const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

/** A frame drawn at SS× and averaged down to w×h RGB. */
function frame(w, h, bg, draw) {
  const W = w * SS, H = h * SS;
  const px = new Uint8Array(W * H * 3);
  const [br, bgc, bb] = hex(bg);
  for (let i = 0; i < W * H; i++) { px[i * 3] = br; px[i * 3 + 1] = bgc; px[i * 3 + 2] = bb; }
  const put = (x, y, c, a = 1) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 3;
    px[i] += (c[0] - px[i]) * a; px[i + 1] += (c[1] - px[i + 1]) * a; px[i + 2] += (c[2] - px[i + 2]) * a;
  };
  // Shapes in OUTPUT pixels; filled by testing each supersampled pixel's centre.
  const g = {
    poly(pts, color, alpha = 1) {
      const c = hex(color);
      const P = pts.map(([x, y]) => [x * SS, y * SS]);
      const minY = Math.max(0, Math.floor(Math.min(...P.map((p) => p[1])))), maxY = Math.min(H - 1, Math.ceil(Math.max(...P.map((p) => p[1]))));
      for (let y = minY; y <= maxY; y++) {
        const yc = y + 0.5, xs = [];
        for (let i = 0; i < P.length; i++) {
          const [x1, y1] = P[i], [x2, y2] = P[(i + 1) % P.length];
          if ((y1 <= yc && y2 > yc) || (y2 <= yc && y1 > yc)) xs.push(x1 + ((yc - y1) / (y2 - y1)) * (x2 - x1));
        }
        xs.sort((a, b) => a - b);
        for (let k = 0; k + 1 < xs.length; k += 2) for (let x = Math.max(0, Math.ceil(xs[k] - 0.5)); x <= Math.min(W - 1, Math.floor(xs[k + 1] - 0.5)); x++) put(x, y, c, alpha);
      }
    },
    circle(cx, cy, r, color) {
      const c = hex(color), R = r * SS, X = cx * SS, Y = cy * SS;
      for (let y = Math.max(0, Math.floor(Y - R)); y <= Math.min(H - 1, Math.ceil(Y + R)); y++)
        for (let x = Math.max(0, Math.floor(X - R)); x <= Math.min(W - 1, Math.ceil(X + R)); x++)
          if ((x + 0.5 - X) ** 2 + (y + 0.5 - Y) ** 2 <= R * R) put(x, y, c);
    },
    /** A thick line with round ends. */
    line(x1, y1, x2, y2, width, color) {
      const c = hex(color), r = (width / 2) * SS;
      const ax = x1 * SS, ay = y1 * SS, bx = x2 * SS, by = y2 * SS;
      const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy || 1;
      for (let y = Math.max(0, Math.floor(Math.min(ay, by) - r)); y <= Math.min(H - 1, Math.ceil(Math.max(ay, by) + r)); y++)
        for (let x = Math.max(0, Math.floor(Math.min(ax, bx) - r)); x <= Math.min(W - 1, Math.ceil(Math.max(ax, bx) + r)); x++) {
          const t = Math.max(0, Math.min(1, ((x + 0.5 - ax) * dx + (y + 0.5 - ay) * dy) / len2));
          if ((x + 0.5 - ax - t * dx) ** 2 + (y + 0.5 - ay - t * dy) ** 2 <= r * r) put(x, y, c);
        }
    },
  };
  draw(g);
  const out = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let ch = 0; ch < 3; ch++) {
        let s = 0;
        for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) s += px[((y * SS + sy) * W + x * SS + sx) * 3 + ch];
        out[(y * w + x) * 3 + ch] = Math.round(s / (SS * SS));
      }
  return out;
}

/** One shared palette (≤256) for all frames: colours rounded to 5 bits a channel, most used first. */
function palette(frames) {
  const key = (r, g, b) => ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
  const count = new Map();
  for (const f of frames) for (let i = 0; i < f.length; i += 3) { const k = key(f[i], f[i + 1], f[i + 2]); count.set(k, (count.get(k) || 0) + 1); }
  const keys = [...count.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]).slice(0, 256);
  const cols = keys.map((k) => [((k >> 10) & 31) * 8 + 4, ((k >> 5) & 31) * 8 + 4, (k & 31) * 8 + 4]);
  const cache = new Map();
  const index = (r, g, b) => {
    const k = key(r, g, b);
    let v = cache.get(k);
    if (v === undefined) {
      let best = 0, bd = Infinity;
      for (let i = 0; i < cols.length; i++) { const d = (cols[i][0] - r) ** 2 + (cols[i][1] - g) ** 2 + (cols[i][2] - b) ** 2; if (d < bd) { bd = d; best = i; } }
      cache.set(k, (v = best));
    }
    return v;
  };
  return { cols, index };
}

/** GIF LZW for one frame's indices. */
function lzw(indices, minCode) {
  const clear = 1 << minCode, eoi = clear + 1;
  const out = [];
  let cur = 0, bits = 0, size = minCode + 1, next = eoi + 1;
  let dict = new Map();
  const emit = (code) => { cur |= code << bits; bits += size; while (bits >= 8) { out.push(cur & 255); cur >>>= 8; bits -= 8; } };
  emit(clear);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i], key = prefix * 4096 + k;
    const hit = dict.get(key);
    if (hit !== undefined) { prefix = hit; continue; }
    emit(prefix);
    if (next < 4096) { dict.set(key, next++); if (next > 1 << size && size < 12) size++; }
    else { emit(clear); dict = new Map(); size = minCode + 1; next = eoi + 1; }
    prefix = k;
  }
  emit(prefix);
  emit(eoi);
  if (bits > 0) out.push(cur & 255);
  return out;
}

/** frames: [{ rgb, delayMs }] → GIF89a bytes, looping forever. */
function gif(w, h, frames) {
  const { cols, index } = palette(frames.map((f) => f.rgb));
  let depth = 1;
  while (1 << depth < cols.length) depth++;
  const size = 1 << depth;
  const b = [];
  const u16 = (v) => b.push(v & 255, (v >> 8) & 255);
  b.push(...Buffer.from("GIF89a"));
  u16(w); u16(h);
  b.push(0x80 | (7 << 4) | (depth - 1), 0, 0);
  for (let i = 0; i < size; i++) b.push(...(cols[i] || [0, 0, 0]));
  b.push(0x21, 0xff, 11, ...Buffer.from("NETSCAPE2.0"), 3, 1, 0, 0, 0);
  const minCode = Math.max(2, depth);
  for (const f of frames) {
    b.push(0x21, 0xf9, 4, 0); u16(Math.round(f.delayMs / 10)); b.push(0, 0);
    b.push(0x2c); u16(0); u16(0); u16(w); u16(h); b.push(0);
    const idx = new Array(w * h);
    for (let i = 0; i < w * h; i++) idx[i] = index(f.rgb[i * 3], f.rgb[i * 3 + 1], f.rgb[i * 3 + 2]);
    const data = lzw(idx, minCode);
    b.push(minCode);
    for (let i = 0; i < data.length; i += 255) { const part = data.slice(i, i + 255); b.push(part.length, ...part); }
    b.push(0);
  }
  b.push(0x3b);
  return Buffer.from(b);
}

/** First frame as a PNG (for checking by eye). */
function png(w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; Buffer.from(rgb.buffer, y * w * 3, w * 3).copy(raw, y * (w * 3 + 1) + 1); }
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

// ---------------------------------------------------------------- the pictures (2× for sharp phones)
const PANEL = "#e6f4ea";
const COLORS = ["#34a853", "#fbbc04", "#4285f4", "#ea4335"];

/** Confetti falling across the top of the green panel: 512×56 shown, drawn 1024×112. Seamless loop. */
function confetti() {
  const w = 1024, h = 112, N = 36, pieces = [];
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 22; i++) pieces.push({ x: 24 + (i + rnd() * 0.6) * (976 / 22), phase: (i * 0.618 + rnd() * 0.2) % 1, spin: (rnd() < 0.5 ? -1 : 1) * (1 + Math.floor(rnd() * 2)), sway: 6 + rnd() * 10, color: COLORS[i % 4], pw: 10 + rnd() * 6, ph: 16 + rnd() * 8 });
  const frames = [];
  for (let f = 0; f < N; f++) {
    const t = f / N;
    frames.push({
      delayMs: 70,
      rgb: frame(w, h, PANEL, (g) => {
        for (const p of pieces) {
          const k = (t + p.phase) % 1;
          const y = -24 + k * (h + 48), x = p.x + Math.sin((t + p.phase) * Math.PI * 2) * p.sway;
          const a = (t * p.spin + p.phase) * Math.PI * 2;
          // a flat piece turning: its width breathes with the spin (looks 3-D)
          const hw = (p.pw / 2) * Math.max(0.25, Math.abs(Math.cos(a))), hh = p.ph / 2, ca = Math.cos(a / 2), sa = Math.sin(a / 2);
          g.poly([[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([px, py]) => [x + px * ca - py * sa, y + px * sa + py * ca]), p.color);
        }
      }),
    });
  }
  return { w, h, frames };
}

/** The green tick: shown finished first (Outlook keeps only frame 1), then pops in again every few seconds. 48×48 shown, 96×96 drawn. */
function tick() {
  const w = 96, h = 96, cx = 48, cy = 48, R = 44;
  const draw = (scale, ink) => frame(w, h, PANEL, (g) => {
    if (scale <= 0) return;
    g.circle(cx, cy, R * scale, "#137333");
    if (ink <= 0) return;
    const s = scale, A = [cx - 17 * s, cy + 1 * s], B = [cx - 5 * s, cy + 13 * s], C = [cx + 19 * s, cy - 12 * s];
    const l1 = Math.hypot(B[0] - A[0], B[1] - A[1]), l2 = Math.hypot(C[0] - B[0], C[1] - B[1]), d = ink * (l1 + l2);
    if (d <= l1) g.line(A[0], A[1], A[0] + ((B[0] - A[0]) * d) / l1, A[1] + ((B[1] - A[1]) * d) / l1, 8 * s, "#ffffff");
    else { g.line(A[0], A[1], B[0], B[1], 8 * s, "#ffffff"); const e = (d - l1) / l2; g.line(B[0], B[1], B[0] + (C[0] - B[0]) * e, B[1] + (C[1] - B[1]) * e, 8 * s, "#ffffff"); }
  });
  const frames = [{ rgb: draw(1, 1), delayMs: 2600 }];
  const pop = [0.35, 0.6, 0.85, 1.05, 1.12, 1.06, 1];
  pop.forEach((s) => frames.push({ rgb: draw(s, 0), delayMs: 45 }));
  for (let i = 1; i <= 8; i++) frames.push({ rgb: draw(1, i / 8), delayMs: 40 });
  return { w, h, frames };
}

/** A soft light band sweeping over the blue store button (used as the button's background). 300×44. */
function shine() {
  const w = 300, h = 44, blue = "#1a73e8";
  const band = (x) => frame(w, h, blue, (g) => g.poly([[x, 0], [x + 46, 0], [x + 30, h], [x - 16, h]], "#ffffff", 0.28));
  const frames = [{ rgb: frame(w, h, blue, () => {}), delayMs: 1800 }];
  for (let i = 0; i <= 16; i++) frames.push({ rgb: band(-60 + (i * (w + 90)) / 16), delayMs: 35 });
  return { w, h, frames };
}

const wantPng = process.argv.includes("--png");
for (const [name, make] of [["mail-confetti", confetti], ["mail-tick", tick], ["mail-shine", shine]]) {
  const { w, h, frames } = make();
  const bytes = gif(w, h, frames);
  fs.writeFileSync(path.join(OUT, `${name}.gif`), bytes);
  if (wantPng) fs.writeFileSync(path.join(OUT, `${name}.check.png`), png(w, h, frames[name === "mail-shine" ? 8 : name === "mail-confetti" ? 0 : 0].rgb));
  console.log(`${name}.gif  ${w}×${h}, ${frames.length} frames, ${(bytes.length / 1024).toFixed(1)} KB`);
}
