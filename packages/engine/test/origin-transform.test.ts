import { describe, expect, it } from "vitest";
import type { Command } from "@facet/protocol";
import type { Vec3 } from "@facet/core";
import { FacetDocument } from "../src";
import { eulerMatrix, mulVec } from "../src/transform";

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

/** World-space vertices computed independently with Math.sin/cos (three.js Euler XYZ = Rx * Ry * Rz). */
function world(doc: FacetDocument, id: string): Vec3[] {
  const o = doc.objects.get(id)!;
  const [x, y, z] = o.rotation;
  const rx = [1, 0, 0, 0, Math.cos(x), -Math.sin(x), 0, Math.sin(x), Math.cos(x)];
  const ry = [Math.cos(y), 0, Math.sin(y), 0, 1, 0, -Math.sin(y), 0, Math.cos(y)];
  const rz = [Math.cos(z), -Math.sin(z), 0, Math.sin(z), Math.cos(z), 0, 0, 0, 1];
  const mul = (a: number[], b: number[]) => {
    const r: number[] = [];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) r.push(a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j]);
    return r;
  };
  const m = mul(mul(rx, ry), rz);
  return o.mesh.positions.map((p) => {
    const s = [p[0] * o.scale[0], p[1] * o.scale[1], p[2] * o.scale[2]];
    return [
      m[0] * s[0] + m[1] * s[1] + m[2] * s[2] + o.position[0],
      m[3] * s[0] + m[4] * s[1] + m[5] * s[2] + o.position[1],
      m[6] * s[0] + m[7] * s[1] + m[8] * s[2] + o.position[2],
    ] as Vec3;
  });
}
const close = (a: Vec3[], b: Vec3[]) => {
  expect(a.length).toBe(b.length);
  a.forEach((p, i) => p.forEach((v, k) => expect(Math.abs(v - b[i][k])).toBeLessThan(1e-9)));
};

/** An off-centre box whose pivot is far from its geometry, placed with rotation and non-uniform scale. */
function setup(scale: Vec3 = [2, 0.5, 3], rotation: Vec3 = [0.3, -0.7, 1.1]) {
  const doc = new FacetDocument();
  const { id } = run(doc, { type: "object.add", primitive: "cube", size: 1, position: [1, 2, 3] })!;
  const oid = id as string;
  // shift the geometry away from the pivot
  const verts = [...doc.objects.get(oid)!.mesh.positions.keys()];
  run(doc, { type: "mesh.translateVertices", id: oid, vertices: verts, delta: [4, 1, -2] });
  run(doc, { type: "object.transform", id: oid, rotation, scale });
  return { doc, id: oid };
}

describe("eulerMatrix", () => {
  it("matches the three.js XYZ convention (Ry(90deg) sends +X to -Z)", () => {
    const v = mulVec(eulerMatrix([0, Math.PI / 2, 0]), [1, 0, 0]);
    expect(v[0]).toBeCloseTo(0, 12);
    expect(v[2]).toBeCloseTo(-1, 12);
  });
});

describe("object.setOrigin", () => {
  it("center: the object looks and sits exactly the same, pivot is the bounding-box centre", () => {
    const { doc, id } = setup();
    const before = world(doc, id);
    const res = run(doc, { type: "object.setOrigin", id, origin: "center" })!;
    expect(res.offset[0]).toBeCloseTo(4, 9);
    close(world(doc, id), before);
    const ps = doc.objects.get(id)!.mesh.positions;
    for (let k = 0; k < 3; k++) {
      const lo = Math.min(...ps.map((p) => p[k]));
      const hi = Math.max(...ps.map((p) => p[k]));
      expect(lo + hi).toBeCloseTo(0, 9);
    }
  });

  it("bottom: lowest local Y becomes 0 and the world shape is unchanged", () => {
    const { doc, id } = setup();
    const before = world(doc, id);
    run(doc, { type: "object.setOrigin", id, origin: "bottom" });
    close(world(doc, id), before);
    expect(Math.min(...doc.objects.get(id)!.mesh.positions.map((p) => p[1]))).toBeCloseTo(0, 9);
  });

  it("is one undo step, redo restores, and is deterministic across documents and save/load", () => {
    const a = setup();
    const b = setup();
    const start = state(a.doc);
    run(a.doc, { type: "object.setOrigin", id: a.id, origin: "center" });
    run(b.doc, { type: "object.setOrigin", id: b.id, origin: "center" });
    const after = state(a.doc);
    expect(after).toBe(state(b.doc));
    expect(state(FacetDocument.fromText(a.doc.serialize()))).toBe(after);
    expect(a.doc.undo()).toBe(true);
    expect(state(a.doc)).toBe(start);
    expect(a.doc.redo()).toBe(true);
    expect(state(a.doc)).toBe(after);
  });

  it("is a no-op without history when the pivot is already there", () => {
    const { doc, id } = setup();
    run(doc, { type: "object.setOrigin", id, origin: "center" });
    const s = state(doc);
    run(doc, { type: "object.setOrigin", id, origin: "center" });
    expect(state(doc)).toBe(s);
    doc.undo(); // reverts the first setOrigin, proving the second added no step
    expect(state(doc)).not.toBe(s);
  });

  it("rejects unknown objects, animated objects and an empty mesh, leaving the document untouched", () => {
    const { doc, id } = setup();
    expect(fail(doc, { type: "object.setOrigin", id: "nope", origin: "center" })).toMatch(/nope/);
    const { id: clipId } = run(doc, { type: "anim.createClip" })!;
    run(doc, { type: "anim.setKey", clipId: clipId as string, objectId: id, channel: "position", time: 0, value: [0, 0, 0] });
    const before = state(doc);
    expect(fail(doc, { type: "object.setOrigin", id, origin: "bottom" })).toMatch(/animated/);
    expect(state(doc)).toBe(before);
    const empty = new FacetDocument();
    const e = run(empty, { type: "object.add", primitive: "cube" })!.id as string;
    run(empty, { type: "mesh.deleteFaces", id: e, faces: [...empty.objects.get(e)!.mesh.faces.keys()] });
    run(empty, { type: "mesh.repair", id: e });
    expect(empty.objects.get(e)!.mesh.vertexCount).toBe(0);
    expect(fail(empty, { type: "object.setOrigin", id: e, origin: "center" })).toMatch(/no vertices/);
  });
});

