// Lossless MP4 joiner. Takes MP4 files (fragmented or not), and returns one
// ordinary MP4 holding all their tracks. Nothing is re-encoded, and media data is
// referenced from the source Blobs, so file size is not limited by memory.

const MOVIE_TIMESCALE = 1000;
const U32 = 0x100000000;

export class Mp4Error extends Error {}

// ------------------------------------------------------------------- reading

const view = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
const fourcc = (u8, at) => String.fromCharCode(u8[at], u8[at + 1], u8[at + 2], u8[at + 3]);
const u64 = (v, at) => v.getUint32(at) * U32 + v.getUint32(at + 4);
const i64 = (v, at) => v.getInt32(at) * U32 + v.getUint32(at + 4);

/** Child boxes of a buffer: [{type, body, raw}] */
function boxes(u8) {
  const v = view(u8);
  const list = [];
  let at = 0;
  while (at + 8 <= u8.length) {
    let size = v.getUint32(at);
    let header = 8;
    if (size === 1) {
      size = u64(v, at + 8);
      header = 16;
    } else if (size === 0) size = u8.length - at;
    if (size < header || at + size > u8.length) throw new Mp4Error('Damaged MP4 structure');
    list.push({ type: fourcc(u8, at + 4), body: u8.subarray(at + header, at + size), raw: u8.subarray(at, at + size) });
    at += size;
  }
  return list;
}

const child = (u8, type) => boxes(u8).find((b) => b.type === type);

function need(u8, ...path) {
  let box = { body: u8 };
  for (const type of path) {
    box = child(box.body, type);
    if (!box) throw new Mp4Error(`MP4 is missing "${type}"`);
  }
  return box;
}

function readTrack(trak) {
  const tkhd = need(trak, 'tkhd');
  const mdia = need(trak, 'mdia').body;
  const mdhd = need(mdia, 'mdhd').body;
  const hdlr = need(mdia, 'hdlr');
  const minf = need(mdia, 'minf').body;
  const stbl = need(minf, 'stbl').body;
  const long = mdhd[0] === 1;
  const mv = view(mdhd);
  const tk = view(tkhd.body);

  const stsd = need(stbl, 'stsd');
  const entry = fourcc(stsd.body, 12);
  if (entry === 'encv' || entry === 'enca') throw new Mp4Error('This stream is encrypted (DRM)');

  const edits = [];
  const edts = child(trak, 'edts');
  const elst = edts && child(edts.body, 'elst');
  if (elst) {
    const v = view(elst.body);
    const wide = elst.body[0] === 1;
    for (let i = 0, at = 8; i < v.getUint32(4); i++, at += wide ? 20 : 12) {
      edits.push({
        duration: wide ? u64(v, at) : v.getUint32(at),
        mediaTime: wide ? i64(v, at + 8) : v.getInt32(at + 4),
      });
    }
  }

  return {
    id: tk.getUint32(tkhd.body[0] === 1 ? 20 : 12),
    kind: fourcc(hdlr.body, 8),
    timescale: mv.getUint32(long ? 20 : 12),
    language: mv.getUint16(long ? 32 : 20),
    tkhd: tkhd.raw,
    hdlr: hdlr.raw,
    headers: boxes(minf).filter((b) => b.type !== 'stbl').map((b) => b.raw),
    stsd: stsd.raw,
    stbl,
    edits,
    samples: [],
    start: null, // decode time of the first sample
    end: 0, // decode time after the last sample
  };
}

function addSample(track, offset, size, duration, shift, sync, description) {
  track.samples.push({ offset, size, duration, shift, sync, description, time: track.end });
  track.end += duration;
}

