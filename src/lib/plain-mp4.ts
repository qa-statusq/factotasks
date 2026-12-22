/**
 * A browser's recorder writes MP4 in fragments (moof boxes) with no length in the header. Some players,
 * phones above all, then show no length, can't jump, or refuse it. This rewrites the same picture and sound
 * bytes as an ordinary MP4 (index first, length known), with nothing re-encoded. Returns null for anything
 * it doesn't fully understand: the caller keeps the original.
 */
type Box = { type: string; at: number; body: number; end: number };
interface Track {
  id: number;
  scale: number;
  tkhd: Box;
  mdhd: Box;
  hdlr: Box;
  /** vmhd or smhd, and dinf: copied as they are. */
  keep: Box[];
  stsd: Box;
  video: boolean;
  /** Decode time of the first sample, in the track's own units. */
  start: number | null;
  next: number;
  dur: number[];
  size: number[];
  cts: number[];
  sync: boolean[];
  /** Each run of samples: where it lies in the source, and how many. */
  runs: { from: number; count: number }[];
}

export function plainMp4(b: Uint8Array): Uint8Array<ArrayBuffer> | null {
  try {
    return rewrite(b);
  } catch {
    return null; // cut short or odd: not ours to fix
  }
}

function rewrite(b: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const boxes = (from: number, to: number): Box[] => {
    const out: Box[] = [];
    for (let p = from; p + 8 <= to; ) {
      let size = v.getUint32(p);
      let body = p + 8;
      if (size === 1) {
        size = Number(v.getBigUint64(p + 8));
        body = p + 16;
      } else if (size === 0) size = to - p;
      if (size < body - p || p + size > to) throw new Error("bad box");
      out.push({ type: String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]), at: p, body, end: p + size });
      p += size;
    }
    return out;
  };
  const kids = (x: Box) => boxes(x.body, x.end);
  const get = (list: Box[], type: string): Box => {
    const x = list.find((k) => k.type === type);
    if (!x) throw new Error(`no ${type}`);
    return x;
  };

  const top = boxes(0, b.length);
  const moov = kids(get(top, "moov"));
  if (!top.some((x) => x.type === "moof")) return null; // already an ordinary one
  const defaults = new Map<number, { dur: number; size: number; flags: number }>();
  for (const x of kids(get(moov, "mvex"))) if (x.type === "trex") defaults.set(v.getUint32(x.body + 4), { dur: v.getUint32(x.body + 12), size: v.getUint32(x.body + 16), flags: v.getUint32(x.body + 20) });

  const tracks: Track[] = moov
    .filter((x) => x.type === "trak")
    .map((t) => {
      const k = kids(t);
      const mdia = kids(get(k, "mdia"));
      const minf = kids(get(mdia, "minf"));
      const tkhd = get(k, "tkhd");
      const mdhd = get(mdia, "mdhd");
      return {
        id: v.getUint32(tkhd.body + (b[tkhd.body] === 1 ? 20 : 12)),
        scale: v.getUint32(mdhd.body + (b[mdhd.body] === 1 ? 20 : 12)),
        tkhd,
        mdhd,
        hdlr: get(mdia, "hdlr"),
        keep: minf.filter((x) => x.type !== "stbl"),
        stsd: get(kids(get(minf, "stbl")), "stsd"),
        video: minf.some((x) => x.type === "vmhd"),
        start: null,
        next: 0,
        dur: [],
        size: [],
        cts: [],
        sync: [],
        runs: [],
      };
    });

  for (const moof of top.filter((x) => x.type === "moof")) {
    let after = moof.at;
    for (const traf of kids(moof).filter((x) => x.type === "traf")) {
      const k = kids(traf);
      const h = get(k, "tfhd");
      const flags = v.getUint32(h.body) & 0xffffff;
      const track = tracks.find((t) => t.id === v.getUint32(h.body + 4));
      if (!track) return null;
      const d = { ...(defaults.get(track.id) ?? { dur: 0, size: 0, flags: 0 }) };
      let p = h.body + 8;
      let base = flags & 0x20000 ? moof.at : after;
      if (flags & 0x1) {
        base = Number(v.getBigUint64(p));
        p += 8;
      }
      if (flags & 0x2) p += 4;
      if (flags & 0x8) {
        d.dur = v.getUint32(p);
        p += 4;
      }
      if (flags & 0x10) {
        d.size = v.getUint32(p);
        p += 4;
      }
      if (flags & 0x20) d.flags = v.getUint32(p);
      const tfdt = k.find((x) => x.type === "tfdt");
      if (tfdt) {
        const at = b[tfdt.body] === 1 ? Number(v.getBigUint64(tfdt.body + 4)) : v.getUint32(tfdt.body + 4);
        if (track.start === null) track.start = track.next = at;
        // A gap between fragments (the recording was paused): the last sample before it lasts longer.
        else if (at > track.next) {
          track.dur[track.dur.length - 1] += at - track.next;
          track.next = at;
        }
      }
      track.start ??= 0;
      let data = base;
      for (const run of k.filter((x) => x.type === "trun")) {
        const f = v.getUint32(run.body) & 0xffffff;
        const count = v.getUint32(run.body + 4);
        let q = run.body + 8;
        if (f & 0x1) {
          data = base + v.getInt32(q);
          q += 4;
        }
        let first: number | null = null;
        if (f & 0x4) {
          first = v.getUint32(q);
          q += 4;
        }
        track.runs.push({ from: data, count });
        for (let i = 0; i < count; i++) {
          let dur = d.dur;
          let size = d.size;
          let sf = i === 0 && first !== null ? first : d.flags;
          let cts = 0;
          if (f & 0x100) {
            dur = v.getUint32(q);
            q += 4;
          }
          if (f & 0x200) {
            size = v.getUint32(q);
            q += 4;
          }
          if (f & 0x400) {
            sf = v.getUint32(q);
            q += 4;
          }
          if (f & 0x800) {
            cts = b[run.body] ? v.getInt32(q) : v.getUint32(q);
            q += 4;
          }
          track.dur.push(dur);
          track.size.push(size);
          track.cts.push(cts);
          track.sync.push(!(sf & 0x10000));
          track.next += dur;
          data += size;
        }
        if (q > run.end || data > b.length) return null;
      }
      after = data;
    }
  }
  const used = tracks.filter((t) => t.size.length);
  if (!used.length || used.length !== tracks.length || used.some((t) => !t.scale || t.cts.some((c) => c < 0))) return null;

  /* ---- writing ---- */
  const u32 = (...n: number[]) => {
    const o = new Uint8Array(n.length * 4);
    const w = new DataView(o.buffer);
    n.forEach((x, i) => w.setUint32(i * 4, x));
    return o;
  };
  const join = (parts: Uint8Array[]) => {
    const o = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
    let p = 0;
    for (const x of parts) {
      o.set(x, p);
      p += x.length;
    }
    return o;
  };
  const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
  const box = (type: string, ...parts: Uint8Array[]) => join([u32(8 + parts.reduce((n, x) => n + x.length, 0)), ascii(type), ...parts]);
  const copy = (x: Box) => b.slice(x.at, x.end);
  /** The box with its (32- or 64-bit) length field set. */
  const timed = (x: Box, v0: number, v1: number, value: number) => {
    const o = copy(x);
    const w = new DataView(o.buffer);
    const h = x.body - x.at;
    if (o[h] === 1) w.setBigUint64(h + v1, BigInt(value));
    else w.setUint32(h + v0, value);
    return o;
  };
  /** Equal neighbours counted together: [count, value, count, value…]. */
  const packed = (list: number[]) => {
    const o: number[] = [];
    for (const x of list) {
      if (o.length && o[o.length - 1] === x) o[o.length - 2]++;
      else o.push(1, x);
    }
    return o;
  };

  const SCALE = 1000;
  const total = (t: Track) => t.dur.reduce((n, x) => n + x, 0);
  const begins = Math.min(...used.map((t) => t.start! / t.scale));
  const lag = (t: Track) => Math.round((t.start! / t.scale - begins) * SCALE);
  const lasts = (t: Track) => Math.round((total(t) / t.scale) * SCALE);
  const whole = Math.max(...used.map((t) => lag(t) + lasts(t)));
  const runs = used.flatMap((t) => t.runs.map((r) => ({ ...r, bytes: 0, t, to: 0 })));
  const seen = new Map<Track, number>();
  for (const r of runs) {
    const i = seen.get(r.t) ?? 0;
    for (let k = i; k < i + r.count; k++) r.bytes += r.t.size[k];
    seen.set(r.t, i + r.count);
  }
  // The bytes keep their order in the file (picture and sound stay side by side).
  let len = 0;
  for (const r of [...runs].sort((x, y) => x.from - y.from)) {
    r.to = len;
    len += r.bytes;
  }

  const header = (shift: number) => {
    const traks = used.map((t) => {
      const mine = runs.filter((r) => r.t === t);
      const perChunk: number[] = [];
      mine.forEach((r, i) => {
        if (i === 0 || r.count !== mine[i - 1].count) perChunk.push(i + 1, r.count, 1);
      });
      const stts = packed(t.dur);
      const ctts = packed(t.cts);
      const keys = t.sync.flatMap((s, i) => (s ? [i + 1] : []));
      const stbl = box(
        "stbl",
        copy(t.stsd),
        box("stts", u32(0, stts.length / 2, ...stts)),
        ...(t.cts.some(Boolean) ? [box("ctts", u32(0, ctts.length / 2, ...ctts))] : []),
        ...(t.video ? [box("stss", u32(0, keys.length, ...keys))] : []),
        box("stsc", u32(0, perChunk.length / 3, ...perChunk)),
        box("stsz", u32(0, 0, t.size.length, ...t.size)),
        box("stco", u32(0, mine.length, ...mine.map((r) => shift + r.to)))
      );
      const mdia = box("mdia", timed(t.mdhd, 16, 24, total(t)), copy(t.hdlr), box("minf", ...t.keep.map(copy), stbl));
      const wait = lag(t);
      // One track begins a little later than the other: say so, or the sound would run ahead.
      const edts = wait > 0 ? [box("edts", box("elst", u32(0, 2, wait, 0xffffffff, 0x10000, lasts(t), 0, 0x10000)))] : [];
      return box("trak", timed(t.tkhd, 20, 28, wait + lasts(t)), ...edts, mdia);
    });
    const mvhd = u32(0, 0, 0, SCALE, whole, 0x10000, 0x1000000, 0, 0, 0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000, 0, 0, 0, 0, 0, 0, Math.max(...used.map((t) => t.id)) + 1);
    return join([box("ftyp", ascii("isom"), u32(0x200), ascii("isomiso2avc1mp41")), box("moov", box("mvhd", mvhd), ...traks), u32(8 + len), ascii("mdat")]);
  };
  // The header's length doesn't depend on the offsets in it: measure, then write with the real ones.
  const head = header(header(0).length);
  const out = new Uint8Array(head.length + len);
  out.set(head);
  for (const r of runs) out.set(b.subarray(r.from, r.from + r.bytes), head.length + r.to);
  return out;
}
