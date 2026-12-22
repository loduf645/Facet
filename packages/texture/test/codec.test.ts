import { describe, expect, it } from "vitest";
import { PIXEL_CODEC_PREFIX, PIXEL_CODEC_PREFIX_V1, StrokeSession, TextureDoc, base64ToBytes, bytesToBase64, crc32, decodePixels, defaultBrush, encodePixels } from "../src";

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function docWith(width: number, height: number, fill: (px: Uint8ClampedArray) => void): TextureDoc {
  const doc = new TextureDoc(width, height);
  const layer = doc.addLayer("base");
  fill(layer.pixels);
  return doc;
}

/** Exact pixel equality without vitest diffing a 1 MB array element by element. */
function expectSamePixels(actual: Uint8ClampedArray, expected: Uint8ClampedArray): void {
  expect(actual.length).toBe(expected.length);
  let diffs = 0;
  for (let i = 0; i < actual.length; i++) if (actual[i] !== expected[i]) diffs++;
  expect(diffs).toBe(0);
}

function roundTrip(doc: TextureDoc): TextureDoc {
  return TextureDoc.fromJSON(JSON.parse(JSON.stringify(doc.toJSON())) as ReturnType<TextureDoc["toJSON"]>);
}

describe("pixel codec (audit 6.3)", () => {
  it("round-trips a solid 512x512 layer at a tiny fraction of the legacy size", () => {
    const doc = docWith(512, 512, (px) => {
      for (let i = 0; i < px.length; i += 4) px.set([185, 190, 200, 255], i);
    });
    const json = doc.toJSON();
    const legacyLength = bytesToBase64(doc.layers[0].pixels).length;
    expect(json.layers[0].pixels.startsWith(PIXEL_CODEC_PREFIX)).toBe(true);
    expect(json.layers[0].pixels.length).toBeLessThan(200);
    expect(legacyLength).toBeGreaterThan(1_300_000);
    expectSamePixels(roundTrip(doc).layers[0].pixels, doc.layers[0].pixels);
  });

  it("round-trips an empty (all-transparent) layer, keeping hidden RGB", () => {
    const doc = docWith(64, 64, (px) => {
      for (let i = 0; i < px.length; i += 4) px.set([10, 20, 30, 0], i);
    });
    expectSamePixels(roundTrip(doc).layers[0].pixels, doc.layers[0].pixels);
    const empty = new TextureDoc(512, 512);
    empty.addLayer();
    expect(empty.toJSON().layers[0].pixels.length).toBeLessThan(200);
    expectSamePixels(roundTrip(empty).layers[0].pixels, empty.layers[0].pixels);
  });

  it("round-trips gradients and varying alpha", () => {
    const doc = docWith(256, 256, (px) => {
      for (let y = 0; y < 256; y++)
        for (let x = 0; x < 256; x++) {
          const i = (y * 256 + x) * 4;
          px[i] = x;
          px[i + 1] = y;
          px[i + 2] = (x + y) >> 1;
          px[i + 3] = 255 - x;
        }
    });
    const encoded = doc.toJSON().layers[0].pixels;
    expect(encoded.length).toBeLessThan(bytesToBase64(doc.layers[0].pixels).length);
    expectSamePixels(roundTrip(doc).layers[0].pixels, doc.layers[0].pixels);
  });

  it("stores incompressible noise inside rle2 with CRC (expands by a few bytes)", () => {
    const rand = prng(42);
    const doc = docWith(128, 128, (px) => {
      for (let i = 0; i < px.length; i++) px[i] = Math.floor(rand() * 256);
    });
    const encoded = doc.toJSON().layers[0].pixels;
    expect(encoded.startsWith(PIXEL_CODEC_PREFIX)).toBe(true);
    expect(encoded.length).toBeLessThan(bytesToBase64(doc.layers[0].pixels).length + 16);
    expectSamePixels(roundTrip(doc).layers[0].pixels, doc.layers[0].pixels);
  });

  it("reads legacy raw-base64 files exactly", () => {
    const rand = prng(7);
    const doc = docWith(37, 23, (px) => {
      for (let i = 0; i < px.length; i++) px[i] = Math.floor(rand() * 256);
    });
    const legacy = {
      width: 37,
      height: 23,
      layers: [{ ...doc.layers[0], pixels: bytesToBase64(doc.layers[0].pixels) }],
    };
    expectSamePixels(TextureDoc.fromJSON(legacy).layers[0].pixels, doc.layers[0].pixels);
  });

  it("handles 1x1 and odd sizes", () => {
    for (const [w, h] of [
      [1, 1],
      [3, 1],
      [1, 5],
      [17, 9],
    ] as const) {
      const doc = docWith(w, h, (px) => {
        for (let i = 0; i < px.length; i++) px[i] = (i * 37) & 0xff;
      });
      expectSamePixels(roundTrip(doc).layers[0].pixels, doc.layers[0].pixels);
    }
  });

  it("rejects corrupt compressed data instead of guessing", () => {
    const doc = docWith(32, 32, (px) => px.fill(200));
    const good = encodePixels(doc.layers[0].pixels, 32, 32);
    expect(good.startsWith(PIXEL_CODEC_PREFIX)).toBe(true);
    // Truncated payload.
    expect(() => decodePixels(good.slice(0, good.length - 8), 32, 32)).toThrow(RangeError);
    // Wrong dimensions for the payload.
    expect(() => decodePixels(good, 64, 64)).toThrow(RangeError);
    // Unknown mode byte.
    const badMode = PIXEL_CODEC_PREFIX + bytesToBase64(new Uint8Array([9, 0, 1]));
    expect(() => decodePixels(badMode, 32, 32)).toThrow(RangeError);
    // Run that overruns the expected length.
    const overrun = PIXEL_CODEC_PREFIX + bytesToBase64(new Uint8Array([1, 128, 0xff, 0xff, 0x03, 7]));
    expect(() => decodePixels(overrun, 32, 32)).toThrow(RangeError);
    // Legacy data with the wrong size still throws.
    expect(() => decodePixels(bytesToBase64(new Uint8Array(10)), 32, 32)).toThrow(RangeError);
  });

  it("partially painted 512x512 layer compresses far below legacy", () => {
    const doc = new TextureDoc(512, 512);
    const layer = doc.addLayer("base", [185, 190, 200, 255]);
    const stroke = new StrokeSession(doc, layer.id, { ...defaultBrush, size: 48, hardness: 0.7, color: [230, 60, 60] });
    for (let t = 0; t <= 1; t += 0.02) stroke.addPoint({ u: 0.2 + 0.6 * t, v: 0.3 + 0.4 * Math.sin(t * Math.PI) });
    const encoded = doc.toJSON().layers[0].pixels;
    const legacyLength = bytesToBase64(layer.pixels).length;
    expect(encoded.startsWith(PIXEL_CODEC_PREFIX)).toBe(true);
    expect(encoded.length).toBeLessThan(legacyLength / 4);
    expectSamePixels(roundTrip(doc).layers[0].pixels, layer.pixels);
  });
});