/** Samples listed in the moov box (ordinary MP4). */
function readSampleTable(track) {
  const get = (type) => child(track.stbl, type)?.body;
  const stsz = get('stsz');
  if (!stsz) throw new Mp4Error('Unsupported sample size table');
  const sizes = view(stsz);
  const count = sizes.getUint32(8);
  if (!count) return;
  const fixed = sizes.getUint32(4);

  // Expand a run-length table into one value per sample.
  const expand = (body, signed) => {
    const v = view(body);
    const out = [];
    for (let i = 0, at = 8; i < v.getUint32(4); i++, at += 8) {
      const value = signed ? v.getInt32(at + 4) : v.getUint32(at + 4);
      for (let n = v.getUint32(at); n > 0 && out.length < count; n--) out.push(value);
    }
    return out;
  };
  const stts = get('stts');
  const stsc = get('stsc');
  const stco = get('stco');
  const offsets = stco ?? get('co64');
  if (!stts || !stsc || !offsets) throw new Mp4Error('MP4 sample table is incomplete');
  const durations = expand(stts, false);
  const ctts = get('ctts');
  const shifts = ctts ? expand(ctts, true) : [];
  const stss = get('stss');
  let syncSet = null;
  if (stss) {
    const v = view(stss);
    syncSet = new Set(Array.from({ length: v.getUint32(4) }, (_, i) => v.getUint32(8 + i * 4)));
  }

  const sc = view(stsc);
  const co = view(offsets);
  const runs = sc.getUint32(4);
  const chunks = co.getUint32(4);
  track.start = 0;
  let index = 0;
  for (let run = 0; run < runs; run++) {
    const at = 8 + run * 12;
    const firstChunk = sc.getUint32(at);
    const perChunk = sc.getUint32(at + 4);
    const description = sc.getUint32(at + 8);
    const lastChunk = run + 1 < runs ? sc.getUint32(at + 12) - 1 : chunks;
    for (let chunk = firstChunk; chunk <= lastChunk; chunk++) {
      let offset = stco ? co.getUint32(8 + (chunk - 1) * 4) : u64(co, 8 + (chunk - 1) * 8);
      for (let n = 0; n < perChunk && index < count; n++, index++) {
        const size = fixed || sizes.getUint32(12 + index * 4);
        addSample(track, offset, size, durations[index] ?? 0, shifts[index] ?? 0,
          !syncSet || syncSet.has(index + 1), description);
        offset += size;
      }
    }
  }
  if (index !== count) throw new Mp4Error('MP4 sample table is inconsistent');
}

/** Keep sound and picture aligned across a gap or overlap between fragments. */
function realign(track, time) {
  const { samples } = track;
  if (!samples.length) {
    track.start = track.end = time;
    return;
  }
  const last = samples.at(-1);
  if (time > track.end) {
    last.duration += time - track.end;
    if (last.duration >= U32) throw new Mp4Error('The stream has an unsupported gap');
  } else {
    // Shorten as many trailing samples as the overlap covers.
    let excess = track.end - time;
    for (let i = samples.length - 1; i >= 0; i--) {
      const cut = Math.min(excess, samples[i].duration);
      samples[i].duration -= cut;
      excess -= cut;
      if (!excess) break;
    }
    let at = track.start;
    for (const s of samples) {
      s.time = at;
      at += s.duration;
    }
  }
  track.end = time;
}

/** Samples listed in one moof box (fragmented MP4, as used for streaming). */
function readFragment(moof, moofOffset, tracks, defaults) {
  let previousEnd = moofOffset;
  for (const traf of boxes(moof).filter((b) => b.type === 'traf')) {
    const tfhd = view(need(traf.body, 'tfhd').body);
    const flags = tfhd.getUint32(0) & 0xffffff;
    const id = tfhd.getUint32(4);
    const track = tracks.get(id);
    if (!track) continue;
    const base = { description: 1, duration: 0, size: 0, flags: 0, ...defaults.get(id) };
    let at = 8;
    const optional = (bit) => {
      if (!(flags & bit)) return undefined;
      const value = tfhd.getUint32(at);
      at += 4;
      return value;
    };
    let dataBase = flags & 0x20000 ? moofOffset : previousEnd;
    if (flags & 0x1) {
      dataBase = u64(tfhd, at);
      at += 8;
    }
    base.description = optional(0x2) ?? base.description;
    base.duration = optional(0x8) ?? base.duration;
    base.size = optional(0x10) ?? base.size;
    base.flags = optional(0x20) ?? base.flags;

    const tfdt = child(traf.body, 'tfdt');
    if (tfdt) {
      const v = view(tfdt.body);
      const time = tfdt.body[0] === 1 ? u64(v, 4) : v.getUint32(4);
      if (track.start === null) {
        track.start = time;
        track.end = time;
      } else if (time !== track.end) {
        realign(track, time);
      }
    }
    if (track.start === null) track.start = 0;

    let offset = dataBase;
    for (const trun of boxes(traf.body).filter((b) => b.type === 'trun')) {
      const v = view(trun.body);
      const f = v.getUint32(0) & 0xffffff;
      const count = v.getUint32(4);
      let p = 8;
      const read = (signed) => {
        const value = signed ? v.getInt32(p) : v.getUint32(p);
        p += 4;
        return value;
      };
      if (f & 0x1) offset = dataBase + read(true);
      const firstFlags = f & 0x4 ? read() : undefined;
      for (let i = 0; i < count; i++) {
        const duration = f & 0x100 ? read() : base.duration;
        const size = f & 0x200 ? read() : base.size;
        let sampleFlags = f & 0x400 ? read() : base.flags;
        if (i === 0 && firstFlags !== undefined) sampleFlags = firstFlags;
        const shift = f & 0x800 ? read(true) : 0;
        addSample(track, offset, size, duration, shift, !(sampleFlags & 0x10000), base.description);
        offset += size;
      }
    }
    previousEnd = offset;
  }
}

