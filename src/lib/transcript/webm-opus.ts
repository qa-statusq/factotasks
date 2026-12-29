/**
 * Pull the Opus audio out of a browser-recorded WebM for one stretch of time,
 * without decoding anything: the head (EBML + Tracks) says which track is the
 * Opus one; the clusters are then walked from a cluster boundary and only that
 * track's blocks between t0 and t1 are kept. Video blocks are skipped as they
 * stream past, so memory stays at one piece's worth of audio.
 *
 * Self-contained (no app imports) so a script can test it.
 */

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TIMECODE_SCALE = 0x2ad7b1;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_TRACK_TYPE = 0x83;
const ID_CODEC_ID = 0x86;
const ID_CODEC_PRIVATE = 0x63a2;
const ID_AUDIO = 0xe1;
const ID_CHANNELS = 0x9f;
const ID_CLUSTER = 0x1f43b675;
const ID_TIMECODE = 0xe7;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK_GROUP = 0xa0;
const ID_BLOCK = 0xa1;
const LEVEL1 = new Set([ID_CLUSTER, 0x1c53bb6b /* Cues */, ID_INFO, ID_TRACKS, 0x114d9b74 /* SeekHead */, 0x1254c367 /* Tags */, 0x1043a770 /* Chapters */, 0x1941a469 /* Attachments */]);

export interface OpusTrack {
  track: number;
  codecPrivate: Uint8Array | null;
  channels: number;
  /** Nanoseconds per timecode unit (1 000 000 = milliseconds, the browser default). */
  timecodeScale: number;
  segmentData: number;
  firstCluster: number;
}

/* ---------------- in-memory EBML (the head is a few KB) ---------------- */

function vintAt(b: Uint8Array, at: number, keepMarker: boolean): { value: number; length: number; unknown: boolean } | null {
  if (at >= b.length) return null;
  const first = b[at];
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && !(first & mask)) {
    length++;
    mask >>= 1;
  }
  if (length > 8 || at + length > b.length) return null;
  let value = keepMarker ? first : first & (mask - 1);
  let allOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < length; i++) {
    value = value * 256 + b[at + i];
    if (b[at + i] !== 0xff) allOnes = false;
  }
  return { value, length, unknown: !keepMarker && allOnes };
}

function headerAt(b: Uint8Array, at: number) {
  const id = vintAt(b, at, true);
  if (!id) return null;
  const size = vintAt(b, at + id.length, false);
  if (!size) return null;
  return { id: id.value, size: size.value, unknown: size.unknown, len: id.length + size.length };
}

function uintOf(b: Uint8Array, at: number, n: number): number {
  // The size comes from the file: an EBML number is at most 8 bytes, inside the buffer. Anything else would loop for hours.
  if (n > 8 || at + n > b.length) return 0;
  let v = 0;
  for (let i = 0; i < n; i++) v = v * 256 + b[at + i];
  return v;
}

/**
 * Parse the file's head (bytes from offset 0 up to at least the first
 * Cluster). Returns null when it is not WebM, has no Opus track, or more bytes
 * are needed (`needMore`).
 */
