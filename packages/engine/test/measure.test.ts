import { describe, expect, it } from "vitest";
import { createCube, type Vec3 } from "@facet/core";
import { measureScene } from "../src/measure";
import type { SceneObject } from "../src/types";

function cube(over: Partial<SceneObject> = {}): SceneObject {
  return {
    id: "o1",
    name: "Cube",
    mesh: createCube(1),
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    slots: [""],
    ...over,
  };
}

describe("measureScene", () => {
  it("unit cube: volume 1, area 6, size 1 (3.5714 studs)", () => {
    const m = measureScene([cube()]);
    expect(m.objects[0].volume).toBeCloseTo(1);
    expect(m.objects[0].surfaceArea).toBeCloseTo(6);
    expect(m.objects[0].faces).toBe(6);
    expect(m.objects[0].triangles).toBe(12);
    expect(m.bounds.size).toEqual([1, 1, 1]);
    expect(m.bounds.sizeStuds[0]).toBeCloseTo(3.5714);
    expect(m.totalVolume).toBeCloseTo(1);
    expect(m.totalSurfaceArea).toBeCloseTo(6);
    expect(m.distance).toBeUndefined();
  });

  it("scaled and translated cube scales volume/area and shifts bounds", () => {
    const m = measureScene([cube({ position: [10, 0, 0] as Vec3, scale: [2, 3, 4] as Vec3 })]);
    expect(m.objects[0].volume).toBeCloseTo(24);
    expect(m.objects[0].surfaceArea).toBeCloseTo(2 * (2 * 3 + 3 * 4 + 4 * 2));
    expect(m.bounds.min[0]).toBeCloseTo(9);
    expect(m.bounds.max[0]).toBeCloseTo(11);
    expect(m.bounds.size).toEqual([2, 3, 4]);
  });

  it("distance between two points; objectId filters", () => {
    const other = cube({ id: "o2", name: "Far", position: [5, 0, 0] as Vec3 });
    const m = measureScene([cube(), other], { objectId: "o2", from: [0, 0, 0], to: [3, 4, 0] });
    expect(m.objects).toHaveLength(1);
    expect(m.objects[0].objectId).toBe("o2");
    expect(m.distance).toBeCloseTo(5);
  });

  it("empty scene returns zero bounds", () => {
    const m = measureScene([]);
    expect(m.bounds.size).toEqual([0, 0, 0]);
    expect(m.totalVolume).toBe(0);
  });
});
