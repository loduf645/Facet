import { describe, expect, it } from "vitest";
import { createCube, EditMesh } from "@facet/core";
import { validateScene } from "../src/validate";
import type { SceneObject } from "../src/types";

function obj(mesh: EditMesh, over: Partial<SceneObject> = {}): SceneObject {
  return { id: "o1", name: "Obj", mesh, position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], slots: [""], ...over };
}

describe("validateScene", () => {
  it("passes a clean cube with exact stats", () => {
    const r = validateScene([obj(createCube(2))]);
    expect(r.ok).toBe(true);
    expect(r.issues).toEqual([]);
    expect(r.truncated).toBe(false);
    expect(r.stats).toEqual({ objects: 1, faces: 6, vertices: 8, triangles: 12 });
  });

  it("flags open edges when a face is removed", () => {
    const mesh = createCube(2);
    mesh.faces = mesh.faces.slice(1);
    mesh.materialIds = mesh.materialIds.slice(1);
    const r = validateScene([obj(mesh)]);
    expect(r.issues.some((i) => i.code === "open-edge" && i.message.includes("4 open"))).toBe(true);
  });

  it("flags flipped winding", () => {
    const mesh = createCube(2);
    mesh.faces[0] = mesh.faces[0].slice().reverse();
    const r = validateScene([obj(mesh)]);
    expect(r.issues.some((i) => i.code === "inconsistent-winding")).toBe(true);
  });

  it("flags degenerate, repeated-vertex and tiny faces as issues", () => {
    const mesh = new EditMesh(
      [[0, 0, 0], [1, 0, 0], [2, 0, 0], [0, 1, 0]],
      [[0, 1, 2], [0, 1, 1, 3], [0, 1]],
    );
    const r = validateScene([obj(mesh)]);
    const codes = r.issues.map((i) => i.code);
    expect(codes).toContain("degenerate-face");
    expect(codes).toContain("repeated-vertex");
    expect(codes).toContain("face-too-small");
    expect(r.ok).toBe(false);
  });

  it("flags NaN positions and zero/negative scale", () => {
    const mesh = createCube(1);
    mesh.positions[0] = [Number.NaN, 0, 0];
    const r = validateScene([obj(mesh, { scale: [0, -1, 1] })]);
    const codes = r.issues.map((i) => i.code);
    expect(codes).toContain("nan-positions");
    expect(codes).toContain("zero-scale");
    expect(r.ok).toBe(false);
    const neg = validateScene([obj(createCube(1), { scale: [-1, 1, 1] })]);
    expect(neg.issues.some((i) => i.code === "negative-scale")).toBe(true);
  });

  it("gltf preset warns on n-gons and missing UVs", () => {
    const mesh = new EditMesh(
      [[0, 0, 0], [1, 0, 0], [2, 1, 0], [1, 2, 0], [0, 1, 0]],
      [[0, 1, 2, 3, 4]],
    );
    const r = validateScene([obj(mesh)], { preset: "gltf" });
    const codes = r.issues.map((i) => i.code);
    expect(codes).toContain("gltf-ngon");
    expect(codes).toContain("gltf-missing-uvs");
  });

  it("roblox preset warns on wedge part estimate", () => {
    const many = Array.from({ length: 300 }, (_, i) => obj(createCube(1), { id: `o${i}` }));
    const r = validateScene(many, { preset: "roblox" });
    expect(r.issues.some((i) => i.code === "roblox-wedge-count")).toBe(true);
  });

  it("caps issues at 100 and sets truncated", () => {
    const mesh = new EditMesh([[0, 0, 0], [1, 0, 0]], Array.from({ length: 150 }, () => [0, 1]));
    const r = validateScene([obj(mesh)]);
    expect(r.issues.length).toBe(100);
    expect(r.truncated).toBe(true);
  });
});
