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
});
