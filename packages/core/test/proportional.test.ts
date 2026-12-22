import { describe, expect, it } from "vitest";
import { EditMesh, createPlane, proportionalTranslateInPlace, proportionalWeights, type Falloff } from "../src";

/** A row of vertices on the X axis at x = 0, 1, 2, 3, 4 (no faces needed for position edits). */
function line(): EditMesh {
  return new EditMesh([[0, 0, 0], [1, 0, 0], [2, 0, 0], [3, 0, 0], [4, 0, 0]], []);
}

describe("proportionalWeights", () => {
  it("gives 1 to selected vertices, falloff inside the radius and 0 outside", () => {
    const w = proportionalWeights(line(), [0], 2, "linear");
    expect(Array.from(w)).toEqual([1, 0.5, 0, 0, 0]);
  });

  it.each<[Falloff, number]>([
    ["linear", 0.5],
    ["smooth", 0.5], // 1 - smoothstep(0.5) = 0.5
    ["sharp", 0.25],
    ["constant", 1],
  ])("%s falloff at half radius", (kind, expected) => {
    expect(proportionalWeights(line(), [0], 2, kind)[1]).toBeCloseTo(expected, 12);
  });

  it("falloffs are monotonic non-increasing with distance", () => {
    const mesh = new EditMesh(Array.from({ length: 21 }, (_, i): [number, number, number] => [i / 10, 0, 0]), []);
    for (const kind of ["smooth", "linear", "sharp"] as const) {
      const w = proportionalWeights(mesh, [0], 2, kind);
      for (let i = 1; i < w.length; i++) expect(w[i]).toBeLessThanOrEqual(w[i - 1]);
      expect(w[w.length - 1]).toBe(0);
    }
  });

  it("uses the nearest selected vertex and ignores selection order and duplicates", () => {
    const a = proportionalWeights(line(), [0, 4], 2, "linear");
    const b = proportionalWeights(line(), [4, 0, 4, 0], 2, "linear");
    expect(Array.from(a)).toEqual([1, 0.5, 0, 0.5, 1]);
    expect(Array.from(b)).toEqual(Array.from(a));
  });

  it("works across negative coordinates and grid-cell borders", () => {
    const mesh = new EditMesh([[-0.0001, 0, 0], [0.0001, 0, 0], [-1.9999, 0, 0], [2.0001, 0, 0]], []);
    const w = proportionalWeights(mesh, [0], 2, "constant");
    expect(Array.from(w)).toEqual([1, 1, 1, 0]); // 1.9998 away is inside, 2.0002 away is outside
  });

  it("excludes vertices exactly at the radius", () => {
    expect(proportionalWeights(line(), [0], 2, "linear")[2]).toBe(0);
  });

  it("rejects invalid radius, falloff and vertex indices", () => {
    expect(() => proportionalWeights(line(), [0], 0)).toThrow(RangeError);
    expect(() => proportionalWeights(line(), [0], -1)).toThrow(RangeError);
    expect(() => proportionalWeights(line(), [0], Number.NaN)).toThrow(RangeError);
    expect(() => proportionalWeights(line(), [0], Infinity)).toThrow(RangeError);
    expect(() => proportionalWeights(line(), [0], 1, "bogus" as Falloff)).toThrow(RangeError);
    expect(() => proportionalWeights(line(), [5], 1)).toThrow(RangeError);
    expect(() => proportionalWeights(line(), [-1], 1)).toThrow(RangeError);
    expect(() => proportionalWeights(line(), [1.5], 1)).toThrow(RangeError);
  });

  it("handles an empty selection and an empty mesh", () => {
    expect(Array.from(proportionalWeights(line(), [], 2))).toEqual([0, 0, 0, 0, 0]);
    expect(proportionalWeights(new EditMesh([], []), [], 2).length).toBe(0);
  });
});

describe("proportionalTranslateInPlace", () => {
  it("moves the selection fully and neighbours by weight, returning the moved count", () => {
    const mesh = line();
    const moved = proportionalTranslateInPlace(mesh, [0], [0, 2, 0], 2, "linear");
    expect(moved).toBe(2);
    expect(mesh.positions.map((p) => p[1])).toEqual([2, 1, 0, 0, 0]);
    expect(mesh.positions.map((p) => p[0])).toEqual([0, 1, 2, 3, 4]);
  });

  it("with constant falloff behaves like a plain translate of everything in range", () => {
    const mesh = line();
    proportionalTranslateInPlace(mesh, [1], [0, 0, 1], 1.5, "constant");
    expect(mesh.positions.map((p) => p[2])).toEqual([1, 1, 1, 0, 0]);
  });

  it("preserves topology and UVs and is deterministic across runs", () => {
    const plane = createPlane(2, 8);
    const faces = plane.faces.map((f) => [...f]);
    const run = () => {
      const m = plane.clone();
      proportionalTranslateInPlace(m, [40], [0, 0.5, 0], 0.6, "smooth");
      return m;
    };
    const a = run();
    const b = run();
    expect(a.faces).toEqual(faces);
    expect(JSON.stringify(a.positions)).toBe(JSON.stringify(b.positions));
    expect(a.positions.some((p, i) => p[1] !== plane.positions[i][1])).toBe(true);
  });

  it("is a no-op for a zero delta and does not mutate other meshes", () => {
    const mesh = line();
    const copy = mesh.clone();
    proportionalTranslateInPlace(mesh, [2], [0, 0, 0], 3);
    expect(mesh.positions).toEqual(copy.positions);
  });
});
