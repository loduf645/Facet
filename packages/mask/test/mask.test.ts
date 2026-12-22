import { describe, expect, it } from "vitest";
import { EditMesh, createCube, createPlane, createUVSphere } from "@facet/core";
import { applyMask, maskSummary, maskWeights, type MaskSpec } from "../src";

/** Vertices on the Y axis at y = 0, 1, 2, 3, 4 joined by thin triangles so neighbour data exists. */
function column(): EditMesh {
  const pos: [number, number, number][] = [];
  const faces: number[][] = [];
  for (let i = 0; i <= 4; i++) pos.push([0, i, 0], [1, i, 0]);
  for (let i = 0; i < 4; i++) faces.push([2 * i, 2 * i + 1, 2 * i + 3, 2 * i + 2]);
  return new EditMesh(pos, faces);
}

describe("gradient", () => {
  it("is 0 before from, 1 after to, smooth in between, and works in reverse", () => {
    const w = maskWeights(column(), { kind: "gradient", axis: "y", from: 1, to: 3 });
    expect(Array.from(w).filter((_, i) => i % 2 === 0)).toEqual([0, 0, 0.5, 1, 1]);
    const rev = maskWeights(column(), { kind: "gradient", axis: "y", from: 3, to: 1 });
    expect(Array.from(rev).filter((_, i) => i % 2 === 0)).toEqual([1, 1, 0.5, 0, 0]);
  });

  it("is monotonic", () => {
    const w = Array.from(maskWeights(column(), { kind: "gradient", axis: "y", from: 0, to: 4 })).filter((_, i) => i % 2 === 0);
    for (let i = 1; i < w.length; i++) expect(w[i]).toBeGreaterThanOrEqual(w[i - 1]);
  });

  it("rejects equal or non-finite ends and unknown axes", () => {
    const m = column();
    expect(() => maskWeights(m, { kind: "gradient", axis: "y", from: 2, to: 2 })).toThrow(RangeError);
    expect(() => maskWeights(m, { kind: "gradient", axis: "y", from: Number.NaN, to: 2 })).toThrow(RangeError);
    expect(() => maskWeights(m, { kind: "gradient", axis: "q" as never, from: 0, to: 1 })).toThrow(RangeError);
  });
});

describe("sphere", () => {
  const spec = (softness?: number): MaskSpec => ({ kind: "sphere", center: [0, 0, 0], radius: 2, softness });
  it("is 1 inside the solid core, falls to 0 at the radius, 0 outside", () => {
    const w = maskWeights(column(), spec(0.5)); // solid to 1, zero from 2
    expect(w[0]).toBe(1); // (0,0,0)
    expect(w[1]).toBe(1); // (1,0,0) at distance 1
    expect(w[2]).toBeGreaterThan(0); // (0,1,0) distance 1, still core
    expect(w[4]).toBeLessThan(1); // (0,2,0) exactly on the radius
    expect(w[4]).toBe(0);
    expect(w[8]).toBe(0);
  });

  it("softness 0 is a hard ball", () => {
    const w = maskWeights(column(), spec(0));
    expect(w[2]).toBe(1);
    expect(w[4]).toBe(0);
  });

  it("rejects bad parameters", () => {
    const m = column();
    expect(() => maskWeights(m, { kind: "sphere", center: [0, 0, 0], radius: 0 })).toThrow(RangeError);
    expect(() => maskWeights(m, { kind: "sphere", center: [0, 0, 0], radius: -1 })).toThrow(RangeError);
    expect(() => maskWeights(m, { kind: "sphere", center: [0, Number.NaN, 0], radius: 1 })).toThrow(RangeError);
    expect(() => maskWeights(m, { kind: "sphere", center: [0, 0], radius: 1 } as never)).toThrow(RangeError);
    expect(() => maskWeights(m, { kind: "sphere", center: [0, 0, 0], radius: 1, softness: 1.5 })).toThrow(RangeError);
  });
});

