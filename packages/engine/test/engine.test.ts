import { describe, expect, it } from "vitest";
import { isWatertight } from "@facet/core";
import { importGltf, importObj, readRbxm, utf8Decode } from "@facet/io";
import type { Command } from "@facet/protocol";
import { FacetDocument, applyTransform } from "../src";

function run(doc: FacetDocument, cmd: Command) {
  const res = doc.execute(cmd);
  if (!res.ok) throw new Error(res.error);
  return res.result as Record<string, any> | undefined;
}

/** Document state without the id counters (ids are intentionally never reused after undo). */
function state(doc: FacetDocument): string {
  const file = JSON.parse(doc.serialize());
  delete file.counters;
  return JSON.stringify(file);
}

function cubeDoc() {
  const doc = new FacetDocument();
  const { id } = run(doc, { type: "object.add", primitive: "cube", size: 2 })!;
  return { doc, id: id as string };
}

describe("commands", () => {
  it("adds, renames, transforms, duplicates and deletes objects", () => {
    const { doc, id } = cubeDoc();
    expect(id).toBe("o1");
    run(doc, { type: "object.rename", id, name: "Box" });
    run(doc, { type: "object.transform", id, position: [1, 2, 3], scale: [2, 2, 2] });
    const copy = run(doc, { type: "object.duplicate", id })!.id as string;
    expect(doc.objects.get(id)).toMatchObject({ name: "Box", position: [1, 2, 3], scale: [2, 2, 2] });
    expect(doc.objects.get(copy)!.name).toBe("Box copy");
    run(doc, { type: "object.delete", id });
    expect(doc.objects.has(id)).toBe(false);
    expect(doc.objects.size).toBe(1);
  });

  it("texture layer ids are globally unique across textures ", () => {
    const doc = new FacetDocument();
    const t1 = run(doc, { type: "texture.create", width: 8, height: 8 })!;
    const t2 = run(doc, { type: "texture.create", width: 8, height: 8 })!;
    expect(t1.layerId).not.toBe(t2.layerId);
    expect(String(t1.layerId)).toContain(String(t1.id));
    // A layer id from one texture must not silently address the other.
    const res = doc.execute({ type: "texture.fill", textureId: t2.id as string, layerId: t1.layerId as string, color: [255, 0, 0, 255] });
    expect(res.ok).toBe(false);
    // Ids survive a serialize/load round trip without colliding on the next create.
    const loaded = FacetDocument.fromText(doc.serialize());
    const t3 = run(loaded, { type: "texture.create", width: 8, height: 8 })!;
    expect([t1.layerId, t2.layerId]).not.toContain(t3.layerId);
  });

  it("object.delete removes orphan animation tracks and undo restores them ", () => {
    const { doc, id } = cubeDoc();
    const { id: clip } = run(doc, { type: "anim.createClip", name: "Move", duration: 2 })! as { id: string };
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 0, value: [0, 0, 0] });
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 2, value: [3, 0, 0] });
    run(doc, { type: "object.delete", id });
    expect((doc.describeAnimation(clip) as any).tracks).toHaveLength(0);
    expect(doc.undo()).toBe(true);
    expect(doc.objects.has(id)).toBe(true);
    expect((doc.describeAnimation(clip) as any).tracks[0].keys).toHaveLength(2);
    expect(doc.redo()).toBe(true);
    expect((doc.describeAnimation(clip) as any).tracks).toHaveLength(0);
  });

  it("sculpt.stroke rejects more than 300 dabs with a structured error ", () => {
    const { doc, id } = cubeDoc();
    const dabs = Array.from({ length: 301 }, () => ({ point: [0, 1, 0] as [number, number, number], normal: [0, 1, 0] as [number, number, number] }));
    const res = doc.execute({ type: "sculpt.stroke", id, brush: { type: "draw", radius: 1, strength: 0.5 }, dabs });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/300 dabs/);
    expect(doc.execute({ type: "sculpt.stroke", id, brush: { type: "draw", radius: 1, strength: 0.5 }, dabs: dabs.slice(0, 300) }).ok).toBe(true);
  });

  it("reports errors and leaves the document untouched", () => {
    const { doc, id } = cubeDoc();
    const before = doc.serialize();
    expect(doc.execute({ type: "mesh.extrude", id: "nope", faces: [0], distance: 1 })).toEqual({ ok: false, error: 'Unknown object "nope"' });
    expect(doc.execute({ type: "mesh.extrude", id, faces: [99], distance: 1 }).ok).toBe(false);
    expect(doc.execute({ type: "mesh.translateVertices", id, vertices: [500], delta: [1, 0, 0] }).ok).toBe(false);
    expect(doc.execute({ type: "mesh.loopCut", id, edge: [0, 6] }).ok).toBe(false);
    expect(doc.execute({ type: "object.addMesh", positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], faces: [[0, 1, 7]] }).ok).toBe(false);
    expect(doc.execute({ type: "mesh.inset", id, faces: [0], amount: 5 } as never).ok).toBe(false);
    expect(doc.serialize()).toBe(before);
    expect(doc.canUndo).toBe(true); // only the add; failed commands never enter history
  });

  it("builds meshes from raw geometry", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, {
      type: "object.addMesh",
      name: "Tri",
      positions: [0, 0, 0, 1, 0, 0, 0, 1, 0],
      faces: [[0, 1, 2]],
    })!;
    expect(doc.objects.get(id)!.mesh.faceCount).toBe(1);
  });

  it("extrude changes topology through the document and keeps the mesh closed", () => {
    const { doc, id } = cubeDoc();
    const res = run(doc, { type: "mesh.extrude", id, faces: [4], distance: 1 })!;
    expect(res.selectFaces).toEqual([4]);
    const mesh = doc.objects.get(id)!.mesh;
    expect(isWatertight(mesh)).toBe(true);
    expect(mesh.signedVolume()).toBeCloseTo(8 + 4);
  });
});

