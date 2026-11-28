// squeeze — a from-scratch lossless PNG recompressor for png-squeeze-01.
//
// Strategy: decode each screenshot to RGBA, pick the cheapest exact form
// (palette by count or by luminance, grey, grey+alpha, RGB, RGBA, plus a
// tRNS key when the image allows it), choose each row's filter by fixed,
// minimum-sum, fewest-pairs and brute-force trials weighed by zlib, then
// compress the filtered bytes with a small optimal-parsing deflate (lazy
// hash-chain matching, dynamic-programming parse, per-block Huffman trees
// built by a length-limited Huffman construction), keeping whichever of
// that stream and zlib level 9 is smaller. Everything is deterministic:
// fixed iteration counts, no clock, no environment, no files outside
// /input and /output apart from the program itself.

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// --------------------------------------------------------------- Adler-32
function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  let i = 0;
  while (i < bytes.length) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ------------------------------------------------------------ PNG decode
const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

type Decoded = { ok: true; width: number; height: number; rgba: Uint8Array } | { ok: false; why: string };

function decodePng(buf: Uint8Array): Decoded {
  if (buf.length < 8) return { ok: false, why: 'file too short' };
  for (let i = 0; i < 8; i++) if (buf[i] !== PNG_SIG[i]) return { ok: false, why: 'bad signature' };
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let bitDepth = 0;
  let interlace = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  let seenIhdr = false;
  let seenIend = false;
  while (at + 8 <= buf.length) {
    const len = (buf[at] << 24) | (buf[at + 1] << 16) | (buf[at + 2] << 8) | buf[at + 3];
    const type = String.fromCharCode(buf[at + 4], buf[at + 5], buf[at + 6], buf[at + 7]);
    if (at + 12 + len > buf.length) return { ok: false, why: `chunk ${type} overruns file` };
    const data = buf.subarray(at + 8, at + 8 + len);
    const crc = (buf[at + 8 + len] << 24) | (buf[at + 9 + len] << 16) | (buf[at + 10 + len] << 8) | buf[at + 11 + len];
    if ((crc32(buf, at + 4, at + 8 + len) >>> 0) !== (crc >>> 0)) return { ok: false, why: `chunk ${type} bad CRC` };
    if (type === 'IHDR') {
      if (seenIhdr) return { ok: false, why: 'two IHDR' };
      seenIhdr = true;
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') {
      seenIend = true;
      break;
    } else {
      return { ok: false, why: `unexpected chunk ${type}` };
    }
    at += 12 + len;
  }
  if (!seenIhdr || !seenIend) return { ok: false, why: 'missing IHDR or IEND' };
  if (bitDepth !== 8) return { ok: false, why: `bit depth ${bitDepth}` };
  if (!(colourType in CHANNELS)) return { ok: false, why: `colour type ${colourType}` };
  if (interlace !== 0) return { ok: false, why: 'interlaced' };
  if (colourType === 3 && (plte === null || plte.length === 0 || plte.length % 3 !== 0)) {
    return { ok: false, why: 'palette missing' };
  }
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  const joined = new Uint8Array(idatLen);
  let off = 0;
  for (const piece of idat) {
    joined.set(piece, off);
    off += piece.length;
  }
  let raw: Uint8Array;
  try {
    raw = new Uint8Array(inflateSync(joined));
  } catch {
    return { ok: false, why: 'IDAT does not inflate' };
  }
  if (raw.length !== height * (stride + 1)) return { ok: false, why: `inflated ${raw.length} bytes, want ${height * (stride + 1)}` };
  // Unfilter into samples.
  const samples = new Uint8Array(height * stride);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    if (f > 4) return { ok: false, why: `filter ${f} on row ${y}` };
    const rowIn = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const rowOut = samples.subarray(y * stride, (y + 1) * stride);
    const bpp = ch;
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? rowOut[x - bpp] : 0;
      const up = y === 0 ? 0 : prev[x];
      const upLeft = y === 0 || x < bpp ? 0 : prev[x - bpp];
      let pred = 0;
      if (f === 1) pred = left;
      else if (f === 2) pred = up;
      else if (f === 3) pred = (left + up) >> 1;
      else if (f === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      rowOut[x] = (rowIn[x] + pred) & 0xff;
    }
    prev.set(rowOut);
  }
  // Convert samples to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, d = 0; i < samples.length; i += 3, d += 4) {
      rgba[d] = samples[i];
      rgba[d + 1] = samples[i + 1];
      rgba[d + 2] = samples[i + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < samples.length; i++, d += 4) {
      rgba[d] = samples[i];
      rgba[d + 1] = samples[i];
      rgba[d + 2] = samples[i];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, d = 0; i < samples.length; i += 2, d += 4) {
      rgba[d] = samples[i];
      rgba[d + 1] = samples[i];
      rgba[d + 2] = samples[i];
      rgba[d + 3] = samples[i + 1];
    }
  } else {
    // Palette.
    const entries = (plte as Uint8Array).length / 3;
    for (let i = 0, d = 0; i < samples.length; i++, d += 4) {
      const idx = samples[i];
      if (idx >= entries) return { ok: false, why: `palette index ${idx}` };
      rgba[d] = (plte as Uint8Array)[idx * 3];
      rgba[d + 1] = (plte as Uint8Array)[idx * 3 + 1];
      rgba[d + 2] = (plte as Uint8Array)[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { ok: true, width, height, rgba };
}

// -------------------------------------------------------------- analysis
type Colour = { word: number; r: number; g: number; b: number; a: number; count: number };

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else counts.set(word, k + 1);
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      word,
      r: (word >>> 24) & 0xff,
      g: (word >>> 16) & 0xff,
      b: (word >>> 8) & 0xff,
      a: word & 0xff,
      count,
    }));
  }
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value the image may key by tRNS instead of an
 * alpha channel: every pixel opaque or that exact value at alpha 0, and no
 * opaque pixel of the same value. Returns the value (grey byte, or RGB
 * packed as r<<16|g<<8|b) or null.
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ------------------------------------------------------------------ forms
type Form = {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: (number | 'minsum' | 'pairs' | 'brute')[];
};

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function orderPalette(colours: Colour[], order: 'count' | 'luminance'): Colour[] {
  const lum = (c: Colour) => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): Form {
  const entries = orderPalette(colours, order);
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(word) as number;
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, filters: [] };
}

