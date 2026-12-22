import { describe, expect, it } from "vitest";
import { createCube, type Vec3 } from "@facet/core";
import { FacetDocument, pickFace, queryFaces, type SceneObject } from "../src";

function cube(over: Partial<SceneObject> = {}): SceneObject {
  return {
    id: "o1",
    name: "Cube",
    mesh: createCube(2),
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    slots: [""],
    ...over,
  };
}

// createCube face order: 0:+z 1:-z 2:+x 3:-x 4:+y 5:-y
describe("queryFaces", () => {
  it("finds the top face by world normal +Y", () => {
    const hits = queryFaces([cube()], { normal: [0, 1, 0] });
    expect(hits).toHaveLength(1);
    expect(hits[0].face).toBe(4);
    expect(hits[0].normal).toEqual([0, 1, 0]);
    expect(hits[0].centroid).toEqual([0, 1, 0]);
    expect(hits[0].area).toBeCloseTo(4);
  });

  it("filters by object, box, area, material and limit", () => {
    const a = cube();
    const b = cube({ id: "o2", position: [10, 0, 0], slots: ["", "m-red"] });
    b.mesh.materialIds[4] = 1;
    expect(queryFaces([a, b], { objectId: "o2" })).toHaveLength(6);
    expect(queryFaces([a, b], { withinBox: { min: [-2, -2, -2], max: [2, 2, 2] } })).toHaveLength(6);
    expect(queryFaces([a], { minArea: 5 })).toHaveLength(0);
    expect(queryFaces([a, b], { materialId: "m-red" })).toEqual([
      expect.objectContaining({ objectId: "o2", face: 4 }),
    ]);
    expect(queryFaces([a], { limit: 2 })).toHaveLength(2);
  });

  it("respects minDot and normalizes the query direction", () => {
    const diag: Vec3 = [0, 1, 1];
    expect(queryFaces([cube()], { normal: diag })).toHaveLength(0); // dot = 0.707 < 0.9
    expect(queryFaces([cube()], { normal: diag, minDot: 0.7 }).map((h) => h.face).sort()).toEqual([0, 4]);
  });

  it("accounts for position, rotation and non-uniform scale", () => {
    // Rotate +90° about Z: local +y face now faces world -x; scale x2 stretches area.
    const obj = cube({ position: [5, 0, 0], rotation: [0, 0, Math.PI / 2], scale: [2, 1, 1] });
    const hits = queryFaces([obj], { normal: [-1, 0, 0] });
    expect(hits).toHaveLength(1);
    expect(hits[0].face).toBe(4);
    expect(hits[0].normal[0]).toBeCloseTo(-1);
    expect(hits[0].centroid[0]).toBeCloseTo(4);
    expect(hits[0].centroid[1]).toBeCloseTo(0);
    expect(hits[0].area).toBeCloseTo(8);
  });
});

describe("pickFace", () => {
  const cam = { position: [0, 0, 10] as Vec3, target: [0, 0, 0] as Vec3, fovDeg: 50, aspect: 1 };

  it("hits the front (+z) face through the centre", () => {
    const hit = pickFace([cube()], cam, { x: 0, y: 0 });
    expect(hit).not.toBeNull();
    expect(hit!.objectId).toBe("o1");
    expect(hit!.face).toBe(0);
    expect(hit!.normal).toEqual([0, 0, 1]);
    expect(hit!.point[2]).toBeCloseTo(1);
    expect(hit!.distance).toBeCloseTo(9);
  });

  it("misses outside the silhouette and returns the nearest object", () => {
    expect(pickFace([cube()], cam, { x: 0.95, y: 0.95 })).toBeNull();
    const near = cube({ id: "near", position: [0, 0, 5] });
    const hit = pickFace([cube(), near], cam, { x: 0, y: 0 });
    expect(hit!.objectId).toBe("near");
    expect(hit!.distance).toBeCloseTo(4);
  });

  it("picks a rotated, translated object correctly", () => {
    // Cube at x=5 rotated +90° about Y: local -x face (3) now faces world +z.
    const obj = cube({ position: [5, 0, 0], rotation: [0, Math.PI / 2, 0] });
    const hit = pickFace([obj], { ...cam, position: [5, 0, 10], target: [5, 0, 0] }, { x: 0, y: 0 });
    expect(hit).not.toBeNull();
    expect(hit!.face).toBe(3);
    expect(hit!.normal[2]).toBeCloseTo(1);
    expect(hit!.point).toEqual([expect.closeTo(5), expect.closeTo(0), expect.closeTo(1)]);
  });

  it("handles a top-down camera (view parallel to +Y)", () => {
    const hit = pickFace([cube()], { position: [0, 10, 0], target: [0, 0, 0], fovDeg: 50, aspect: 1 }, { x: 0, y: 0 });
    expect(hit).not.toBeNull();
    expect(hit!.face).toBe(4);
    expect(hit!.distance).toBeCloseTo(9);
  });
});

describe("executeBatch", () => {
  it("applies atomically with $ref and one undo step", () => {
    const doc = new FacetDocument();
    const res = doc.executeBatch([
      { type: "material.create", name: "Red", baseColor: [1, 0, 0, 1] } as never,
      { type: "object.add", primitive: "cube", name: "Box" } as never,
      { type: "material.assign", objectId: "$1.id", materialId: "$0.id" } as never,
    ]);
    expect(res.ok).toBe(true);
    expect(doc.objects.size).toBe(1);
    expect(doc.undo()).toBe(true);
    expect(doc.objects.size).toBe(0);
    expect(doc.materials.size).toBe(0);
    expect(doc.canUndo).toBe(false);
  });
  it("rolls back everything on failure", () => {
    const doc = new FacetDocument();
    const res = doc.executeBatch([
      { type: "object.add", primitive: "cube", name: "Box" } as never,
      { type: "object.rename", id: "nope", name: "X" } as never,
    ]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.index).toBe(1);
    expect(doc.objects.size).toBe(0);
    expect(doc.canUndo).toBe(false);
  });
});
