import { describe, expect, it } from "vitest";
import { isWatertight } from "@facet/core";
import type { Command } from "@facet/protocol";
import { FacetDocument } from "../src";

function run(doc: FacetDocument, cmd: Command) {
  const res = doc.execute(cmd);
  if (!res.ok) throw new Error(res.error);
  return res.result as Record<string, any> | undefined;
}
const fail = (doc: FacetDocument, cmd: Command) => {
  const res = doc.execute(cmd);
  expect(res.ok).toBe(false);
  return res.ok ? "" : res.error;
};
const state = (doc: FacetDocument) => {
  const file = JSON.parse(doc.serialize());
  delete file.counters;
  return JSON.stringify(file);
};

/** A cube with one face deleted and another flipped. */
function brokenCube() {
  const doc = new FacetDocument();
  const { id } = run(doc, { type: "object.add", primitive: "cube", size: 1 })!;
  run(doc, { type: "mesh.deleteFaces", id: id as string, faces: [4] });
  run(doc, { type: "mesh.flipNormals", id: id as string, faces: [0] });
  return { doc, id: id as string };
}

describe("mesh.repair", () => {
  it("fixes the winding, fills the hole and reports it", () => {
    const { doc, id } = brokenCube();
    const mesh = () => doc.objects.get(id)!.mesh;
    expect(isWatertight(mesh())).toBe(false);
    const res = run(doc, { type: "mesh.repair", id })!;
    expect(res).toMatchObject({ filledHoles: 1, closed: true, changed: true });
    expect(res.flippedFaces).toBeGreaterThan(0);
    expect(isWatertight(mesh())).toBe(true);
    expect(mesh().signedVolume()).toBeCloseTo(1, 9);
  });

  it("options are honoured", () => {
    const { doc, id } = brokenCube();
    const res = run(doc, { type: "mesh.repair", id, maxHoleEdges: 0 })!;
    expect(res.filledHoles).toBe(0);
    expect(res.closed).toBe(false);
    const off = run(doc, { type: "mesh.repair", id, orient: false, maxHoleEdges: 0, removeDegenerate: false, removeDuplicates: false, removeLooseVertices: false })!;
    expect(off.changed).toBe(false);
  });

  it("is one undo step and redo restores the result", () => {
    const { doc, id } = brokenCube();
    const before = state(doc);
    run(doc, { type: "mesh.repair", id });
    const after = state(doc);
    expect(after).not.toBe(before);
    expect(doc.undo()).toBe(true);
    expect(state(doc)).toBe(before);
    expect(doc.redo()).toBe(true);
    expect(state(doc)).toBe(after);
  });

  it("a healthy mesh is a no-op without an undo step", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "sphere" })!;
    const res = run(doc, { type: "mesh.repair", id: id as string })!;
    expect(res.changed).toBe(false);
    expect(doc.undo()).toBe(true); // undoes object.add, so repair pushed nothing
    expect(doc.objects.size).toBe(0);
  });

  it("is deterministic across identical documents and survives save/load", () => {
    const a = brokenCube();
    const b = brokenCube();
    run(a.doc, { type: "mesh.repair", id: a.id });
    run(b.doc, { type: "mesh.repair", id: b.id });
    expect(state(a.doc)).toBe(state(b.doc));
    const loaded = FacetDocument.fromText(a.doc.serialize());
    expect(loaded.objects.get(a.id)!.mesh.faces).toEqual(a.doc.objects.get(a.id)!.mesh.faces);
  });

  it("is atomic inside a batch", () => {
    const { doc, id } = brokenCube();
    const before = state(doc);
    const bad = doc.executeBatch([
      { type: "mesh.repair", id },
      { type: "mesh.repair", id: "nope" },
    ]);
    expect(bad.ok).toBe(false);
    expect(state(doc)).toBe(before);
  });

  it("rejects invalid input without changing the document", () => {
    const { doc, id } = brokenCube();
    const before = state(doc);
    expect(fail(doc, { type: "mesh.repair", id: "nope" })).toContain("Unknown object");
    expect(fail(doc, { type: "mesh.repair", id, maxHoleEdges: -1 })).toContain("maxHoleEdges");
    expect(fail(doc, { type: "mesh.repair", id, maxHoleEdges: 1.5 })).toContain("maxHoleEdges");
    expect(fail(doc, { type: "mesh.repair", id, maxHoleEdges: 2000 })).toContain("maxHoleEdges");
    expect(fail(doc, { type: "mesh.repair", id, orient: "yes" as never })).toContain("orient");
    expect(state(doc)).toBe(before);
  });
});
