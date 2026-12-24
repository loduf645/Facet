import { describe, expect, it } from "vitest";
import { EditMesh } from "@facet/core";
import type { Command } from "@facet/protocol";
import { FacetDocument } from "../src";

function run(doc: FacetDocument, cmd: Command) {
  const res = doc.execute(cmd);
  if (!res.ok) throw new Error(res.error);
  return res.result as Record<string, any> | undefined;
}

function cubeDoc() {
  const doc = new FacetDocument();
  const { id } = run(doc, { type: "object.add", primitive: "cube", size: 2 })!;
  return { doc, id: id as string };
}

describe("P0 audit blockers (engine/protocol)", () => {
  it("rejects zero scale on add, transform and anim keys", () => {
    const { doc, id } = cubeDoc();
    expect(doc.execute({ type: "object.add", primitive: "cube", scale: [0, 1, 1] }).ok).toBe(false);
    expect(doc.execute({ type: "object.transform", id, scale: [0, 1, 1] }).ok).toBe(false);
    expect(doc.objects.get(id)!.scale).toEqual([1, 1, 1]);
    const clip = run(doc, { type: "anim.createClip" })!.id as string;
    expect(doc.execute({ type: "anim.setKey", clipId: clip, objectId: id, channel: "scale", time: 0, value: [1, 0, 1] }).ok).toBe(false);
    expect(
      doc.execute({ type: "anim.setKeys", clipId: clip, keys: [{ objectId: id, channel: "scale", time: 0, value: [0, 1, 1] }] }).ok,
    ).toBe(false);
  });

  it("caps coordinate magnitude and weld distance so grid loops terminate", () => {
    const { doc, id } = cubeDoc();
    expect(
      doc.execute({
        type: "sculpt.stroke",
        id,
        dabs: [{ point: [1e308, 0, 0], normal: [0, 1, 0] }],
        brush: { type: "draw", radius: 1, strength: 0.5 },
      }).ok,
    ).toBe(false);
    expect(doc.execute({ type: "mesh.weld", id, distance: 1e-12 }).ok).toBe(false);
    expect(doc.execute({ type: "object.transform", id, position: [1e308, 0, 0] }).ok).toBe(false);
    expect(doc.execute({ type: "object.duplicate", id, offset: [1e308, 0, 0] }).ok).toBe(false);
    // ordinary large-but-sane values still work
    expect(doc.execute({ type: "object.transform", id, position: [1000, 0, 0] }).ok).toBe(true);
  });

  it("rejects chained live mirrors and edits aimed at a live mirror copy", () => {
    const { doc, id } = cubeDoc();
    const copy = run(doc, { type: "object.mirror", id, axis: "x", live: true })!.id as string;
    expect(doc.execute({ type: "object.mirror", id: copy, axis: "y", live: true }).ok).toBe(false);
    expect(doc.execute({ type: "object.mirror", id: copy, axis: "y", apply: true }).ok).toBe(false);
    // a plain snapshot copy of the copy is still allowed
    expect(doc.execute({ type: "object.mirror", id: copy, axis: "y" }).ok).toBe(true);

    const facesBefore = doc.objects.get(copy)!.mesh.faceCount;
    expect(doc.execute({ type: "mesh.deleteFaces", id: copy, faces: [0] }).ok).toBe(false);
    expect(doc.execute({ type: "object.setOrigin", id: copy, origin: "center" }).ok).toBe(false);
    expect(doc.execute({ type: "uv.unwrap", id: copy, method: "box" }).ok).toBe(false);
    const mat = run(doc, { type: "material.create", name: "Red" })!.id as string;
    expect(doc.execute({ type: "material.assign", objectId: copy, materialId: mat }).ok).toBe(false);
    expect(doc.objects.get(copy)!.mesh.faceCount).toBe(facesBefore);

    // delete + undo of the source still restores the direct copy
    run(doc, { type: "object.delete", id });
    expect(doc.objects.has(copy)).toBe(false);
    expect(doc.undo()).toBe(true);
    expect(doc.objects.has(id)).toBe(true);
    expect(doc.objects.has(copy)).toBe(true);
  });

  it("importObjects rejects non-finite meshes before touching the document", () => {
    const { doc } = cubeDoc();
    const before = doc.objects.size;
    const bad = new EditMesh(
      [
        [0, 0, 0],
        [1, 0, 0],
        [Number.NaN, 1, 0],
      ],
      [[0, 1, 2]],
    );
    expect(() =>
      doc.importObjects([{ name: "Bad", mesh: bad, materials: [{ name: "d", baseColor: [1, 1, 1, 1], metallic: 0, roughness: 0.5 }] }]),
    ).toThrow(/non-finite/);
    expect(doc.objects.size).toBe(before);
  });
});
