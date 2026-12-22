import { describe, expect, it } from "vitest";
import type { Command } from "@facet/protocol";
import { FILE_VERSION, FacetDocument } from "../src";

function run(doc: FacetDocument, cmd: Command) {
  const res = doc.execute(cmd);
  if (!res.ok) throw new Error(res.error);
  return res.result as Record<string, any> | undefined;
}
const fail = (doc: FacetDocument, cmd: Command) => {
  const res = doc.execute(cmd);
  expect(res.ok).toBe(false);
  return res.ok ? "" : res.error;
};
const state = (doc: FacetDocument) => {
  const file = JSON.parse(doc.serialize());
  delete file.counters;
  return JSON.stringify(file);
};

/** A tall box-ish column: cylinder with several rings along y so deformers have something to bend. */
function column() {
  const doc = new FacetDocument();
  const { id } = run(doc, { type: "object.add", primitive: "cylinder", radius: 0.5, height: 4, segments: 12 })!;
  run(doc, { type: "mesh.subdivide", id: id as string, faces: [...Array(doc.objects.get(id as string)!.mesh.faceCount).keys()] } as Command);
  return { doc, id: id as string };
}
const pos = (doc: FacetDocument, id: string) => doc.objects.get(id)!.mesh.positions.map((p) => [...p]);

describe("mesh.deform", () => {
  it("twists, bends and tapers, each as a single undo step", () => {
    for (const cmd of [
      { kind: "twist", axis: "y", amount: 90 },
      { kind: "bend", axis: "y", amount: 60 },
      { kind: "taper", axis: "y", amount: -0.5 },
    ] as const) {
      const { doc, id } = column();
      const before = state(doc);
      const prev = pos(doc, id);
      run(doc, { type: "mesh.deform", id, ...cmd });
      expect(pos(doc, id)).not.toEqual(prev);
      const after = state(doc);
      expect(doc.undo()).toBe(true);
      expect(state(doc)).toBe(before);
      expect(doc.redo()).toBe(true);
      expect(state(doc)).toBe(after);
    }
  });

  it("taper shrinks the far end and keeps the near end", () => {
    const { doc, id } = column();
    const before = pos(doc, id);
    run(doc, { type: "mesh.deform", id, kind: "taper", axis: "y", amount: -0.5 });
    const after = pos(doc, id);
    const radius = (ps: number[][], top: boolean) => {
      const y = top ? Math.max(...ps.map((p) => p[1])) : Math.min(...ps.map((p) => p[1]));
      return Math.max(...ps.filter((p) => p[1] === y).map((p) => Math.hypot(p[0], p[2])));
    };
    expect(radius(after, false)).toBeCloseTo(radius(before, false), 6);
    expect(radius(after, true)).toBeCloseTo(radius(before, true) * 0.5, 6);
  });

  it("amount 0 is a no-op that records no history", () => {
    const { doc, id } = column();
    const before = state(doc);
    run(doc, { type: "mesh.deform", id, kind: "twist", axis: "y", amount: 0 });
    expect(state(doc)).toBe(before);
    expect(doc.undo()).toBe(true); // undoes the earlier subdivide, not a phantom deform
    expect(doc.objects.get(id)!.mesh.faceCount).toBeLessThan(JSON.parse(before).objects[0].mesh.faces.length);
  });

  it("is deterministic across identical documents and survives save/load", () => {
    const a = column();
    const b = column();
    const cmd = (id: string): Command => ({ type: "mesh.deform", id, kind: "bend", axis: "y", amount: 75, direction: "z" });
    run(a.doc, cmd(a.id));
    run(b.doc, cmd(b.id));
    expect(state(a.doc)).toBe(state(b.doc));
    const loaded = FacetDocument.fromText(a.doc.serialize());
    expect(state(loaded)).toBe(state(a.doc));
    expect(JSON.parse(a.doc.serialize()).version).toBe(FILE_VERSION);
  });

  it("rejects invalid input without changing the document", () => {
    const { doc, id } = column();
    const before = state(doc);
    expect(fail(doc, { type: "mesh.deform", id: "nope", kind: "twist", axis: "y", amount: 10 })).toMatch(/nope/);
    expect(fail(doc, { type: "mesh.deform", id, kind: "bend", axis: "y", amount: 10, direction: "y" })).toMatch(/direction/);
    expect(fail(doc, { type: "mesh.deform", id, kind: "twist", axis: "y", amount: 5000 })).toBeTruthy();
    expect(fail(doc, { type: "mesh.deform", id, kind: "taper", axis: "y", amount: -1 })).toBeTruthy();
    expect(state(doc)).toBe(before);
  });

  it("a failing deform inside a batch rolls the whole batch back", () => {
    const { doc, id } = column();
    const before = state(doc);
    const res = doc.executeBatch([
      { type: "mesh.deform", id, kind: "twist", axis: "y", amount: 45 },
      { type: "mesh.deform", id, kind: "bend", axis: "y", amount: 10, direction: "y" },
    ]);
    expect(res.ok).toBe(false);
    expect(state(doc)).toBe(before);
  });

  it("a gradient mask leaves the protected half exactly unchanged and reports coverage", () => {
    const { doc, id } = column();
    const before = pos(doc, id);
    const res = run(doc, {
      type: "mesh.deform",
      id,
      kind: "twist",
      axis: "y",
      amount: 180,
      mask: { kind: "gradient", axis: "y", from: 0.5, to: 2 },
    })!;
    const after = pos(doc, id);
    expect(res.mask.none).toBeGreaterThan(0);
    expect(res.mask.full + res.mask.partial + res.mask.none).toBe(before.length);
    before.forEach((p, i) => {
      if (p[1] <= 0.5) expect(after[i]).toEqual(p);
    });
    expect(after.some((p, i) => p.some((v, k) => v !== before[i][k]))).toBe(true);
  });

  it("rejects a mask with non-finite numbers", () => {
    const { doc, id } = column();
    const msg = fail(doc, { type: "mesh.deform", id, kind: "twist", axis: "y", amount: 10, mask: { kind: "gradient", axis: "y", from: 0, to: Number.POSITIVE_INFINITY } });
    expect(msg).toBeTruthy();
  });
});

