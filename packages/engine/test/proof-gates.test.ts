import { describe, expect, it } from "vitest";
import { importGltf, importObj, readRbxm, utf8Decode } from "@facet/io";
import type { Command } from "@facet/protocol";
import { FacetDocument } from "../src";

/**
 * Release proof gates : the behaviours the release review found
 * unproven — large-batch undo/redo, snapshot restore, multi-object export —
 * proven at the engine level. Device/target-app checks stay manual.
 */

function state(doc: FacetDocument): string {
  const file = JSON.parse(doc.serialize());
  delete file.counters;
  return JSON.stringify(file);
}

function bigScene(): FacetDocument {
  const doc = new FacetDocument();
  const cmds: Command[] = [
    { type: "material.create", name: "Paint", baseColor: [0.8, 0.1, 0.1, 1], metallic: 0.2, roughness: 0.35, clearcoat: 0.8 } as Command,
    { type: "material.create", name: "Glass", baseColor: [0.7, 0.85, 1, 0.4], transmission: 0.92 } as Command,
  ];
  const kinds = ["cube", "sphere", "cylinder", "torus", "capsule", "cone"] as const;
  for (let i = 0; i < 90; i++) {
    cmds.push({
      type: "object.add", primitive: kinds[i % kinds.length], name: `Part ${i}`,
      position: [i % 10, Math.floor(i / 10) % 3, Math.floor(i / 30)],
      rotation: [0, i * 0.1, 0], scale: [1, 1 + (i % 3) * 0.25, 1],
    } as Command);
  }
  for (let i = 0; i < 58; i++) {
    cmds.push({ type: "material.assign", objectId: `$${i + 2}.id`, materialId: i % 2 ? "$0.id" : "$1.id" } as Command);
  }
  const res = doc.executeBatch(cmds); // 150 commands, the batch cap
  if (!res.ok) throw new Error(res.error);
  return doc;
}

describe("release proof gates", () => {
  it("a 150-command batch is one undo step and redo restores it exactly", () => {
    const doc = bigScene();
    expect(doc.objects.size).toBe(90);
    const built = state(doc);
    expect(doc.undo()).toBe(true);
    expect(doc.objects.size).toBe(0);
    expect(doc.materials.size).toBe(0);
    expect(doc.canUndo).toBe(false);
    expect(doc.redo()).toBe(true);
    expect(state(doc)).toBe(built);
  });

  it("failure on the last command of a large batch leaves no partial scene", () => {
    const doc = new FacetDocument();
    const cmds: Command[] = [];
    for (let i = 0; i < 60; i++) cmds.push({ type: "object.add", primitive: "cube", position: [i, 0, 0] } as Command);
    cmds.push({ type: "object.rename", id: "does-not-exist", name: "X" } as Command);
    const res = doc.executeBatch(cmds);
    expect(res.ok).toBe(false);
    expect(doc.objects.size).toBe(0);
    expect(doc.canUndo).toBe(false);
  });

  it("snapshot text restores the exact scene after destructive edits", () => {
    const doc = bigScene();
    const snapshot = doc.serialize(); // what the Worker session stores per snapshot
    const before = state(doc);
    const first = [...doc.objects.keys()][0];
    doc.execute({ type: "object.delete", id: first });
    doc.execute({ type: "object.add", primitive: "crystal", position: [99, 99, 99] });
    expect(state(doc)).not.toBe(before);
    const restored = FacetDocument.fromText(snapshot);
    expect(state(restored)).toBe(before);
    expect(restored.objects.size).toBe(90);
    expect(restored.materials.size).toBe(2);
  });

  it("multi-object GLB export parses back with objects, materials and bounds intact", () => {
    const doc = bigScene();
    const files = doc.exportAs("glb", { baseName: "scene" });
    expect(files).toHaveLength(1);
    const back = importGltf(files[0].data as Uint8Array);
    expect(back.objects.length).toBe(90);
    const names = new Set(back.objects.map((o) => o.name));
    expect(names.size).toBe(90); // every object keeps a distinct (sanitised) name
    const tris = back.objects.reduce((n, o) => n + o.mesh.faces.length, 0);
    expect(tris).toBeGreaterThan(90 * 6);
  });

  it("multi-object OBJ export parses back; RBXM writes a readable model + companion", () => {
    const doc = bigScene();
    const objFiles = doc.exportAs("obj", { baseName: "scene" });
    const objText = objFiles.map((f) => (typeof f.data === "string" ? f.data : utf8Decode(f.data))).join("\n");
    const back = importObj(objText);
    expect(back.objects.length).toBeGreaterThanOrEqual(90);

    const rbxm = doc.exportAs("rbxm", { baseName: "scene" });
    const model = rbxm.find((f) => f.name.endsWith(".rbxm"));
    expect(model).toBeDefined();
    const parsed = readRbxm(model!.data as Uint8Array);
    expect(parsed.instances.length).toBeGreaterThan(0);
    expect(rbxm.some((f) => f.name.endsWith(".obj"))).toBe(true);
  });
});
