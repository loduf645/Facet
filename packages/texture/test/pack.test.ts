import { describe, expect, it } from "vitest";
import { EditMesh, createCube, createPlane, createUVSphere, type Vec2 } from "@facet/core";
import { packUVs, unwrapBox, unwrapPlanar, unwrapSmart, uvIslands, uvSignedArea } from "../src";

function withUvs(mesh: EditMesh, method: "smart" | "box" | "planar" = "smart"): EditMesh {
  mesh.uvs = method === "smart" ? unwrapSmart(mesh) : method === "box" ? unwrapBox(mesh) : unwrapPlanar(mesh, "y");
  return mesh;
}
function islandBoxes(mesh: EditMesh, uvs: Vec2[][]) {
  return uvIslands(mesh).map((faces) => {
    const b = { minU: Infinity, minV: Infinity, maxU: -Infinity, maxV: -Infinity };
    for (const f of faces) for (const uv of uvs[f]) {
      b.minU = Math.min(b.minU, uv[0]);
      b.maxU = Math.max(b.maxU, uv[0]);
      b.minV = Math.min(b.minV, uv[1]);
      b.maxV = Math.max(b.maxV, uv[1]);
    }
    return b;
  });
}
const overlap = (a: ReturnType<typeof islandBoxes>[number], b: ReturnType<typeof islandBoxes>[number]) =>
  a.minU < b.maxU && b.minU < a.maxU && a.minV < b.maxV && b.minV < a.maxV;
const islandUvArea = (mesh: EditMesh, uvs: Vec2[][], faces: number[]) => faces.reduce((s, f) => s + Math.abs(uvSignedArea(uvs[f])), 0);

describe("uvIslands", () => {
  it("splits at seams and keeps connected UV regions together", () => {
    expect(uvIslands(withUvs(createCube(1), "smart")).length).toBe(6);
    expect(uvIslands(withUvs(createCube(1), "box")).length).toBe(6);
    expect(uvIslands(withUvs(createPlane(2, 4), "planar")).length).toBe(1);
  });

  it("lists every face exactly once", () => {
    const m = withUvs(createUVSphere(1, 16, 8));
    const all = uvIslands(m).flat().sort((a, b) => a - b);
    expect(all).toEqual(m.faces.map((_, i) => i));
  });

  it("rejects meshes without (or with mismatched) UVs", () => {
    expect(() => uvIslands(createCube(1))).toThrow(/no UVs/);
    const m = withUvs(createCube(1));
    m.uvs!.pop();
    expect(() => uvIslands(m)).toThrow(/do not match/);
  });
});