describe("stroke dirty-rectangle patch/revert", () => {
  it("finish() patch covers only the painted area and undo/redo stay exact", () => {
    const doc = new TextureDoc(512, 512);
    const layer = doc.addLayer("base", [10, 20, 30, 255]);
    const before = layer.pixels.slice();
    const stroke = new StrokeSession(doc, layer.id, { ...defaultBrush, size: 16, hardness: 1, color: [255, 0, 0] });
    stroke.addPoint({ u: 0.5, v: 0.5 });
    const patch = stroke.finish()!;
    expect(patch.width).toBeLessThanOrEqual(20);
    expect(patch.height).toBeLessThanOrEqual(20);
    const painted = layer.pixels.slice();
    expect(painted).not.toEqual(before);
    stroke.revert();
    expectSamePixels(layer.pixels, before);
  });

  it("revert() after a long stroke restores exact pixels; empty stroke is a no-op", () => {
    const doc = new TextureDoc(128, 128);
    const layer = doc.addLayer("base", [1, 2, 3, 255]);
    const before = layer.pixels.slice();
    const stroke = new StrokeSession(doc, layer.id, { ...defaultBrush, size: 24, opacity: 0.5, color: [9, 9, 9] });
    for (let t = 0; t <= 1; t += 0.05) stroke.addPoint({ u: t, v: t });
    expect(layer.pixels).not.toEqual(before);
    stroke.revert();
    expectSamePixels(layer.pixels, before);

    const empty = new StrokeSession(doc, layer.id, defaultBrush);
    expect(empty.finish()).toBeNull();
    empty.revert();
    expectSamePixels(layer.pixels, before);
  });
});

describe("flattenInto", () => {
  it("matches flatten() for single opaque, translucent and multi-layer docs", () => {
    const cases: TextureDoc[] = [];
    const opaque = new TextureDoc(16, 16);
    opaque.addLayer("base", [200, 100, 50, 255]);
    cases.push(opaque);
    const translucent = new TextureDoc(16, 16);
    const l = translucent.addLayer("base", [200, 100, 50, 128]);
    l.pixels[0] = 9; // RGB under partial alpha
    cases.push(translucent);
    const multi = new TextureDoc(16, 16);
    multi.addLayer("base", [200, 100, 50, 255]);
    const top = multi.addLayer("tint", [128, 128, 128, 200]);
    top.blend = "multiply";
    cases.push(multi);
    const hidden = new TextureDoc(16, 16);
    hidden.addLayer("base", [1, 2, 3, 255]).visible = false;
    cases.push(hidden);

    for (const doc of cases) {
      const out = new Uint8ClampedArray(doc.width * doc.height * 4).fill(77);
      expect(doc.flattenInto(out)).toBe(out);
      expect(out).toEqual(doc.flatten());
    }
  });
});