describe("object.applyTransform", () => {
  it("bakes scale and rotation: same world shape, identity scale and rotation, position kept", () => {
    const { doc, id } = setup();
    const before = world(doc, id);
    const pos = [...doc.objects.get(id)!.position];
    const res = run(doc, { type: "object.applyTransform", id })!;
    expect(res.changed).toBe(true);
    close(world(doc, id), before);
    const o = doc.objects.get(id)!;
    expect(o.scale).toEqual([1, 1, 1]);
    expect(o.rotation).toEqual([0, 0, 0]);
    expect(o.position).toEqual(pos);
  });

  it("includeRotation false bakes scale only and keeps the rotation", () => {
    const { doc, id } = setup();
    const before = world(doc, id);
    run(doc, { type: "object.applyTransform", id, includeRotation: false });
    const o = doc.objects.get(id)!;
    expect(o.scale).toEqual([1, 1, 1]);
    expect(o.rotation).toEqual([0.3, -0.7, 1.1]);
    close(world(doc, id), before);
  });

  it("mirrored scale: shape preserved and winding flipped so normals still point outward", () => {
    const { doc, id } = setup([-1, 1, 1], [0, 0, 0]);
    const before = world(doc, id);
    const faceBefore = doc.objects.get(id)!.mesh.faces.map((f) => [...f]);
    const res = run(doc, { type: "object.applyTransform", id })!;
    expect(res.flippedWinding).toBe(true);
    close(world(doc, id), before);
    expect(doc.objects.get(id)!.mesh.faces).not.toEqual(faceBefore);
    // two negative axes keep winding
    const two = setup([-1, -1, 1], [0, 0, 0]);
    expect(run(two.doc, { type: "object.applyTransform", id: two.id })!.flippedWinding).toBe(false);
  });

  it("undo/redo, determinism and save/load", () => {
    const a = setup();
    const b = setup();
    const start = state(a.doc);
    run(a.doc, { type: "object.applyTransform", id: a.id });
    run(b.doc, { type: "object.applyTransform", id: b.id });
    const after = state(a.doc);
    expect(after).toBe(state(b.doc));
    expect(state(FacetDocument.fromText(a.doc.serialize()))).toBe(after);
    a.doc.undo();
    expect(state(a.doc)).toBe(start);
    a.doc.redo();
    expect(state(a.doc)).toBe(after);
  });

  it("identity transform is a no-op, animated objects and unknown ids are rejected, a batch rolls back atomically", () => {
    const doc = new FacetDocument();
    const id = run(doc, { type: "object.add", primitive: "cube" })!.id as string;
    const s = state(doc);
    expect(run(doc, { type: "object.applyTransform", id })!.changed).toBe(false);
    expect(state(doc)).toBe(s);
    expect(fail(doc, { type: "object.applyTransform", id: "zz" })).toMatch(/zz/);
    const res = doc.executeBatch([
      { type: "object.transform", id, scale: [2, 2, 2] },
      { type: "object.applyTransform", id },
      { type: "object.applyTransform", id: "missing" },
    ]);
    expect(res.ok).toBe(false);
    expect(state(doc)).toBe(s);
    const { id: clipId } = run(doc, { type: "anim.createClip" })!;
    run(doc, { type: "anim.keyObject", clipId: clipId as string, objectId: id, time: 0 });
    run(doc, { type: "object.transform", id, scale: [2, 2, 2] });
    expect(fail(doc, { type: "object.applyTransform", id })).toMatch(/animated/);
  });
});
