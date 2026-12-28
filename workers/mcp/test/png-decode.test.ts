import { describe, expect, it } from "vitest";
import { encodePng } from "@facet/io";
import { decodePng, resizeRgba } from "../src/png-decode";

describe("decodePng (texture import feedback)", () => {
  it("round-trips an RGBA PNG", async () => {
    const px = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 255, 10, 20, 30, 40]);
    const img = await decodePng(encodePng(2, 2, px));
    expect(img.width).toBe(2);
    expect([...img.pixels]).toEqual([...px]);
  });

  it("rejects non-PNG bytes", async () => {
    await expect(decodePng(new Uint8Array([1, 2, 3]))).rejects.toThrow(/not a PNG/);
  });

  it("resizes nearest-neighbour", () => {
    const img = { width: 1, height: 1, pixels: new Uint8Array([9, 8, 7, 6]) };
    expect([...resizeRgba(img, 2, 2)]).toEqual([9, 8, 7, 6, 9, 8, 7, 6, 9, 8, 7, 6, 9, 8, 7, 6]);
  });
});

describe("decodePng bomb guard", () => {
  it("rejects IDAT that expands beyond the declared size", async () => {
    // Valid 1x1 PNG header, IDAT replaced with a large deflate stream.
    const base = encodePng(1, 1, new Uint8Array([0, 0, 0, 255]));
    const bomb = new Uint8Array(await new Response(
      new Blob([new Uint8Array(5_000_000) as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream("deflate")),
    ).arrayBuffer());
    const chunks: number[] = [...base.subarray(0, 33)]; // sig + IHDR
    const len = bomb.length;
    chunks.push((len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255);
    chunks.push(...[73, 68, 65, 84], ...bomb, 0, 0, 0, 0);
    chunks.push(0, 0, 0, 0, 73, 69, 78, 68, 0, 0, 0, 0);
    await expect(decodePng(new Uint8Array(chunks))).rejects.toThrow(/decompression bomb|expands/);
  });
});