export function parseHead(b: Uint8Array): { info: OpusTrack } | { needMore: true } | null {
  const ebml = headerAt(b, 0);
  if (!ebml || ebml.id !== ID_EBML) return null;
  let at = ebml.len + ebml.size;
  const seg = headerAt(b, at);
  if (!seg) return { needMore: true };
  if (seg.id !== ID_SEGMENT) return null;
  at += seg.len;
  const segmentData = at;
  let timecodeScale = 1_000_000;
  let opus: { track: number; codecPrivate: Uint8Array | null; channels: number } | null = null;
  for (;;) {
    const h = headerAt(b, at);
    if (!h) return { needMore: true };
    if (h.id === ID_CLUSTER) {
      if (!opus) return null;
      return { info: { ...opus, timecodeScale, segmentData, firstCluster: at } };
    }
    if (h.unknown) return null;
    const dataAt = at + h.len;
    const end = dataAt + h.size;
    if (h.id === ID_INFO || h.id === ID_TRACKS) {
      if (end > b.length) return { needMore: true };
      if (h.id === ID_INFO) {
        for (let p = dataAt; p < end; ) {
          const c = headerAt(b, p);
          if (!c) break;
          if (c.id === ID_TIMECODE_SCALE) timecodeScale = uintOf(b, p + c.len, c.size) || 1_000_000;
          p += c.len + c.size;
        }
      } else {
        for (let p = dataAt; p < end; ) {
          const e = headerAt(b, p);
          if (!e) break;
          if (e.id === ID_TRACK_ENTRY) {
            let num = 0;
            let type = 0;
            let codec = "";
            let priv: Uint8Array | null = null;
            let channels = 1;
            const eEnd = p + e.len + e.size;
            for (let q = p + e.len; q < eEnd; ) {
              const c = headerAt(b, q);
              if (!c) break;
              const d = q + c.len;
              if (c.id === ID_TRACK_NUMBER) num = uintOf(b, d, c.size);
              else if (c.id === ID_TRACK_TYPE) type = uintOf(b, d, c.size);
              else if (c.id === ID_CODEC_ID) codec = String.fromCharCode(...b.subarray(d, d + Math.min(c.size, 64))).replace(/\0+$/, "");
              else if (c.id === ID_CODEC_PRIVATE) priv = b.slice(d, d + c.size);
              else if (c.id === ID_AUDIO) {
                for (let r = d; r < d + c.size; ) {
                  const a = headerAt(b, r);
                  if (!a) break;
                  if (a.id === ID_CHANNELS) channels = uintOf(b, r + a.len, a.size) || 1;
                  r += a.len + a.size;
                }
              }
              q = d + c.size;
            }
            if (type === 2 && codec === "A_OPUS" && !opus) opus = { track: num, codecPrivate: priv, channels };
          }
          p += e.len + e.size;
        }
      }
    }
    if (end > b.length) return { needMore: true };
    at = end;
  }
}

/* ---------------- streamed clusters ---------------- */

class Reader {
  private buf = new Uint8Array(0);
  private at = 0;
  private done = false;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  constructor(reader: ReadableStreamDefaultReader<Uint8Array>) {
    this.reader = reader;
  }
  private async pull(): Promise<boolean> {
    if (this.done) return false;
    const { done, value } = await this.reader.read();
    if (done || !value) {
      this.done = true;
      return false;
    }
    const rest = this.buf.subarray(this.at);
    const next = new Uint8Array(rest.length + value.length);
    next.set(rest, 0);
    next.set(value, rest.length);
    this.buf = next;
    this.at = 0;
    return true;
  }
  async need(n: number): Promise<boolean> {
    while (this.buf.length - this.at < n) if (!(await this.pull())) return false;
    return true;
  }
  /** View of the next n bytes (call need(n) first). */
  view(n: number): Uint8Array {
    return this.buf.subarray(this.at, this.at + n);
  }
  async skip(n: number): Promise<boolean> {
    let left = n;
    for (;;) {
      const have = this.buf.length - this.at;
      if (have >= left) {
        this.at += left;
        return true;
      }
      left -= have;
      this.buf = new Uint8Array(0);
      this.at = 0;
      if (!(await this.pull())) return false;
    }
  }
  async header() {
    if (!(await this.need(1))) return null;
    // An element header is at most 16 bytes; take what is there near the end of the file.
    await this.need(16);
    return headerAt(this.buf.subarray(this.at, this.at + 16), 0);
  }
  cancel() {
    void this.reader.cancel().catch(() => undefined);
  }
}

/** Split a block's payload into frames (no lacing is what browsers write; the three lacings are handled anyway). */
function frames(payload: Uint8Array, lacing: number): Uint8Array[] {
  if (lacing === 0) return [payload];
  const count = payload[0] + 1;
  let p = 1;
  const sizes: number[] = [];
  if (lacing === 1) {
    // Xiph
    for (let i = 0; i < count - 1; i++) {
      let s = 0;
      while (payload[p] === 255) {
        s += 255;
        p++;
      }
      s += payload[p++];
      sizes.push(s);
    }
  } else if (lacing === 3) {
    // EBML: first size as a vint, the rest as signed differences
    const first = vintAt(payload, p, false);
    if (!first) return [];
    p += first.length;
    sizes.push(first.value);
    for (let i = 1; i < count - 1; i++) {
      const d = vintAt(payload, p, false);
      if (!d) return [];
      p += d.length;
      const bias = Math.pow(2, 7 * d.length - 1) - 1;
      sizes.push(sizes[i - 1] + (d.value - bias));
    }
  } else {
    // fixed
    const each = Math.floor((payload.length - 1) / count);
    for (let i = 0; i < count - 1; i++) sizes.push(each);
  }
  const out: Uint8Array[] = [];
  for (const s of sizes) {
    out.push(payload.subarray(p, p + s));
    p += s;
  }
  out.push(payload.subarray(p));
  return out;
}

