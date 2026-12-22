import { describe, expect, it } from "vitest";
import { createCube, createUVSphere } from "@facet/core";
import {
  StrokeSession,
  TextureDoc,
  applyPatch,
  defaultBrush,
  fillLayer,
  unwrapBox,
  unwrapPlanar,
  unwrapSmart,
  uvBounds,
  uvSignedArea,
} from "../src";

const pixel = (doc: TextureDoc, layerId: string, x: number, y: number) => {
  const i = (y * doc.width + x) * 4;
  return Array.from(doc.getLayer(layerId).pixels.slice(i, i + 4));
};

describe("painting", () => {
  it("paints a hard dab at the right pixel (v is up, rows are top-down)", () => {
    const doc = new TextureDoc(32, 32);
    const layer = doc.addLayer();
    const stroke = new StrokeSession(doc, layer.id, { ...defaultBrush, size: 6, hardness: 1, color: [255, 0, 0] });
    stroke.addPoint({ u: 0.5, v: 0.75 }); // top half of the image
    expect(pixel(doc, layer.id, 16, 8)).toEqual([255, 0, 0, 255]);
    expect(pixel(doc, layer.id, 16, 24)[3]).toBe(0);
  });

  it("caps overlapping dabs at the brush opacity", () => {
    const doc = new TextureDoc(64, 16);
    const layer = doc.addLayer("base", [0, 0, 0, 255]);
    const stroke = new StrokeSession(doc, layer.id, { ...defaultBrush, size: 8, hardness: 1, opacity: 0.5, color: [255, 255, 255] });
    for (let u = 0.2; u <= 0.8; u += 0.01) stroke.addPoint({ u, v: 0.5 });
    const [r] = pixel(doc, layer.id, 32, 8);
    expect(r).toBeGreaterThan(120);
    expect(r).toBeLessThan(135);
  });

  it("erases alpha", () => {
    const doc = new TextureDoc(16, 16);
    const layer = doc.addLayer("base", [10, 20, 30, 255]);
    const stroke = new StrokeSession(doc, layer.id, { ...defaultBrush, size: 4, hardness: 1, mode: "erase" });
    stroke.addPoint({ u: 0.5, v: 0.5 });
    expect(pixel(doc, layer.id, 8, 8)[3]).toBe(0);
    expect(pixel(doc, layer.id, 0, 0)).toEqual([10, 20, 30, 255]);
  });

  it("undo/redo patches restore exact pixels", () => {
    const doc = new TextureDoc(32, 32);
    const layer = doc.addLayer("base", [50, 60, 70, 255]);
    const before = layer.pixels.slice();
    const stroke = new StrokeSession(doc, layer.id, { ...defaultBrush, size: 10, color: [200, 10, 10] });
    stroke.addPoint({ u: 0.3, v: 0.3 });
    stroke.addPoint({ u: 0.7, v: 0.6 });
    const patch = stroke.finish()!;
    const painted = layer.pixels.slice();
    expect(painted).not.toEqual(before);
    applyPatch(doc, patch, "undo");
    expect(layer.pixels).toEqual(before);
    applyPatch(doc, patch, "redo");
    expect(layer.pixels).toEqual(painted);
  });

  it("fill returns a patch only when something changed", () => {
    const doc = new TextureDoc(4, 4);
    const layer = doc.addLayer("base", [1, 2, 3, 255]);
    expect(fillLayer(doc, layer.id, [1, 2, 3, 255])).toBeNull();
    expect(fillLayer(doc, layer.id, [9, 9, 9, 255])).not.toBeNull();
  });

  it("flattens layers with blend modes and serializes losslessly", () => {
    const doc = new TextureDoc(2, 2);
    doc.addLayer("base", [200, 100, 50, 255]);
    const top = doc.addLayer("tint", [128, 128, 128, 255]);
    top.blend = "multiply";
    const flat = doc.flatten();
    expect(flat[0]).toBeCloseTo(100, -1);
    expect(flat[3]).toBe(255);
    const copy = TextureDoc.fromJSON(JSON.parse(JSON.stringify(doc.toJSON())));
    expect(copy.flatten()).toEqual(flat);
  });
});

describe("unwrap", () => {
  const inUnitSquare = (uvs: number[][][] | [number, number][][]) => {
    const { min, max } = uvBounds(uvs as [number, number][][]);
    expect(min[0]).toBeGreaterThanOrEqual(-1e-9);
    expect(min[1]).toBeGreaterThanOrEqual(-1e-9);
    expect(max[0]).toBeLessThanOrEqual(1 + 1e-9);
    expect(max[1]).toBeLessThanOrEqual(1 + 1e-9);
  };

  it("box unwrap gives six equal, unmirrored islands inside the unit square", () => {
    const cube = createCube(1);
    const uvs = unwrapBox(cube);
    inUnitSquare(uvs);
    const areas = uvs.map(uvSignedArea);
    for (const a of areas) expect(a).toBeGreaterThan(0);
    for (const a of areas) expect(a).toBeCloseTo(areas[0], 6);
  });

  it("smart unwrap keeps winding on a sphere and fits the unit square", () => {
    const sphere = createUVSphere(0.5, 16, 10);
    const uvs = unwrapSmart(sphere);
    inUnitSquare(uvs);
    for (const a of uvs.map(uvSignedArea)) expect(a).toBeGreaterThan(0);
  });

  it("smart unwrap of a cube makes one island per side", () => {
    const uvs = unwrapSmart(createCube(1));
    const area = uvs.map(uvSignedArea);
    expect(area.every((a) => Math.abs(a - area[0]) < 1e-9)).toBe(true);
  });

  it("planar unwrap normalizes into the unit square", () => {
    const uvs = unwrapPlanar(createCube(2), "y");
    inUnitSquare(uvs);
  });
});
