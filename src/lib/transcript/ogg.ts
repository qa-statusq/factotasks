/**
 * Ogg Opus muxer: wraps raw Opus packets (as pulled out of a WebM) into an
 * .ogg file any decoder — and the AI service — reads as audio/ogg. No
 * re-encoding: the packets are copied as they are.
 *
 * Self-contained (no app imports) so a script can test it.
 */

/* Ogg's CRC-32: polynomial 0x04c11db7, no reflection, initial 0, no final xor. */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    t[i] = r >>> 0;
  }
  return t;
})();

export function oggCrc(bytes: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
  return crc >>> 0;
}

/** How many 48 kHz samples one Opus packet holds, from its TOC byte (RFC 6716 §3.1). */
export function opusPacketSamples(p: Uint8Array): number {
  if (!p.length) return 0;
  const toc = p[0];
  const config = toc >> 3;
  let frame: number; // in units of 1/400 s (2.5 ms) → samples = units * 120
  if (config < 12) frame = [4, 8, 16, 24][config & 3]; // SILK 10/20/40/60 ms
  else if (config < 16) frame = [4, 8][config & 1]; // hybrid 10/20 ms
  else frame = [1, 2, 4, 8][config & 3]; // CELT 2.5/5/10/20 ms
  const code = toc & 3;
  const frames = code === 0 ? 1 : code === 3 ? (p.length > 1 ? p[1] & 0x3f : 0) : 2;
  return frames * frame * 120;
}

/** A minimal OpusHead when the WebM carried none (or something else). */
export function makeOpusHead(channels: number, preSkip = 312, rate = 48000): Uint8Array {
  const h = new Uint8Array(19);
  h.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0); // "OpusHead"
  h[8] = 1;
  h[9] = Math.max(1, Math.min(2, channels || 1));
  new DataView(h.buffer).setUint16(10, preSkip, true);
  new DataView(h.buffer).setUint32(12, rate, true);
  return h;
}

export const isOpusHead = (b: Uint8Array | null | undefined): b is Uint8Array => !!b && b.length >= 19 && String.fromCharCode(...b.subarray(0, 8)) === "OpusHead";

function opusTags(): Uint8Array {
  const vendor = new TextEncoder().encode("FactoTasks");
  const out = new Uint8Array(8 + 4 + vendor.length + 4);
  out.set(new TextEncoder().encode("OpusTags"), 0);
  new DataView(out.buffer).setUint32(8, vendor.length, true);
  out.set(vendor, 12);
  new DataView(out.buffer).setUint32(12 + vendor.length, 0, true);
  return out;
}

class PageWriter {
  private pages: Uint8Array[] = [];
  private seq = 0;
  private serial: number;
  constructor(serial: number) {
    this.serial = serial;
  }
  /** One page holding whole packets; `flags` 0x02 = first page, 0x04 = last page. */
  page(packets: Uint8Array[], granule: bigint, flags: number) {
    const lacing: number[] = [];
    for (const p of packets) {
      let n = p.length;
      while (n >= 255) {
        lacing.push(255);
        n -= 255;
      }
      lacing.push(n);
    }
    const bodyLen = packets.reduce((s, p) => s + p.length, 0);
    const out = new Uint8Array(27 + lacing.length + bodyLen);
    const dv = new DataView(out.buffer);
    out.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
    out[4] = 0;
    out[5] = flags;
    dv.setBigUint64(6, granule, true);
    dv.setUint32(14, this.serial, true);
    dv.setUint32(18, this.seq++, true);
    dv.setUint32(22, 0, true);
    out[26] = lacing.length;
    out.set(lacing, 27);
    let at = 27 + lacing.length;
    for (const p of packets) {
      out.set(p, at);
      at += p.length;
    }
    dv.setUint32(22, oggCrc(out), true);
    this.pages.push(out);
  }
  bytes(): Uint8Array {
    const total = this.pages.reduce((s, p) => s + p.length, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of this.pages) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }
}

/**
 * Packets → one Ogg Opus file. Packets are grouped about one second per page
 * (never more than 255 lacing values); every page's granule position is the
 * running sample count, counted from the pre-skip as the format asks.
 */
export function muxOggOpus(head: Uint8Array, packets: Uint8Array[], serial = 0x46544f50): Uint8Array {
  const w = new PageWriter(serial);
  w.page([head], BigInt(0), 0x02);
  w.page([opusTags()], BigInt(0), 0);
  const preSkip = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint16(10, true);
  let granule = BigInt(preSkip);
  let batch: Uint8Array[] = [];
  let segs = 0;
  let samples = 0;
  const flush = (last: boolean) => {
    if (!batch.length && !last) return;
    w.page(batch, granule, last ? 0x04 : 0);
    batch = [];
    segs = 0;
    samples = 0;
  };
  for (let i = 0; i < packets.length; i++) {
    const p = packets[i];
    const need = Math.floor(p.length / 255) + 1;
    if (need > 255) continue; // a packet over ~65 KB is not Opus; skip rather than break the file
    if (segs + need > 255 || samples >= 48000) flush(false);
    batch.push(p);
    segs += need;
    const n = opusPacketSamples(p);
    samples += n;
    granule += BigInt(n);
    if (i === packets.length - 1) flush(true);
  }
  if (!packets.length) w.page([], granule, 0x04);
  return w.bytes();
}