/**
 * Walk clusters from a stream that starts AT a cluster boundary and return the
 * Opus packets whose time (ms, from the recording's start) is in [t0, t1).
 * Stops reading — and cancels the stream — once past t1.
 */
export async function extractOpus(stream: ReadableStream<Uint8Array>, info: OpusTrack, t0Ms: number, t1Ms: number): Promise<{ packets: Uint8Array[]; firstMs: number | null; lastMs: number | null }> {
  const r = new Reader(stream.getReader());
  const packets: Uint8Array[] = [];
  const toMs = info.timecodeScale / 1_000_000;
  let firstMs: number | null = null;
  let lastMs: number | null = null;
  let clusterTime = 0;
  let clusterEnd = Infinity; // for a known-size cluster: bytes left in it (tracked as a counter)
  let inCluster = false;
  let left = Infinity;
  try {
    for (;;) {
      const h = await r.header();
      if (!h) break;
      if (h.id === ID_CLUSTER) {
        inCluster = true;
        clusterEnd = h.unknown ? Infinity : h.size;
        left = clusterEnd;
        await r.skip(h.len);
        continue;
      }
      if (!inCluster || (LEVEL1.has(h.id) && h.id !== ID_CLUSTER)) {
        // Something between clusters (Cues, Tags…): skip it whole.
        if (h.unknown) break;
        inCluster = false;
        if (!(await r.skip(h.len + h.size))) break;
        continue;
      }
      const whole = h.len + h.size;
      if (h.id === ID_TIMECODE) {
        if (!(await r.need(whole))) break;
        clusterTime = uintOf(r.view(whole), h.len, h.size);
      } else if (h.id === ID_SIMPLE_BLOCK || h.id === ID_BLOCK_GROUP) {
        // Peek the block's track number first; only the audio track's bytes are kept.
        if (!(await r.need(Math.min(whole, h.len + 24)))) break;
        let peek = r.view(Math.min(whole, h.len + 24));
        let blockAt = h.len;
        let blockSize = h.size;
        if (h.id === ID_BLOCK_GROUP) {
          const inner = headerAt(peek, h.len);
          if (!inner || inner.id !== ID_BLOCK) {
            if (!(await r.skip(whole))) break;
            left -= whole;
            continue;
          }
          blockAt = h.len + inner.len;
          blockSize = inner.size;
        }
        const track = vintAt(peek, blockAt, false);
        if (track && track.value === info.track) {
          const rel = ((peek[blockAt + track.length] << 8) | peek[blockAt + track.length + 1]) << 16 >> 16;
          const t = (clusterTime + rel) * toMs;
          if (t >= t1Ms) break; // past the piece: stop reading
          if (t >= t0Ms) {
            if (!(await r.need(whole))) break;
            peek = r.view(whole);
            const flags = peek[blockAt + track.length + 2];
            const payloadAt = blockAt + track.length + 3;
            const payload = peek.slice(payloadAt, blockAt + blockSize);
            for (const f of frames(payload, (flags >> 1) & 3)) if (f.length) packets.push(f);
            if (firstMs === null) firstMs = t;
            lastMs = t;
          }
        }
      }
      if (!(await r.skip(whole))) break;
      if (clusterEnd !== Infinity) {
        left -= whole;
        if (left <= 0) inCluster = false;
      }
    }
  } finally {
    r.cancel();
  }
  return { packets, firstMs, lastMs };
}

/**
 * From a seek index (flat [time, clusterOffset] pairs in timecode units, offsets relative to the
 * segment data): the byte range that covers [t0, t1) in ms. `end` null = to the end of the file.
 */
export function rangeFor(points: number[], segmentData: number, firstCluster: number, timecodeScale: number, t0Ms: number, t1Ms: number): { start: number; end: number | null } {
  const toMs = timecodeScale / 1_000_000;
  let start = firstCluster;
  let end: number | null = null;
  for (let i = 0; i < points.length; i += 2) {
    const ms = points[i] * toMs;
    const at = segmentData + points[i + 1];
    if (ms <= t0Ms) start = Math.max(start, at);
    else if (ms > t1Ms) {
      end = at - 1;
      break;
    }
  }
  return { start, end };
}
