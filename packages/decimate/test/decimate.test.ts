import { describe, expect, it } from "vitest";
import { EditMesh, createCube, createPlane, createTorus, createUVSphere } from "@facet/core";
import { decimateMesh, meshStats } from "../src";

function bounds(mesh: EditMesh) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of mesh.positions) {
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], p[k]);
      max[k] = Math.max(max[k], p[k]);
    }
  }
  return { min, max };
}

describe("meshStats", () => {
  it("counts polygons as n-2 triangles", () => {
    expect(meshStats(createCube(1))).toEqual({ vertices: 8, faces: 6, triangles: 12 });
    expect(meshStats(new EditMesh([], []))).toEqual({ vertices: 0, faces: 0, triangles: 0 });
  });
});

describe("decimateMesh", () => {
  const sphere = createUVSphere(1, 64, 32); // 3968 triangles

  it("meets a triangle budget while staying close to the original shape", () => {
    for (const target of [3000, 1000, 500, 100]) {
      const r = decimateMesh(sphere, { targetTriangles: target });
      expect(r.reachedTarget).toBe(true);
      expect(r.after.triangles).toBeLessThanOrEqual(target);
      expect(r.after.triangles).toBeGreaterThan(target * 0.3);
      expect(r.before.triangles).toBe(3968);
      expect(r.after).toEqual(meshStats(r.mesh));
    }
    const r = decimateMesh(sphere, { targetTriangles: 1000 });
    expect(Math.abs(r.mesh.signedVolume() - sphere.signedVolume()) / sphere.signedVolume()).toBeLessThan(0.05);
  });

  it("ratio keeps about that fraction", () => {
    const r = decimateMesh(sphere, { ratio: 0.25 });
    expect(r.after.triangles).toBeLessThanOrEqual(992);
    expect(r.after.triangles).toBeGreaterThan(300);
    expect(decimateMesh(sphere, { ratio: 1 }).after.triangles).toBe(3968);
  });

  it("produces a valid mesh: indices in range, no degenerate faces, no unused vertices", () => {
    const r = decimateMesh(createTorus(1, 0.3, 48, 24), { ratio: 0.2 }).mesh;
    expect(r.validate()).toEqual([]);
    const used = new Set<number>();
    for (const face of r.faces) {
      expect(face.length).toBeGreaterThanOrEqual(3);
      expect(new Set(face).size).toBe(face.length);
      for (const v of face) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThan(r.vertexCount);
        used.add(v);
      }
    }
    expect(used.size).toBe(r.vertexCount);
    expect(r.materialIds.length).toBe(r.faceCount);
  });

  it("returns an unchanged copy when already within budget, and never mutates the input", () => {
    const cube = createCube(1);
    const snapshot = JSON.stringify(cube.toJSON());
    const r = decimateMesh(cube, { targetTriangles: 12 });
    expect(r.reachedTarget).toBe(true);
    expect(r.mesh).not.toBe(cube);
    expect(JSON.stringify(r.mesh.toJSON())).toBe(snapshot);
    decimateMesh(sphere, { ratio: 0.1 });
    expect(JSON.stringify(cube.toJSON())).toBe(snapshot);
    expect(decimateMesh(new EditMesh([], []), { targetTriangles: 5 }).reachedTarget).toBe(true);
  });

  it("reports an unreachable budget and returns the smallest valid result", () => {
    const r = decimateMesh(sphere, { targetTriangles: 1 });
    expect(r.reachedTarget).toBe(false);
    expect(r.after.triangles).toBeGreaterThan(1);
    expect(r.after.triangles).toBeLessThan(100);
    expect(r.mesh.faceCount).toBeGreaterThan(0);
    expect(decimateMesh(createCube(1), { targetTriangles: 6 }).reachedTarget).toBe(false);
  });

  it("keeps open borders when protectBoundary is on (default) and lets them shrink when off", () => {
    const plane = createPlane(4, 16);
    const kept = bounds(decimateMesh(plane, { targetTriangles: 20 }).mesh);
    const free = bounds(decimateMesh(plane, { targetTriangles: 20, protectBoundary: false }).mesh);
    for (const k of [0, 2]) {
      expect(kept.min[k]).toBeCloseTo(-2, 2);
      expect(kept.max[k]).toBeCloseTo(2, 2);
      expect(free.min[k]).toBeGreaterThan(-1.9);
      expect(free.max[k]).toBeLessThan(1.9);
    }
    expect(kept.min[1]).toBe(0);
    expect(kept.max[1]).toBe(0); // a flat plane stays flat
  });

  it("keeps material ids of surviving faces and drops UVs", () => {
    const plane = createPlane(4, 16);
    plane.materialIds = plane.faces.map((_, f) => (f < plane.faceCount / 2 ? 0 : 1));
    plane.uvs = plane.faces.map((face) => face.map((): [number, number] => [0, 0]));
    const r = decimateMesh(plane, { targetTriangles: 60 }).mesh;
    expect(r.uvs).toBeNull();
    expect(new Set(r.materialIds)).toEqual(new Set([0, 1]));
  });

  it("is deterministic", () => {
    const a = decimateMesh(sphere, { targetTriangles: 700 }).mesh;
    const b = decimateMesh(createUVSphere(1, 64, 32), { targetTriangles: 700 }).mesh;
    expect(JSON.stringify(a.toJSON())).toBe(JSON.stringify(b.toJSON()));
  });

  it("copes with degenerate input without throwing", () => {
    const point = new EditMesh([[1, 1, 1], [1, 1, 1], [1, 1, 1]], [[0, 1, 2], [0, 2, 1]]);
    const r = decimateMesh(point, { targetTriangles: 1 });
    expect(r.reachedTarget).toBe(false);
    expect(r.mesh.faceCount).toBe(2);
    const sliver = new EditMesh([[0, 0, 0], [1, 0, 0], [2, 0, 0], [3, 0, 0]], [[0, 1, 2], [1, 2, 3]]); // zero-area faces
    expect(() => decimateMesh(sliver, { targetTriangles: 1 })).not.toThrow();
  });

  it("rejects invalid options", () => {
    expect(() => decimateMesh(sphere, {})).toThrow(/exactly one/);
    expect(() => decimateMesh(sphere, { targetTriangles: 100, ratio: 0.5 })).toThrow(/exactly one/);
    for (const t of [0, -5, 1.5, Number.NaN, Infinity]) expect(() => decimateMesh(sphere, { targetTriangles: t })).toThrow(RangeError);
    for (const r of [0, -0.1, 1.5, Number.NaN]) expect(() => decimateMesh(sphere, { ratio: r })).toThrow(RangeError);
  });

  it("rejects malformed meshes", () => {
    expect(() => decimateMesh(new EditMesh([[0, 0, 0], [1, 0, 0], [0, 1, 0]], [[0, 1, 5]]), { targetTriangles: 1 })).toThrow(/invalid vertex/);
    expect(() => decimateMesh(new EditMesh([[0, 0, 0], [1, 0, 0]], [[0, 1]]), { targetTriangles: 1 })).toThrow(/fewer than 3/);
    expect(() => decimateMesh(new EditMesh([[0, 0, 0], [Number.NaN, 0, 0], [0, 1, 0]], [[0, 1, 2]]), { targetTriangles: 1 })).toThrow(/non-finite/);
  });
});