describe("packUVs", () => {
  it("fits everything inside the unit square without overlapping islands", () => {
    const m = withUvs(createUVSphere(1, 16, 8));
    const { uvs, islands } = packUVs(m);
    expect(islands).toBe(uvIslands(m).length);
    for (const face of uvs) for (const [u, v] of face) {
      expect(u).toBeGreaterThanOrEqual(0);
      expect(u).toBeLessThanOrEqual(1);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
    const boxes = islandBoxes(m, uvs);
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) expect(overlap(boxes[i], boxes[j])).toBe(false);
  });

  it("repairs a layout where islands were stacked on top of each other", () => {
    const m = withUvs(createCube(1), "box");
    m.uvs = m.uvs!.map((face) => face.map((uv): Vec2 => [uv[0] % 0.2, uv[1] % 0.2])); // crush into one corner
    const boxes = islandBoxes(m, m.uvs);
    expect(boxes.some((a, i) => boxes.some((b, j) => i < j && overlap(a, b)))).toBe(true);
    const packed = islandBoxes(m, packUVs(m).uvs);
    for (let i = 0; i < packed.length; i++) for (let j = i + 1; j < packed.length; j++) expect(overlap(packed[i], packed[j])).toBe(false);
  });

  it("keeps relative island size (uniform scale) and never mirrors faces", () => {
    const m = withUvs(createUVSphere(1, 16, 8));
    const before = m.uvs!;
    const islands = uvIslands(m);
    for (const rotate of [false, true]) {
      const r = packUVs(m, { rotate });
      islands.forEach((faces) => {
        const ratio = islandUvArea(m, r.uvs, faces) / islandUvArea(m, before, faces);
        expect(ratio).toBeCloseTo(r.scale * r.scale, 9);
      });
      m.faces.forEach((_, f) => {
        const a = uvSignedArea(before[f]);
        const b = uvSignedArea(r.uvs[f]);
        if (Math.abs(a) > 1e-12) expect(Math.sign(b)).toBe(Math.sign(a));
      });
    }
  });

  it("margin leaves a gap between islands; zero margin still does not overlap", () => {
    const m = withUvs(createCube(1), "box");
    const gapOf = (margin: number) => {
      const boxes = islandBoxes(m, packUVs(m, { margin }).uvs);
      let g = Infinity;
      for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
        const dx = Math.max(boxes[i].minU - boxes[j].maxU, boxes[j].minU - boxes[i].maxU);
        const dy = Math.max(boxes[i].minV - boxes[j].maxV, boxes[j].minV - boxes[i].maxV);
        g = Math.min(g, Math.max(dx, dy));
      }
      return g;
    };
    expect(gapOf(0.1)).toBeGreaterThan(gapOf(0.02));
    expect(gapOf(0.02)).toBeGreaterThan(0);
    expect(gapOf(0)).toBeGreaterThanOrEqual(-1e-12);
  });

  it("rotate can use the square better for tall islands", () => {
    // four 0.1 x 1 strips side by side as separate islands
    const pos: [number, number, number][] = [];
    const faces: number[][] = [];
    const uvs: Vec2[][] = [];
    for (let i = 0; i < 4; i++) {
      const o = pos.length;
      pos.push([i * 2, 0, 0], [i * 2 + 1, 0, 0], [i * 2 + 1, 10, 0], [i * 2, 10, 0]);
      faces.push([o, o + 1, o + 2, o + 3]);
      uvs.push([[0, 0], [0.1, 0], [0.1, 1], [0, 1]]);
    }
    const m = new EditMesh(pos, faces);
    m.uvs = uvs;
    const plain = packUVs(m);
    const turned = packUVs(m, { rotate: true });
    expect(turned.coverage).toBeGreaterThanOrEqual(plain.coverage);
    expect(plain.islands).toBe(4);
  });

  it("is deterministic, idempotent and does not touch its input", () => {
    const m = withUvs(createUVSphere(1, 16, 8));
    const snapshot = JSON.stringify(m.uvs);
    const a = packUVs(m, { rotate: true });
    const b = packUVs(m, { rotate: true });
    expect(JSON.stringify(a.uvs)).toBe(JSON.stringify(b.uvs));
    expect(JSON.stringify(m.uvs)).toBe(snapshot);
    const again = packUVs({ ...m, faces: m.faces, uvs: a.uvs } as unknown as EditMesh, { rotate: true });
    a.uvs.forEach((face, f) => face.forEach((uv, i) => {
      expect(again.uvs[f][i][0]).toBeCloseTo(uv[0], 9);
      expect(again.uvs[f][i][1]).toBeCloseTo(uv[1], 9);
    }));
  });

  it("handles an empty mesh and a single triangle", () => {
    const empty = new EditMesh([], []);
    empty.uvs = [];
    expect(packUVs(empty)).toEqual({ uvs: [], islands: 0, coverage: 0, scale: 1 });
    const tri = new EditMesh([[0, 0, 0], [1, 0, 0], [0, 1, 0]], [[0, 1, 2]]);
    tri.uvs = [[[5, 5], [7, 5], [5, 9]]];
    const r = packUVs(tri);
    expect(r.islands).toBe(1);
    for (const [u, v] of r.uvs[0]) {
      expect(u).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
  });

  it("rejects invalid input", () => {
    const m = withUvs(createCube(1));
    for (const margin of [-0.1, 0.6, Number.NaN]) expect(() => packUVs(m, { margin })).toThrow(RangeError);
    expect(() => packUVs(createCube(1))).toThrow(/no UVs/);
    m.uvs![0][0] = [Number.NaN, 0];
    expect(() => packUVs(m)).toThrow(/non-finite/);
  });
});
