// png-squeeze-01: a lossless PNG re-encoder written from scratch (pure TypeScript +
// Node built-ins only). For each 1280x720 RGBA screenshot it:
//   1. decodes the stored PNG (own decoder: chunks, inflate, unfilter),
//   2. analyses the pixels once (unique colours, grey?, opaque?),
//   3. picks the smallest loss-less representation per instance (palette /
//      grey / grey+alpha / RGB / RGBA),
//   4. chooses the best of the five PNG filters per row (sum-of-absolute-value
//      cost, the classic libpng heuristic), and in fact tries four whole-image
//      filter strategies for real (adaptive, all-Paeth, all-Sub, all-Up) and
//      keeps the smallest deflated result,
//   5. compresses the filtered stream with zlib level 9 (a couple of variants,
//      keeps the smallest), and writes a strict PNG (IHDR, PLTE, tRNS, IDAT,
//      IEND only, bit depth 8, not interlaced).
// Fully deterministic: no clock, no randomness, no environment reads.
import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/* ------------------------------------------------------------------ CRC32 */

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/* ------------------------------------------------------------- PNG decode */

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array; // width * height * 4
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p >= a ? p - a : a - p;
  const pb = p >= b ? p - b : b - p;
  const pc = p >= c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf: Uint8Array): Decoded {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    throw new Error('not a PNG');
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (off + 8 <= buf.length) {
    const len =
      (buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3];
    const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = v.getUint32(0);
      height = v.getUint32(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG (bit depth / interlace)');
  const bpp =
    colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const rowBytes = width * bpp;
  const raw = inflateSync(concat(idat));
  if (raw.length < height * (rowBytes + 1)) throw new Error('short IDAT stream');
  // Unfilter into planar bytes, then expand to RGBA.
  const planar = new Uint8Array(height * rowBytes);
  let prevStart = -1;
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowBytes + 1)];
    const src = y * (rowBytes + 1) + 1;
    const dst = y * rowBytes;
    const prev = prevStart >= 0 ? planar.subarray(prevStart, prevStart + rowBytes) : null;
    for (let i = 0; i < rowBytes; i++) {
      const v = raw[src + i];
      let recon: number;
      if (filter === 0) {
        recon = v;
      } else if (filter === 1) {
        const a = i >= bpp ? planar[dst + i - bpp] : 0;
        recon = (v + a) & 0xff;
      } else if (filter === 2) {
        const b = prev !== null ? prev[i] : 0;
        recon = (v + b) & 0xff;
      } else if (filter === 3) {
        const a = i >= bpp ? planar[dst + i - bpp] : 0;
        const b = prev !== null ? prev[i] : 0;
        recon = (v + ((a + b) >> 1)) & 0xff;
      } else {
        const a = i >= bpp ? planar[dst + i - bpp] : 0;
        const b = prev !== null ? prev[i] : 0;
        const c = i >= bpp && prev !== null ? prev[i - bpp] : 0;
        recon = (v + paeth(a, b, c)) & 0xff;
      }
      planar[dst + i] = recon;
    }
    prevStart = dst;
  }
  const rgba = new Uint8Array(width * height * 4);
  const n = width * height;
  if (colorType === 6) {
    rgba.set(planar.subarray(0, n * 4));
  } else if (colorType === 2) {
    for (let i = 0; i < n; i++) {
      rgba[i * 4] = planar[i * 3];
      rgba[i * 4 + 1] = planar[i * 3 + 1];
      rgba[i * 4 + 2] = planar[i * 3 + 2];
      rgba[i * 4 + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let i = 0; i < n; i++) {
      const g = planar[i];
      rgba[i * 4] = g;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0; i < n; i++) {
      const g = planar[i * 2];
      rgba[i * 4] = g;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = planar[i * 2 + 1];
    }
  } else if (colorType === 3) {
    if (plte === null) throw new Error('palette PNG without PLTE');
    for (let i = 0; i < n; i++) {
      const idx = planar[i] * 3;
      rgba[i * 4] = plte[idx];
      rgba[i * 4 + 1] = plte[idx + 1];
      rgba[i * 4 + 2] = plte[idx + 2];
      rgba[i * 4 + 3] = trns !== null && planar[i] < trns.length ? trns[planar[i]] : 255;
    }
  } else {
    throw new Error('unsupported colour type ' + colorType);
  }
  return { width, height, rgba };
}

/* ------------------------------------------------------------ PNG encode */

/** Filter every row of `planar` (rowBytes = width * bpp). `strategy` picks the
 *  filter: 'adaptive' chooses, per row, the filter whose signed bytes sum to
 *  the smallest absolute total (the classic libpng heuristic); 'adaptive0'
 *  chooses per row by fewest non-zero filtered bytes instead (long zero runs
 *  are what DEFLATE compresses best, which the sum-of-abs cost underrates);
 *  the others use one filter for every row. Returns the filtered stream:
 *  height rows, each one filter byte + rowBytes. */
