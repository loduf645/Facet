import { beforeEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { createCube, createCylinder } from "@facet/core";
import { FacetDocument } from "@facet/engine";
import { StrokeSession, TextureDoc, defaultBrush } from "@facet/texture";
import { app, run, select } from "../src/state";
import { createHooks, ensurePaintTarget } from "../src/tools";
import {
  buildTriIndex,
  meshStructureSignature,
  syncCachedTexture,
  writeTriPositions,
  type CachedTexture,
  type Hit,
  type Viewport,
} from "../src/viewport";

// Manual rAF: frames run only when the test flushes them.
let rafQueue: Array<() => void> = [];
Object.defineProperty(globalThis, "requestAnimationFrame", {
  value: (cb: () => void) => rafQueue.push(cb),
  configurable: true,
});
function flushFrames(): void {
  const queue = rafQueue;
  rafQueue = [];
  for (const cb of queue) cb();
}

beforeEach(() => {
  app.doc = new FacetDocument();
  app.sync = null;
  app.selectedObject = null;
  app.selectedFaces = new Set();
  app.mode = "object";
  app.paint = { color: [230, 60, 60], size: 48, hardness: 0.7, opacity: 1, erase: false };
  app.sculpt = { type: "draw", radius: 0.3, strength: 0.5, invert: false, symmetry: false };
  rafQueue = [];
});

/** Exact pixel equality without vitest diffing a 1 MB array element by element. */
function expectPixelsEqual(actual: Uint8ClampedArray, expected: Uint8ClampedArray): void {
  expect(actual.length).toBe(expected.length);
  let diffs = 0;
  for (let i = 0; i < actual.length; i++) if (actual[i] !== expected[i]) diffs++;
  expect(diffs).toBe(0);
}

function addCube(): string {
  const add = run({ type: "object.add", primitive: "cube", name: "Box" });
  const id = (add as { result: { id: string } }).result.id;
  select(id);
  return id;
}

function fakeViewport(pick: (x: number, y: number) => Hit | null) {
  const vp = {
    pick: vi.fn(pick),
    refreshObjectGeometry: vi.fn(),
    refreshObjectTexture: vi.fn(),
    objectNode: vi.fn(() => undefined),
    requestRender: vi.fn(),
  };
  return vp as unknown as Viewport & typeof vp;
}

describe("paint stroke frames (audit 6.2)", () => {
  it("refreshes only the texture per frame, applies the stroke once, one undo step", () => {
    const objectId = addCube();
    const target = ensurePaintTarget()!;
    const layer = app.doc.textures.get(target.textureId)!.doc.getLayer(target.layerId);
    const before = layer.pixels.slice();
    app.mode = "paint";
    app.paint.opacity = 0.5; // double application would be visible at 50% opacity

    // Points inside face 0's UV island, like real picks: dabs now clip to
    // the picked face, so UVs outside its island would paint nothing.
    const island = app.doc.objects.get(objectId)!.mesh.uvs![0];
    const us = island.map(([u]) => u);
    const vs = island.map(([, v]) => v);
    const u0 = Math.min(...us);
    const u1 = Math.max(...us);
    const vMid = (Math.min(...vs) + Math.max(...vs)) / 2;
    const points = [0.25, 0.5, 0.75].map((t) => ({ u: u0 + (u1 - u0) * t, v: vMid }));
    let pickIndex = 1; // pointerDown already consumed points[0]
    const hit = (p: { u: number; v: number }): Hit => ({
      objectId,
      face: 0,
      localPoint: [0, 0, 0.5],
      localNormal: [0, 0, 1],
      uv: [p.u, p.v],
      distance: 1,
    });
    const vp = fakeViewport(() => hit(points[Math.min(pickIndex++, points.length - 1)]));
    const hooks = createHooks(() => vp);
    const drag = hooks.pointerDown(0, 0, hit(points[0]))!;
    expect(drag).not.toBeNull();
    drag.move(10, 0);
    drag.move(20, 0);
    flushFrames();
    // Per-frame: texture refresh only — geometry/material/overlay untouched.
    expect(vp.refreshObjectTexture).toHaveBeenCalledTimes(1);
    expect(vp.refreshObjectGeometry).not.toHaveBeenCalled();

    drag.end();
    expect(vp.refreshObjectGeometry).not.toHaveBeenCalled();

    // Expected pixels = ONE application of the same stroke to the original.
    const expectedDoc = new TextureDoc(1024, 1024);
    const expectedLayer = expectedDoc.addLayer("base");
    expectedLayer.pixels.set(before);
    const stroke = new StrokeSession(
      expectedDoc,
      expectedLayer.id,
      { ...defaultBrush, size: 48, hardness: 0.7, opacity: 0.5, color: [230, 60, 60], mode: "paint" },
      app.doc.objects.get(objectId)!.mesh.uvs,
    );
    for (const p of points) stroke.addPoint({ ...p, face: 0 });
    expectPixelsEqual(layer.pixels, expectedLayer.pixels);
    expect(layer.pixels).not.toEqual(before);

    // One undo removes exactly the stroke (paint setup is a separate step).
    expect(app.doc.undo()).toBe(true);
    expectPixelsEqual(layer.pixels, before);
    expect(app.doc.redo()).toBe(true);
    expectPixelsEqual(layer.pixels, expectedLayer.pixels);
  });

  it("a stroke past the 5000-point schema cap commits in segments instead of vanishing", () => {
    const objectId = addCube();
    const target = ensurePaintTarget()!;
    const layer = app.doc.textures.get(target.textureId)!.doc.getLayer(target.layerId);
    const before = layer.pixels.slice();
    app.mode = "paint";
    const island = app.doc.objects.get(objectId)!.mesh.uvs![0];
    const us = island.map(([u]) => u);
    const vs = island.map(([, v]) => v);
    const u0 = Math.min(...us);
    const u1 = Math.max(...us);
    const vMid = (Math.min(...vs) + Math.max(...vs)) / 2;
    let i = 0;
    const hit = (): Hit => ({
      objectId, face: 0, localPoint: [0, 0, 0.5], localNormal: [0, 0, 1],
      uv: [u0 + (u1 - u0) * (0.2 + 0.6 * ((i++ % 50) / 49)), vMid], distance: 1,
    });
    const vp = fakeViewport(hit);
    const drag = createHooks(() => vp).pointerDown(0, 0, hit())!;
    for (let n = 0; n < 5200; n++) drag.move(n, 0);
    drag.end();
    // Paint survived: segment commits kept every part of the stroke.
    expect(layer.pixels).not.toEqual(before);
    // Two segments = two undo steps; one undo leaves the first segment.
    expect(app.doc.undo()).toBe(true);
    expect(layer.pixels).not.toEqual(before);
    expect(app.doc.undo()).toBe(true);
    expectPixelsEqual(layer.pixels, before);
    // 5200 drag moves: correctness test, not a perf gate. Explicit timeout
    // so parallel suite runs on a starved VM do not flake at the 5s default
    // (closure pass 2026-12-26: 2.6s alone, >5s under full-suite load).
  }, 20_000);

  it("cancel restores pixels and refreshes only the texture", () => {
    const objectId = addCube();
    const target = ensurePaintTarget()!;
    const layer = app.doc.textures.get(target.textureId)!.doc.getLayer(target.layerId);
    const before = layer.pixels.slice();
    app.mode = "paint";
    const island = app.doc.objects.get(objectId)!.mesh.uvs![0];
    const centroid: [number, number] = [
      island.reduce((sum, [u]) => sum + u, 0) / island.length,
      island.reduce((sum, [, v]) => sum + v, 0) / island.length,
    ];
    const hit: Hit = { objectId, face: 0, localPoint: [0, 0, 0.5], localNormal: [0, 0, 1], uv: centroid, distance: 1 };
    const vp = fakeViewport(() => hit);
    const drag = createHooks(() => vp).pointerDown(0, 0, hit)!;
    drag.move(5, 0);
    flushFrames();
    expect(layer.pixels).not.toEqual(before);
    drag.cancel();
    expectPixelsEqual(layer.pixels, before);
    expect(vp.refreshObjectGeometry).not.toHaveBeenCalled();
    expect(vp.refreshObjectTexture).toHaveBeenCalled();
  });
});

describe("sculpt stroke frames (audit 6.6)", () => {
  it("uses the in-place geometry refresh per frame and commits/undoes cleanly", () => {
    const objectId = addCube();
    const obj = app.doc.objects.get(objectId)!;
    const before = obj.mesh.positions.map((p) => [...p]);
    app.mode = "sculpt";
    app.sculpt.radius = 1; // cube corners must fall inside the brush
    const hit = (x: number): Hit => ({
      objectId,
      face: 0,
      localPoint: [x, 0, 0.5],
      localNormal: [0, 0, 1],
      uv: null,
      distance: 1,
    });
    let pickX = -0.2;
    const vp = fakeViewport(() => hit((pickX += 0.2)));
    const drag = createHooks(() => vp).pointerDown(0, 0, hit(-0.2))!;
    drag.move(10, 0);
    drag.move(20, 0);
    flushFrames();
    expect(vp.refreshObjectGeometry).toHaveBeenCalledTimes(1);
    expect(vp.refreshObjectTexture).not.toHaveBeenCalled();
    // Live preview already moved vertices.
    expect(obj.mesh.positions).not.toEqual(before);
    drag.end();
    const committed = app.doc.objects.get(objectId)!.mesh.positions.map((p) => [...p]);
    expect(committed).not.toEqual(before);
    expect(app.doc.undo()).toBe(true);
    expect(app.doc.objects.get(objectId)!.mesh.positions).toEqual(before);
  });
});

describe("in-place geometry helpers", () => {
  it("writeTriPositions rewrites the same arrays with new positions/normals", () => {
    const mesh = createCube(1);
    const [index] = buildTriIndex(mesh);
    const positions = new Float32Array(index.corners.length * 3);
    const normals = new Float32Array(index.corners.length * 3);
    writeTriPositions(mesh, index, positions, normals);
    const firstCorner = [...positions.slice(0, 3)];

    mesh.positions[index.corners[0]] = [9, 8, 7];
    writeTriPositions(mesh, index, positions, normals);
    expect([...positions.slice(0, 3)]).toEqual([9, 8, 7]);
    expect(firstCorner).not.toEqual([9, 8, 7]);
    // Normal of the first triangle stays unit length after the move.
    expect(Math.hypot(normals[0], normals[1], normals[2])).toBeCloseTo(1, 5);
  });


  it("V2 auto-smooth: cube edges stay sharp, cylinder sides blend", () => {
    const cube = createCube(1);
    const [ci] = buildTriIndex(cube);
    const cp = new Float32Array(ci.corners.length * 3);
    const cn = new Float32Array(ci.corners.length * 3);
    writeTriPositions(cube, ci, cp, cn);
    // Every cube corner normal is axis-aligned (no blending across 90°).
    for (let k = 0; k < ci.corners.length; k++) {
      const comps = [Math.abs(cn[k * 3]), Math.abs(cn[k * 3 + 1]), Math.abs(cn[k * 3 + 2])].sort((a, b) => b - a);
      expect(comps[0]).toBeCloseTo(1, 5);
      expect(comps[1]).toBeCloseTo(0, 5);
    }
    const cyl = createCylinder(0.5, 1, 24);
    const [yi] = buildTriIndex(cyl);
    const yp = new Float32Array(yi.corners.length * 3);
    const yn = new Float32Array(yi.corners.length * 3);
    writeTriPositions(cyl, yi, yp, yn);
    // Some side corner normal points between two face directions (blended).
    let blended = false;
    for (let k = 0; k < yi.corners.length; k++) {
      const nx = yn[k * 3];
      const nz = yn[k * 3 + 2];
      if (Math.abs(yn[k * 3 + 1]) < 0.1 && Math.abs(nx) > 0.05 && Math.abs(nz) > 0.05) blended = true;
    }
    expect(blended).toBe(true);
  });

  it("structure signature ignores position changes but catches topology/UV changes", () => {
    const mesh = createCube(1);
    mesh.uvs = mesh.faces.map((face) => face.map(() => [0.25, 0.75] as [number, number]));
    const sig = meshStructureSignature(mesh);
    const moved = mesh.clone();
    moved.positions[0] = [5, 5, 5];
    expect(meshStructureSignature(moved)).toBe(sig);

    const retopologised = mesh.clone();
    retopologised.faces[0] = [...retopologised.faces[0]].reverse();
    expect(meshStructureSignature(retopologised)).not.toBe(sig);

    const noUv = mesh.clone();
    noUv.uvs = null;
    expect(meshStructureSignature(noUv)).not.toBe(sig);
    if (mesh.uvs) {
      const reUv = mesh.clone();
      reUv.uvs![0][0] = [0.123, 0.456];
      expect(meshStructureSignature(reUv)).not.toBe(sig);
    }
  });
});

describe("cached texture sync", () => {
  function fakeCanvas() {
    const ctx = {
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
      putImageData: vi.fn(),
    };
    const canvas = { width: 0, height: 0, getContext: () => ctx };
    return { canvas: canvas as unknown as HTMLCanvasElement, ctx };
  }

  it("reuses canvas/ImageData/CanvasTexture identity across paint updates", () => {
    const doc = new TextureDoc(8, 8);
    const layer = doc.addLayer("base", [10, 20, 30, 255]);
    const { canvas, ctx } = fakeCanvas();
    const first = syncCachedTexture(undefined, doc, () => canvas)!;
    expect(first).not.toBeNull();
    expect([...first.img.data.slice(0, 4)]).toEqual([10, 20, 30, 255]);

    // Paint: pixels + version change, size does not.
    layer.pixels.set([200, 0, 0, 255], 0);
    doc.version++;
    const second = syncCachedTexture(first, doc, () => {
      throw new Error("must not allocate a new canvas");
    })!;
    expect(second).toBe(first);
    expect(second.tex).toBe(first.tex);
    expect(second.canvas).toBe(canvas);
    expect(second.img).toBe(first.img);
    expect([...second.img.data.slice(0, 4)]).toEqual([200, 0, 0, 255]);
    expect(ctx.putImageData).toHaveBeenCalledTimes(2);

    // Unchanged version: no redraw at all.
    syncCachedTexture(second, doc);
    expect(ctx.putImageData).toHaveBeenCalledTimes(2);
  });

  it("allocates a new texture only when the size changes", () => {
    const small = new TextureDoc(8, 8);
    small.addLayer("base", [1, 2, 3, 255]);
    const { canvas } = fakeCanvas();
    const first = syncCachedTexture(undefined, small, () => canvas)!;
    const big = new TextureDoc(16, 16);
    big.addLayer("base", [1, 2, 3, 255]);
    const { canvas: canvas2 } = fakeCanvas();
    const second: CachedTexture = syncCachedTexture(first, big, () => canvas2)!;
    expect(second).not.toBe(first);
    expect(second.tex).not.toBe(first.tex);
    expect(second.canvas).toBe(canvas2);
    expect(second.img.data.length).toBe(16 * 16 * 4);
  });
});