describe("pixel codec rle2 + CRC32 ", () => {
  it("encoder writes rle2 and round-trips exactly", () => {
    const doc = docWith(64, 64, (px) => {
      for (let i = 0; i < px.length; i += 4) px.set([185, 190, 200, 255], i);
    });
    const encoded = encodePixels(doc.layers[0].pixels, 64, 64);
    expect(encoded.startsWith("rle2:")).toBe(true);
    expectSamePixels(decodePixels(encoded, 64, 64), doc.layers[0].pixels);
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });

  it("a flipped byte is detected by the checksum, not silently decoded", () => {
    const doc = docWith(64, 64, (px) => {
      for (let i = 0; i < px.length; i += 4) px.set([185, 190, 200, 255], i);
    });
    const packed = base64ToBytes(encodePixels(doc.layers[0].pixels, 64, 64).slice(PIXEL_CODEC_PREFIX.length));
    packed[packed.length - 1] ^= 0xff; // repeated-value byte: structure stays valid, pixels change
    expect(() => decodePixels(PIXEL_CODEC_PREFIX + bytesToBase64(packed), 64, 64)).toThrow(/checksum/);
    const badCrc = base64ToBytes(encodePixels(doc.layers[0].pixels, 64, 64).slice(PIXEL_CODEC_PREFIX.length));
    badCrc[1] ^= 0x01;
    expect(() => decodePixels(PIXEL_CODEC_PREFIX + bytesToBase64(badCrc), 64, 64)).toThrow(RangeError);
  });

  it("rle1 and legacy files still decode exactly", () => {
    // Hand-built rle1: mode 1 (raw), one run header covering 64*64*4 bytes of 7.
    const n = 64 * 64 * 4;
    const body: number[] = [1, 128];
    let rest = n - 3;
    do { const b = rest & 0x7f; rest >>>= 7; body.push(rest > 0 ? b | 0x80 : b); } while (rest > 0);
    body.push(7);
    const v1 = PIXEL_CODEC_PREFIX_V1 + bytesToBase64(new Uint8Array(body));
    const decoded = decodePixels(v1, 64, 64);
    expect(decoded.length).toBe(n);
    expect(decoded.every((b) => b === 7)).toBe(true);
    const legacy = bytesToBase64(new Uint8ClampedArray(n).fill(9));
    expect(decodePixels(legacy, 64, 64).every((b) => b === 9)).toBe(true);
  });
});

describe("pixel codec review Claude wave-4", () => {
  it("incompressible noise is stored inside rle2 with CRC, not legacy", () => {
    const px = new Uint8ClampedArray(64 * 64 * 4);
    let seed = 123456789;
    for (let i = 0; i < px.length; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; px[i] = seed >> 8; }
    const encoded = encodePixels(px, 64, 64);
    expect(encoded.startsWith("rle2:")).toBe(true);
    expectSamePixels(decodePixels(encoded, 64, 64), px);
    const packed = base64ToBytes(encoded.slice(PIXEL_CODEC_PREFIX.length));
    packed[packed.length - 1] ^= 0x01;
    expect(() => decodePixels(PIXEL_CODEC_PREFIX + bytesToBase64(packed), 64, 64)).toThrow(/checksum/);
  });

  it("encoder and decoder reject mismatched or zero dimensions", () => {
    expect(() => encodePixels(new Uint8ClampedArray(10), 4, 4)).toThrow(RangeError);
    expect(() => encodePixels(new Uint8ClampedArray(64), 0, 4)).toThrow(RangeError);
    expect(() => decodePixels("rle2:AAAA", 0, 4)).toThrow(RangeError);
  });

  it("crafted rle1 varint overflow is rejected, not decoded as negative run", () => {
    // run header, varint encoding 0xFFFFFFFF (would be -1 with <<), value, then a second run
    const body = new Uint8Array([1, 128, 0xff, 0xff, 0xff, 0xff, 0x0f, 7, 128, 62, 9]);
    expect(() => decodePixels(PIXEL_CODEC_PREFIX_V1 + bytesToBase64(body), 4, 4)).toThrow(RangeError);
  });
});