async function readFile(blob) {
  const read = async (from, length) => new Uint8Array(await blob.slice(from, from + length).arrayBuffer());
  let tracks = null;
  const defaults = new Map();
  let at = 0;
  while (at + 8 <= blob.size) {
    const head = await read(at, 16);
    const v = view(head);
    let size = v.getUint32(0);
    const type = fourcc(head, 4);
    let header = 8;
    if (size === 1) {
      size = u64(v, 8);
      header = 16;
    } else if (size === 0) size = blob.size - at;
    if (size < header || at + size > blob.size) throw new Mp4Error('The downloaded file is cut off or is not MP4');

    if (type === 'moov') {
      const moov = await read(at + header, size - header);
      tracks = new Map();
      for (const box of boxes(moov)) {
        if (box.type === 'trak') {
          const track = readTrack(box.body);
          if (track.kind === 'vide' || track.kind === 'soun') tracks.set(track.id, track);
        }
      }
      for (const track of tracks.values()) readSampleTable(track);
      for (const box of boxes(child(moov, 'mvex')?.body ?? new Uint8Array())) {
        if (box.type !== 'trex') continue;
        const t = view(box.body);
        defaults.set(t.getUint32(4), {
          description: t.getUint32(8),
          duration: t.getUint32(12),
          size: t.getUint32(16),
          flags: t.getUint32(20),
        });
      }
      const mvhd = need(moov, 'mvhd').body;
      const scale = view(mvhd).getUint32(mvhd[0] === 1 ? 20 : 12);
      for (const track of tracks.values()) track.sourceScale = scale;
    } else if (type === 'moof') {
      if (!tracks) throw new Mp4Error('MP4 header is missing');
      readFragment(await read(at + header, size - header), at, tracks, defaults);
    }
    at += size;
  }
  const found = [...(tracks?.values() ?? [])].filter((t) => t.samples.length);
  if (!found.length) throw new Mp4Error('No video or audio found in the file');
  for (const track of found) {
    for (const s of track.samples) {
      if (s.offset + s.size > blob.size) throw new Mp4Error('The downloaded file is incomplete');
    }
    track.blob = blob;
  }
  return found;
}

// ------------------------------------------------------------------- writing

