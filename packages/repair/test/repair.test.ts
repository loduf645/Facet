import { describe, expect, it } from "vitest";
import { EditMesh, createCube, createPlane, createUVSphere, deleteFaces, flipFaces, isWatertight } from "@facet/core";
import { repairMesh } from "../src";

const snapshot = (m: EditMesh) => JSON.stringify(m.toJSON());

describe("orientation", () => {
  it("fixes a single flipped face on a closed cube", () => {
    const bad = flipFaces(createCube(1), [2]);
    expect(isWatertight(bad)).toBe(false);
    const { mesh, report } = repairMesh(bad);
    expect(report.flippedFaces).toBe(1);
    expect(report.closed).toBe(true);
    expect(isWatertight(mesh)).toBe(true);
    expect(mesh.signedVolume()).toBeCloseTo(1, 9);
  });

  it("turns an inside-out closed mesh outward", () => {
    const inside = flipFaces(createUVSphere(1, 16, 8));
    expect(inside.signedVolume()).toBeLessThan(0);
    const { mesh, report } = repairMesh(inside);
    expect(report.flippedFaces).toBe(inside.faceCount);
    expect(mesh.signedVolume()).toBeGreaterThan(0);
    expect(isWatertight(mesh)).toBe(true);
  });

  it("makes an open surface consistent without flipping it wholesale", () => {
    const plane = createPlane(2, 4);
    const bad = flipFaces(plane, [3, 7]);
    const { mesh, report } = repairMesh(bad);
    expect(report.flippedFaces).toBe(2);
    expect(report.nonOrientablePieces).toBe(0);
    expect(mesh.faces.every((f, i) => f.join() === plane.faces[i].join())).toBe(true);
  });

  it("follows the majority on open pieces, even when the first face is the odd one out", () => {
    const plane = createPlane(2, 4);
    const { mesh, report } = repairMesh(flipFaces(plane, [0]));
    expect(report.flippedFaces).toBe(1);
    expect(mesh.faces[0].join()).toBe(plane.faces[0].join());
  });

  it("orients separate pieces independently", () => {
    const a = createCube(1);
    const b = flipFaces(createCube(1));
    const merged = new EditMesh(
      [...a.positions, ...b.positions.map((p): [number, number, number] => [p[0] + 5, p[1], p[2]])],
      [...a.faces, ...b.faces.map((f) => f.map((v) => v + 8))],
    );
    const { mesh, report } = repairMesh(merged);
    expect(report.flippedFaces).toBe(6);
    expect(mesh.signedVolume()).toBeCloseTo(2, 9);
  });

  it("keeps UVs aligned with flipped faces", () => {
    const m = createCube(1);
    m.uvs = m.faces.map((face) => face.map((_, i): [number, number] => [i, i]));
    const bad = flipFaces(m, [0]);
    const { mesh } = repairMesh(bad);
    expect(mesh.uvs).not.toBeNull();
    expect(mesh.uvs![0].length).toBe(mesh.faces[0].length);
    expect(mesh.uvs!.length).toBe(mesh.faceCount);
  });

  it("leaves a non-orientable piece (Moebius band) untouched and reports it", () => {
    const pos: [number, number, number][] = [0, 1, 2, 3, 4].map((i) => [Math.cos((i * 2 * Math.PI) / 5), Math.sin((i * 2 * Math.PI) / 5), i % 2 ? 0.3 : 0]);
    const faces = [0, 1, 2, 3, 4].map((i) => [i, (i + 1) % 5, (i + 2) % 5]);
    const m = new EditMesh(pos, faces);
    const { mesh, report } = repairMesh(m, { maxHoleEdges: 0 });
    expect(report.nonOrientablePieces).toBe(1);
    expect(report.flippedFaces).toBe(0);
    expect(mesh.faces).toEqual(faces);
  });
});

describe("cleanup", () => {
  it("removes degenerate faces (repeated vertex, zero area)", () => {
    const m = new EditMesh([[0, 0, 0], [1, 0, 0], [0, 1, 0], [2, 0, 0]], [[0, 1, 2], [0, 0, 1], [0, 1, 3]]);
    const { mesh, report } = repairMesh(m);
    expect(report.removedDegenerateFaces).toBe(2);
    expect(mesh.faceCount).toBe(1);
    expect(report.removedVertices).toBe(1);
    expect(mesh.vertexCount).toBe(3);
  });

  it("removes duplicate and back-to-back duplicate faces, keeping the first", () => {
    const cube = createCube(1);
    const dup = new EditMesh(cube.positions, [...cube.faces, [...cube.faces[0]], [...cube.faces[1]].reverse()]);
    const { mesh, report } = repairMesh(dup);
    expect(report.removedDuplicateFaces).toBe(2);
    expect(mesh.faceCount).toBe(6);
    expect(report.closed).toBe(true);
  });

  it("removes loose vertices and keeps material ids aligned", () => {
    const m = createPlane(2, 2);
    m.positions.push([9, 9, 9]);
    m.materialIds = m.faces.map((_, f) => f % 2);
    const { mesh, report } = repairMesh(m);
    expect(report.removedVertices).toBe(1);
    expect(mesh.materialIds).toEqual(m.materialIds);
  });

  it("options turn steps off", () => {
    const m = new EditMesh([[0, 0, 0], [1, 0, 0], [0, 1, 0]], [[0, 1, 2], [0, 0, 1]]);
    const r = repairMesh(m, { removeDegenerate: false, removeDuplicates: false, orient: false, maxHoleEdges: 0, removeLooseVertices: false });
    expect(r.report.changed).toBe(false);
    expect(snapshot(r.mesh)).toBe(snapshot(m));
  });
});