type FilterStrategy = 'adaptive' | 'adaptive0' | 'paeth' | 'sub' | 'up' | 'avg' | 'none';
function filterRows(
  planar: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  strategy: FilterStrategy,
): Uint8Array {
  const rowBytes = width * bpp;
  const out = new Uint8Array(height * (rowBytes + 1));
  const prev = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const cur = planar.subarray(y * rowBytes, (y + 1) * rowBytes);
    const o = y * (rowBytes + 1);
    let best: number;
    if (strategy === 'adaptive' || strategy === 'adaptive0') {
      // One pass, five cost accumulators (sum of absolute signed values) and
      // five non-zero counters.
      let c0 = 0;
      let c1 = 0;
      let c2 = 0;
      let c3 = 0;
      let c4 = 0;
      let z0 = 0;
      let z1 = 0;
      let z2 = 0;
      let z3 = 0;
      let z4 = 0;
      for (let i = 0; i < rowBytes; i++) {
        const x = cur[i];
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = y > 0 ? prev[i] : 0;
        const c = i >= bpp && y > 0 ? prev[i - bpp] : 0;
        let s: number;
        // None
        s = x >= 128 ? x - 256 : x;
        c0 += s < 0 ? -s : s;
        if (x !== 0) z0++;
        // Sub
        s = (x - a) & 0xff;
        if (s !== 0) z1++;
        s = s >= 128 ? s - 256 : s;
        c1 += s < 0 ? -s : s;
        // Up
        s = (x - b) & 0xff;
        if (s !== 0) z2++;
        s = s >= 128 ? s - 256 : s;
        c2 += s < 0 ? -s : s;
        // Avg
        s = (x - ((a + b) >> 1)) & 0xff;
        if (s !== 0) z3++;
        s = s >= 128 ? s - 256 : s;
        c3 += s < 0 ? -s : s;
        // Paeth
        s = (x - paeth(a, b, c)) & 0xff;
        if (s !== 0) z4++;
        s = s >= 128 ? s - 256 : s;
        c4 += s < 0 ? -s : s;
      }
      const costs = [c0, c1, c2, c3, c4];
      const zeros = [z0, z1, z2, z3, z4];
      best = 0;
      for (let f = 1; f < 5; f++) {
        if (strategy === 'adaptive0') {
          if (zeros[f] < zeros[best] || (zeros[f] === zeros[best] && costs[f] < costs[best])) {
            best = f;
          }
        } else if (costs[f] < costs[best]) {
          best = f;
        }
      }
    } else {
      best =
        strategy === 'paeth'
          ? 4
          : strategy === 'sub'
            ? 1
            : strategy === 'up'
              ? 2
              : strategy === 'avg'
                ? 3
                : 0;
    }
    out[o] = best;
    const dst = o + 1;
    if (best === 0) {
      out.set(cur, dst);
    } else if (best === 1) {
      for (let i = 0; i < rowBytes; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0;
        out[dst + i] = (cur[i] - a) & 0xff;
      }
    } else if (best === 2) {
      for (let i = 0; i < rowBytes; i++) {
        const b = y > 0 ? prev[i] : 0;
        out[dst + i] = (cur[i] - b) & 0xff;
      }
    } else if (best === 3) {
      for (let i = 0; i < rowBytes; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = y > 0 ? prev[i] : 0;
        out[dst + i] = (cur[i] - ((a + b) >> 1)) & 0xff;
      }
    } else {
      for (let i = 0; i < rowBytes; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = y > 0 ? prev[i] : 0;
        const c = i >= bpp && y > 0 ? prev[i - bpp] : 0;
        out[dst + i] = (cur[i] - paeth(a, b, c)) & 0xff;
      }
    }
    prev.set(cur);
  }
  return out;
}

function ihdr(width: number, height: number, colorType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colorType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace
  return chunk('IHDR', d);
}

/** Compress a filtered stream, trying a few zlib variants, keep smallest. */
function bestDeflate(filtered: Uint8Array): Uint8Array {
  const a = deflateSync(filtered, { level: 9 });
  const b = deflateSync(filtered, { level: 9, strategy: zlibConstants.Z_FILTERED });
  let best = a.length <= b.length ? a : b;
  const c = deflateSync(filtered, { level: 9, memLevel: 9 });
  if (c.length < best.length) best = c;
  return best;
}

const STRATEGIES: FilterStrategy[] = ['adaptive', 'paeth', 'sub', 'up', 'avg', 'none'];

