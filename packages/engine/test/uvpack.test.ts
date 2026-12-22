import { describe, expect, it } from "vitest";
import type { Command } from "@facet/protocol";
import { ENGINES, FILE_VERSION, FacetDocument } from "../src";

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

function unwrapped() {
  const doc = new FacetDocument();
  const { id } = run(doc, { type: "object.add", primitive: "sphere", radius: 1, segments: 16, rings: 8 })!;
  run(doc, { type: "uv.unwrap", id: id as string, method: "smart" });
  return { doc, id: id as string };
}
const uvs = (doc: FacetDocument, id: string) => doc.objects.get(id)!.mesh.uvs!;

describe("uv.pack", () => {
  it("re-packs islands inside the unit square and reports islands, coverage and scale", () => {
    const { doc, id } = unwrapped();
    const res = run(doc, { type: "uv.pack", id, margin: 0.05, rotate: true })!;
    expect(res.islands).toBeGreaterThan(1);
    expect(res.coverage).toBeGreaterThan(0.2);
    expect(res.coverage).toBeLessThanOrEqual(1);
    expect(res.scale).toBeGreaterThan(0);
    for (const face of uvs(doc, id)) for (const [u, v] of face) {
      expect(u).toBeGreaterThanOrEqual(0);
      expect(u).toBeLessThanOrEqual(1);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
  });

  it("is one undo step and redo restores the result", () => {
    const { doc, id } = unwrapped();
    const before = state(doc);
    run(doc, { type: "uv.pack", id, rotate: true });
    const after = state(doc);
    expect(after).not.toBe(before);
    expect(doc.undo()).toBe(true);
    expect(state(doc)).toBe(before);
    expect(doc.redo()).toBe(true);
    expect(state(doc)).toBe(after);
  });

  it("is deterministic across identical documents and survives save/load", () => {
    const a = unwrapped();
    const b = unwrapped();
    for (const d of [a, b]) run(d.doc, { type: "uv.pack", id: d.id });
    expect(state(a.doc)).toBe(state(b.doc));
    const loaded = FacetDocument.fromText(a.doc.serialize());
    expect(uvs(loaded, a.id)).toEqual(uvs(a.doc, a.id));
  });

  it("is atomic inside a batch", () => {
    const { doc, id } = unwrapped();
    const before = state(doc);
    expect(doc.executeBatch([{ type: "uv.pack", id }, { type: "uv.pack", id: "nope" }]).ok).toBe(false);
    expect(state(doc)).toBe(before);
  });

  it("rejects missing UVs, unknown objects and bad options without changing the document", () => {
    const { doc, id } = unwrapped();
    const { id: plain } = run(doc, { type: "object.add", primitive: "cube", size: 1 })! as { id: string };
    const before = state(doc);
    expect(fail(doc, { type: "uv.pack", id: plain })).toContain("no UVs");
    expect(fail(doc, { type: "uv.pack", id: "nope" })).toContain("Unknown object");
    expect(fail(doc, { type: "uv.pack", id, margin: 0.9 })).toContain("margin");
    expect(fail(doc, { type: "uv.pack", id, margin: -1 })).toContain("margin");
    expect(fail(doc, { type: "uv.pack", id, rotate: "yes" as never })).toContain("rotate");
    expect(state(doc)).toBe(before);
  });
});

describe("ENGINES", () => {
  it("lists every engine package once, sorted, with semver versions", () => {
    expect(ENGINES.map((e) => e.name)).toEqual(
      ["anim", "core", "decimate", "deform", "engine", "io", "mask", "protocol", "repair", "sculpt", "texture"].map((n) => `@facet/${n}`),
    );
    for (const e of ENGINES) expect(e.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(Object.isFrozen(ENGINES)).toBe(true);
  });

  it("exports the project file version", () => {
    expect(FILE_VERSION).toBe(1);
  });
});
