import { describe, expect, it } from "vitest";
import { isWatertight } from "@facet/core";
import { FacetDocument } from "../src/document";

function twoCubes() {
  const doc = new FacetDocument();
  const a = (doc.execute({ type: "object.add", primitive: "cube", size: 2, name: "A" }) as { result: { id: string } }).result.id;
  const b = (doc.execute({ type: "object.add", primitive: "cube", size: 2, name: "B", position: [1, 0, 0] }) as { result: { id: string } }).result.id;
  return { doc, a, b };
}

describe("boolean + groups", () => {
  it("subtract consumes the other object, stays watertight, one undo restores both", () => {
    const { doc, a, b } = twoCubes();
    const res = doc.execute({ type: "object.boolean", id: a, otherId: b, op: "subtract" });
    expect(res.ok).toBe(true);
    expect(doc.objects.has(b)).toBe(false);
    const mesh = doc.objects.get(a)!.mesh;
    expect(isWatertight(mesh)).toBe(true);
    expect(mesh.signedVolume()).toBeCloseTo(4, 5);
    expect(doc.undo()).toBe(true);
    expect(doc.objects.has(b)).toBe(true);
    expect(doc.objects.get(a)!.mesh.faceCount).toBe(6);
    expect(doc.redo()).toBe(true);
    expect(doc.objects.has(b)).toBe(false);
  });

  it("union with keepOther and transformed/rotated inputs", () => {
    const { doc, a, b } = twoCubes();
    doc.execute({ type: "object.transform", id: b, rotation: [0, 0, Math.PI / 4], position: [1.2, 0, 0] });
    const res = doc.execute({ type: "object.boolean", id: a, otherId: b, op: "union", keepOther: true });
    expect(res.ok).toBe(true);
    expect(doc.objects.has(b)).toBe(true);
    expect(isWatertight(doc.objects.get(a)!.mesh)).toBe(true);
    expect(doc.objects.get(a)!.mesh.signedVolume()).toBeGreaterThan(8);
  });

  it("rejects open meshes and empty results without changing the scene", () => {
    const doc = new FacetDocument();
    const a = (doc.execute({ type: "object.add", primitive: "cube", size: 2 }) as { result: { id: string } }).result.id;
    const plane = (doc.execute({ type: "object.add", primitive: "plane", size: 2 }) as { result: { id: string } }).result.id;
    const before = doc.serialize();
    const open = doc.execute({ type: "object.boolean", id: a, otherId: plane, op: "subtract" });
    expect(open.ok).toBe(false);
    if (!open.ok) expect(open.error).toMatch(/watertight/);
    const far = (doc.execute({ type: "object.add", primitive: "cube", size: 1, position: [10, 0, 0] }) as { result: { id: string } }).result.id;
    const empty = doc.execute({ type: "object.boolean", id: a, otherId: far, op: "intersect" });
    expect(empty.ok).toBe(false);
    expect(doc.objects.size).toBe(3);
    expect(doc.objects.get(a)!.mesh.faceCount).toBe(6);
    expect(before).toContain('"Cube"');
  });

  it("groups: create/setObjects/delete with undo, stats, serialize round-trip", () => {
    const { doc, a, b } = twoCubes();
    const g = (doc.execute({ type: "group.create", name: "Pair", objectIds: [a, b, a] }) as { result: { id: string } }).result.id;
    let stats = doc.groupStats();
    expect(stats).toHaveLength(1);
    expect(stats[0].objectCount).toBe(2);
    expect(stats[0].triangles).toBe(24);
    expect(stats[0].bounds!.max[0]).toBeCloseTo(2, 6);
    doc.execute({ type: "group.setObjects", id: g, objectIds: [a], name: "Solo" });
    stats = doc.groupStats();
    expect(stats[0].name).toBe("Solo");
    expect(stats[0].objectCount).toBe(1);
    const restored = FacetDocument.fromText(doc.serialize());
    expect(restored.groupStats()[0].name).toBe("Solo");
    expect(restored.describe().groups).toHaveLength(1);
    doc.execute({ type: "group.delete", id: g });
    expect(doc.groupStats()).toHaveLength(0);
    doc.undo();
    expect(doc.groupStats()).toHaveLength(1);
    // Deleting a member leaves the group valid with the rest.
    doc.execute({ type: "object.delete", id: a });
    expect(doc.groupStats()[0].objectCount).toBe(0);
    doc.undo();
    expect(doc.groupStats()[0].objectCount).toBe(1);
  });
});
