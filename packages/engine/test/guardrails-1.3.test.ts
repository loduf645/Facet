import { describe, expect, it } from "vitest";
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

// 1.3.0 Gelombang 2: load() guardrails + batch rollback completeness.
describe("load guardrails (1.3.0)", () => {
  it("rejects duplicate clip ids instead of silently overwriting", () => {
    const { doc, id } = cubeDoc();
    const { id: clip } = run(doc, { type: "anim.createClip", name: "Spin", duration: 2, fps: 10 })!;
    run(doc, { type: "anim.keyObject", clipId: clip, objectId: id, time: 0 });
    const file = JSON.parse(doc.serialize());
    file.clips.push({ ...file.clips[0], name: "Impostor" });
    const before = doc.serialize();
    expect(() => doc.load(JSON.stringify(file))).toThrow(/duplicate clip id/);
    expect(doc.serialize()).toBe(before); // atomic: live scene untouched
  });

  it("rejects materials with invalid fields", () => {
    const { doc } = cubeDoc();
    run(doc, { type: "material.create", name: "Red" });
    for (const corrupt of [
      (m: any) => { m.baseColor = [1, 0, 0]; },
      (m: any) => { m.metallic = 99; },
      (m: any) => { m.roughness = "shiny"; },
      (m: any) => { m.textureId = 42; },
      (m: any) => { m.emissive = [0, 0, "x"]; },
    ]) {
      const file = JSON.parse(doc.serialize());
      corrupt(file.materials[0]);
      expect(() => FacetDocument.fromText(JSON.stringify(file))).toThrow(/material/i);
    }
  });

  it("rejects files with absurd entity counts before building them", () => {
    const { doc } = cubeDoc();
    const file = JSON.parse(doc.serialize());
    const proto = file.objects[0];
    file.objects = Array.from({ length: 5001 }, (_, i) => ({ ...proto, id: `o${i + 1}` }));
    expect(() => FacetDocument.fromText(JSON.stringify(file))).toThrow(/too many objects/);
  });
});

describe("batch rollback (1.3.0)", () => {
  it("anim.setTime inside a failed batch rolls the pose back", () => {
    const { doc, id } = cubeDoc();
    const { id: clip } = run(doc, { type: "anim.createClip", name: "Move", duration: 2, fps: 10 })!;
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 0, value: [0, 0, 0] });
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 2, value: [4, 0, 0] });
    const res = doc.executeBatch([
      { type: "anim.setTime", clipId: clip, time: 2 },
      { type: "object.delete", id: "o999" },
    ]);
    expect(res.ok).toBe(false);
    expect(doc.objects.get(id)!.position).toEqual([0, 0, 0]);
  });
});

describe("mesh growth cap (1.3.0)", () => {
  it("repeated subdivide is refused before the mesh explodes", { timeout: 60_000 }, () => {
    const { doc, id } = cubeDoc();
    let refused = false;
    for (let i = 0; i < 12; i++) {
      const res = doc.execute({ type: "mesh.subdivide", id, smooth: true });
      if (!res.ok) { refused = true; break; }
    }
    expect(refused).toBe(true);
    expect(doc.objects.get(id)!.mesh.faceCount).toBeLessThanOrEqual(1_000_000);
  });
});

describe("audit fixes (post-1.3.0 review)", () => {
  it("creation caps mirror load caps", () => {
    const doc = new FacetDocument();
    const file = JSON.parse(doc.serialize());
    const proto = { id: "o1", name: "x", position: [0,0,0], rotation: [0,0,0], scale: [1,1,1], slots: [""], mesh: { positions: [0,0,0, 1,0,0, 0,1,0], faces: [[0,1,2]] } };
    file.objects = Array.from({ length: 5000 }, (_, i) => ({ ...proto, id: `o${i+1}` }));
    doc.load(JSON.stringify(file));
    const res = doc.execute({ type: "object.add", primitive: "cube", size: 1 });
    expect(res.ok).toBe(false);
    expect(() => FacetDocument.fromText(doc.serialize())).not.toThrow();
  });

  it("rollback: setTime then transform then failure restores original pose", () => {
    const { doc, id } = cubeDoc();
    const { id: clip } = run(doc, { type: "anim.createClip", name: "Move", duration: 2, fps: 10 })!;
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 0, value: [0, 0, 0] });
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 2, value: [4, 0, 0] });
    const res = doc.executeBatch([
      { type: "anim.setTime", clipId: clip, time: 1.5 },
      { type: "object.transform", id, position: [9, 0, 0] },
      { type: "object.delete", id: "o999" },
    ]);
    expect(res.ok).toBe(false);
    expect(doc.objects.get(id)!.position).toEqual([0, 0, 0]);
  });

  it("rollback: setTime then delete then failure restores object and pose", () => {
    const { doc, id } = cubeDoc();
    const { id: clip } = run(doc, { type: "anim.createClip", name: "Move", duration: 2, fps: 10 })!;
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 0, value: [0, 0, 0] });
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 2, value: [4, 0, 0] });
    const res = doc.executeBatch([
      { type: "anim.setTime", clipId: clip, time: 1.5 },
      { type: "object.delete", id },
      { type: "object.delete", id: "o999" },
    ]);
    expect(res.ok).toBe(false);
    expect(doc.objects.get(id)!.position).toEqual([0, 0, 0]);
  });

  it("subdivide without faces is pre-checked against the cap", { timeout: 60_000 }, () => {
    const { doc, id } = cubeDoc();
    // Grow close to cap via smooth subdivide, then plain subdivide (all faces).
    for (let i = 0; i < 20; i++) {
      const r = doc.execute({ type: "mesh.subdivide", id, smooth: true });
      if (!r.ok) break;
    }
    const before = doc.objects.get(id)!.mesh.faceCount;
    const res = doc.execute({ type: "mesh.subdivide", id });
    if (before * 3 > 1_000_000) {
      expect(res.ok).toBe(false);
      expect(doc.objects.get(id)!.mesh.faceCount).toBe(before);
    }
  });

  it("material without emissive/textureId loads with defaults", () => {
    const { doc } = cubeDoc();
    run(doc, { type: "material.create", name: "Red" });
    const file = JSON.parse(doc.serialize());
    delete file.materials[0].emissive;
    delete file.materials[0].textureId;
    const loaded = FacetDocument.fromText(JSON.stringify(file));
    const m = [...loaded.materials.values()][0];
    expect(m.emissive).toEqual([0, 0, 0]);
    expect(m.textureId).toBeNull();
  });
});

describe("audit r2 fixes", () => {
  it("duplicate group=true respects the group cap", () => {
    const { doc, id } = cubeDoc();
    const file = JSON.parse(doc.serialize());
    file.groups = Array.from({ length: 1000 }, (_, i) => ({ id: `g${i + 1}`, name: `G${i}`, objectIds: [id] }));
    doc.load(JSON.stringify(file));
    const res = doc.execute({ type: "object.duplicate", id, group: true });
    expect(res.ok).toBe(false);
    expect(() => FacetDocument.fromText(doc.serialize())).not.toThrow();
  });
});
