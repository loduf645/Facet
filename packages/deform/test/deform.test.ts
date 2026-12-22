import { describe, expect, it } from "vitest";
import { EditMesh, createCube, createCylinder, createPlane, type Vec3 } from "@facet/core";
import { deformMesh, sinCos } from "../src";

/** A 1 x 1 x 4 bar along Y with vertices every 0.5 on two sides (enough rows to see curvature). */
function bar(): EditMesh {
  const pos: Vec3[] = [];
  const faces: number[][] = [];
  for (let i = 0; i <= 8; i++) pos.push([-0.5, i * 0.5, 0], [0.5, i * 0.5, 0]);
  for (let i = 0; i < 8; i++) faces.push([2 * i, 2 * i + 1, 2 * i + 3, 2 * i + 2]);
  return new EditMesh(pos, faces);
}

describe("sinCos", () => {
  it("matches Math.sin/cos to ~1e-14 across a wide range, including negatives and quadrant borders", () => {
    for (let x = -30; x <= 30; x += 0.0371) {
      const [s, c] = sinCos(x);
      expect(Math.abs(s - Math.sin(x))).toBeLessThan(1e-14);
      expect(Math.abs(c - Math.cos(x))).toBeLessThan(1e-14);
    }
    for (const k of [0, 1, 2, 3, 4, -1, -2, -3]) {
      const [s, c] = sinCos((k * Math.PI) / 2);
      expect(s).toBeCloseTo(Math.sin((k * Math.PI) / 2), 12);
      expect(c).toBeCloseTo(Math.cos((k * Math.PI) / 2), 12);
    }
  });

  it("rejects non-finite and huge angles", () => {
    expect(() => sinCos(Number.NaN)).toThrow(RangeError);
    expect(() => sinCos(Infinity)).toThrow(RangeError);
    expect(() => sinCos(1e9)).toThrow(RangeError);
  });
});

describe("twist", () => {
  it("rotates cross-sections progressively, zero at the middle, and keeps radius and height", () => {
    const m = bar();
    const r = deformMesh(m, { kind: "twist", axis: "y", amount: 180 });
    // middle row (y = 2) untouched, end rows turned by +-90 degrees
    const mid = r.positions[8];
    expect(mid[0]).toBeCloseTo(-0.5, 12);
    expect(mid[2]).toBeCloseTo(0, 12);
    const top = r.positions[16]; // y = 4, t = 0.5 -> +90 deg
    expect(Math.hypot(top[0], top[2])).toBeCloseTo(0.5, 12);
    expect(Math.abs(top[0])).toBeLessThan(1e-12); // (-0.5, 0) rotated 90 degrees about Y lies on the Z axis
    m.positions.forEach((p, i) => {
      expect(r.positions[i][1]).toBe(p[1]);
      expect(Math.hypot(r.positions[i][0], r.positions[i][2])).toBeCloseTo(Math.hypot(p[0], p[2]), 12);
    });
  });

  it("twisting by +a then -a restores the mesh", () => {
    const m = bar();
    const back = deformMesh(deformMesh(m, { kind: "twist", axis: "y", amount: 200 }), { kind: "twist", axis: "y", amount: -200 });
    back.positions.forEach((p, i) => p.forEach((c, k) => expect(c).toBeCloseTo(m.positions[i][k], 12)));
  });
});

describe("taper", () => {
  it("keeps the start, scales the end by 1 + amount and the middle in between", () => {
    const r = deformMesh(bar(), { kind: "taper", axis: "y", amount: -0.5 });
    expect(Math.abs(r.positions[0][0])).toBeCloseTo(0.5, 12); // y = 0
    expect(Math.abs(r.positions[8][0])).toBeCloseTo(0.375, 12); // y = 2, factor 0.75
    expect(Math.abs(r.positions[16][0])).toBeCloseTo(0.25, 12); // y = 4, factor 0.5
    expect(r.positions[16][1]).toBe(4);
  });

  it("a positive taper widens the far end", () => {
    const r = deformMesh(bar(), { kind: "taper", axis: "y", amount: 1 });
    expect(Math.abs(r.positions[16][0])).toBeCloseTo(1, 12);
  });
});

