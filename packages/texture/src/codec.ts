import { base64ToBytes, bytesToBase64 } from "./base64";

/**
 * Lossless layer-pixel codec for TextureDocJSON (audit 6.3).
 *
 * Legacy format: plain base64 of raw RGBA bytes (~1.33 MB per 512x512 layer).
 * Wave-4 format: `rle2:` + base64 of [mode byte][CRC32 of the original
 * RGBA bytes, 4 bytes big-endian][RLE stream], so a flipped byte in a
 * saved file is detected instead of silently changing pixels . `rle1:` (no checksum) and legacy files
 * still decode exactly as before.
 * The colon can
 * never appear in legacy base64, so old files decode exactly as before and
 * new files are unambiguous. Incompressible layers (noise) use mode 2
 * (stored raw inside rle2) so every new file carries the CRC; the worst
 * case is the old size plus a few bytes. Note the prefix itself is not
 * CRC-protected: `rle2:` corrupted into `rle1:` skips the checksum, but
 * the 4 CRC bytes then parse as RLE and are rejected in practice.
 *
 * Modes: 0 = Paeth-filtered bytes (PNG-style predictor: left / up / up-left,
 * per byte, 4-byte pixel stride), 1 = RLE raw bytes, 2 = stored raw bytes
 * (no RLE). All candidates are considered and the smallest wins. RLE stream: a header byte < 128 copies the next
 * header+1 literal bytes; a header >= 128 repeats the next single byte
 * 3 + LEB128-varint times. Decoding validates the exact output length and
 * rejects truncated, overrunning or trailing data instead of guessing.
 */
export const PIXEL_CODEC_PREFIX = "rle2:";
export const PIXEL_CODEC_PREFIX_V1 = "rle1:";

const MODE_PAETH = 0;
const MODE_RAW = 1;
const MODE_STORED = 2;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE) of the decoded pixels; a flipped byte in rle2 data changes the pixels and is caught with overwhelming probability. */
export function crc32(bytes: Uint8Array | Uint8ClampedArray): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function filterPaeth(pixels: Uint8ClampedArray, width: number): Uint8Array {
  const stride = width * 4;
  const out = new Uint8Array(pixels.length);
  for (let row = 0; row < pixels.length; row += stride) {
    for (let i = row; i < row + stride; i++) {
      const left = i - row >= 4 ? pixels[i - 4] : 0;
      const up = row > 0 ? pixels[i - stride] : 0;
      const upLeft = row > 0 && i - row >= 4 ? pixels[i - stride - 4] : 0;
      out[i] = (pixels[i] - paeth(left, up, upLeft)) & 0xff;
    }
  }
  return out;
}

function unfilterPaeth(data: Uint8Array, width: number): Uint8ClampedArray {
  const stride = width * 4;
  const out = new Uint8ClampedArray(data.length);
  for (let row = 0; row < data.length; row += stride) {
    for (let i = row; i < row + stride; i++) {
      const left = i - row >= 4 ? out[i - 4] : 0;
      const up = row > 0 ? out[i - stride] : 0;
      const upLeft = row > 0 && i - row >= 4 ? out[i - stride - 4] : 0;
      out[i] = (data[i] + paeth(left, up, upLeft)) & 0xff;
    }
  }
  return out;
}

function rleEncode(data: Uint8Array): Uint8Array {
  // Worst case: short literal blocks broken up by 3-byte runs (~1.25x).
  const out = new Uint8Array(Math.ceil(data.length * 1.3) + 16);
  let o = 0;
  let i = 0;
  while (i < data.length) {
    // Measure the run starting at i.
    let run = 1;
    while (i + run < data.length && data[i + run] === data[i]) run++;
    if (run >= 3) {
      out[o++] = 128;
      let n = run - 3;
      do {
        const byte = n & 0x7f;
        n >>>= 7;
        out[o++] = n > 0 ? byte | 0x80 : byte;
      } while (n > 0);
      out[o++] = data[i];
      i += run;
    } else {
      // Literal block: extend until a run of >= 3 starts or 128 bytes fill it.
      const start = i;
      i += run;
      while (i < data.length && i - start < 128) {
        let r = 1;
        while (i + r < data.length && data[i + r] === data[i] && r < 3) r++;
        if (r >= 3) break;
        i += r;
      }
      // A literal block may overshoot 128 by the final short run; cap it.
      const len = Math.min(i - start, 128);
      out[o++] = len - 1;
      out.set(data.subarray(start, start + len), o);
      o += len;
      i = start + len;
    }
  }
  return out.subarray(0, o);
}