describe("undo / redo", () => {
  it("round-trips mesh, transform, material and texture edits exactly", () => {
    const { doc, id } = cubeDoc();
    const snapshots: string[] = [state(doc)];
    const steps: Command[] = [
      { type: "mesh.extrude", id, faces: [4], distance: 1 },
      { type: "mesh.subdivide", id, smooth: true },
      { type: "object.transform", id, rotation: [0.1, 0.2, 0.3] },
      { type: "uv.unwrap", id, method: "smart" },
      { type: "material.create", name: "Paint", baseColor: [1, 0, 0, 1] },
      { type: "material.assign", objectId: id, materialId: "m1", faces: [0, 1] },
      { type: "texture.create", width: 32, height: 32, checker: true },
      { type: "texture.paintStroke", textureId: "t1", points: [{ u: 0.2, v: 0.2 }, { u: 0.8, v: 0.8 }], brush: { size: 6, color: [255, 0, 0] } },
      { type: "texture.fill", textureId: "t1", color: [10, 20, 30, 255] },
      { type: "material.setTexture", materialId: "m1", textureId: "t1" },
      { type: "sculpt.stroke", id, brush: { type: "inflate", radius: 2, strength: 1 }, dabs: [{ point: [0, 1.5, 0], normal: [0, 1, 0] }] },
    ];
    for (const step of steps) {
      run(doc, step);
      snapshots.push(state(doc));
    }
    for (let i = steps.length - 1; i >= 0; i--) {
      expect(doc.undo()).toBe(true);
      expect(state(doc)).toBe(snapshots[i]);
    }
    // one more undo removes the cube that cubeDoc() added; then history is empty
    expect(doc.undo()).toBe(true);
    expect(doc.objects.size).toBe(0);
    expect(doc.undo()).toBe(false);
    expect(doc.redo()).toBe(true);
    for (let i = 0; i < steps.length; i++) {
      expect(doc.redo()).toBe(true);
      expect(state(doc)).toBe(snapshots[i + 1]);
    }
    expect(doc.redo()).toBe(false);
  });

  it("a new command clears the redo stack", () => {
    const { doc, id } = cubeDoc();
    run(doc, { type: "object.rename", id, name: "A" });
    doc.undo();
    expect(doc.canRedo).toBe(true);
    run(doc, { type: "object.rename", id, name: "B" });
    expect(doc.canRedo).toBe(false);
  });

  it("ids stay unique after undoing an add", () => {
    const { doc } = cubeDoc();
    doc.undo();
    expect(run(doc, { type: "object.add", primitive: "plane" })!.id).toBe("o2");
  });
});

