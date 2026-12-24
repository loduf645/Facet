import { describe, expect, it } from "vitest";
import { hitWorld } from "../src/tools";
import { hintText } from "../src/hints";
import type { Hit } from "../src/viewport";

const hit = (localPoint: [number, number, number], localNormal: [number, number, number]): Hit => ({
  objectId: "target",
  face: 0,
  localPoint,
  localNormal,
  uv: null,
  distance: 1,
});

describe("hitWorld (place on surface target)", () => {
  it("identity transform passes point and normal through", () => {
    const { point, normal } = hitWorld(hit([1, 2, 3], [0, 1, 0]), { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] });
    expect(point).toEqual([1, 2, 3]);
    expect(normal).toEqual([0, 1, 0]);
  });

  it("applies position, rotation and scale to the point", () => {
    // Rotate +90° about Y: local +X becomes world -Z; scale 2 doubles first.
    const { point } = hitWorld(hit([1, 0, 0], [1, 0, 0]), { position: [10, 0, 0], rotation: [0, Math.PI / 2, 0], scale: [2, 1, 1] });
    expect(point[0]).toBeCloseTo(10);
    expect(point[2]).toBeCloseTo(-2);
  });

  it("normal uses the inverse-scale rule and stays unit length", () => {
    // Non-uniform scale [2,1,1] tilts a 45° normal toward Y.
    const inv = Math.SQRT1_2;
    const { normal } = hitWorld(hit([0, 0, 0], [inv, inv, 0]), { position: [0, 0, 0], rotation: [0, 0, 0], scale: [2, 1, 1] });
    expect(Math.hypot(...normal)).toBeCloseTo(1);
    expect(normal[1]).toBeGreaterThan(normal[0]);
    expect(normal[0] / normal[1]).toBeCloseTo(0.5);
  });

  it("mirrored (negative scale) target flips the normal component", () => {
    const { normal } = hitWorld(hit([0, 0, 0], [1, 0, 0]), { position: [0, 0, 0], rotation: [0, 0, 0], scale: [-1, 1, 1] });
    expect(normal).toEqual([-1, 0, 0]);
  });
});

describe("placing hint", () => {
  it("object mode shows the place instruction while armed", () => {
    expect(hintText("object", true, true, "Wheel", true, false, "face", false, true)).toContain("Tap a surface to place");
    expect(hintText("object", true, true, "Wheel", true, false, "face", false, false)).not.toContain("Tap a surface");
  });
});