/** Every exact form this image can take, with the filter trials each gets. */
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    const byCount = paletteForm(rgba, colours, 'count');
    byCount.filters = [0, 'minsum'];
    forms.push(byCount);
    const byLum = paletteForm(rgba, colours, 'luminance');
    byLum.filters = [0, 'minsum', 'brute'];
    forms.push(byLum);
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// --------------------------------------------------------------- filtering
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev !== null ? prev[x] : 0;
    const upLeft = prev !== null && x >= bpp ? prev[x - bpp] : 0;
    let v: number;
    if (type === 1) v = cur[x] - left;
    else if (type === 2) v = cur[x] - up;
    else if (type === 3) v = cur[x] - ((left + up) >> 1);
    else {
      const p = left + up - upLeft;
      const pa = Math.abs(p - left);
      const pb = Math.abs(p - up);
      const pc = Math.abs(p - upLeft);
      v = cur[x] - (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
    }
    out[x] = v & 0xff;
  }
}

/** Sum of absolute values of a filtered row's bytes, signed. */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const b = row[i];
    s += b > 127 ? 256 - b : b;
  }
  return s;
}

/** How many distinct neighbouring byte pairs a filtered row holds. */
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

/**
 * The filtered data of `samples` (height rows of width*bpp), each row behind
 * its filter byte, by `choice`: a fixed filter for every row, or a per-row
 * pick by minimum sum, fewest distinct pairs, or brute force (each filter
 * weighed by a small deflate of the row after the 32 KiB before it).
 */
function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: FilterChoice,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (typeof choice === 'number') {
    for (let y = 0; y < height; y++) {
      const at = y * (stride + 1);
      raw[at] = choice;
      filterRow(choice, samples.subarray(y * stride, (y + 1) * stride), y === 0 ? null : samples.subarray((y - 1) * stride, y * stride), bpp, raw.subarray(at + 1, at + 1 + stride));
    }
    return raw;
  }
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t][0] = t;
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type].subarray(1), at + 1);
  }
  return raw;
}

// ------------------------------------------------------------------ screen
const SCREEN = { level: 6, memLevel: 8 } as const;

