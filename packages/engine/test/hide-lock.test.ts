import { describe, expect, it } from "vitest";
import { FacetDocument } from "../src/document";

// Gelombang 3: hide/lock semantics. Hidden = not exported, stays in scene.
// Locked = editing commands rejected in the engine (UI and MCP alike);
// rename/hide/unlock/duplicate stay allowed and copies start unlocked.

function docWithCube(): { doc: FacetDocument; id: string } {
  const doc = new FacetDocument();
  const res = doc.execute({ type: "object.add", primitive: "cube", name: "Box" });
  if (!res.ok) throw new Error(res.error);
  return { doc, id: (res.result as { id: string }).id };
}

describe("hide", () => {
  it("hidden objects are excluded from export but stay in the scene", () => {
    const { doc, id } = docWithCube();
    expect(doc.execute({ type: "object.setVisible", id, visible: false }).ok).toBe(true);
    expect(doc.objects.get(id)?.visible).toBe(false);
    expect(doc.toExportObjects()).toHaveLength(0);
    expect(doc.toExportObjects([id])).toHaveLength(0);
    doc.undo();
    expect(doc.objects.get(id)?.visible).toBeUndefined();
    expect(doc.toExportObjects()).toHaveLength(1);
  });

  it("serializes only when hidden and round-trips; old files load visible", () => {
    const { doc, id } = docWithCube();
    expect(doc.serialize()).not.toContain('"visible"');
    doc.execute({ type: "object.setVisible", id, visible: false });
    const text = doc.serialize();
    expect(text).toContain('"visible":false');
    const loaded = FacetDocument.fromText(text);
    expect(loaded.objects.get(id)?.visible).toBe(false);
  });

  it("duplicate of a hidden object starts visible", () => {
    const { doc, id } = docWithCube();
    doc.execute({ type: "object.setVisible", id, visible: false });
    const res = doc.execute({ type: "object.duplicate", id });
    if (!res.ok) throw new Error(res.error);
    const copyId = (res.result as { id: string }).id;
    expect(doc.objects.get(copyId)?.visible).toBeUndefined();
    expect(doc.toExportObjects()).toHaveLength(1);
  });
});

