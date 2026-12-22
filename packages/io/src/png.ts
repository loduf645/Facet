import { ByteWriter, concatBytes } from "./bytes";

let crcTable: Uint32Array | null = null;

function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const be32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);

function chunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new Uint8Array([type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)]);
  const crc = crc32(concatBytes([typeBytes, data]));
  return concatBytes([be32(data.length), typeBytes, data, be32(crc)]);
}

/**
 * Encodes RGBA8 pixels (row 0 = top) as a PNG. Uses stored (uncompressed) deflate blocks so it
 * has no dependencies and runs anywhere; files are larger than a compressing encoder would make.
 */
export function encodePng(width: number, height: number, rgba: Uint8ClampedArray | Uint8Array): Uint8Array {
  if (rgba.length !== width * height * 4) throw new RangeError("pixel buffer does not match width x height");
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }

  const z = new ByteWriter();
  z.u8(0x78).u8(0x01);
  for (let pos = 0; pos < raw.length || pos === 0; ) {
    const len = Math.min(65535, raw.length - pos);
    const final = pos + len >= raw.length ? 1 : 0;
    z.u8(final).u16(len).u16(~len & 0xffff).bytes(raw.subarray(pos, pos + len));
    pos += len;
    if (final) break;
  }
  z.bytes(be32(adler32(raw)));

  const ihdr = concatBytes([be32(width), be32(height), new Uint8Array([8, 6, 0, 0, 0])]);
  return concatBytes([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", z.toBytes()),
    chunk("IEND", new Uint8Array(0)),
  ]);
}