describe("masked proportional move and sculpt", () => {
  function planeDoc() {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "plane", size: 4, subdivisions: 8 })!;
    return { doc, id: id as string };
  }

  it("proportional move honours a sphere mask (outside the sphere nothing moves)", () => {
    const { doc, id } = planeDoc();
    const base = pos(doc, id);
    const centre = base.findIndex((p) => p[0] === 0 && p[2] === 0);
    const res = run(doc, {
      type: "mesh.proportionalTranslate",
      id,
      vertices: [centre],
      delta: [0, 1, 0],
      radius: 3,
      falloff: "constant",
      mask: { kind: "sphere", center: [0, 0, 0], radius: 1, softness: 0 },
    })!;
    const after = pos(doc, id);
    after.forEach((p, i) => {
      const d = Math.hypot(base[i][0], base[i][2]);
      if (d >= 1) expect(p).toEqual(base[i]);
      else expect(p[1]).toBe(1);
    });
    expect(res.mask.partial).toBe(0);
    expect(res.mask.full).toBeGreaterThan(0);
  });

  it("without a mask the result has no mask field (backwards compatible)", () => {
    const { doc, id } = planeDoc();
    const res = run(doc, { type: "mesh.proportionalTranslate", id, vertices: [0], delta: [0, 1, 0], radius: 1 })!;
    expect(res).not.toHaveProperty("mask");
  });

  it("an inverted mask edits the complement", () => {
    const a = planeDoc();
    const b = planeDoc();
    const base = pos(a.doc, a.id);
    const m = { kind: "gradient", axis: "x", from: 0, to: 0.0001 } as const;
    const cmd = (id: string, invert: boolean): Command => ({ type: "mesh.proportionalTranslate", id, vertices: [0], delta: [0, 1, 0], radius: 100, falloff: "constant", mask: { ...m, invert } });
    run(a.doc, cmd(a.id, false));
    run(b.doc, cmd(b.id, true));
    const pa = pos(a.doc, a.id);
    const pb = pos(b.doc, b.id);
    base.forEach((p, i) => {
      expect((pa[i][1] - p[1]) + (pb[i][1] - p[1])).toBeCloseTo(1, 9);
    });
  });

  it("sculpt stroke with a mask touches only the unmasked region; undo restores", () => {
    const { doc, id } = planeDoc();
    const before = state(doc);
    const base = pos(doc, id);
    const res = run(doc, {
      type: "sculpt.stroke",
      id,
      dabs: [{ point: [0, 0, 0], normal: [0, 1, 0] }],
      brush: { type: "draw", radius: 3, strength: 1 },
      mask: { kind: "gradient", axis: "x", from: 0, to: 0.0001 },
    })!;
    const after = pos(doc, id);
    expect(res.mask).toBeDefined();
    base.forEach((p, i) => {
      if (p[0] <= 0) expect(after[i]).toEqual(p);
    });
    expect(after.some((p, i) => p[1] !== base[i][1])).toBe(true);
    doc.undo();
    expect(state(doc)).toBe(before);
  });

  it("rejects out-of-range vertices before applying any mask", () => {
    const { doc, id } = planeDoc();
    const before = state(doc);
    fail(doc, { type: "mesh.proportionalTranslate", id, vertices: [99999], delta: [0, 1, 0], radius: 1, mask: { kind: "sphere", center: [0, 0, 0], radius: 1 } });
    expect(state(doc)).toBe(before);
  });
});
