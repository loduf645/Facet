import { describe, expect, it } from "vitest";
import { bevelFaces } from "../src/bevel";
import { createCube } from "../src/primitives";
import { isWatertight } from "../src/topology";

describe("bevelFaces", () => {
  it("beveling the cube top face stays watertight, adds ring quads, loses a little volume", () => {
    const cube = createCube(1);
    const top = 4; // +y face
    const { mesh: out, faces, sideFaces } = bevelFaces(cube, [top], 0.2);
    expect(isWatertight(out)).toBe(true);
    expect(out.validate()).toEqual([]);
    expect(out.faceCount).toBe(cube.faceCount + 4);
    expect(out.vertexCount).toBe(cube.vertexCount + 4);
    expect(out.signedVolume()).toBeLessThan(1);
    expect(out.signedVolume()).toBeGreaterThan(0.9);
    // inset face recessed below the original top plane
    for (const v of out.faces[top]) expect(out.positions[v][1]).toBeLessThan(0.5);
    expect(faces).toEqual([top]);
    expect(sideFaces).toEqual([6, 7, 8, 9]); // the four ring quads, appended after the cube faces
  });

  it("does not mutate the input mesh", () => {
    const cube = createCube(1);
    const before = JSON.stringify(cube.positions) + JSON.stringify(cube.faces);
    bevelFaces(cube, [4], 0.3);
    expect(JSON.stringify(cube.positions) + JSON.stringify(cube.faces)).toBe(before);
  });

  it("clamps amount to 0..0.9 and ignores invalid face ids", () => {
    const cube = createCube(1);
    expect(bevelFaces(cube, [4], 0).mesh.faceCount).toBe(cube.faceCount);
    expect(bevelFaces(cube, [4], -1).mesh.faceCount).toBe(cube.faceCount);
    expect(bevelFaces(cube, [4], Number.NaN).mesh.faceCount).toBe(cube.faceCount);
    const clamped = bevelFaces(cube, [4], 5).mesh;
    const atMax = bevelFaces(cube, [4], 0.9).mesh;
    expect(clamped.signedVolume()).toBeCloseTo(atMax.signedVolume());
    expect(isWatertight(clamped)).toBe(true);
    expect(bevelFaces(cube, [99, -1, 4, 4], 0.2).mesh.faceCount).toBe(cube.faceCount + 4);
  });

  it("preserves material ids and UV alignment", () => {
    const cube = createCube(1);
    cube.materialIds[4] = 2;
    cube.uvs = cube.faces.map((f) => f.map(() => [0.5, 0.5] as [number, number]));
    const out = bevelFaces(cube, [4], 0.25).mesh;
    expect(out.materialIds[4]).toBe(2);
    expect(out.materialIds.slice(6)).toEqual([2, 2, 2, 2]);
    expect(out.uvs).not.toBeNull();
    expect(out.uvs!.length).toBe(out.faceCount);
    out.faces.forEach((f, i) => expect(out.uvs![i].length).toBe(f.length));
  });
});