describe("determinism", () => {
  it("two documents replaying the same commands end up identical", () => {
    const cmds: Command[] = [
      { type: "object.add", primitive: "sphere", radius: 1, segments: 8, rings: 6 },
      { type: "mesh.subdivide", id: "o1", smooth: true },
      { type: "object.add", primitive: "cube" },
      { type: "mesh.inset", id: "o2", faces: [0, 1], amount: 0.3 },
      { type: "material.create", name: "M" },
      { type: "material.assign", objectId: "o2", materialId: "m1" },
    ];
    const a = new FacetDocument();
    const b = new FacetDocument();
    for (const c of cmds) {
      run(a, c);
      run(b, c);
    }
    expect(a.serialize()).toBe(b.serialize());
  });
});

describe("serialization", () => {
  it("saves and loads everything, including textures and counters", () => {
    const { doc, id } = cubeDoc();
    run(doc, { type: "uv.unwrap", id, method: "box" });
    run(doc, { type: "texture.create", width: 16, height: 16, fill: [1, 2, 3, 255] });
    run(doc, { type: "material.create", name: "M" });
    run(doc, { type: "material.setTexture", materialId: "m1", textureId: "t1" });
    const text = doc.serialize();
    const copy = FacetDocument.fromText(text);
    expect(copy.serialize()).toBe(text);
    expect(copy.canUndo).toBe(false);
    expect(run(copy, { type: "object.add", primitive: "cube" })!.id).toBe("o2");
  });

  it("rejects bad files", () => {
    const doc = new FacetDocument();
    expect(() => doc.load("{}")).toThrow(/Not a Facet file/);
    expect(() => doc.load(JSON.stringify({ format: "facet", version: 99, counters: {}, objects: [], materials: [], textures: [] }))).toThrow(/newer/);
    expect(() => doc.load("nope")).toThrow();
  });
});

describe("export / import", () => {
  it("bakes transforms into exported geometry", () => {
    expect(applyTransform([1, 0, 0], [0, 5, 0], [0, 0, Math.PI / 2], [2, 2, 2])[1]).toBeCloseTo(7);
    const { doc, id } = cubeDoc();
    run(doc, { type: "object.transform", id, position: [10, 0, 0] });
    const [file] = doc.exportAs("obj", { baseName: "x" });
    const imported = importObj(file.data as string).objects[0].mesh;
    expect(imported.bounds().min[0]).toBeCloseTo(9);
    expect(imported.bounds().max[0]).toBeCloseTo(11);
  });

  it("mirrored scale keeps outward-facing normals on export", () => {
    const { doc, id } = cubeDoc();
    run(doc, { type: "object.transform", id, scale: [-1, 1, 1] });
    const [file] = doc.exportAs("obj");
    expect(importObj(file.data as string).objects[0].mesh.signedVolume()).toBeGreaterThan(0);
  });

  it("exports materials and textures to GLB", () => {
    const { doc, id } = cubeDoc();
    run(doc, { type: "uv.unwrap", id, method: "box" });
    run(doc, { type: "texture.create", width: 8, height: 8, checker: true });
    run(doc, { type: "material.create", name: "Painted", baseColor: [0, 1, 0, 1] });
    run(doc, { type: "material.setTexture", materialId: "m1", textureId: "t1" });
    run(doc, { type: "material.assign", objectId: id, materialId: "m1" });
    const [glb] = doc.exportAs("glb");
    const data = glb.data as Uint8Array;
    const jsonLen = new DataView(data.buffer, data.byteOffset).getUint32(12, true);
    const json = JSON.parse(utf8Decode(data.subarray(20, 20 + jsonLen)));
    expect(json.materials[0].name).toBe("Painted");
    expect(json.images[0].mimeType).toBe("image/png");
    expect(importGltf(data).objects[0].mesh.faceCount).toBe(12);
  });

  it("exports rbxm for the whole scene", () => {
    const { doc } = cubeDoc();
    const files = doc.exportAs("rbxm", { baseName: "scene" });
    expect(files[0].name).toBe("scene.rbxm");
    const { instances } = readRbxm(files[0].data as Uint8Array);
    expect(instances.some((i) => i.className === "MeshPart")).toBe(true);
  });

  it("imports objects with materials as one undoable step", () => {
    const doc = new FacetDocument();
    const obj = [
      "mtllib x.mtl", "o Quad", "v 0 0 0", "v 1 0 0", "v 1 1 0", "v 0 1 0",
      "usemtl Wood", "f 1 2 3 4",
    ].join("\n");
    const ids = doc.importObjects(importObj(obj).objects);
    expect(ids).toEqual(["o1"]);
    const o = doc.objects.get("o1")!;
    expect(o.slots).toEqual(["", "m1"]);
    expect(o.mesh.materialIds).toEqual([1]);
    expect(doc.materials.get("m1")!.name).toBe("Wood");
    doc.undo();
    expect(doc.objects.size).toBe(0);
    expect(doc.materials.size).toBe(0);
  });

  it("describes the scene for agents", () => {
    const { doc, id } = cubeDoc();
    const summary = doc.describe();
    expect(summary.objects[0]).toMatchObject({ id, vertexCount: 8, faceCount: 6, hasUVs: false });
    const mesh = doc.describeMesh(id, 2);
    expect(mesh.truncated).toBe(true);
    expect(mesh.faces).toHaveLength(2);
    expect(() => doc.describeMesh("zzz")).toThrow();
  });

  it("notifies subscribers and bumps the version", () => {
    const { doc, id } = cubeDoc();
    let calls = 0;
    const off = doc.subscribe(() => calls++);
    const v = doc.version;
    run(doc, { type: "object.rename", id, name: "x" });
    doc.undo();
    off();
    run(doc, { type: "object.rename", id, name: "y" });
    expect(calls).toBe(2);
    expect(doc.version).toBeGreaterThan(v + 2);
  });
});

