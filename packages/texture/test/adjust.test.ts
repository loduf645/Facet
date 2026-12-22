import { describe, expect, it } from "vitest";
import { TextureDoc, adjustLayer, applyPatch, type AdjustOp, type RGBA } from "../src";

function docWith(...colors: RGBA[]): { doc: TextureDoc; layerId: string } {
  const doc = new TextureDoc(colors.length, 1);
  const layer = doc.addLayer("L", [0, 0, 0, 0]);
  colors.forEach((c, i) => layer.pixels.set(c, i * 4));
  return { doc, layerId: layer.id };
}
const px = (doc: TextureDoc, layerId: string, i = 0) => Array.from(doc.getLayer(layerId).pixels.subarray(i * 4, i * 4 + 4));

describe("adjustLayer", () => {
  it("invert flips RGB and keeps alpha", () => {
    const { doc, layerId } = docWith([10, 100, 250, 200]);
    adjustLayer(doc, layerId, "invert");
    expect(px(doc, layerId)).toEqual([245, 155, 5, 200]);
  });

  it("invert twice restores the original", () => {
    const { doc, layerId } = docWith([1, 2, 3, 255], [200, 100, 50, 128]);
    const orig = Array.from(doc.getLayer(layerId).pixels);
    adjustLayer(doc, layerId, "invert");
    adjustLayer(doc, layerId, "invert");
    expect(Array.from(doc.getLayer(layerId).pixels)).toEqual(orig);
  });

  it("grayscale uses Rec.709 luma and leaves greys unchanged", () => {
    const { doc, layerId } = docWith([255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [90, 90, 90, 255]);
    const patch = adjustLayer(doc, layerId, "grayscale");
    expect(px(doc, layerId, 0)).toEqual([54, 54, 54, 255]); // 0.2126 * 255
    expect(px(doc, layerId, 1)).toEqual([182, 182, 182, 255]); // 0.7152 * 255
    expect(px(doc, layerId, 2)).toEqual([18, 18, 18, 255]); // 0.0722 * 255
    expect(px(doc, layerId, 3)).toEqual([90, 90, 90, 255]);
    expect(patch).not.toBeNull();
  });

  it("brightness shifts and clamps at both ends", () => {
    const { doc, layerId } = docWith([100, 200, 0, 255]);
    adjustLayer(doc, layerId, "brightness", 0.2); // +51
    expect(px(doc, layerId)).toEqual([151, 251, 51, 255]);
    adjustLayer(doc, layerId, "brightness", 1);
    expect(px(doc, layerId)).toEqual([255, 255, 255, 255]);
    adjustLayer(doc, layerId, "brightness", -1);
    expect(px(doc, layerId)).toEqual([0, 0, 0, 255]);
  });

  it("contrast: 0 is identity, +1 stretches around mid grey and clamps", () => {
    const { doc, layerId } = docWith([0, 127, 255, 255]);
    expect(adjustLayer(doc, layerId, "contrast", 0)).toBeNull();
    expect(px(doc, layerId)).toEqual([0, 127, 255, 255]);
    adjustLayer(doc, layerId, "contrast", 1); // k = 4
    expect(px(doc, layerId)).toEqual([0, 126, 255, 255]); // (127 - 127.5) * 4 + 127.5 = 125.5, rounds up
  });

  it("contrast -1 gives mid grey", () => {
    const { doc, layerId } = docWith([0, 127, 255, 255]);
    adjustLayer(doc, layerId, "contrast", -1);
    expect(px(doc, layerId)).toEqual([128, 128, 128, 255]);
  });

  it("skips fully transparent pixels so hidden colour data is preserved", () => {
    const { doc, layerId } = docWith([10, 20, 30, 0], [10, 20, 30, 255]);
    adjustLayer(doc, layerId, "invert");
    expect(px(doc, layerId, 0)).toEqual([10, 20, 30, 0]);
    expect(px(doc, layerId, 1)).toEqual([245, 235, 225, 255]);
  });

  it("returns null when nothing changes (e.g. grayscale of a grey layer, or a fully transparent layer)", () => {
    const { doc, layerId } = docWith([80, 80, 80, 255]);
    expect(adjustLayer(doc, layerId, "grayscale")).toBeNull();
    const t = docWith([1, 2, 3, 0]);
    expect(adjustLayer(t.doc, t.layerId, "invert")).toBeNull();
  });

  it("returns a patch that undoes and redoes the adjustment", () => {
    const { doc, layerId } = docWith([10, 100, 250, 255], [0, 0, 0, 255]);
    const orig = Array.from(doc.getLayer(layerId).pixels);
    const patch = adjustLayer(doc, layerId, "invert")!;
    const adjusted = Array.from(doc.getLayer(layerId).pixels);
    applyPatch(doc, patch, "undo");
    expect(Array.from(doc.getLayer(layerId).pixels)).toEqual(orig);
    applyPatch(doc, patch, "redo");
    expect(Array.from(doc.getLayer(layerId).pixels)).toEqual(adjusted);
  });

  it("bumps the texture version when pixels change", () => {
    const { doc, layerId } = docWith([10, 100, 250, 255]);
    const v = doc.version;
    adjustLayer(doc, layerId, "invert");
    expect(doc.version).toBeGreaterThan(v);
  });

  it("rejects bad input", () => {
    const { doc, layerId } = docWith([1, 2, 3, 255]);
    expect(() => adjustLayer(doc, layerId, "bogus" as AdjustOp)).toThrow(RangeError);
    expect(() => adjustLayer(doc, layerId, "brightness")).toThrow(/amount/);
    expect(() => adjustLayer(doc, layerId, "contrast")).toThrow(/amount/);
    expect(() => adjustLayer(doc, layerId, "brightness", 1.5)).toThrow(RangeError);
    expect(() => adjustLayer(doc, layerId, "contrast", -1.01)).toThrow(RangeError);
    expect(() => adjustLayer(doc, layerId, "brightness", Number.NaN)).toThrow(RangeError);
    expect(() => adjustLayer(doc, "nope", "invert")).toThrow(/unknown layer/);
    expect(px(doc, layerId)).toEqual([1, 2, 3, 255]); // failed calls leave pixels untouched
  });
});
