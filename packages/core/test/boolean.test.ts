import { describe, expect, it } from "vitest";
import { booleanMeshes } from "../src/boolean";
import { createCube, createCylinder, createUVSphere } from "../src/primitives";
import { isWatertight } from "../src/topology";
import type { EditMesh } from "../src/mesh";

function shifted(mesh: EditMesh, dx: number, dy = 0, dz = 0): EditMesh {
  const copy = mesh.clone();
  copy.positions = copy.positions.map(([x, y, z]) => [x + dx, y + dy, z + dz]);
  return copy;
}

describe("booleanMeshes", () => {
  const a = createCube(2); // volume 8, centred on origin
  const b = shifted(createCube(2), 1); // overlap is 1x2x2 = 4

  it("union merges overlapping cubes watertight with summed-minus-overlap volume", () => {
    const result = booleanMeshes(a, b, "union");
    expect(isWatertight(result)).toBe(true);
    expect(result.signedVolume()).toBeCloseTo(12, 5);
  });

  it("subtract cuts the overlap out", () => {
    const result = booleanMeshes(a, b, "subtract");
    expect(isWatertight(result)).toBe(true);
    expect(result.signedVolume()).toBeCloseTo(4, 5);
  });

  it("intersect keeps only the overlap", () => {
    const result = booleanMeshes(a, b, "intersect");
    expect(isWatertight(result)).toBe(true);
    expect(result.signedVolume()).toBeCloseTo(4, 5);
  });

  it("union of disjoint cubes keeps both shells", () => {
    const result = booleanMeshes(a, shifted(createCube(2), 5), "union");
    expect(isWatertight(result)).toBe(true);
    expect(result.signedVolume()).toBeCloseTo(16, 5);
  });

  it("subtracting a solid from itself is empty; disjoint intersect is empty", () => {
    expect(booleanMeshes(a, a.clone(), "subtract").faceCount).toBe(0);
    expect(booleanMeshes(a, shifted(createCube(2), 5), "intersect").faceCount).toBe(0);
  });

  it("drills a cylinder through a cube watertight", () => {
    const drill = createCylinder(0.4, 4, 24);
    const result = booleanMeshes(a, drill, "subtract");
    expect(isWatertight(result)).toBe(true);
    const hole = Math.PI * 0.16 * 2;
    expect(result.signedVolume()).toBeGreaterThan(8 - hole - 0.05);
    expect(result.signedVolume()).toBeLessThan(8 - hole + 0.05);
  });

  it("sphere minus cube stays watertight and positive", () => {
    const result = booleanMeshes(createUVSphere(1, 24, 16), shifted(createCube(2), 0.8), "subtract");
    expect(isWatertight(result)).toBe(true);
    expect(result.signedVolume()).toBeGreaterThan(1);
    expect(result.signedVolume()).toBeLessThan((4 / 3) * Math.PI);
  });

  it("keeps material slots, shifting B by the offset", () => {
    const result = booleanMeshes(a, b, "union", 3);
    expect(new Set(result.materialIds)).toEqual(new Set([0, 3]));
  });

  it("does not mutate its inputs", () => {
    const before = JSON.stringify(a.positions) + JSON.stringify(b.faces);
    booleanMeshes(a, b, "subtract");
    expect(JSON.stringify(a.positions) + JSON.stringify(b.faces)).toBe(before);
  });
});
