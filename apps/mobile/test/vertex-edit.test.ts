import { beforeEach, describe, expect, it } from "vitest";
import { FacetDocument } from "@facet/engine";
import { app, run, select, undo, validateSelection } from "../src/state";
import { worldDeltaToLocal } from "../src/tools";
import { nearestProjectedVertex } from "../src/viewport";
import { hintText } from "../src/hints";

// Gelombang 2: basic vertex (Points) editing. Engine commands already
// existed; these tests pin the new UI-side math and selection rules.

beforeEach(() => {
  app.doc = new FacetDocument();
  app.sync = null;
  app.selectedObject = null;
  app.selectedFaces = new Set();
  app.selectedEdges = new Set();
  app.selectedVertices = new Set();
  app.selectKind = "vertex";
});

function addCube(): string {
  const add = run({ type: "object.add", primitive: "cube", name: "Box" });
  const id = (add as { result: { id: string } }).result.id;
  select(id);
  return id;
}

describe("nearestProjectedVertex", () => {
  const pts = [
    { index: 0, x: 100, y: 100, depth: 5 },
    { index: 1, x: 108, y: 100, depth: 3 },
    { index: 2, x: 200, y: 200, depth: 1 },
  ];
  it("picks the nearest point inside the touch radius", () => {
    expect(nearestProjectedVertex(pts, 103, 100, 30)).toBe(0);
    expect(nearestProjectedVertex(pts, 107, 100, 30)).toBe(1);
  });
  it("returns null outside the radius (tap misses, selection kept)", () => {
    expect(nearestProjectedVertex(pts, 150, 150, 30)).toBeNull();
  });
  it("prefers a vertex of the face under the finger over a nearer back vertex", () => {
    // Vertex 1 is closer on screen but belongs to the back; the hit face
    // owns vertex 0, which must win so stacked points pick the front one.
    expect(nearestProjectedVertex(pts, 107, 100, 30, new Set([0]))).toBe(0);
  });
});

describe("worldDeltaToLocal", () => {
  it("identity transform passes the delta through", () => {
    expect(worldDeltaToLocal([1, 2, 3], [0, 0, 0], [1, 1, 1], "free")).toEqual([1, 2, 3]);
  });
  it("axis lock keeps only the locked world axis", () => {
    expect(worldDeltaToLocal([1, 2, 3], [0, 0, 0], [1, 1, 1], "y")).toEqual([0, 2, 0]);
  });
  it("un-rotates and un-scales: world +Y on a Z-rotated, X-scaled object is local +X/2", () => {
    const d = worldDeltaToLocal([0, 1, 0], [0, 0, Math.PI / 2], [2, 1, 1], "free");
    expect(d[0]).toBeCloseTo(0.5, 9);
    expect(d[1]).toBeCloseTo(0, 9);
    expect(d[2]).toBeCloseTo(0, 9);
  });
});

describe("vertex selection rules", () => {
  it("translateVertices moves points, keeps selection, one Undo restores", () => {
    const id = addCube();
    const obj = app.doc.objects.get(id)!;
    const before = [...obj.mesh.positions[0]];
    app.selectedVertices = new Set([0]);
    const res = run({ type: "mesh.translateVertices", id, vertices: [0], delta: [0.25, 0, 0] });
    expect(res.ok).toBe(true);
    expect(app.doc.objects.get(id)!.mesh.positions[0][0]).toBeCloseTo(before[0] + 0.25, 9);
    expect(app.selectedVertices).toEqual(new Set([0]));
    undo();
    expect(app.doc.objects.get(id)!.mesh.positions[0]).toEqual(before);
  });

  it("proportionalTranslate keeps selection; topology ops clear it", () => {
    const id = addCube();
    app.selectedVertices = new Set([0]);
    const res = run({
      type: "mesh.proportionalTranslate",
      id,
      vertices: [0],
      delta: [0, 0.2, 0],
      radius: 1,
      falloff: "smooth",
    });
    expect(res.ok).toBe(true);
    expect(app.selectedVertices).toEqual(new Set([0]));
    run({ type: "mesh.subdivide", id });
    expect(app.selectedVertices.size).toBe(0);
  });

  it("validateSelection drops out-of-range vertex indices", () => {
    addCube();
    app.selectedVertices = new Set([0, 9999]);
    validateSelection();
    expect(app.selectedVertices).toEqual(new Set([0]));
  });

  it("selecting another object clears vertex selection", () => {
    addCube();
    app.selectedVertices = new Set([0, 1]);
    select(null);
    expect(app.selectedVertices.size).toBe(0);
  });
});

describe("vertex hint", () => {
  it("fits the pill and says how to move a point", () => {
    const text = hintText("edit", true, true, "Box", true, false, "vertex");
    expect(text.length).toBeLessThanOrEqual(72);
    expect(text).toContain("drag a point");
  });
});