describe("bend", () => {
  it("curves the bar toward +direction with the middle fixed in length direction", () => {
    const m = bar();
    const r = deformMesh(m, { kind: "bend", axis: "y", amount: 90, direction: "x" });
    expect(r.positions[8][1]).toBeCloseTo(2, 12); // middle stays at its height
    expect(r.positions[16][0]).toBeGreaterThan(r.positions[8][0]); // ends curl toward +x
    expect(r.positions[0][0]).toBeGreaterThan(r.positions[8][0]);
    expect(r.positions[17][1]).toBeLessThan(4); // inner fibre (x = +0.5) gets shorter ...
    expect(r.positions[16][1]).toBeGreaterThan(4); // ... outer fibre (x = -0.5) longer
    r.positions.forEach((p, i) => expect(p[2]).toBe(m.positions[i][2])); // third axis untouched
  });

  it("keeps the centreline length equal to the original (arc length)", () => {
    // centreline: vertices with x = 0 offset -> use a single-column strip
    const pos: Vec3[] = [];
    for (let i = 0; i <= 8; i++) pos.push([0, i * 0.5, 0]);
    const line = new EditMesh(pos, []);
    const r = deformMesh(line, { kind: "bend", axis: "y", amount: 120, direction: "x" });
    let len = 0;
    for (let i = 1; i < r.positions.length; i++) {
      const a = r.positions[i - 1];
      const b = r.positions[i];
      len += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    }
    expect(len).toBeGreaterThan(3.9); // chord sum of a 4 m arc sampled at 8 segments
    expect(len).toBeLessThanOrEqual(4 + 1e-9);
  });

  it("negative amount bends the other way; default direction is the next axis", () => {
    const pos = bar().positions;
    const a = deformMesh(new EditMesh(pos, []), { kind: "bend", axis: "y", amount: 60, direction: "x" });
    const b = deformMesh(new EditMesh(pos, []), { kind: "bend", axis: "y", amount: -60, direction: "x" });
    expect(a.positions[16][0]).toBeGreaterThan(0);
    expect(b.positions[16][0]).toBeLessThan(0);
    const dflt = deformMesh(new EditMesh(pos, []), { kind: "bend", axis: "y", amount: 60 }); // y -> z
    expect(dflt.positions[16][2]).toBeGreaterThan(0);
  });
});

describe("general", () => {
  it("amount 0, an empty mesh and a zero-length axis return an unchanged copy", () => {
    const m = bar();
    for (const kind of ["twist", "bend", "taper"] as const) {
      const r = deformMesh(m, { kind, axis: "y", amount: 0 });
      expect(r).not.toBe(m);
      expect(r.positions).toEqual(m.positions);
    }
    expect(deformMesh(new EditMesh([], []), { kind: "twist", axis: "y", amount: 90 }).vertexCount).toBe(0);
    const flat = createPlane(2, 2); // zero extent along y
    expect(deformMesh(flat, { kind: "twist", axis: "y", amount: 90 }).positions).toEqual(flat.positions);
  });

  it("keeps topology, UVs and materials; never mutates the input; is deterministic", () => {
    const c = createCylinder(0.5, 2, 12);
    c.materialIds = c.faces.map((_, i) => i % 2);
    const snap = JSON.stringify(c.toJSON());
    const a = deformMesh(c, { kind: "bend", axis: "y", amount: 75 });
    const b = deformMesh(c, { kind: "bend", axis: "y", amount: 75 });
    expect(JSON.stringify(c.toJSON())).toBe(snap);
    expect(a.faces).toEqual(c.faces);
    expect(a.materialIds).toEqual(c.materialIds);
    expect(JSON.stringify(a.toJSON())).toBe(JSON.stringify(b.toJSON()));
  });

  it("rejects out-of-range amounts, bad axes/directions and non-finite meshes", () => {
    const m = createCube(1);
    expect(() => deformMesh(m, { kind: "twist", axis: "y", amount: 721 })).toThrow(RangeError);
    expect(() => deformMesh(m, { kind: "bend", axis: "y", amount: -361 })).toThrow(RangeError);
    expect(() => deformMesh(m, { kind: "taper", axis: "y", amount: -1 })).toThrow(RangeError);
    expect(() => deformMesh(m, { kind: "taper", axis: "y", amount: 11 })).toThrow(RangeError);
    expect(() => deformMesh(m, { kind: "twist", axis: "y", amount: Number.NaN })).toThrow(RangeError);
    expect(() => deformMesh(m, { kind: "twist", axis: "w" as never, amount: 10 })).toThrow(RangeError);
    expect(() => deformMesh(m, { kind: "wobble" as never, axis: "y", amount: 10 })).toThrow(RangeError);
    expect(() => deformMesh(m, { kind: "bend", axis: "y", amount: 10, direction: "y" })).toThrow(/differ/);
    expect(() => deformMesh(m, { kind: "bend", axis: "y", amount: 10, direction: "q" as never })).toThrow(RangeError);
    expect(() => deformMesh(new EditMesh([[0, 0, 0], [Number.NaN, 1, 0]], []), { kind: "twist", axis: "y", amount: 10 })).toThrow(/non-finite/);
  });
});
