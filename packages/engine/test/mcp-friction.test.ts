import { describe, expect, it } from "vitest";
import { createCube, createPlane } from "@facet/core";
import type { Command } from "@facet/protocol";
import { FacetDocument } from "../src";
import { measureScene } from "../src/measure";
import { validateScene } from "../src/validate";
import type { SceneObject } from "../src/types";

function run(doc: FacetDocument, cmd: Command) {
  const res = doc.execute(cmd);
  if (!res.ok) throw new Error(res.error);
  return res.result as Record<string, any> | undefined;
}

describe("MCP friction", () => {
  it("object.add accepts initial rotation and scale in one command", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, {
      type: "object.add", primitive: "cylinder", radius: 0.5, height: 2,
      position: [1, 2, 3], rotation: [0, Math.PI / 2, 0], scale: [2, 1, 0.5],
    })!;
    expect(doc.objects.get(id)).toMatchObject({ position: [1, 2, 3], rotation: [0, Math.PI / 2, 0], scale: [2, 1, 0.5] });
    // One undo removes it entirely (still a single step).
    expect(doc.undo()).toBe(true);
    expect(doc.objects.size).toBe(0);
  });

  it("object.add defaults stay identity and zero scale is rejected without side effects", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cube" })!;
    expect(doc.objects.get(id)).toMatchObject({ position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] });
    const bad = doc.execute({ type: "object.add", primitive: "cube", scale: [1, 0, 1] });
    expect(bad.ok).toBe(false);
    expect(doc.objects.size).toBe(1);
  });

  it("object.addMesh accepts initial rotation and scale", () => {
    const doc = new FacetDocument();
    const cube = createCube(1);
    const { id } = run(doc, {
      type: "object.addMesh",
      positions: cube.positions.flat(),
      faces: cube.faces,
      rotation: [Math.PI, 0, 0], scale: [-1, 1, 1],
    })!;
    expect(doc.objects.get(id)).toMatchObject({ rotation: [Math.PI, 0, 0], scale: [-1, 1, 1] });
  });

  it("includeSelectFaces:false returns a count, default keeps the list, undo identical", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cube", size: 2 })!;
    const full = run(doc, { type: "mesh.subdivide", id, faces: [0] })!;
    expect(Array.isArray(full.selectFaces)).toBe(true);
    const facesAfterFull = doc.objects.get(id)!.mesh.faces.length;
    doc.undo();
    const summary = run(doc, { type: "mesh.subdivide", id, faces: [0], includeSelectFaces: false })!;
    expect(summary.selectFaces).toBeUndefined();
    expect(summary.selectFacesCount).toBe(full.selectFaces.length);
    expect(doc.objects.get(id)!.mesh.faces.length).toBe(facesAfterFull);
  });

  it("measure summary omits per-object list but keeps totals", () => {
    const doc = new FacetDocument();
    run(doc, { type: "object.add", primitive: "cube", size: 2 });
    run(doc, { type: "object.add", primitive: "plane", size: 3, position: [5, 0, 0] });
    const detail = measureScene(doc.objects.values());
    const summary = measureScene(doc.objects.values(), { summary: true });
    expect(detail.objects).toHaveLength(2);
    expect(summary.objects).toEqual([]);
    expect(summary.objectCount).toBe(2);
    expect(summary.totalTriangles).toBe(detail.totalTriangles);
    expect(summary.totalFaces).toBe(detail.totalFaces);
    expect(summary.bounds).toEqual(detail.bounds);
  });

  it("validate categorises an open sheet as info, a holed solid as warning", () => {
    const sheet: SceneObject = {
      id: "o1", name: "Panel", mesh: createPlane(2, 1),
      position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], slots: [""],
    };
    const r1 = validateScene([sheet]);
    expect(r1.objects[0]).toMatchObject({ kind: "open-surface", watertight: false });
    expect(r1.issues.some((i) => i.code === "open-surface" && i.severity === "info")).toBe(true);
    expect(r1.issues.some((i) => i.code === "open-edge")).toBe(false);
    expect(r1.ok).toBe(true);

    const holed = createCube(2);
    holed.faces = holed.faces.slice(1); // remove one face: solid with a hole
    const solid: SceneObject = { ...sheet, id: "o2", name: "Box", mesh: holed };
    const r2 = validateScene([solid]);
    expect(r2.objects[0].kind).toBe("solid");
    expect(r2.issues.some((i) => i.code === "open-edge" && i.severity === "warning")).toBe(true);

    const closed: SceneObject = { ...sheet, id: "o3", name: "Cube", mesh: createCube(2) };
    const r3 = validateScene([closed]);
    expect(r3.objects[0]).toMatchObject({ kind: "solid", watertight: true, openEdges: 0 });
  });

  it("assigning a textured material to a UV-less primitive auto-unwraps in one undo step", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cylinder" })!;
    expect(doc.objects.get(id)!.mesh.uvs).toBeNull(); // primitives are born without UVs
    run(doc, { type: "texture.create", width: 64, height: 64, checker: true });
    run(doc, { type: "material.create", name: "Skin" });
    run(doc, { type: "material.setTexture", materialId: "m1", textureId: "t1" });
    const res = run(doc, { type: "material.assign", objectId: id, materialId: "m1" })!;
    expect(res.uvAutoUnwrapped).toEqual([id]);
    const mesh = doc.objects.get(id)!.mesh;
    expect(mesh.uvs).not.toBeNull();
    expect(mesh.uvs!.length).toBe(mesh.faces.length);
    // One undo removes assignment AND the generated UVs together.
    expect(doc.undo()).toBe(true);
    expect(doc.objects.get(id)!.mesh.uvs).toBeNull();
    expect(doc.objects.get(id)!.slots).not.toContain("m1");
    expect(doc.redo()).toBe(true);
    expect(doc.objects.get(id)!.mesh.uvs).not.toBeNull();
  });

  it("setTexture auto-unwraps every UV-less object already wearing the material", () => {
    const doc = new FacetDocument();
    const a = run(doc, { type: "object.add", primitive: "cube" })!.id;
    const b = run(doc, { type: "object.add", primitive: "sphere" })!.id;
    const c = run(doc, { type: "object.add", primitive: "cone" })!.id;
    run(doc, { type: "material.create", name: "Shared" });
    // Untextured assign must NOT unwrap (no texture to show yet).
    expect(run(doc, { type: "material.assign", objectId: a, materialId: "m1" })!.uvAutoUnwrapped).toEqual([]);
    run(doc, { type: "material.assign", objectId: b, materialId: "m1" });
    run(doc, { type: "uv.unwrap", id: b, method: "smart" }); // b already has UVs
    const bUvs = doc.objects.get(b)!.mesh.uvs;
    run(doc, { type: "texture.create", width: 32, height: 32, checker: true });
    const res = run(doc, { type: "material.setTexture", materialId: "m1", textureId: "t1" })!;
    expect(res.uvAutoUnwrapped).toEqual([a]); // not b (has UVs), not c (not wearing m1)
    expect(doc.objects.get(a)!.mesh.uvs).not.toBeNull();
    expect(doc.objects.get(b)!.mesh.uvs).toBe(bUvs); // untouched
    expect(doc.objects.get(c)!.mesh.uvs).toBeNull();
    expect(doc.undo()).toBe(true);
    expect(doc.objects.get(a)!.mesh.uvs).toBeNull();
    expect(doc.materials.get("m1")!.textureId).toBeNull();
  });

  it("topology edits that clear UVs say so in the result", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cube" })!;
    const plain = run(doc, { type: "mesh.extrude", id, faces: [0], distance: 0.5 })!;
    expect(plain.uvCleared).toBeUndefined(); // nothing to clear, no noise
    doc.undo();
    run(doc, { type: "uv.unwrap", id, method: "smart" });
    const res = run(doc, { type: "mesh.extrude", id, faces: [0], distance: 0.5 })!;
    expect(res.uvCleared).toBe(true);
    expect(String(res.warning)).toContain("facet_unwrap_uv");
    expect(doc.objects.get(id)!.mesh.uvs).toBeNull();
    // Smooth subdivide and decimate used to clear UVs silently.
    doc.undo();
    const smooth = run(doc, { type: "mesh.subdivide", id, smooth: true })!;
    expect(smooth.uvCleared).toBe(true);
    doc.undo();
    const ball = run(doc, { type: "object.add", primitive: "sphere", segments: 24, rings: 12 })!.id;
    run(doc, { type: "uv.unwrap", id: ball, method: "smart" });
    const decimated = run(doc, { type: "mesh.decimate", id: ball, targetTriangles: 40 })!;
    expect(decimated.uvCleared).toBe(true);
    // A decimate that changes nothing must not warn.
    const noop = run(doc, { type: "mesh.decimate", id, targetTriangles: 100 })!;
    expect(noop.uvCleared).toBeUndefined();
  });

  it("extrude/inset/bevel report sideFaces; counts when includeSelectFaces is false", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cube" })!;
    const ex = run(doc, { type: "mesh.extrude", id, faces: [4], distance: 0.5 })!;
    expect(ex.selectFaces).toEqual([4]);
    expect(ex.sideFaces).toEqual([6, 7, 8, 9]);
    doc.undo();
    const ins = run(doc, { type: "mesh.inset", id, faces: [4], amount: 0.3, includeSelectFaces: false })!;
    expect(ins.selectFaces).toBeUndefined();
    expect(ins.sideFaces).toBeUndefined();
    expect(ins.sideFacesCount).toBe(4);
    doc.undo();
    const bev = run(doc, { type: "mesh.bevel", id, faces: [4], amount: 0.2 })!;
    expect(bev.selectFaces).toEqual([4]);
    expect(bev.sideFaces).toEqual([6, 7, 8, 9]);
  });

  it("weld reports merged counts and a no-op weld adds no undo step", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cube" })!;
    const noop = run(doc, { type: "mesh.weld", id, distance: 0.001 })!;
    expect(noop).toMatchObject({ merged: 0, verticesBefore: 8, verticesAfter: 8 });
    expect(doc.undo()).toBe(true); // undoes the add, not a weld step
    expect(doc.objects.size).toBe(0);
    doc.redo();
    const welded = run(doc, { type: "mesh.weld", id, distance: 10 })!;
    expect(welded.merged).toBeGreaterThan(0);
    expect(welded.verticesAfter).toBeLessThan(welded.verticesBefore);
    expect(doc.undo()).toBe(true);
    expect(doc.objects.get(id)!.mesh.vertexCount).toBe(8);
  });

  it("duplicate many objects with offset and group copy in one undo step", () => {
    const doc = new FacetDocument();
    const body = run(doc, { type: "object.add", primitive: "cube", name: "Body", position: [0, 0, 0] })!.id;
    const wheel = run(doc, { type: "object.add", primitive: "cylinder", name: "Wheel", position: [1, 0, 0] })!.id;
    const other = run(doc, { type: "object.add", primitive: "sphere", name: "Other" })!.id;
    const car = run(doc, { type: "group.create", name: "Car", objectIds: [body, wheel] })!.id;
    run(doc, { type: "group.create", name: "Partial", objectIds: [body, other] });
    const res = run(doc, { type: "object.duplicate", ids: [body, wheel], offset: [5, 0, 0], group: true })!;
    expect(res.ids).toHaveLength(2);
    expect(res.id).toBe(res.ids[0]);
    expect(doc.objects.get(res.ids[0])!.position).toEqual([5, 0, 0]);
    expect(doc.objects.get(res.ids[1])!.position).toEqual([6, 0, 0]);
    expect(res.groupIds).toHaveLength(1); // Car copied, Partial (member outside the set) not
    const copiedGroup = doc.groups.get(res.groupIds[0])!;
    expect(copiedGroup.name).toBe("Car copy");
    expect(copiedGroup.objectIds).toEqual(res.ids);
    expect(doc.groups.get(car)!.objectIds).toEqual([body, wheel]); // original untouched
    expect(doc.undo()).toBe(true); // one step removes copies + copied group
    expect(doc.objects.size).toBe(3);
    expect(doc.groups.size).toBe(2);
    expect(doc.redo()).toBe(true);
    expect(doc.objects.size).toBe(5);
    // Exactly one of id/ids, and the old single form still works.
    expect(doc.execute({ type: "object.duplicate", id: body, ids: [wheel] }).ok).toBe(false);
    expect(doc.execute({ type: "object.duplicate" }).ok).toBe(false);
    // Leftover empty ids beside id is rejected by schema (min 1), never a silent no-op.
    expect(doc.execute({ type: "object.duplicate", id: other, ids: [] }).ok).toBe(false);
    const single = run(doc, { type: "object.duplicate", id: other })!;
    expect(single.ids).toEqual([single.id]);
    expect(doc.objects.get(single.id)!.position).toEqual(doc.objects.get(other)!.position);
  });
});
