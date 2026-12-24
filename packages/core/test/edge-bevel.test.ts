import { describe, expect, it } from "vitest";
import { bevelEdges } from "../src/edge-bevel";
import type { EditMesh } from "../src/mesh";
import { createCube, createCylinder, createPlane } from "../src/primitives";
import { isWatertight } from "../src/topology";

function allEdges(mesh: EditMesh): [number, number][] {
  const seen = new Set<string>();
  const out: [number, number][] = [];
  for (const face of mesh.faces) {
    for (let i = 0; i < face.length; i++) {
      const a = face[i];
      const b = face[(i + 1) % face.length];
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push([a, b]);
      }
    }
  }
  return out;
}

describe("bevelEdges", () => {
  it("bevels one cube edge into a chamfer strip and stays watertight", () => {
    const cube = createCube(2);
    const edge = allEdges(cube)[0];
    const out = bevelEdges(cube, [edge], 0.3);
    expect(isWatertight(out)).toBe(true);
    expect(out.validate()).toEqual([]);
    expect(out.signedVolume()).toBeLessThan(8);
    expect(out.signedVolume()).toBeGreaterThan(7);
    // Original faces + 1 strip quad; side faces became pentagons (corner cut).
    expect(out.faceCount).toBe(cube.faceCount + 1);
    expect(out.faces.some((f) => f.length === 5)).toBe(true);
  });

  it("bevels all 12 cube edges (segments 1 and 3) with vertex fills", () => {
    const cube = createCube(2);
    for (const segments of [1, 3]) {
      const out = bevelEdges(cube, allEdges(cube), 0.25, segments);
      expect(isWatertight(out)).toBe(true);
      expect(out.validate()).toEqual([]);
      expect(out.signedVolume()).toBeLessThan(8);
      expect(out.signedVolume()).toBeGreaterThan(5.5);
      // 6 shrunk faces + 12 strips*segments + 8 vertex fills
      expect(out.faceCount).toBe(6 + 12 * segments + 8);
    }
  });

  it("bevels two adjacent edges sharing a vertex", () => {
    const cube = createCube(2);
    const edges = allEdges(cube);
    const first = edges[0];
    const adjacent = edges.find((e) => e !== first && (e[0] === first[0] || e[1] === first[0]))!;
    const out = bevelEdges(cube, [first, adjacent], 0.3);
    expect(isWatertight(out)).toBe(true);
    expect(out.validate()).toEqual([]);
  });

  it("bevels a cylinder rim loop", () => {
    const cyl = createCylinder(1, 2, 16, true);
    const rim = allEdges(cyl).filter(([a, b]) => cyl.positions[a][1] === 1 && cyl.positions[b][1] === 1);
    expect(rim.length).toBe(16);
    const out = bevelEdges(cyl, rim, 0.15, 2);
    expect(isWatertight(out)).toBe(true);
    expect(out.validate()).toEqual([]);
  });

  it("clamps an oversized width instead of self-intersecting", () => {
    const cube = createCube(1);
    const out = bevelEdges(cube, allEdges(cube), 10);
    expect(isWatertight(out)).toBe(true);
    expect(out.signedVolume()).toBeGreaterThan(0);
  });

  it("strip and fill UVs stay inside one island (paint-over-bevel)", () => {
    // Atlas cube: six islands in a 3x2 grid with gutters, like unwrapBox.
    const atlasCube = () => {
      const cube = createCube(2);
      const unit: [number, number][] = [[0, 0], [1, 0], [1, 1], [0, 1]];
      cube.uvs = cube.faces.map((_, f) => {
        const ox = (f % 3) / 3 + 0.02;
        const oy = Math.floor(f / 3) / 2 + 0.02;
        return unit.map(([u, v]) => [ox + u * 0.29, oy + v * 0.46] as [number, number]);
      });
      return cube;
    };
    const bbox = (uvs: [number, number][]) => ({
      minU: Math.min(...uvs.map((q) => q[0])), maxU: Math.max(...uvs.map((q) => q[0])),
      minV: Math.min(...uvs.map((q) => q[1])), maxV: Math.max(...uvs.map((q) => q[1])),
    });
    const distToBox = (uv: [number, number], b: ReturnType<typeof bbox>) =>
      Math.hypot(Math.max(b.minU - uv[0], 0, uv[0] - b.maxU), Math.max(b.minV - uv[1], 0, uv[1] - b.maxV));

    // One bevelled edge: the strip (last face) must hug ONE of the two
    // adjacent islands — never span the atlas between them.
    const cube = atlasCube();
    const edge = allEdges(cube)[0];
    const adjacent = cube.faces.map((f, i) => (f.includes(edge[0]) && f.includes(edge[1]) ? i : -1)).filter((i) => i >= 0);
    expect(adjacent.length).toBe(2);
    const islands = adjacent.map((f) => bbox(cube.uvs![f] as [number, number][]));
    const out = bevelEdges(cube, [edge], 0.3);
    const stripUvs = out.uvs![out.faceCount - 1] as [number, number][];
    for (const uv of stripUvs) {
      expect(Math.min(...islands.map((b) => distToBox(uv, b)))).toBeLessThan(0.08);
      expect(uv[0]).toBeGreaterThanOrEqual(0);
      expect(uv[0]).toBeLessThanOrEqual(1);
      expect(uv[1]).toBeGreaterThanOrEqual(0);
      expect(uv[1]).toBeLessThanOrEqual(1);
    }
    // Strip UV polygon is local: its bbox diagonal is island-scale, not atlas-scale.
    const sb = bbox(stripUvs);
    expect(Math.hypot(sb.maxU - sb.minU, sb.maxV - sb.minV)).toBeLessThan(0.6);

    // All edges, segments 3: no face claims a cross-atlas UV polygon, no
    // corner fill sits at texture centre, UVs stay in [0,1], deterministic.
    const cube2 = atlasCube();
    const out2 = bevelEdges(cube2, allEdges(cube2), 0.25, 3);
    const out3 = bevelEdges(atlasCube(), allEdges(cube2), 0.25, 3);
    expect(JSON.stringify(out2.uvs)).toBe(JSON.stringify(out3.uvs));
    for (const faceUvs of out2.uvs!) {
      const b = bbox(faceUvs as [number, number][]);
      expect(Math.hypot(b.maxU - b.minU, b.maxV - b.minV)).toBeLessThan(0.65);
      expect(faceUvs.every(([u, v]) => u === 0.5 && v === 0.5)).toBe(false);
      for (const [u, v] of faceUvs) {
        expect(u).toBeGreaterThanOrEqual(-1e-9);
        expect(u).toBeLessThanOrEqual(1 + 1e-9);
        expect(v).toBeGreaterThanOrEqual(-1e-9);
        expect(v).toBeLessThanOrEqual(1 + 1e-9);
      }
    }
  });

  it("rejects boundary edges and bad input", () => {
    const plane = createPlane(2, 1);
    expect(() => bevelEdges(plane, [allEdges(plane)[0]], 0.2)).toThrow(/manifold/);
    const cube = createCube(1);
    expect(() => bevelEdges(cube, [[0, 99]], 0.2)).toThrow(/out of range/);
    expect(() => bevelEdges(cube, [allEdges(cube)[0]], 0)).toThrow(/positive/);
  });

  it("preserves UV alignment and does not mutate the input", () => {
    const cube = createCube(2);
    cube.uvs = cube.faces.map((f) => f.map((_, i) => [i / f.length, 0.5] as [number, number]));
    const before = JSON.stringify(cube.positions) + JSON.stringify(cube.faces);
    const out = bevelEdges(cube, allEdges(cube), 0.25, 2);
    expect(JSON.stringify(cube.positions) + JSON.stringify(cube.faces)).toBe(before);
    expect(out.uvs).not.toBeNull();
    expect(out.uvs!.length).toBe(out.faceCount);
    out.faces.forEach((f, i) => expect(out.uvs![i].length).toBe(f.length));
  });
});