describe("facing", () => {
  it("selects the top of a sphere with +Y and the bottom with -Y", () => {
    const s = createUVSphere(1, 16, 8);
    const top = maskWeights(s, { kind: "facing", direction: [0, 1, 0], threshold: 0.7, softness: 0 });
    s.positions.forEach((p, i) => {
      if (p[1] > 0.95) expect(top[i]).toBe(1);
      if (p[1] < -0.5) expect(top[i]).toBe(0);
    });
    const bottom = maskWeights(s, { kind: "facing", direction: [0, -2, 0], threshold: 0.7, softness: 0 });
    s.positions.forEach((p, i) => {
      if (p[1] < -0.95) expect(bottom[i]).toBe(1);
      if (p[1] > 0.5) expect(bottom[i]).toBe(0);
    });
  });

  it("softness gives intermediate weights and direction length does not matter", () => {
    const s = createUVSphere(1, 16, 8);
    const a = maskWeights(s, { kind: "facing", direction: [0, 1, 0], threshold: 0.9, softness: 1 });
    const b = maskWeights(s, { kind: "facing", direction: [0, 5, 0], threshold: 0.9, softness: 1 });
    expect(Array.from(a)).toEqual(Array.from(b));
    expect(Array.from(a).some((w) => w > 0 && w < 1)).toBe(true);
  });

  it("vertices without faces get weight by a zero normal (dot 0)", () => {
    const m = new EditMesh([[0, 0, 0]], []);
    expect(maskWeights(m, { kind: "facing", direction: [0, 1, 0], threshold: 0.5, softness: 0 })[0]).toBe(0);
    expect(maskWeights(m, { kind: "facing", direction: [0, 1, 0], threshold: -0.5, softness: 0 })[0]).toBe(1);
  });

  it("rejects bad parameters", () => {
    const m = createCube(1);
    expect(() => maskWeights(m, { kind: "facing", direction: [0, 0, 0] })).toThrow(/zero/);
    expect(() => maskWeights(m, { kind: "facing", direction: [0, Infinity, 0] })).toThrow(RangeError);
    expect(() => maskWeights(m, { kind: "facing", direction: [0, 1, 0], threshold: 2 })).toThrow(RangeError);
    expect(() => maskWeights(m, { kind: "facing", direction: [0, 1, 0], softness: -1 })).toThrow(RangeError);
  });
});

describe("invert and soften", () => {
  it("invert flips every weight", () => {
    const m = column();
    const a = maskWeights(m, { kind: "gradient", axis: "y", from: 1, to: 3 });
    const b = maskWeights(m, { kind: "gradient", axis: "y", from: 1, to: 3, invert: true });
    a.forEach((w, i) => expect(b[i]).toBeCloseTo(1 - w, 12));
  });

  it("soften blurs a hard edge across neighbours but stays within 0..1, and invert commutes with it", () => {
    const m = column();
    const hard = maskWeights(m, { kind: "gradient", axis: "y", from: 1.9, to: 2.1 });
    const soft = maskWeights(m, { kind: "gradient", axis: "y", from: 1.9, to: 2.1, soften: 3 });
    expect(soft[2]).toBeGreaterThan(hard[2]); // vertex at y = 1 picks up weight from y = 2
    expect(soft[6]).toBeLessThan(hard[6]); // vertex at y = 3 loses some
    for (const w of soft) {
      expect(w).toBeGreaterThanOrEqual(0);
      expect(w).toBeLessThanOrEqual(1);
    }
    const inv = maskWeights(m, { kind: "gradient", axis: "y", from: 1.9, to: 2.1, soften: 3, invert: true });
    inv.forEach((w, i) => expect(w).toBeCloseTo(1 - soft[i], 12));
  });

  it("rejects bad soften values and unknown kinds", () => {
    const m = column();
    for (const soften of [-1, 11, 1.5, Number.NaN]) expect(() => maskWeights(m, { kind: "gradient", axis: "y", from: 0, to: 1, soften })).toThrow(RangeError);
    expect(() => maskWeights(m, { kind: "wobble" } as never)).toThrow(RangeError);
  });
});

describe("applyMask and maskSummary", () => {
  it("weight 1 keeps the edit, 0 restores the original exactly, in between blends", () => {
    const original = createPlane(2, 1);
    const edited = original.clone();
    edited.positions.forEach((p) => (p[1] += 1));
    const w = new Float64Array([1, 0, 0.25, 0.5]);
    applyMask(original, edited, w);
    expect(edited.positions.map((p) => p[1])).toEqual([1, 0, 0.25, 0.5]);
    expect(edited.positions[1]).toEqual(original.positions[1]);
  });

  it("rejects mismatched sizes", () => {
    const a = createPlane(2, 1);
    expect(() => applyMask(a, createPlane(2, 2), new Float64Array(4))).toThrow(RangeError);
    expect(() => applyMask(a, a.clone(), new Float64Array(3))).toThrow(RangeError);
  });

  it("summarises weights", () => {
    expect(maskSummary(new Float64Array([1, 1, 0, 0.5, 0.2]))).toEqual({ full: 2, partial: 2, none: 1 });
    expect(maskSummary(new Float64Array([]))).toEqual({ full: 0, partial: 0, none: 0 });
  });

  it("is deterministic and never mutates the mesh when computing weights", () => {
    const s = createUVSphere(1, 12, 6);
    const snap = JSON.stringify(s.toJSON());
    const spec: MaskSpec = { kind: "facing", direction: [1, 1, 0], threshold: 0.3, softness: 0.4, soften: 2 };
    expect(Array.from(maskWeights(s, spec))).toEqual(Array.from(maskWeights(s, spec)));
    expect(JSON.stringify(s.toJSON())).toBe(snap);
  });
});