function chunkOverhead(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

/** The screen's winner for an image: its form, filter choice, filtered data and zlib-6 weight. */
function screen(rgba: Uint8Array, width: number, height: number): { form: Form; choice: FilterChoice; data: Uint8Array; bytes: number } {
  let best: { form: Form; choice: FilterChoice; data: Uint8Array; bytes: number } | null = null;
  for (const form of formsOf(rgba)) {
    const extra = chunkOverhead(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(data, SCREEN);
      const bytes = z.length + extra;
      if (best === null || bytes < best.bytes) best = { form, choice, data, bytes };
    }
  }
  return best as { form: Form; choice: FilterChoice; data: Uint8Array; bytes: number };
}

// ------------------------------------------------------- deflate: tables
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM = (() => {
  const t = new Uint8Array(259);
  for (let s = 0; s < 29; s++) {
    const end = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
    for (let l = LEN_BASE[s]; l <= end; l++) t[l] = s;
  }
  return t;
})();

const DIST_SYM = (() => {
  const t = new Uint8Array(32769);
  for (let s = 0; s < 30; s++) {
    const end = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
    for (let d = DIST_BASE[s]; d <= end; d++) t[d] = s;
  }
  return t;
})();

/** Length-symbol boundaries: the only lengths whose code can change. Use the
 * end of each length-code range: within a range the symbol cost is the
 * same, so the longest match in the range dominates the shorter ones. */
const LEN_STEPS = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];

const FIXED_LIT_LEN = (() => {
  const t = new Uint8Array(288);
  for (let i = 0; i < 144; i++) t[i] = 8;
  for (let i = 144; i < 256; i++) t[i] = 9;
  for (let i = 256; i < 280; i++) t[i] = 7;
  for (let i = 280; i < 288; i++) t[i] = 8;
  return t;
})();

// ------------------------------------------------- deflate: Huffman codes
/**
 * Length-limited Huffman code lengths for `freqs` (max `maxBits` bits), by
 * the two-queue Huffman construction with the standard overflow repair:
 * codes that come out longer than the limit are pulled back by moving a
 * leaf down a level and promoting its brother, then lengths are handed to
 * symbols in frequency order.
 */
function huffmanLengths(freqs: Uint32Array, maxBits: number): Uint8Array {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const used: number[] = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  // A one-symbol code cannot be complete, and the decoder rejects an
  // incomplete code, so give a second symbol length 1 as well. (For the
  // literal and distance alphabets the caller already pads the counts,
  // so this mainly guards the code-length code.)
  if (used.length === 1) {
    lengths[used[0]] = 1;
    for (let i = 0; i < n; i++) {
      if (freqs[i] === 0) {
        lengths[i] = 1;
        break;
      }
    }
    return lengths;
  }
  // Two-queue Huffman: leaves sorted by (freq, symbol); internal nodes are
  // created in non-decreasing frequency order, so two sorted queues serve.
  used.sort((a, b) => freqs[a] - freqs[b] || a - b);
  const parent = new Int32Array(2 * used.length);
  const nodeFreq = new Float64Array(2 * used.length);
  const nodeSym = new Int32Array(2 * used.length).fill(-1);
  for (let i = 0; i < used.length; i++) {
    nodeFreq[i] = freqs[used[i]];
    nodeSym[i] = used[i];
  }
  const q2: number[] = [];
  let q1i = 0;
  let q2i = 0;
  let next = used.length;
  const takeSmallest = (): number => {
    const a = q1i < used.length ? q1i : -1;
    const b = q2i < q2.length ? q2[q2i] : -1;
    if (b === -1 || (a !== -1 && nodeFreq[a] <= nodeFreq[b])) {
      q1i++;
      return a;
    }
    q2i++;
    return b;
  };
  for (let k = 0; k < used.length - 1; k++) {
    const x = takeSmallest();
    const y = takeSmallest();
    parent[x] = next;
    parent[y] = next;
    nodeFreq[next] = nodeFreq[x] + nodeFreq[y];
    nodeSym[next] = -1;
    q2.push(next);
    next++;
  }
  const root = next - 1;
  for (let i = 0; i < used.length; i++) {
    let d = 0;
    let p = i;
    while (p !== root) {
      p = parent[p];
      d++;
    }
    lengths[used[i]] = d;
  }
  // Length limit repair: clamp over-long codes to the limit, then repair
  // the Kraft sum by deepening, one step at a time, the symbol whose
  // deepening costs the least Kraft per frequency (a code with length 0 is
  // an unused symbol and is never touched). The excess Kraft after
  // clamping is tiny, so the repair costs almost nothing.
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  if (maxLen > maxBits) {
    for (let i = 0; i < n; i++) if (lengths[i] > maxBits) lengths[i] = maxBits;
    const kraftSum = (): number => {
      let s = 0;
      for (let i = 0; i < n; i++) if (lengths[i] > 0) s += 2 ** -lengths[i];
      return s;
    };
    let k = kraftSum();
    while (k > 1) {
      let bestSym = -1;
      let bestRatio = Infinity;
      for (const s of used) {
        const l = lengths[s];
        if (l === 0 || l >= maxBits) continue;
        const ratio = freqs[s] * 2 ** (l + 1);
        if (ratio < bestRatio) {
          bestRatio = ratio;
          bestSym = s;
        }
      }
      if (bestSym === -1) break;
      lengths[bestSym]++;
      k -= 2 ** -lengths[bestSym];
    }
    // Complete the code. The deepening above stops as soon as the Kraft
    // sum is at most 1, which can leave it strictly below 1, and the
    // decoder rejects an incomplete code, so shorten codes until the sum
    // is exactly 1. Shortening only ever makes the code shorter, so this
    // costs nothing; take the largest shortening that fits each time.
    let d = 1 - k;
    let guard = 0;
    while (d > 0 && guard++ < 10000) {
      let bestSym = -1;
      let bestAdd = 0;
      let bestFreq = -1;
      for (const s of used) {
        const l = lengths[s];
        if (l < 2) continue;
        const add = 2 ** -l;
        if (add <= d + 1e-12 && (add > bestAdd || (add === bestAdd && freqs[s] > bestFreq))) {
          bestAdd = add;
          bestSym = s;
          bestFreq = freqs[s];
        }
      }
      if (bestSym === -1) break;
      lengths[bestSym]--;
      d -= bestAdd;
    }
  }
  return lengths;
}

