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
  seamBridgeWorthIt,
  uvSeamBreakNeeded,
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

  it("clips dabs to the picked face island: no bleed into the neighbouring island", () => {
    // Two islands side by side with a 4px gutter on a 128px texture, like
    // packed cube faces. A 48px brush dabbed at the right edge of island A
    // used to stamp ~20px into island B (paint "through" to another face).
    const doc = new TextureDoc(128, 128);
    const layer = doc.addLayer("base", [255, 255, 255, 255]);
    const uvs: [number, number][][] = [
      [[0, 0], [0.484, 0], [0.484, 1], [0, 1]], // island A ends x=62
      [[0.516, 0], [1, 0], [1, 1], [0.516, 1]], // island B starts x=66
    ];
    const stroke = new StrokeSession(doc, layer.id, { ...defaultBrush, size: 48, hardness: 1, color: [255, 0, 0] }, uvs);
    stroke.addPoint({ u: 0.484, v: 0.5, face: 0 });
    expect(pixel(doc, layer.id, 60, 64)).toEqual([255, 0, 0, 255]); // inside A painted
    expect(pixel(doc, layer.id, 63, 64)).toEqual([255, 0, 0, 255]); // 2px gutter spill ok
    expect(pixel(doc, layer.id, 66, 64)).toEqual([255, 255, 255, 255]); // island B untouched
    expect(pixel(doc, layer.id, 80, 64)).toEqual([255, 255, 255, 255]);
    // Same dab without a face stays unclipped (raw UV painting via MCP).
    const doc2 = new TextureDoc(128, 128);
    const layer2 = doc2.addLayer("base", [255, 255, 255, 255]);
    const raw = new StrokeSession(doc2, layer2.id, { ...defaultBrush, size: 48, hardness: 1, color: [255, 0, 0] }, uvs);
    raw.addPoint({ u: 0.484, v: 0.5 });
    expect(pixel(doc2, layer2.id, 80, 64)).toEqual([255, 0, 0, 255]);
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

  it("break lifts the pen: no interpolated line across a UV seam, still one patch", () => {
    const doc = new TextureDoc(64, 64);
    const layer = doc.addLayer("base", [0, 0, 0, 255]);
    const stroke = new StrokeSession(doc, layer.id, { ...defaultBrush, size: 6, hardness: 1, color: [255, 0, 0] });
    stroke.addPoint({ u: 0.1, v: 0.5 });
    stroke.addPoint({ u: 0.9, v: 0.5, break: true }); // other side of the cube, far island
    expect(pixel(doc, layer.id, 6, 32)[0]).toBe(255);
    expect(pixel(doc, layer.id, 57, 32)[0]).toBe(255);
    expect(pixel(doc, layer.id, 32, 32)[0]).toBe(0); // midpoint untouched: no stray line
    const patch = stroke.finish()!;
    applyPatch(doc, patch, "undo");
    expect(pixel(doc, layer.id, 6, 32)[0]).toBe(0);
    expect(pixel(doc, layer.id, 57, 32)[0]).toBe(0);
  });

  it("uvSeamBreakNeeded: seam breaks, continuous island and small jumps do not", () => {
    // Two quads sharing edge 1-2. Face 0 island at left, face 1 island at
    // right with different UVs on the shared vertices = seam (cube edge).
    const faces = [
      [0, 1, 2, 3],
      [1, 4, 5, 2],
    ];
    const seamUvs: [number, number][][] = [
      [[0, 0], [0.4, 0], [0.4, 0.4], [0, 0.4]],
      [[0.6, 0], [1, 0], [1, 0.4], [0.6, 0.4]],
    ];
    const base = { faces, prevFace: 0, nextFace: 1, brushSizePx: 16, textureWidth: 512, textureHeight: 512 };
    expect(uvSeamBreakNeeded({ ...base, uvs: seamUvs, prevUv: [0.39, 0.2], nextUv: [0.61, 0.2] })).toBe(true);
    // Same island: shared vertices carry identical UVs, fast swipe stays connected.
    const islandUvs: [number, number][][] = [
      [[0, 0], [0.4, 0], [0.4, 0.4], [0, 0.4]],
      [[0.4, 0], [0.8, 0], [0.8, 0.4], [0.4, 0.4]],
    ];
    expect(uvSeamBreakNeeded({ ...base, uvs: islandUvs, prevUv: [0.1, 0.2], nextUv: [0.7, 0.2] })).toBe(false);
    // Small jump across a seam still breaks: packed islands sit texels
    // apart, and interpolating would paint into the neighbouring island.
    // (Continuity comes from bridge + subdivision, not from this test.)
    expect(uvSeamBreakNeeded({ ...base, uvs: seamUvs, prevUv: [0.4, 0.2], nextUv: [0.42, 0.2] })).toBe(true);
    // ...but a small jump inside one continuous island does not break.
    expect(uvSeamBreakNeeded({ ...base, uvs: islandUvs, prevUv: [0.39, 0.2], nextUv: [0.41, 0.2] })).toBe(false);
    // Same face never breaks (fast swipe interpolates on purpose).
    expect(uvSeamBreakNeeded({ ...base, uvs: seamUvs, nextFace: 0, prevUv: [0.05, 0.2], nextUv: [0.39, 0.2] })).toBe(false);
    // No shared edge + big jump = finger teleported to another part.
    expect(
      uvSeamBreakNeeded({ ...base, faces: [[0, 1, 2, 3], [4, 5, 6, 7]], uvs: seamUvs, prevUv: [0.1, 0.2], nextUv: [0.8, 0.2] }),
    ).toBe(true);
  });

  it("seam bridge fills dotted edge lines without painting across islands", () => {
    // Riding an edge alternates faces: A dab, B dab, back to A further along.
    // Bridging from A's last UV interpolates on A only; midpoint of the
    // texture (between islands) stays clean, the gap on A fills.
    expect(seamBridgeWorthIt([0.1, 0.5], [0.3, 0.5], 32, 512, 512)).toBe(true); // ~3 diameters
    expect(seamBridgeWorthIt([0.1, 0.5], [0.9, 0.5], 32, 512, 512)).toBe(false); // real jump stays a lift
    const doc = new TextureDoc(64, 64);
    const layer = doc.addLayer();
    const stroke = new StrokeSession(doc, layer.id, { ...defaultBrush, size: 6, hardness: 1, color: [255, 0, 0] });
    stroke.addPoint({ u: 0.1, v: 0.5 }); // face A
    stroke.addPoint({ u: 0.9, v: 0.5, break: true }); // face B island
    stroke.addPoint({ u: 0.1, v: 0.5, break: true }); // bridge anchor on A
    stroke.addPoint({ u: 0.3, v: 0.5 }); // interpolate A only
    expect(pixel(doc, layer.id, 12, 32)[0]).toBe(255); // gap on A filled
    expect(pixel(doc, layer.id, 32, 32)[3]).toBe(0); // between islands untouched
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

describe("paint clip on small-faced meshes (sphere)", () => {
  it("brush spanning many small faces paints a whole disc, not shreds", () => {
    const doc = new TextureDoc(256, 256);
    const layer = doc.addLayer("paint");
    // 16x16 grid of small quad faces tiling UV space, like a sphere's.
    const uvs: [number, number][][] = [];
    for (let gy = 0; gy < 16; gy++) for (let gx = 0; gx < 16; gx++) {
      const u0 = gx / 16, v0 = gy / 16, u1 = (gx + 1) / 16, v1 = (gy + 1) / 16;
      uvs.push([[u0, v0], [u1, v0], [u1, v1], [u0, v1]]);
    }
    const stroke = new StrokeSession(doc, layer.id, { ...defaultBrush, size: 96, hardness: 1, color: [255, 0, 0] }, uvs);
    stroke.addPoint({ u: 0.5, v: 0.5, face: 136 });
    stroke.addPoint({ u: 0.52, v: 0.5, face: 137 });
    const px = doc.getLayer(layer.id).pixels;
    let painted = 0;
    for (let i = 0; i < px.length; i += 4) if (px[i] > 200 && px[i + 3] > 200) painted++;
    // Disc r=48 area ~7238; shreds would cover a small fraction.
    expect(painted).toBeGreaterThan(6000);
  });
});
