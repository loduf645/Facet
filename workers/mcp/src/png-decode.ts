/**
 * Minimal PNG decoder for facet_texture_import_image (agent feedback
 * 1.2.0: raw RGBA pixels inline are impractical for large textures).
 * Supports 8/16-bit grey, RGB, palette, grey+alpha and RGBA,
 * non-interlaced. Inflate via DecompressionStream (Workers + Node 18+).
 */

export interface DecodedPng {
  width: number;
  height: number;
  /** RGBA8, row 0 = top. */
  pixels: Uint8Array;
}

const MAX_DIM = 4096;
/** Total pixel budget: bounds every buffer below (~32 MB pixels max). */
const MAX_PIXELS = 8_388_608;

async function inflate(data: Uint8Array, cap: number): Promise<Uint8Array> {
  // Stream with a hard cap: a decompression bomb must be refused while
  // inflating, not after allocating gigabytes (audit r2, GLM-proven).
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      throw new Error("PNG image data expands beyond its declared size (possible decompression bomb)");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

export async function decodePng(bytes: Uint8Array): Promise<DecodedPng> {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 8 || sig.some((b, i) => bytes[i] !== b)) throw new Error("not a PNG file");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0, height = 0, bitDepth = 0, colorType = -1, interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let off = 8;
  while (off + 8 <= bytes.length) {
    const len = view.getUint32(off);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (data.length < len) throw new Error("truncated PNG chunk");
    if (type === "IHDR") {
      width = view.getUint32(off + 8);
      height = view.getUint32(off + 12);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") palette = data.slice();
    else if (type === "tRNS") trns = data.slice();
    else if (type === "IDAT") idat.push(data.slice());
    else if (type === "IEND") break;
    off += 12 + len;
  }
  if (!width || !height || width > MAX_DIM || height > MAX_DIM || width * height > MAX_PIXELS) {
    throw new Error(`PNG size ${width}x${height} is outside 1..${MAX_DIM} / ${MAX_PIXELS} pixels`);
  }
  if (interlace !== 0) throw new Error("interlaced PNG is not supported; re-export without interlacing");
  if (![1, 2, 4, 8, 16].includes(bitDepth)) throw new Error(`PNG bit depth ${bitDepth} is not supported`);
  if ((colorType === 2 || colorType === 4 || colorType === 6) && bitDepth < 8) throw new Error(`PNG bit depth ${bitDepth} is invalid for colour type ${colorType}`);
  if (colorType === 3 && bitDepth === 16) throw new Error("palette PNG bit depth 16 is invalid");
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`PNG colour type ${colorType} is not supported`);
  if (colorType === 3 && !palette) throw new Error("palette PNG without PLTE chunk");
  if (idat.length === 0) throw new Error("PNG has no image data");

  const bytesPerSample = Math.max(1, bitDepth / 8);
  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const rowBytes = Math.ceil((width * channels * bitDepth) / 8);
  const joined = new Uint8Array(idat.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of idat) { joined.set(c, at); at += c.length; }
  const raw = await inflate(joined, height * (rowBytes + 1));

  if (raw.length < height * (rowBytes + 1)) throw new Error("PNG image data is truncated");
  const rows = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowBytes + 1)];
    const src = raw.subarray(y * (rowBytes + 1) + 1, (y + 1) * (rowBytes + 1));
    const dst = rows.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y > 0 ? rows.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    for (let x = 0; x < rowBytes; x++) {
      const a = x >= bpp ? dst[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      let v = src[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) throw new Error(`unknown PNG filter ${filter}`);
      dst[x] = v & 0xff;
    }
  }

  const pixels = new Uint8Array(width * height * 4);
  const sample = (i: number) => {
    if (bitDepth >= 8) return rows[i * bytesPerSample]; // 16-bit: high byte
    // Sub-byte samples (grey/palette 1/2/4-bit), scaled to 0..255 for grey.
    const perByte = 8 / bitDepth;
    const row = Math.floor(i / (width * channels));
    const col = i % (width * channels);
    const byte = rows[row * rowBytes + Math.floor(col / perByte)];
    const shift = 8 - bitDepth * ((col % perByte) + 1);
    const v = (byte >> shift) & ((1 << bitDepth) - 1);
    return colorType === 3 ? v : Math.round((v * 255) / ((1 << bitDepth) - 1));
  };
  const trnsGrey = trns && trns.length >= 2 ? (trns[0] << 8) | trns[1] : null;
  const trnsRgb = trns && trns.length >= 6 ? [0, 1, 2].map((k) => (trns[k * 2] << 8) | trns[k * 2 + 1]) : null;
  for (let i = 0; i < width * height; i++) {
    const s = i * channels;
    const d = i * 4;
    if (colorType === 6) {
      pixels[d] = sample(s); pixels[d + 1] = sample(s + 1); pixels[d + 2] = sample(s + 2); pixels[d + 3] = sample(s + 3);
    } else if (colorType === 2) {
      pixels[d] = sample(s); pixels[d + 1] = sample(s + 1); pixels[d + 2] = sample(s + 2);
      const raw16 = (k: number) => (bitDepth === 16 ? (rows[(s + k) * 2] << 8) | rows[(s + k) * 2 + 1] : sample(s + k));
      pixels[d + 3] = trnsRgb && raw16(0) === trnsRgb[0] && raw16(1) === trnsRgb[1] && raw16(2) === trnsRgb[2] ? 0 : 255;
    } else if (colorType === 4) {
      const g = sample(s);
      pixels[d] = g; pixels[d + 1] = g; pixels[d + 2] = g; pixels[d + 3] = sample(s + 1);
    } else if (colorType === 0) {
      const g = sample(s);
      pixels[d] = g; pixels[d + 1] = g; pixels[d + 2] = g;
      const rawGrey = bitDepth === 16 ? (rows[s * 2] << 8) | rows[s * 2 + 1] : bitDepth === 8 ? g : Math.round((g / 255) * ((1 << bitDepth) - 1));
      pixels[d + 3] = trnsGrey !== null && rawGrey === trnsGrey ? 0 : 255;
    } else {
      const idx = sample(s);
      if (idx * 3 + 2 >= palette!.length) throw new Error(`PNG palette index ${idx} out of range`);
      pixels[d] = palette![idx * 3];
      pixels[d + 1] = palette![idx * 3 + 1] ?? 0;
      pixels[d + 2] = palette![idx * 3 + 2] ?? 0;
      pixels[d + 3] = trns?.[idx] ?? 255;
    }
  }
  return { width, height, pixels };
}

/** Nearest-neighbour resample to the texture size (agent convenience). */
export function resizeRgba(img: DecodedPng, width: number, height: number): Uint8Array {
  if (img.width === width && img.height === height) return img.pixels;
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(img.height - 1, Math.floor((y * img.height) / height));
    for (let x = 0; x < width; x++) {
      const sx = Math.min(img.width - 1, Math.floor((x * img.width) / width));
      out.set(img.pixels.subarray((sy * img.width + sx) * 4, (sy * img.width + sx) * 4 + 4), (y * width + x) * 4);
    }
  }
  return out;
}
