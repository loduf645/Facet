import { describe, expect, it } from "vitest";
import type { Command, CommandOf } from "@facet/protocol";
import { FacetDocument } from "../src";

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

function planeDoc() {
  const doc = new FacetDocument();
  const { id } = run(doc, { type: "object.add", primitive: "plane", size: 4, subdivisions: 8 })!;
  return { doc, id: id as string };
}
const ys = (doc: FacetDocument, id: string) => doc.objects.get(id)!.mesh.positions.map((p) => p[1]);

describe("mesh.proportionalTranslate", () => {
  it("moves the selection fully and its neighbourhood by falloff", () => {
    const { doc, id } = planeDoc();
    const centre = doc.objects.get(id)!.mesh.positions.findIndex((p) => p[0] === 0 && p[2] === 0);
    expect(centre).toBeGreaterThanOrEqual(0);
    const res = run(doc, { type: "mesh.proportionalTranslate", id, vertices: [centre], delta: [0, 1, 0], radius: 1.2, falloff: "linear" })!;
    const after = ys(doc, id);
    expect(after[centre]).toBe(1);
    expect(res.moved).toBe(after.filter((y) => y > 0).length);
    expect(res.moved).toBeGreaterThan(1);
    expect(after.every((y) => y >= 0 && y <= 1)).toBe(true);
    // a vertex at the plane corner (about 2.8 away) stays put
    expect(after[0]).toBe(0);
  });

  it("is one undo step and redo restores the result", () => {
    const { doc, id } = planeDoc();
    const before = state(doc);
    run(doc, { type: "mesh.proportionalTranslate", id, vertices: [10], delta: [0, 0.5, 0], radius: 1 });
    const after = state(doc);
    expect(after).not.toBe(before);
    expect(doc.undo()).toBe(true);
    expect(state(doc)).toBe(before);
    expect(doc.redo()).toBe(true);
    expect(state(doc)).toBe(after);
  });

  it("is deterministic: replaying the same command on identical documents gives identical files", () => {
    const cmd = (id: string): Command => ({ type: "mesh.proportionalTranslate", id, vertices: [3, 40, 41], delta: [0.1, 0.3, -0.2], radius: 0.9, falloff: "smooth" });
    const a = planeDoc();
    const b = planeDoc();
    run(a.doc, cmd(a.id));
    run(b.doc, cmd(b.id));
    expect(state(a.doc)).toBe(state(b.doc));
  });

  it("survives a serialize/load round trip", () => {
    const { doc, id } = planeDoc();
    run(doc, { type: "mesh.proportionalTranslate", id, vertices: [12], delta: [0, 1, 0], radius: 1 });
    const loaded = FacetDocument.fromText(doc.serialize());
    expect(ys(loaded, id)).toEqual(ys(doc, id));
  });

  it("works inside an atomic batch and rolls back with a failing sibling", () => {
    const { doc, id } = planeDoc();
    const before = state(doc);
    const bad = doc.executeBatch([
      { type: "mesh.proportionalTranslate", id, vertices: [5], delta: [0, 1, 0], radius: 1 },
      { type: "mesh.proportionalTranslate", id, vertices: [99999], delta: [0, 1, 0], radius: 1 },
    ]);
    expect(bad.ok).toBe(false);
    expect(state(doc)).toBe(before);
    const good = doc.executeBatch([
      { type: "mesh.proportionalTranslate", id, vertices: [5], delta: [0, 1, 0], radius: 1 },
      { type: "mesh.proportionalTranslate", id, vertices: [6], delta: [0, 1, 0], radius: 1 },
    ]);
    expect(good.ok).toBe(true);
    expect(doc.undo()).toBe(true); // whole batch is one undo step
    expect(state(doc)).toBe(before);
  });

  it("rejects invalid input without changing the document", () => {
    const { doc, id } = planeDoc();
    const before = state(doc);
    const base: CommandOf<"mesh.proportionalTranslate"> = { type: "mesh.proportionalTranslate", id, vertices: [1], delta: [0, 1, 0], radius: 1 };
    expect(fail(doc, { ...base, id: "nope" })).toContain("Unknown object");
    expect(fail(doc, { ...base, vertices: [99999] })).toContain("out of range");
    expect(fail(doc, { ...base, vertices: [] })).toContain("vertices");
    expect(fail(doc, { ...base, vertices: [-1] })).toContain("vertices");
    expect(fail(doc, { ...base, radius: 0 })).toContain("radius");
    expect(fail(doc, { ...base, radius: -2 })).toContain("radius");
    expect(fail(doc, { ...base, radius: 10_001 })).toContain("radius");
    expect(fail(doc, { ...base, falloff: "cubic" as never })).toContain("falloff");
    expect(fail(doc, { ...base, delta: [0, 1] as never })).toContain("delta");
    expect(state(doc)).toBe(before);
    expect(doc.canUndo).toBe(true); // only the object.add step; nothing from the failures
    doc.undo();
    expect(doc.canUndo).toBe(false);
  });
});