function bytes(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function ints(values) {
  const out = new Uint8Array(values.length * 4);
  const v = view(out);
  values.forEach((value, i) => v.setUint32(i * 4, value >>> 0));
  return out;
}

const wide = (n) => [Math.floor(n / U32), n % U32];
const tag = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const box = (type, ...parts) => {
  const body = bytes(...parts);
  return bytes(ints([body.length + 8]), tag(type), body);
};
const full = (type, version, flags, ...parts) => box(type, ints([version * 0x1000000 + flags]), ...parts);

/** [[count, value], ...] */
function runLength(values) {
  const runs = [];
  for (const value of values) {
    const last = runs.at(-1);
    if (last && last[1] === value) last[0]++;
    else runs.push([1, value]);
  }
  return runs;
}

function sampleTable(track, large) {
  const { samples, chunks } = track;
  const table = (type, version, rows) => full(type, version, 0, ints([rows.length]), ints(rows.flat()));
  const parts = [track.stsd, table('stts', 0, runLength(samples.map((s) => s.duration)))];
  if (samples.some((s) => s.shift)) {
    const version = samples.some((s) => s.shift < 0) ? 1 : 0;
    parts.push(table('ctts', version, runLength(samples.map((s) => s.shift))));
  }
  if (samples.some((s) => !s.sync)) {
    const keys = [];
    samples.forEach((s, i) => s.sync && keys.push(i + 1));
    parts.push(table('stss', 0, keys));
  }
  const map = [];
  chunks.forEach((c, i) => {
    const last = map.at(-1);
    if (!last || last[1] !== c.count || last[2] !== c.description) map.push([i + 1, c.count, c.description]);
  });
  parts.push(table('stsc', 0, map));
  parts.push(full('stsz', 0, 0, ints([0, samples.length]), ints(samples.map((s) => s.size))));
  parts.push(table(large ? 'co64' : 'stco', 0, chunks.map((c) => (large ? wide(c.target) : c.target))));
  return box('stbl', ...parts);
}

function trackBox(track, id, large) {
  const tkhd = track.tkhd.slice();
  const v = view(tkhd);
  const long = tkhd[8] === 1;
  tkhd[11] |= 3; // enabled, part of the movie
  v.setUint32(long ? 28 : 20, id);
  if (long) {
    v.setUint32(36, wide(track.movieDuration)[0]);
    v.setUint32(40, wide(track.movieDuration)[1]);
  } else v.setUint32(28, Math.min(track.movieDuration, U32 - 1));

  const edit = [];
  const entry = (duration, mediaTime) =>
    bytes(ints([...wide(duration), ...wide(mediaTime < 0 ? 0 : mediaTime)]), ints([0x00010000]));
  if (track.delay > 0) {
    const empty = entry(track.delay, 0);
    empty.fill(0xff, 8, 16); // media time -1: show nothing yet
    edit.push(empty);
  }
  edit.push(entry(track.movieDuration - track.delay, track.mediaTime));

  const length = track.mediaDuration;
  const language = ints([track.language * 0x10000]);
  const mdhd =
    length >= U32
      ? full('mdhd', 1, 0, ints([0, 0, 0, 0, track.timescale, ...wide(length)]), language)
      : full('mdhd', 0, 0, ints([0, 0, track.timescale, length]), language);

  return box(
    'trak',
    tkhd,
    box('edts', full('elst', 1, 0, ints([edit.length]), ...edit)),
    box('mdia', mdhd, track.hdlr, box('minf', ...track.headers, sampleTable(track, large)))
  );
}

function movieBox(tracks, large) {
  const duration = Math.max(...tracks.map((t) => t.movieDuration));
  const mvhd = full(
    'mvhd', 0, 0,
    ints([0, 0, MOVIE_TIMESCALE, duration, 0x00010000, 0x01000000, 0, 0]),
    ints([0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000]),
    ints([0, 0, 0, 0, 0, 0, tracks.length + 1])
  );
  return box('moov', mvhd, ...tracks.map((t, i) => trackBox(t, i + 1, large)));
}

/** Work out where each track starts and how long it plays. */
function timeline(tracks) {
  for (const t of tracks) {
    let delay = 0; // seconds of silence / blank before the media starts
    let mediaTime = 0;
    for (const edit of t.edits) {
      if (edit.mediaTime < 0) delay += edit.duration / t.sourceScale;
      else {
        mediaTime = edit.mediaTime;
        break;
      }
    }
    mediaTime -= t.start; // output media always begins at zero
    if (mediaTime < 0) {
      delay += -mediaTime / t.timescale;
      mediaTime = 0;
    }
    t.delaySeconds = delay;
    t.mediaTime = mediaTime;
    t.mediaDuration = t.end - t.start;
    // Reordered frames are shown later than they are stored: play up to the last one shown.
    t.shownUntil = 0;
    for (const s of t.samples) {
      t.shownUntil = Math.max(t.shownUntil, s.time - t.start + s.shift + s.duration);
    }
  }
  const common = Math.min(...tracks.map((t) => t.delaySeconds));
  for (const t of tracks) {
    t.delay = Math.round((t.delaySeconds - common) * MOVIE_TIMESCALE);
    t.movieDuration =
      t.delay + Math.ceil((Math.max(0, t.shownUntil - t.mediaTime) / t.timescale) * MOVIE_TIMESCALE);
  }
}

/** Group samples into ~1 second runs that are contiguous in the source file. */
function chunk(track) {
  const chunks = [];
  let current = null;
  for (const s of track.samples) {
    const time = (s.time - track.start) / track.timescale;
    if (
      !current ||
      s.offset !== current.from + current.size ||
      s.description !== current.description ||
      time - current.time >= 1
    ) {
      current = { track, time, from: s.offset, size: 0, count: 0, description: s.description };
      chunks.push(current);
    }
    current.size += s.size;
    current.count++;
  }
  track.chunks = chunks;
}

/**
 * Join MP4 blobs into one MP4 Blob.
 * @param {Blob[]} inputs
 */
export async function mux(inputs) {
  const tracks = [];
  for (const blob of inputs) tracks.push(...(await readFile(blob)));
  // Video first: some players assume it.
  tracks.sort((a, b) => (a.kind === 'vide' ? 0 : 1) - (b.kind === 'vide' ? 0 : 1));
  timeline(tracks);
  tracks.forEach(chunk);

  // Interleave by playback time so players can stream from the start.
  const order = tracks
    .flatMap((t) => t.chunks)
    .sort((a, b) => a.time + a.track.delay / MOVIE_TIMESCALE - (b.time + b.track.delay / MOVIE_TIMESCALE));
  const dataSize = order.reduce((n, c) => n + c.size, 0);
  const large = dataSize > U32 - 64 * 1024 * 1024;

  const ftyp = box('ftyp', tag('isom'), ints([0x200]), tag('isomiso2iso6mp41'));
  const mdat = bytes(ints([1]), tag('mdat'), ints(wide(dataSize + 16)));

  const place = (start) => {
    let at = start;
    for (const c of order) {
      c.target = at;
      at += c.size;
    }
  };
  // The header's size does not depend on the offsets in it, so measure, then fill in.
  place(0);
  place(ftyp.length + movieBox(tracks, large).length + mdat.length);
  const moov = movieBox(tracks, large);

  const parts = [ftyp, moov, mdat];
  for (const c of order) parts.push(c.track.blob.slice(c.from, c.from + c.size));
  return new Blob(parts, { type: 'video/mp4' });
}
