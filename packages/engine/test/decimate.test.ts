import { describe, expect, it } from "vitest";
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
const tris = (doc: FacetDocument, id: string) => doc.objects.get(id)!.mesh.faces.reduce((n, f) => n + f.length - 2, 0);

function sphereDoc() {
  const doc = new FacetDocument();
  const { id } = run(doc, { type: "object.add", primitive: "sphere", radius: 1, segments: 48, rings: 24 })!;
  return { doc, id: id as string };
}

describe("mesh.decimate", () => {
  it("reduces to the budget and reports before/after", () => {
    const { doc, id } = sphereDoc();
    const start = tris(doc, id);
    const res = run(doc, { type: "mesh.decimate", id, targetTriangles: 400 })!;
    expect(res.before.triangles).toBe(start);
    expect(res.after.triangles).toBe(tris(doc, id));
    expect(res.after.triangles).toBeLessThanOrEqual(400);
    expect(res.reachedTarget).toBe(true);
  });

  it("ratio works and protectBoundary is accepted", () => {
    const { doc, id } = sphereDoc();
    const start = tris(doc, id);
    run(doc, { type: "mesh.decimate", id, ratio: 0.3, protectBoundary: false });
    expect(tris(doc, id)).toBeLessThanOrEqual(Math.floor(start * 0.3));
  });

  it("is one undo step and redo restores the result", () => {
    const { doc, id } = sphereDoc();
    const before = state(doc);
    run(doc, { type: "mesh.decimate", id, ratio: 0.25 });
    const after = state(doc);
    expect(after).not.toBe(before);
    expect(doc.undo()).toBe(true);
    expect(state(doc)).toBe(before);
    expect(doc.redo()).toBe(true);
    expect(state(doc)).toBe(after);
  });

  it("is deterministic across identical documents and survives save/load", () => {
    const a = sphereDoc();
    const b = sphereDoc();
    for (const d of [a, b]) run(d.doc, { type: "mesh.decimate", id: d.id, targetTriangles: 300 });
    expect(state(a.doc)).toBe(state(b.doc));
    const loaded = FacetDocument.fromText(a.doc.serialize());
    expect(loaded.objects.get(a.id)!.mesh.faces).toEqual(a.doc.objects.get(a.id)!.mesh.faces);
  });

  it("within-budget meshes are left alone and add no undo step", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cube", size: 1 })!;
    const res = run(doc, { type: "mesh.decimate", id: id as string, targetTriangles: 100 })!;
    expect(res.reachedTarget).toBe(true);
    expect(res.after.triangles).toBe(12);
    expect(doc.undo()).toBe(true); // undoes object.add, so the decimate pushed nothing
    expect(doc.objects.size).toBe(0);
  });

  it("an unreachable budget still succeeds and says so", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cube", size: 1 })!;
    const res = run(doc, { type: "mesh.decimate", id: id as string, targetTriangles: 4 })!;
    expect(res.reachedTarget).toBe(false);
  });

  it("is atomic inside a batch", () => {
    const { doc, id } = sphereDoc();
    const before = state(doc);
    const bad = doc.executeBatch([
      { type: "mesh.decimate", id, ratio: 0.5 },
      { type: "mesh.decimate", id: "nope", ratio: 0.5 },
    ]);
    expect(bad.ok).toBe(false);
    expect(state(doc)).toBe(before);
  });

  it("rejects invalid input without changing the document", () => {
    const { doc, id } = sphereDoc();
    const before = state(doc);
    expect(fail(doc, { type: "mesh.decimate", id: "nope", ratio: 0.5 })).toContain("Unknown object");
    expect(fail(doc, { type: "mesh.decimate", id })).toContain("exactly one");
    expect(fail(doc, { type: "mesh.decimate", id, ratio: 0.5, targetTriangles: 10 })).toContain("exactly one");
    expect(fail(doc, { type: "mesh.decimate", id, targetTriangles: 0 })).toContain("targetTriangles");
    expect(fail(doc, { type: "mesh.decimate", id, targetTriangles: 2.5 })).toContain("targetTriangles");
    expect(fail(doc, { type: "mesh.decimate", id, ratio: 0 })).toContain("ratio");
    expect(fail(doc, { type: "mesh.decimate", id, ratio: 2 })).toContain("ratio");
    expect(state(doc)).toBe(before);
  });
});