/** Canonical Huffman codes from lengths: {codes, lengths}. */
function canonicalCodes(lengths: Uint8Array): { codes: Uint16Array; lengths: Uint8Array } {
  const n = lengths.length;
  const codes = new Uint16Array(n);
  const order: number[] = [];
  for (let i = 0; i < n; i++) if (lengths[i] > 0) order.push(i);
  order.sort((a, b) => lengths[a] - lengths[b] || a - b);
  let code = 0;
  let prevLen = 0;
  for (const sym of order) {
    const len = lengths[sym];
    code <<= len - prevLen;
    codes[sym] = code;
    code++;
    prevLen = len;
  }
  return { codes, lengths };
}

/** Reverse the low `len` bits of `code` (deflate writes Huffman codes MSB-first into an LSB-first stream). */
function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | ((code >>> i) & 1);
  }
  return r;
}

// ------------------------------------------------------ deflate: bit writer
class BitWriter {
  buf: Uint8Array;
  pos = 0;
  bitbuf = 0;
  bitcnt = 0;
  constructor(capacity: number) {
    this.buf = new Uint8Array(capacity);
  }
  ensure(n: number): void {
    if (this.pos + n > this.buf.length) {
      const bigger = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n));
      bigger.set(this.buf.subarray(0, this.pos));
      this.buf = bigger;
    }
  }
  writeBits(value: number, count: number): void {
    this.bitbuf |= (value & ((1 << count) - 1)) << this.bitcnt;
    this.bitcnt += count;
    while (this.bitcnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  writeCode(code: number, len: number): void {
    this.writeBits(reverseBits(code, len), len);
  }
  align(): void {
    if (this.bitcnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0;
      this.bitcnt = 0;
    }
  }
  bytes(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

// ------------------------------------------- deflate: optimal-parse engine
const WINDOW = 32768;
const MAX_MATCH = 258;
const MIN_MATCH = 3;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_CHAIN = 96;
const GOOD_MATCH = 64;
const BLOCK_BYTES = 262144;

type ParsedBlock = {
  start: number;
  end: number;
  litFreq: Uint32Array;
  distFreq: Uint32Array;
  symLen: Int32Array; // 1 = literal, >= 3 = match length
  symDist: Int32Array; // 0 = literal
  symLit: Uint8Array; // literal byte when symLen == 1
  symCount: number;
};

function hash3(d: Uint8Array, i: number): number {
  return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & (HASH_SIZE - 1);
}

class Matcher {
  head = new Int32Array(HASH_SIZE).fill(-1);
  prev: Int32Array;
  data: Uint8Array;
  constructor(data: Uint8Array) {
    this.data = data;
    this.prev = new Int32Array(data.length);
  }
  insert(pos: number): void {
    const h = hash3(this.data, pos);
    this.prev[pos] = this.head[h];
    this.head[h] = pos;
  }
  /**
   * Fill `sublen[l]` with the smallest distance of a match of length at
   * least l at `pos` (for l = 3..longest), and return the longest match.
   * `maxLen` caps the match (the block's end, at most 258).
   */
  find(pos: number, sublen: Int16Array, maxLen: number): number {
    const d = this.data;
    const n = d.length;
    if (pos + 2 >= n || maxLen < MIN_MATCH) return 0;
    const h = hash3(d, pos);
    let p = this.head[h];
    let longest = 0;
    let tries = 0;
    while (p >= 0 && tries < MAX_CHAIN) {
      const dist = pos - p;
      if (dist > WINDOW) break;
      tries++;
      // Only a match longer than `longest` can matter: its byte at
      // `longest` must agree, else skip the length scan entirely.
      if (longest < maxLen && d[p + longest] === d[pos + longest]) {
        let len = 0;
        while (len < maxLen && d[p + len] === d[pos + len]) len++;
        if (len > longest) {
          for (let l = longest + 1; l <= len; l++) sublen[l] = dist;
          longest = len;
          if (longest >= GOOD_MATCH) break;
        }
      }
      p = this.prev[p];
    }
    return longest;
  }
}

/** Cost tables for one parse pass, from a block's code lengths. */
type CostModel = {
  litCost: Float64Array; // 256
  lenCost: Float64Array; // 259, by match length
  distCost: Float64Array; // 32769, by distance
  endCost: number;
};

/**
 * Cost tables for one parse pass, from a block's code lengths. A length of
 * 0 means the symbol is not in the code at all, so it must never price as
 * free: fall back to the whole image's lengths for it, else to the longest
 * code the format allows.
 */
function costModelFromLengths(
  litLen: Uint8Array,
  distLen: Uint8Array,
  fallbackLit?: Uint8Array,
  fallbackDist?: Uint8Array,
): CostModel {
  const pick = (len: number, fb: number): number => (len > 0 ? len : fb > 0 ? fb : 15);
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = pick(litLen[i], fallbackLit !== undefined ? fallbackLit[i] : 0);
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = LEN_SYM[l];
    lenCost[l] = pick(litLen[257 + s], fallbackLit !== undefined ? fallbackLit[257 + s] : 0) + LEN_EXTRA[s];
  }
  const distCost = new Float64Array(WINDOW + 1);
  for (let dd = 1; dd <= WINDOW; dd++) {
    const s = DIST_SYM[dd];
    distCost[dd] = pick(distLen[s], fallbackDist !== undefined ? fallbackDist[s] : 0) + DIST_EXTRA[s];
  }
  return { litCost, lenCost, distCost, endCost: litLen[256] > 0 ? litLen[256] : 15 };
}

function fixedCostModel(): CostModel {
  return costModelFromLengths(FIXED_LIT_LEN, new Uint8Array(30).fill(5));
}

/** Count a block's symbols from its parse. */
function countSymbols(symLen: Int32Array, symDist: Int32Array, symLit: Uint8Array, symCount: number): { litFreq: Uint32Array; distFreq: Uint32Array } {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let i = 0; i < symCount; i++) {
    if (symLen[i] === 1) litFreq[symLit[i]]++;
    else {
      litFreq[257 + LEN_SYM[symLen[i]]]++;
      distFreq[DIST_SYM[symDist[i]]]++;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

/** Bit length of a block's symbols under given code lengths (no tree). */
function dataBits(block: ParsedBlock, litLen: Uint8Array, distLen: Uint8Array): number {
  let bits = 0;
  for (let i = 0; i < block.symCount; i++) {
    if (block.symLen[i] === 1) bits += litLen[block.symLit[i]];
    else {
      const s = LEN_SYM[block.symLen[i]];
      bits += litLen[257 + s] + LEN_EXTRA[s];
      const ds = DIST_SYM[block.symDist[i]];
      bits += distLen[ds] + DIST_EXTRA[ds];
    }
  }
  bits += litLen[256];
  return bits;
}

// ------------------------------------------- deflate: optimal-parse pass
/** Parse one block [start, end) by dynamic programming under `model`. */
function parseBlock(data: Uint8Array, start: number, end: number, matcher: Matcher, model: CostModel): ParsedBlock {
  const n = end - start;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const prevLen = new Int16Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  cost[0] = 0;
  const sublen = new Int16Array(MAX_MATCH + 1);
  for (let i = 0; i < n; i++) {
    const pos = start + i;
    const base = cost[i];
    if (base !== Infinity) {
      // Literal.
      const lit = base + model.litCost[data[pos]];
      if (lit < cost[i + 1]) {
        cost[i + 1] = lit;
        prevLen[i + 1] = 1;
        prevDist[i + 1] = 0;
      }
      // Matches.
      const maxLen = Math.min(MAX_MATCH, end - pos);
      if (maxLen >= MIN_MATCH) {
        sublen.fill(0);
        const longest = matcher.find(pos, sublen, maxLen);
        for (const L of LEN_STEPS) {
          if (L > longest) break;
          const dist = sublen[L];
          if (dist === 0) continue;
          const nc = base + model.lenCost[L] + model.distCost[dist];
          if (nc < cost[i + L]) {
            cost[i + L] = nc;
            prevLen[i + L] = L;
            prevDist[i + L] = dist;
          }
        }
      }
    }
    if (pos + 2 < data.length) matcher.insert(pos);
  }
  // Backtrack into symbols.
  const lens: number[] = [];
  const dists: number[] = [];
  const lits: number[] = [];
  let j = n;
  while (j > 0) {
    const len = prevLen[j];
    if (len === 1) {
      lens.push(1);
      dists.push(0);
      lits.push(data[start + j - 1]);
      j -= 1;
    } else {
      lens.push(len);
      dists.push(prevDist[j]);
      lits.push(0);
      j -= len;
    }
  }
  lens.reverse();
  dists.reverse();
  lits.reverse();
  const symCount = lens.length;
  const symLen = Int32Array.from(lens);
  const symDist = Int32Array.from(dists);
  const symLit = Uint8Array.from(lits);
  const { litFreq, distFreq } = countSymbols(symLen, symDist, symLit, symCount);
  return { start, end, litFreq, distFreq, symLen, symDist, symLit, symCount };
}

/** One block's code lengths, with a dummy second code when only one symbol is used. */
function blockLengths(block: ParsedBlock): { litLen: Uint8Array; distLen: Uint8Array } {
  const litLen = huffmanLengths(block.litFreq, 15);
  const distLen = huffmanLengths(block.distFreq, 15);
  // A block with no matches still needs one distance code in its header.
  let distUsed = false;
  for (let i = 0; i < 30; i++) if (block.distFreq[i] > 0) distUsed = true;
  if (!distUsed) distLen[0] = 1;
  const fixSingle = (lengths: Uint8Array, size: number): void => {
    let used = 0;
    let only = -1;
    for (let i = 0; i < size; i++) {
      if (lengths[i] > 0) {
        used++;
        only = i;
      }
    }
    if (used === 1) {
      for (let i = 0; i < size; i++) {
        if (i !== only) {
          lengths[i] = 1;
          break;
        }
      }
    }
  };
  fixSingle(litLen, 288);
  fixSingle(distLen, 30);
  return { litLen, distLen };
}

// ------------------------------------------------ deflate: block emission
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Encode a run of code lengths into code-length symbols (with repeats). */
function encodeLengths(lengths: Uint8Array, count: number): number[] {
  const out: number[] = [];
  let i = 0;
  while (i < count) {
    const v = lengths[i];
    let run = 1;
    while (i + run < count && lengths[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        out.push(18, take - 11);
        left -= take;
      }
      if (left >= 3) {
        out.push(17, left - 3);
        left = 0;
      }
      while (left-- > 0) out.push(0);
    } else {
      out.push(v);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        out.push(16, take - 3);
        left -= take;
      }
      while (left-- > 0) out.push(v);
    }
    i += run;
  }
  return out;
}

/** Bit cost of emitting `block` with a dynamic Huffman tree. */
function dynamicBits(block: ParsedBlock, litLen: Uint8Array, distLen: Uint8Array): { bits: number; hlit: number; hdist: number; hclen: number; clSeq: number[]; clLen: Uint8Array } {
  let hlit = 288;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const joined = new Uint8Array(hlit + hdist);
  joined.set(litLen.subarray(0, hlit));
  joined.set(distLen.subarray(0, hdist), hlit);
  const clSeq = encodeLengths(joined, hlit + hdist);
  const clFreq = new Uint32Array(19);
  for (let i = 0; i < clSeq.length; ) {
    const s = clSeq[i];
    clFreq[s]++;
    i += s >= 16 ? 2 : 1;
  }
  const clLen = huffmanLengths(clFreq, 7);
  // A code-length code with a single symbol needs a second code to be valid.
  let clUsed = 0;
  let clOnly = -1;
  for (let i = 0; i < 19; i++) {
    if (clLen[i] > 0) {
      clUsed++;
      clOnly = i;
    }
  }
  if (clUsed === 1) {
    for (let i = 0; i < 19; i++) {
      if (i !== clOnly) {
        clLen[i] = 1;
        break;
      }
    }
  }
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 5 + 5 + 4 + 3 * hclen;
  for (let i = 0; i < clSeq.length; i++) {
    const s = clSeq[i];
    if (s < 16) bits += clLen[s];
    else if (s === 16) {
      bits += clLen[16] + 2;
      i++;
    } else if (s === 17) {
      bits += clLen[17] + 3;
      i++;
    } else {
      bits += clLen[18] + 7;
      i++;
    }
  }
  bits += dataBits(block, litLen, distLen);
  return { bits, hlit, hdist, hclen, clSeq, clLen };
}

/** Emit one block's symbols with a dynamic tree. */
function emitDynamic(w: BitWriter, block: ParsedBlock, litLen: Uint8Array, distLen: Uint8Array, dyn: { hlit: number; hdist: number; hclen: number; clSeq: number[]; clLen: Uint8Array }, last: boolean): void {
  const { codes: litCodes } = canonicalCodes(litLen);
  const { codes: distCodes } = canonicalCodes(distLen);
  const { codes: clCodes } = canonicalCodes(dyn.clLen);
  w.writeBits(last ? 1 : 0, 1);
  w.writeBits(2, 2);
  w.writeBits(dyn.hlit - 257, 5);
  w.writeBits(dyn.hdist - 1, 5);
  w.writeBits(dyn.hclen - 4, 4);
  for (let i = 0; i < dyn.hclen; i++) w.writeBits(dyn.clLen[CL_ORDER[i]], 3);
  for (let i = 0; i < dyn.clSeq.length; i++) {
    const s = dyn.clSeq[i];
    w.writeCode(clCodes[s], dyn.clLen[s]);
    if (s === 16) w.writeBits(dyn.clSeq[++i], 2);
    else if (s === 17) w.writeBits(dyn.clSeq[++i], 3);
    else if (s === 18) w.writeBits(dyn.clSeq[++i], 7);
  }
  for (let i = 0; i < block.symCount; i++) {
    if (block.symLen[i] === 1) {
      const v = block.symLit[i];
      w.writeCode(litCodes[v], litLen[v]);
    } else {
      const len = block.symLen[i];
      const ls = LEN_SYM[len];
      w.writeCode(litCodes[257 + ls], litLen[257 + ls]);
      if (LEN_EXTRA[ls] > 0) w.writeBits(len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const dist = block.symDist[i];
      const ds = DIST_SYM[dist];
      w.writeCode(distCodes[ds], distLen[ds]);
      if (DIST_EXTRA[ds] > 0) w.writeBits(dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(litCodes[256], litLen[256]);
}

/** Emit one block's symbols with the fixed Huffman tree. */
function emitFixed(w: BitWriter, block: ParsedBlock, last: boolean): void {
  const { codes: litCodes } = canonicalCodes(FIXED_LIT_LEN);
  const fixedDistLen = new Uint8Array(30).fill(5);
  const { codes: distCodes } = canonicalCodes(fixedDistLen);
  w.writeBits(last ? 1 : 0, 1);
  w.writeBits(1, 2);
  for (let i = 0; i < block.symCount; i++) {
    if (block.symLen[i] === 1) {
      const v = block.symLit[i];
      w.writeCode(litCodes[v], FIXED_LIT_LEN[v]);
    } else {
      const len = block.symLen[i];
      const ls = LEN_SYM[len];
      w.writeCode(litCodes[257 + ls], FIXED_LIT_LEN[257 + ls]);
      if (LEN_EXTRA[ls] > 0) w.writeBits(len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const dist = block.symDist[i];
      const ds = DIST_SYM[dist];
      w.writeCode(distCodes[ds], 5);
      if (DIST_EXTRA[ds] > 0) w.writeBits(dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(litCodes[256], FIXED_LIT_LEN[256]);
}

/** Bit cost of emitting `block` with the fixed tree. */
function fixedBits(block: ParsedBlock): number {
  return dataBits(block, FIXED_LIT_LEN, new Uint8Array(30).fill(5));
}

/**
 * Compress `data` with the optimal-parsing deflate: two dynamic-programming
 * passes (first under the fixed Huffman cost model, then under each block's
 * own model rebuilt from the first parse's symbol counts), each block
 * emitted with whichever of its dynamic and fixed trees is smaller.
 * Returns a zlib stream.
 */
function deflateOptimal(data: Uint8Array): Uint8Array {
  const matcher = new Matcher(data);
  const blockStarts: number[] = [];
  for (let s = 0; s < data.length; s += BLOCK_BYTES) blockStarts.push(s);
  // Pass 1: fixed cost model.
  const fixed = fixedCostModel();
  let parsed: ParsedBlock[] = blockStarts.map((start) => {
    const end = Math.min(data.length, start + BLOCK_BYTES);
    return parseBlock(data, start, end, matcher, fixed);
  });
  // Pass 2: each block's own cost model, rebuilt from pass 1's counts,
  // falling back to the whole image's lengths for any symbol the block
  // never used, so no symbol ever prices as free.
  const gLitFreq = new Uint32Array(288);
  const gDistFreq = new Uint32Array(30);
  for (const b of parsed) {
    for (let i = 0; i < 288; i++) gLitFreq[i] += b.litFreq[i];
    for (let i = 0; i < 30; i++) gDistFreq[i] += b.distFreq[i];
  }
  const gLitLen = huffmanLengths(gLitFreq, 15);
  const gDistLen = huffmanLengths(gDistFreq, 15);
  const models = parsed.map((b) => {
    const { litLen, distLen } = blockLengths(b);
    return costModelFromLengths(litLen, distLen, gLitLen, gDistLen);
  });
  matcher.head.fill(-1);
  parsed = blockStarts.map((start, bi) => {
    const end = Math.min(data.length, start + BLOCK_BYTES);
    return parseBlock(data, start, end, matcher, models[bi]);
  });
  // Emit.
  const w = new BitWriter(data.length + 65536);
  for (let bi = 0; bi < parsed.length; bi++) {
    const block = parsed[bi];
    const last = bi === parsed.length - 1;
    const { litLen, distLen } = blockLengths(block);
    const dyn = dynamicBits(block, litLen, distLen);
    const fb = fixedBits(block);
    // The 3 header bits are the same either way; compare data+tree bits.
    if (dyn.bits < fb) emitDynamic(w, block, litLen, distLen, dyn, last);
    else emitFixed(w, block, last);
  }
  w.align();
  const body = w.bytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(body, 2);
  const view = new DataView(out.buffer);
  view.setUint32(2 + body.length, adler32(data));
  return out;
}

// ------------------------------------------------------------ PNG writing
function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIG, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function writePng(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ------------------------------------------------------------------- main
function runMain(): void {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(I).sort()) {
    const img = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
    if (!img.ok) throw new Error(`${id}/image.png: ${img.why}`);
    const best = screen(img.rgba, img.width, img.height);
    const z9 = deflateSync(best.data, { level: 9, memLevel: 9 });
    const mine = deflateOptimal(best.data);
    const idat = mine.length < z9.length ? mine : new Uint8Array(z9.buffer, z9.byteOffset, z9.length);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), writePng(img.width, img.height, best.form, idat));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) runMain();

export { decodePng, screen, deflateOptimal, writePng, adler32, crc32, huffmanLengths, parseBlock, blockLengths, Matcher, fixedCostModel, costModelFromLengths, dynamicBits, fixedBits, BLOCK_BYTES };