describe("hole filling", () => {
  it("fills a missing quad on a cube so it is watertight again", () => {
    const holed = deleteFaces(createCube(1), [4]);
    expect(isWatertight(holed)).toBe(false);
    const { mesh, report } = repairMesh(holed);
    expect(report.filledHoles).toBe(1);
    expect(report.closed).toBe(true);
    expect(isWatertight(mesh)).toBe(true);
    expect(mesh.signedVolume()).toBeCloseTo(1, 9);
  });

  it("a flipped face plus a hole still ends up closed and outward", () => {
    const { mesh, report } = repairMesh(flipFaces(deleteFaces(createCube(1), [1]), [0]));
    expect(report.closed).toBe(true);
    expect(mesh.signedVolume()).toBeCloseTo(1, 9);
  });

  it("fills a hole in a sphere and gives the new face the neighbour's material", () => {
    const s = createUVSphere(1, 12, 8);
    s.materialIds = s.faces.map(() => 3);
    const holed = deleteFaces(s, [20]);
    const { mesh, report } = repairMesh(holed);
    expect(report.filledHoles).toBe(1);
    expect(mesh.materialIds[mesh.faceCount - 1]).toBe(3);
    expect(isWatertight(mesh)).toBe(true);
  });

  it("leaves holes larger than maxHoleEdges, and an open plane's outer border", () => {
    const cube = deleteFaces(createCube(1), [4]); // 4-edge hole
    const small = repairMesh(cube, { maxHoleEdges: 3 });
    expect(small.report.filledHoles).toBe(0);
    expect(small.report.openEdges).toBe(4);
    const plane = repairMesh(createPlane(2, 4), { maxHoleEdges: 8 });
    expect(plane.report.filledHoles).toBe(0); // 16-edge outer border exceeds the limit
  });

  it("never caps the border of an open sheet, even with a large limit (it looks intentional)", () => {
    const r = repairMesh(createPlane(2, 2), { maxHoleEdges: 64 });
    expect(r.report.filledHoles).toBe(0);
    expect(r.mesh.faceCount).toBe(4);
    const tri = repairMesh(new EditMesh([[0, 0, 0], [1, 0, 0], [0, 1, 0]], [[0, 1, 2]]), { maxHoleEdges: 64 });
    expect(tri.mesh.faceCount).toBe(1);
  });
});

describe("general behaviour", () => {
  it("is a no-op on a healthy closed mesh and idempotent after repair", () => {
    const sphere = createUVSphere(1, 16, 8);
    const first = repairMesh(sphere);
    expect(first.report.changed).toBe(false);
    expect(snapshot(first.mesh)).toBe(snapshot(sphere));
    const messy = flipFaces(deleteFaces(createCube(1), [1]), [0]);
    const once = repairMesh(messy);
    const twice = repairMesh(once.mesh);
    expect(twice.report.changed).toBe(false);
    expect(snapshot(twice.mesh)).toBe(snapshot(once.mesh));
  });

  it("never mutates the input and is deterministic", () => {
    const bad = flipFaces(deleteFaces(createUVSphere(1, 12, 8), [5]), [1, 2]);
    const before = snapshot(bad);
    const a = repairMesh(bad);
    const b = repairMesh(bad);
    expect(snapshot(bad)).toBe(before);
    expect(snapshot(a.mesh)).toBe(snapshot(b.mesh));
    expect(a.report).toEqual(b.report);
  });

  it("handles an empty mesh", () => {
    const r = repairMesh(new EditMesh([], []));
    expect(r.report.changed).toBe(false);
    expect(r.report.closed).toBe(false);
  });

  it("rejects bad options and malformed meshes", () => {
    const cube = createCube(1);
    for (const n of [-1, 1.5, 2000, Number.NaN]) expect(() => repairMesh(cube, { maxHoleEdges: n })).toThrow(RangeError);
    expect(() => repairMesh(new EditMesh([[0, 0, 0], [1, 0, 0], [0, 1, 0]], [[0, 1, 7]]))).toThrow(/invalid vertex/);
    expect(() => repairMesh(new EditMesh([[0, 0, 0], [1, 0, 0]], [[0, 1]]))).toThrow(/fewer than 3/);
    expect(() => repairMesh(new EditMesh([[0, 0, 0], [Number.NaN, 0, 0], [0, 1, 0]], [[0, 1, 2]]))).toThrow(/non-finite/);
  });
});
