import { beforeEach, describe, expect, it } from "vitest";
import { FacetDocument } from "@facet/engine";
import { app, run, select } from "../src/state";
import { constrainMoveDelta, insideBox, sampleHitColor } from "../src/tools";
import type { Hit } from "../src/viewport";

// Gelombang 3 tool math: axis/snap move, box selection, eyedropper albedo.

beforeEach(() => {
  app.doc = new FacetDocument();
  app.sync = null;
  app.selectedObject = null;
});

describe("constrainMoveDelta", () => {
  it("free move without snap passes through", () => {
    expect(constrainMoveDelta([0, 0, 0], [1, 2, 3], "free", null)).toEqual([1, 2, 3]);
  });
  it("axis lock keeps one world axis", () => {
    expect(constrainMoveDelta([0, 0, 0], [1, 2, 3], "x", null)).toEqual([1, 0, 0]);
  });
  it("snap lands the primary object on step multiples", () => {
    // from 0.1 + delta 0.3 = 0.4 -> snapped to 0.5, so delta becomes 0.4
    const d = constrainMoveDelta([0.1, 0, 0], [0.3, 0.31, 0], "free", 0.25);
    expect(d[0]).toBeCloseTo(0.4, 9);
    expect(d[1]).toBeCloseTo(0.25, 9);
  });
  it("snap respects the locked axis only", () => {
    const d = constrainMoveDelta([0, 0.1, 0], [5, 0.3, 5], "y", 0.25);
    expect(d).toEqual([0, 0.4, 0]);
  });
});

describe("insideBox", () => {
  it("selects points inside, ignores behind-camera points", () => {
    const pts = [
      { x: 50, y: 50, behind: false },
      { x: 150, y: 50, behind: false },
      { x: 60, y: 60, behind: true },
      { x: 100, y: 100, behind: false },
    ];
    expect(insideBox(pts, { left: 0, top: 0, right: 100, bottom: 100 })).toEqual([0, 3]);
  });
});

describe("sampleHitColor (eyedropper)", () => {
  function hit(objectId: string, uv: [number, number] | null = null): Hit {
    return { objectId, face: 0, localPoint: [0, 0, 0], localNormal: [0, 1, 0], uv, distance: 1 };
  }
  function addCube(): string {
    const res = run({ type: "object.add", primitive: "cube", name: "Box" });
    if (!res.ok) throw new Error(res.error);
    const id = (res.result as { id: string }).id;
    select(id);
    return id;
  }

  it("default material samples the viewport default colour", () => {
    const id = addCube();
    expect(sampleHitColor(hit(id))).toEqual([185, 190, 200]);
  });

  it("material base colour samples as albedo, not shaded", () => {
    const id = addCube();
    const mat = run({ type: "material.create", name: "Red", baseColor: [1, 0, 0, 1] });
    if (!mat.ok) throw new Error(mat.error);
    const matId = (mat.result as { id: string }).id;
    expect(run({ type: "material.assign", objectId: id, materialId: matId }).ok).toBe(true);
    expect(sampleHitColor(hit(id))).toEqual([255, 0, 0]);
  });

  it("painted texture pixel samples through UV", () => {
    const id = addCube();
    const tex = run({ type: "texture.create", name: "Paint", width: 16, height: 16, fill: [0, 200, 0, 255] });
    if (!tex.ok) throw new Error(tex.error);
    const texId = (tex.result as { id: string }).id;
    const mat = run({ type: "material.create", name: "Painted", baseColor: [1, 1, 1, 1] });
    if (!mat.ok) throw new Error(mat.error);
    const matId = (mat.result as { id: string }).id;
    expect(run({ type: "material.setTexture", materialId: matId, textureId: texId }).ok).toBe(true);
    expect(run({ type: "material.assign", objectId: id, materialId: matId }).ok).toBe(true);
    expect(sampleHitColor(hit(id, [0.5, 0.5]))).toEqual([0, 200, 0]);
  });
});