function rleDecode(data: Uint8Array, expectedLength: number): Uint8Array {
  const out = new Uint8Array(expectedLength);
  let src = 0;
  let dst = 0;
  while (src < data.length) {
    const header = data[src++];
    if (header < 128) {
      const len = header + 1;
      if (src + len > data.length || dst + len > expectedLength) throw new RangeError("corrupt compressed pixel data (literal overrun)");
      out.set(data.subarray(src, src + len), dst);
      src += len;
      dst += len;
    } else {
      let n = 0;
      let shift = 0;
      for (;;) {
        if (src >= data.length || shift > 28) throw new RangeError("corrupt compressed pixel data (bad run length)");
        const byte = data[src++];
        n += (byte & 0x7f) * 2 ** shift; // multiplication: << would overflow to a negative length
        shift += 7;
        if ((byte & 0x80) === 0) break;
      }
      const len = 3 + n;
      if (src >= data.length || dst + len > expectedLength) throw new RangeError("corrupt compressed pixel data (run overrun)");
      out.fill(data[src++], dst, dst + len);
      dst += len;
    }
  }
  if (dst !== expectedLength) throw new RangeError("corrupt compressed pixel data (wrong length)");
  return out;
}

/** Encodes layer pixels for JSON; falls back to legacy raw base64 when compression does not help. */
export function encodePixels(pixels: Uint8ClampedArray, width: number, height: number): string {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || pixels.length !== width * height * 4) {
    throw new RangeError("pixel buffer does not match layer dimensions");
  }
  const filtered = rleEncode(filterPaeth(pixels, width));
  const raw = rleEncode(new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.length));
  let [mode, body]: [number, Uint8Array] = filtered.length <= raw.length ? [MODE_PAETH, filtered] : [MODE_RAW, raw];
  if (body.length >= pixels.length) [mode, body] = [MODE_STORED, new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.length)];
  const packed = new Uint8Array(body.length + 5);
  packed[0] = mode;
  const crc = crc32(pixels);
  packed[1] = (crc >>> 24) & 0xff;
  packed[2] = (crc >>> 16) & 0xff;
  packed[3] = (crc >>> 8) & 0xff;
  packed[4] = crc & 0xff;
  packed.set(body, 5);
  return PIXEL_CODEC_PREFIX + bytesToBase64(packed);
}

/** Decodes rle2 (CRC-checked), rle1 and legacy raw base64. Throws on corrupt data. */
export function decodePixels(text: string, width: number, height: number): Uint8ClampedArray {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError("layer dimensions must be positive integers");
  }
  const expected = width * height * 4;
  const isV2 = text.startsWith(PIXEL_CODEC_PREFIX);
  if (!isV2 && !text.startsWith(PIXEL_CODEC_PREFIX_V1)) {
    const bytes = base64ToBytes(text);
    if (bytes.length !== expected) throw new RangeError("layer has wrong pixel data size");
    return new Uint8ClampedArray(bytes);
  }
  const packed = base64ToBytes(text.slice(PIXEL_CODEC_PREFIX.length));
  const header = isV2 ? 5 : 1;
  if (packed.length < header) throw new RangeError("corrupt compressed pixel data (empty)");
  const mode = packed[0];
  let pixels: Uint8ClampedArray;
  if (mode === MODE_STORED && isV2) {
    const stored = packed.subarray(header);
    if (stored.length !== expected) throw new RangeError("corrupt compressed pixel data (wrong length)");
    pixels = new Uint8ClampedArray(stored);
  } else if (mode === MODE_PAETH || mode === MODE_RAW) {
    const body = rleDecode(packed.subarray(header), expected);
    pixels = mode === MODE_PAETH ? unfilterPaeth(body, width) : new Uint8ClampedArray(body);
  }
  else throw new RangeError(`corrupt compressed pixel data (unknown mode ${mode})`);
  if (isV2) {
    const stored = ((packed[1] << 24) | (packed[2] << 16) | (packed[3] << 8) | packed[4]) >>> 0;
    if (crc32(pixels) !== stored) throw new RangeError("corrupt compressed pixel data (checksum mismatch)");
  }
  return pixels;
}