describe("lock", () => {
  it("rejects transform/mesh/delete while locked, allows rename/hide/unlock", () => {
    const { doc, id } = docWithCube();
    expect(doc.execute({ type: "object.setLocked", id, locked: true }).ok).toBe(true);
    expect(doc.execute({ type: "object.transform", id, position: [1, 0, 0] }).ok).toBe(false);
    expect(doc.execute({ type: "mesh.subdivide", id }).ok).toBe(false);
    expect(doc.execute({ type: "mesh.translateVertices", id, vertices: [0], delta: [1, 0, 0] }).ok).toBe(false);
    expect(doc.execute({ type: "object.delete", id }).ok).toBe(false);
    expect(doc.execute({ type: "object.rename", id, name: "Locked box" }).ok).toBe(true);
    expect(doc.execute({ type: "object.setVisible", id, visible: false }).ok).toBe(true);
    expect(doc.execute({ type: "object.setLocked", id, locked: false }).ok).toBe(true);
    expect(doc.execute({ type: "object.transform", id, position: [1, 0, 0] }).ok).toBe(true);
  });

  it("boolean with a locked partner is rejected", () => {
    const { doc, id } = docWithCube();
    const other = doc.execute({ type: "object.add", primitive: "cube", name: "Other" });
    if (!other.ok) throw new Error(other.error);
    const otherId = (other.result as { id: string }).id;
    doc.execute({ type: "object.setLocked", id: otherId, locked: true });
    expect(doc.execute({ type: "object.boolean", id, otherId, op: "union" }).ok).toBe(false);
  });

  it("duplicate of a locked object starts unlocked; lock round-trips", () => {
    const { doc, id } = docWithCube();
    doc.execute({ type: "object.setLocked", id, locked: true });
    const res = doc.execute({ type: "object.duplicate", id });
    if (!res.ok) throw new Error(res.error);
    const copyId = (res.result as { id: string }).id;
    expect(doc.objects.get(copyId)?.locked).toBeUndefined();
    const loaded = FacetDocument.fromText(doc.serialize());
    expect(loaded.objects.get(id)?.locked).toBe(true);
    expect(loaded.objects.get(copyId)?.locked).toBeUndefined();
  });

  it("lock also covers material, texture and animation lanes", () => {
    const { doc, id } = docWithCube();
    const mat = doc.execute({ type: "material.create", name: "Paint", baseColor: [1, 0, 0, 1] });
    if (!mat.ok) throw new Error(mat.error);
    const matId = (mat.result as { id: string }).id;
    expect(doc.execute({ type: "material.assign", objectId: id, materialId: matId }).ok).toBe(true);
    const tex = doc.execute({ type: "texture.create", width: 16, height: 16 });
    if (!tex.ok) throw new Error(tex.error);
    const texId = (tex.result as { id: string }).id;
    expect(doc.execute({ type: "material.setTexture", materialId: matId, textureId: texId }).ok).toBe(true);
    const clip = doc.execute({ type: "anim.createClip", name: "Move", duration: 2 });
    if (!clip.ok) throw new Error(clip.error);
    const clipId = (clip.result as { id: string }).id;
    expect(doc.execute({ type: "anim.setKey", clipId, objectId: id, channel: "position", time: 0, value: [0, 0, 0] }).ok).toBe(true);
    expect(doc.execute({ type: "anim.setKey", clipId, objectId: id, channel: "position", time: 1, value: [5, 0, 0] }).ok).toBe(true);

    doc.execute({ type: "object.setLocked", id, locked: true });
    // Shared-resource commands carry no object id; the lock must still hold.
    expect(doc.execute({ type: "material.update", id: matId, baseColor: [0, 1, 0, 1] }).ok).toBe(false);
    expect(doc.execute({ type: "material.setTexture", materialId: matId, textureId: null }).ok).toBe(false);
    expect(doc.execute({ type: "texture.fill", textureId: texId, color: [0, 255, 0, 255] }).ok).toBe(false);
    expect(doc.execute({ type: "texture.addLayer", textureId: texId, name: "Sneaky" }).ok).toBe(false);
    expect(doc.execute({ type: "anim.deleteKey", clipId, objectId: id, channel: "position", time: 0 }).ok).toBe(false);
    expect(doc.execute({ type: "anim.moveKey", clipId, objectId: id, channel: "position", time: 0, newTime: 1 }).ok).toBe(false);
    expect(doc.execute({ type: "anim.deleteClip", id: clipId }).ok).toBe(false);
    expect(doc.execute({ type: "anim.updateClip", id: clipId, duration: 5 }).ok).toBe(false);
    // Pose playback must not move a locked object either.
    const before = [...doc.objects.get(id)!.position];
    doc.previewPose(clipId, 1);
    expect(doc.objects.get(id)!.position).toEqual(before);

    doc.execute({ type: "object.setLocked", id, locked: false });
    expect(doc.execute({ type: "material.update", id: matId, baseColor: [0, 1, 0, 1] }).ok).toBe(true);
    expect(doc.execute({ type: "texture.fill", textureId: texId, color: [0, 255, 0, 255] }).ok).toBe(true);
    expect(doc.execute({ type: "anim.deleteKey", clipId, objectId: id, channel: "position", time: 0 }).ok).toBe(true);
  });

  it("no-op setVisible/setLocked create no undo step", () => {
    const { doc, id } = docWithCube();
    doc.execute({ type: "object.setVisible", id, visible: true });
    doc.execute({ type: "object.setLocked", id, locked: false });
    doc.undo(); // undoes the cube add, proving no no-op steps were pushed
    expect(doc.objects.size).toBe(0);
  });
});