describe("animation", () => {
  function animDoc() {
    const { doc, id } = cubeDoc();
    const { id: clip } = run(doc, { type: "anim.createClip", name: "Spin", duration: 2, fps: 10 })! as { id: string };
    return { doc, id, clip };
  }

  it("keys, samples, and undoes", () => {
    const { doc, id, clip } = animDoc();
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 0, value: [0, 0, 0] });
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 2, value: [4, 0, 0] });
    const sampled = doc.describeAnimation(clip, 1) as any;
    expect(sampled.pose[id].position).toEqual([2, 0, 0]);
    expect(doc.undo()).toBe(true);
    expect((doc.describeAnimation(clip) as any).tracks[0].keys).toHaveLength(1);
  });

  it("keyObject captures the current transform", () => {
    const { doc, id, clip } = animDoc();
    run(doc, { type: "object.transform", id, position: [1, 2, 3], rotation: [0, 1, 0] });
    run(doc, { type: "anim.keyObject", clipId: clip, objectId: id, time: 0.5 });
    const c = doc.clips.get(clip)!;
    expect(c.tracks.map((t) => t.channel).sort()).toEqual(["position", "rotation", "scale"]);
    expect(c.tracks.find((t) => t.channel === "position")!.keys[0].value).toEqual([1, 2, 3]);
  });

  it("setTime applies the pose without adding history", () => {
    const { doc, id, clip } = animDoc();
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 0, value: [0, 0, 0] });
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 2, value: [4, 0, 0] });
    run(doc, { type: "anim.setTime", clipId: clip, time: 1.5 });
    expect(doc.objects.get(id)!.position).toEqual([3, 0, 0]);
    // undo goes straight to the previous real edit (the second key), not to a pose change
    doc.undo();
    expect((doc.describeAnimation(clip) as any).tracks[0].keys).toHaveLength(1);
  });

  it("rejects unknown ids and missing keys atomically", () => {
    const { doc, id, clip } = animDoc();
    const before = doc.serialize();
    expect(doc.execute({ type: "anim.setKey", clipId: "c99", objectId: id, channel: "scale", time: 0, value: [1, 1, 1] }).ok).toBe(false);
    expect(doc.execute({ type: "anim.setKey", clipId: clip, objectId: "o99", channel: "scale", time: 0, value: [1, 1, 1] }).ok).toBe(false);
    expect(doc.execute({ type: "anim.deleteKey", clipId: clip, objectId: id, channel: "scale", time: 0 }).ok).toBe(false);
    expect(doc.serialize()).toBe(before);
  });

  it("round-trips through .facet and still loads old files without clips", () => {
    const { doc, id, clip } = animDoc();
    run(doc, { type: "anim.keyObject", clipId: clip, objectId: id, time: 0 });
    const copy = FacetDocument.fromText(doc.serialize());
    expect(copy.clips.get(clip)!.tracks).toHaveLength(3);
    const legacy = JSON.parse(doc.serialize());
    delete legacy.clips;
    expect(FacetDocument.fromText(JSON.stringify(legacy)).clips.size).toBe(0);
  });

  it("exports an animated GLB with the node transform and animation channels", () => {
    const { doc, id, clip } = animDoc();
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "rotation", time: 0, value: [0, 0, 0] });
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "rotation", time: 2, value: [0, Math.PI, 0] });
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 0, value: [0, 1, 0] });
    const [file] = doc.exportAs("glb", { clipId: clip });
    const data = file.data as Uint8Array;
    const jsonLen = new DataView(data.buffer, data.byteOffset).getUint32(12, true);
    const json = JSON.parse(utf8Decode(data.subarray(20, 20 + jsonLen)));
    expect(json.animations).toHaveLength(1);
    expect(json.animations[0].channels.map((c: any) => c.target.path).sort()).toEqual(["rotation", "translation"]);
    expect(json.nodes[0].rotation).toHaveLength(4);
    // times: 0..2s at 10fps => 21 samples
    expect(json.accessors.find((a: any) => a.type === "SCALAR" && a.count === 21)).toBeTruthy();
    // without a clip the old behaviour (baked, no animations) is unchanged
    const plain = doc.exportAs("glb")[0].data as Uint8Array;
    const plainLen = new DataView(plain.buffer, plain.byteOffset).getUint32(12, true);
    expect(JSON.parse(utf8Decode(plain.subarray(20, 20 + plainLen))).animations).toBeUndefined();
    // and importing our own animated file still works
    expect(importGltf(data).objects).toHaveLength(1);
  });

  it("exports animation to .gltf too, not only .glb", () => {
    const { doc, id, clip } = animDoc();
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 0, value: [0, 0, 0] });
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 2, value: [4, 0, 0] });
    const [file] = doc.exportAs("gltf", { clipId: clip });
    const json = JSON.parse(file.data as string);
    expect(json.animations).toHaveLength(1);
    expect(json.animations[0].name).toBe("Spin");
  });

  it("a clip with no keys on the exported objects exports static and baked", () => {
    const { doc, id, clip } = animDoc();
    run(doc, { type: "object.transform", id, position: [5, 0, 0] });
    const [file] = doc.exportAs("glb", { clipId: clip });
    const data = file.data as Uint8Array;
    const jsonLen = new DataView(data.buffer, data.byteOffset).getUint32(12, true);
    const json = JSON.parse(utf8Decode(data.subarray(20, 20 + jsonLen)));
    expect(json.animations).toBeUndefined();
    // baked: the node carries no transform, the mesh positions do
    expect(json.nodes[0].translation).toBeUndefined();
    const posAccessor = json.accessors[json.meshes[0].primitives[0].attributes.POSITION];
    expect(posAccessor.max[0]).toBeGreaterThan(5);
  });

  it("a clip keying only an empty-mesh object still exports static and baked", () => {
    const { doc, id, clip } = animDoc();
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 0, value: [0, 0, 0] });
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 2, value: [4, 0, 0] });
    const faces = doc.objects.get(id)!.mesh.faces.map((_, i) => i);
    run(doc, { type: "mesh.deleteFaces", id, faces });
    const other = run(doc, { type: "object.add", primitive: "cube", size: 2 })!.id as string;
    run(doc, { type: "object.transform", id: other, position: [5, 0, 0] });
    const [file] = doc.exportAs("glb", { clipId: clip });
    const data = file.data as Uint8Array;
    const jsonLen = new DataView(data.buffer, data.byteOffset).getUint32(12, true);
    const json = JSON.parse(utf8Decode(data.subarray(20, 20 + jsonLen)));
    expect(json.animations).toBeUndefined();
    expect(json.nodes).toHaveLength(1);
    expect(json.nodes[0].translation).toBeUndefined();
  });

  it("locked objects do not move in exported animation; mirror copies follow their source", () => {
    const { doc, id, clip } = animDoc();
    run(doc, { type: "object.transform", id, position: [2, 0, 0] });
    const { id: mirrorId } = run(doc, { type: "object.mirror", id, axis: "x", live: true })!;
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 0, value: [2, 0, 0] });
    run(doc, { type: "anim.setKey", clipId: clip, objectId: id, channel: "position", time: 2, value: [6, 0, 0] });
    const parse = (data: Uint8Array) => {
      const len = new DataView(data.buffer, data.byteOffset).getUint32(12, true);
      return JSON.parse(utf8Decode(data.subarray(20, 20 + len)));
    };
    const json = parse(doc.exportAs("glb", { clipId: clip })[0].data as Uint8Array);
    expect(json.animations[0].channels).toHaveLength(2); // source + mirror copy
    doc.previewPose(clip, 2);
    expect(doc.objects.get(id)!.position[0]).toBeCloseTo(6);
    expect(doc.objects.get(mirrorId)!.position[0]).toBeCloseTo(-6);
    run(doc, { type: "object.setLocked", id, locked: true });
    const locked = parse(doc.exportAs("glb", { clipId: clip })[0].data as Uint8Array);
    expect(locked.animations).toBeUndefined();
  });

  it("boolean of two objects sharing one textured material keeps the textured variant", () => {
    const doc = new FacetDocument();
    const a = run(doc, { type: "object.add", primitive: "cube", size: 2, position: [0, 0, 0] })!.id as string;
    const b = run(doc, { type: "object.add", primitive: "cube", size: 2, position: [1, 0, 0] })!.id as string;
    run(doc, { type: "texture.create", width: 8, height: 8, checker: true });
    run(doc, { type: "material.create", name: "Skin" });
    run(doc, { type: "material.setTexture", materialId: "m1", textureId: "t1" });
    run(doc, { type: "material.assign", objectId: a, materialId: "m1" });
    run(doc, { type: "material.assign", objectId: b, materialId: "m1" });
    run(doc, { type: "object.boolean", id: a, otherId: b, op: "union" });
    const files = doc.exportAs("rbxm", { rbxm: { texturePng: true } });
    expect(files.some((f) => f.name.endsWith("-texture.png"))).toBe(true);
  });

  it("exportAs can preserve material-less slots exactly (menu path)", () => {
    const { doc } = cubeDoc();
    const preserved = doc.exportAs("rbxm", { defaultMaterial: false });
    const part = readRbxm(preserved[0].data as Uint8Array).instances.find((i) => i.className === "MeshPart");
    expect(part?.props.Color3uint8).toEqual([163, 163, 163]); // 0.64 fallback, as before 1.3.1
    const filled = doc.exportAs("rbxm");
    const filledPart = readRbxm(filled[0].data as Uint8Array).instances.find((i) => i.className === "MeshPart");
    expect(filledPart?.props.Color3uint8).toEqual([204, 204, 204]); // DEFAULT_MATERIAL 0.8 (MCP path)
  });

  it("exportAs forwards rbxm studsPerUnit and modelName", () => {
    const { doc } = cubeDoc();
    const files = doc.exportAs("rbxm", { rbxm: { mode: "meshpart", studsPerUnit: 2, modelName: "My Model" } });
    const { instances } = readRbxm(files[0].data as Uint8Array);
    const model = instances.find((i) => i.className === "Model");
    expect(model?.props.Name).toBe("My Model");
    const part = instances.find((i) => i.className === "MeshPart");
    // cube size 2 at 2 studs/unit => Size 4
    for (const v of part?.props.Size as number[]) expect(v).toBeCloseTo(4);
  });
});