function writePng(
  width: number,
  height: number,
  colorType: number,
  planar: Uint8Array,
  bpp: number,
  plte: Uint8Array | null,
  trns: Uint8Array | null,
): Uint8Array {
  // Try several filter strategies for real (deflate each at level 9) and keep
  // the smallest: the sum-of-abs heuristic does not always win, and the
  // all-Paeth trial guarantees we never do worse than a fixed-Paeth encoder.
  let bestFiltered: Uint8Array | null = null;
  let bestZ: Uint8Array | null = null;
  for (const strategy of STRATEGIES) {
    const filtered = filterRows(planar, width, height, bpp, strategy);
    const z = deflateSync(filtered, { level: 9 });
    if (bestZ === null || z.length < bestZ.length) {
      bestZ = z;
      bestFiltered = filtered;
    }
  }
  // Two more zlib variants on the winning filtered stream.
  const alt1 = deflateSync(bestFiltered as Uint8Array, {
    level: 9,
    strategy: zlibConstants.Z_FILTERED,
  });
  if (alt1.length < (bestZ as Uint8Array).length) bestZ = alt1;
  const alt2 = deflateSync(bestFiltered as Uint8Array, { level: 9, memLevel: 9 });
  if (alt2.length < (bestZ as Uint8Array).length) bestZ = alt2;
  const z = bestZ as Uint8Array;
  const parts: Uint8Array[] = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ihdr(width, height, colorType),
  ];
  if (plte !== null) parts.push(chunk('PLTE', plte));
  if (trns !== null) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', z));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return concat(parts);
}

/* ------------------------------------------------------- per-image encode */

function encodeImage(img: Decoded): Uint8Array {
  const { width, height, rgba } = img;
  const n = width * height;
  // Single analysis pass.
  const seen = new Map<number, number>(); // rgba key -> palette index
  const palette: number[] = []; // keys in first-seen order
  let allGrey = true;
  let allOpaque = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (palette.length <= 256) {
      const key = r * 0x1000000 + g * 0x10000 + b * 0x100 + a;
      if (!seen.has(key)) {
        seen.set(key, palette.length);
        palette.push(key);
      }
    }
  }
  const usePalette = palette.length <= 256;

  let best: Uint8Array | null = null;
  const consider = (png: Uint8Array): void => {
    if (best === null || png.length < best.length) best = png;
  };

  if (usePalette && !allGrey) {
    // Palette (colour type 3), 1 byte per pixel.
    const count = palette.length;
    const plte = new Uint8Array(count * 3);
    const alphas = new Uint8Array(count);
    let lastNonOpaque = -1;
    for (let k = 0; k < count; k++) {
      const key = palette[k];
      plte[k * 3] = Math.floor(key / 0x1000000) & 0xff;
      plte[k * 3 + 1] = Math.floor(key / 0x10000) & 0xff;
      plte[k * 3 + 2] = Math.floor(key / 0x100) & 0xff;
      alphas[k] = key & 0xff;
      if (alphas[k] !== 255) lastNonOpaque = k;
    }
    const trns = lastNonOpaque >= 0 ? alphas.subarray(0, lastNonOpaque + 1) : null;
    const planar = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const key =
        rgba[i * 4] * 0x1000000 +
        rgba[i * 4 + 1] * 0x10000 +
        rgba[i * 4 + 2] * 0x100 +
        rgba[i * 4 + 3];
      planar[i] = seen.get(key) as number;
    }
    consider(writePng(width, height, 3, planar, 1, plte, trns));
  }

  if (allGrey) {
    if (allOpaque) {
      const planar = new Uint8Array(n);
      for (let i = 0; i < n; i++) planar[i] = rgba[i * 4];
      consider(writePng(width, height, 0, planar, 1, null, null));
    } else {
      const planar = new Uint8Array(n * 2);
      for (let i = 0; i < n; i++) {
        planar[i * 2] = rgba[i * 4];
        planar[i * 2 + 1] = rgba[i * 4 + 3];
      }
      consider(writePng(width, height, 4, planar, 2, null, null));
    }
  } else if (allOpaque) {
    const planar = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      planar[i * 3] = rgba[i * 4];
      planar[i * 3 + 1] = rgba[i * 4 + 1];
      planar[i * 3 + 2] = rgba[i * 4 + 2];
    }
    consider(writePng(width, height, 2, planar, 3, null, null));
  }

  // RGBA (colour type 6) always works; also the fallback when nothing else won.
  consider(writePng(width, height, 6, rgba, 4, null, null));

  return best as Uint8Array;
}

/* ------------------------------------------------------------------- main */

for (const id of readdirSync(INPUT_DIR).sort()) {
  const inPath = join(INPUT_DIR, id, 'image.png');
  const outDir = join(OUTPUT_DIR, id);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'image.png');
  try {
    const img = decodePng(new Uint8Array(readFileSync(inPath)));
    const png = encodeImage(img);
    writeFileSync(outPath, png);
  } catch {
    // Any failure: fall back to the exact input bytes (a valid, exact PNG).
    copyFileSync(inPath, outPath);
  }
}
