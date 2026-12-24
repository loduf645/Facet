import { describe, expect, it } from "vitest";
import { isWatertight } from "@facet/core";
import type { Command } from "@facet/protocol";
import { FacetDocument, alignAxisToNormal, applyTransform } from "../src";

function run(doc: FacetDocument, cmd: Command) {
  const res = doc.execute(cmd);
  if (!res.ok) throw new Error(res.error);
  return res.result as Record<string, any> | undefined;
}

describe("modeling core", () => {
  it("mesh.bevelEdges bevels through the command path and undoes", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cube", size: 2 })!;
    const mesh = doc.objects.get(id)!.mesh;
    const edges: [number, number][] = [];
    const seen = new Set<string>();
    for (const face of mesh.faces) for (let i = 0; i < face.length; i++) {
      const a = face[i], b = face[(i + 1) % face.length];
      const k = a < b ? `${a}:${b}` : `${b}:${a}`;
      if (!seen.has(k)) { seen.add(k); edges.push([a, b]); }
    }
    run(doc, { type: "mesh.bevelEdges", id, edges, width: 0.25, segments: 2 });
    expect(isWatertight(doc.objects.get(id)!.mesh)).toBe(true);
    expect(doc.objects.get(id)!.mesh.faceCount).toBe(6 + 24 + 8);
    doc.undo();
    expect(doc.objects.get(id)!.mesh.faceCount).toBe(6);
  });

  it("placeOnSurface snaps origin and aligns +Y to the normal", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cone", position: [5, 5, 5] })!;
    const res = run(doc, { type: "object.placeOnSurface", id, point: [1, 2, 3], normal: [0, 0, 2], offset: 0.5 })!;
    expect(res.position).toEqual([1, 2, 3.5]);
    const up = applyTransform([0, 1, 0], [0, 0, 0], res.rotation, [1, 1, 1]);
    expect(up[0]).toBeCloseTo(0); expect(up[1]).toBeCloseTo(0); expect(up[2]).toBeCloseTo(1);
    doc.undo();
    expect(doc.objects.get(id)!.position).toEqual([5, 5, 5]);
  });

  it("alignAxisToNormal handles opposite and diagonal normals", () => {
    for (const n of [[0, -1, 0], [1, 1, 1], [-0.5, 0.25, 0.8]] as const) {
      const len = Math.hypot(...n);
      const unit = n.map((v) => v / len) as [number, number, number];
      const r = alignAxisToNormal([0, 1, 0], unit);
      const up = applyTransform([0, 1, 0], [0, 0, 0], r, [1, 1, 1]);
      up.forEach((v, i) => expect(v).toBeCloseTo(unit[i], 5));
    }
  });

  it("live mirror follows source edits, delete and undo", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cube", size: 1, position: [2, 0, 0] })!;
    const { id: mirrorId } = run(doc, { type: "object.mirror", id, axis: "x", live: true })!;
    expect(doc.objects.get(mirrorId)!.position[0]).toBe(-2);
    run(doc, { type: "object.transform", id, position: [3, 1, 0] });
    expect(doc.objects.get(mirrorId)!.position).toEqual([-3, 1, 0]);
    run(doc, { type: "mesh.subdivide", id, smooth: true });
    expect(doc.objects.get(mirrorId)!.mesh.faceCount).toBe(doc.objects.get(id)!.mesh.faceCount);
    // Serialize/load keeps the link.
    const loaded = FacetDocument.fromText(doc.serialize());
    expect(loaded.objects.get(mirrorId)!.mirrorOf?.sourceId).toBe(id);
    // Deleting the source removes the copy; undo brings both back.
    run(doc, { type: "object.delete", id });
    expect(doc.objects.size).toBe(0);
    doc.undo();
    expect(doc.objects.size).toBe(2);
    expect(doc.objects.get(mirrorId)!.position).toEqual([-3, 1, 0]);
  });

  it("transform/place on a live mirror copy are rejected, not silently ignored", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cube", size: 1, position: [2, 0, 0] })!;
    const { id: mirrorId } = run(doc, { type: "object.mirror", id, axis: "x", live: true })!;
    expect(doc.execute({ type: "object.transform", id: mirrorId, position: [9, 9, 9] }).ok).toBe(false);
    expect(doc.execute({ type: "object.placeOnSurface", id: mirrorId, point: [0, 0, 0], normal: [0, 1, 0] }).ok).toBe(false);
    expect(doc.objects.get(mirrorId)!.position).toEqual([-2, 0, 0]);
  });

  it("mirror apply merges mirrored geometry into one watertight object", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cube", size: 1, position: [1, 0, 0] })!;
    const res = run(doc, { type: "object.mirror", id, axis: "x", apply: true })!;
    expect(res.applied).toBe(true);
    expect(doc.objects.size).toBe(1);
    const mesh = doc.objects.get(id)!.mesh;
    expect(mesh.faceCount).toBe(12);
    expect(mesh.signedVolume()).toBeCloseTo(2, 5);
    doc.undo();
    expect(doc.objects.get(id)!.mesh.faceCount).toBe(6);
  });

  it("renderOrder survives serialize/load", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cube" })!;
    run(doc, { type: "object.transform", id, renderOrder: 5 });
    const loaded = FacetDocument.fromText(doc.serialize());
    expect(loaded.objects.get(id)!.renderOrder).toBe(5);
  });
});
