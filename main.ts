// PNG squeeze: losslessly re-encode 1280x720 RGBA screenshots as the smallest PNG we can.
// Strategy: decode the stored input PNG, drop to the cheapest legal colour type (palette for
// <=256 colours, grey / grey+alpha for grey themes, RGB when fully opaque, RGBA otherwise),
// pick each row's filter by the minimum signed-sum heuristic over all five filters, and
// deflate at level 9 / memLevel 9. Fully deterministic: fixed work per image, no clock, no
// environment input, no reads outside /input and /bot.
import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];

// --- CRC-32 (ISO 3309, the PNG checksum) -------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// --- PNG chunk assembly -------------------------------------------------------
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOf(chunks) {
  let size = 8;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  out.set(PNG_SIG, 0);
  let at = 8;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

// --- PNG decoding (input is a stored colour-type-6 PNG, but unfilter generally) ---
function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0, height = 0, colourType = 0;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      colourType = data[9];
      if (data[8] !== 8 || colourType !== 6) throw new Error('input is not 8-bit RGBA');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const stride = width * 4;
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    if (ft === 0) {
      rgba.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[o - stride + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0;
        const b = y > 0 ? rgba[o - stride + i] : 0;
        rgba[o + i] = raw[src + i] + ((a + b) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0;
        const b = y > 0 ? rgba[o - stride + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[o - stride + i - 4] : 0;
        rgba[o + i] = raw[src + i] + paethPredictor(a, b, c);
      }
    } else {
      throw new Error('bad filter type ' + ft);
    }
  }
  return { width, height, rgba };
}

// --- Image analysis: distinct colours, grey-ness, opacity -------------------------
function analyze(rgba) {
  const seen = new Map();
  let allGrey = true;
  let allOpaque = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (seen.size <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!seen.has(key)) seen.set(key, seen.size);
    }
  }
  return { distinct: seen.size, palette: seen, allGrey, allOpaque };
}

// --- Convert RGBA pixels to the chosen colour type's samples ----------------------
function toSamples(rgba, width, height, colourType, palette) {
  const n = width * height;
  if (colourType === 3) {
    const out = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      out[i] = palette.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
    }
    return out;
  }
  if (colourType === 0) {
    const out = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) out[i] = rgba[d];
    return out;
  }
  if (colourType === 4) {
    const out = new Uint8Array(n * 2);
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 4, d += 2) { out[d] = rgba[s]; out[d + 1] = rgba[s + 3]; }
    return out;
  }
  if (colourType === 2) {
    const out = new Uint8Array(n * 3);
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 4, d += 3) {
      out[d] = rgba[s]; out[d + 1] = rgba[s + 1]; out[d + 2] = rgba[s + 2];
    }
    return out;
  }
  return rgba; // type 6
}

// --- Per-row filter: try all five, keep the lowest signed-sum, ties to lower type ---
function filterRowScored(type, cur, prev, bpp, out) {
  const n = cur.length;
  let score = 0;
  if (type === 0) {
    for (let i = 0; i < n; i++) { const v = cur[i]; out[i] = v; score += v < 128 ? v : 256 - v; }
  } else if (type === 1) {
    for (let i = 0; i < n; i++) {
      const v = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
      out[i] = v; score += v < 128 ? v : 256 - v;
    }
  } else if (type === 2) {
    for (let i = 0; i < n; i++) {
      const v = (cur[i] - (prev === null ? 0 : prev[i])) & 0xff;
      out[i] = v; score += v < 128 ? v : 256 - v;
    }
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const v = (cur[i] - ((a + b) >> 1)) & 0xff;
      out[i] = v; score += v < 128 ? v : 256 - v;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      const v = (cur[i] - paethPredictor(a, b, c)) & 0xff;
      out[i] = v; score += v < 128 ? v : 256 - v;
    }
  }
  return score;
}

const BPP = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function filterImage(samples, width, height, colourType, choose) {
  const bpp = BPP[colourType];
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    if (typeof choose === 'number') {
      raw[y * (stride + 1)] = choose;
      filterRowScored(choose, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
      continue;
    }
    let bestType = 0;
    let bestScore = Infinity;
    for (let t = 0; t < 5; t++) {
      const s = filterRowScored(t, cur, prev, bpp, trial);
      if (s < bestScore) {
        bestScore = s;
        bestType = t;
        raw.set(trial, y * (stride + 1) + 1);
      }
    }
    raw[y * (stride + 1)] = bestType;
  }
  return raw;
}

// --- Encode one image -------------------------------------------------------------
function encodePng(rgba, width, height) {
  const { distinct, palette, allGrey, allOpaque } = analyze(rgba);
  // Grey images go grey: a palette would scramble their smooth gradients into unrelated
  // indices (measured: palette 223 KB vs grey 115 KB on a 232-grey-level image).
  let colourType;
  if (allGrey) colourType = allOpaque ? 0 : 4;
  else if (distinct <= 256) colourType = 3;
  else colourType = allOpaque ? 2 : 6;

  const samples = toSamples(rgba, width, height, colourType, palette);
  // Four deterministic candidates, keep whichever deflates smallest: per-row minimum
  // signed-sum vs fixed Paeth filters, each at memLevel 8 and 9 (measured: memLevel 8
  // beats 9 on RGBA rows here, the reverse elsewhere). Fixed work, no clock, so the
  // choice is deterministic.
  const rawMinSum = filterImage(samples, width, height, colourType, 'minsum');
  const rawPaeth = filterImage(samples, width, height, colourType, 4);
  let compressed = null;
  for (const raw of [rawMinSum, rawPaeth]) {
    for (const memLevel of [8, 9]) {
      const c = deflateSync(raw, { level: 9, memLevel });
      if (compressed === null || c.length < compressed.length) compressed = c;
    }
  }

  const chunks = [['IHDR', ihdrOf(width, height, colourType)]];
  if (colourType === 3) {
    const entries = distinct;
    const plte = new Uint8Array(entries * 3);
    const alphas = new Uint8Array(entries);
    for (const [key, idx] of palette) {
      plte[idx * 3] = (key >>> 24) & 0xff;
      plte[idx * 3 + 1] = (key >>> 16) & 0xff;
      plte[idx * 3 + 2] = (key >>> 8) & 0xff;
      alphas[idx] = key & 0xff;
    }
    chunks.push(['PLTE', plte]);
    let last = entries - 1;
    while (last > 0 && alphas[last] === 255) last--;
    if (alphas[last] !== 255) {
      chunks.push(['tRNS', alphas.subarray(0, last + 1)]);
    }
  }
  chunks.push(['IDAT', new Uint8Array(compressed)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks.map(([t, d]) => chunk(t, d)));
}

// --- Main: one run over the whole set ----------------------------------------------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  if (!statSync(join(I, id)).isDirectory()) continue; // skip stray non-directory entries
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodePng(image.rgba, image.width, image.height));
}
