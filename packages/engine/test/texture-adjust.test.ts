import { describe, expect, it } from "vitest";
import type { Command } from "@facet/protocol";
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
const first = (doc: FacetDocument, textureId: string, layerId?: string) => {
  const tex = (doc as any).textures.get(textureId).doc;
  const layer = layerId ? tex.getLayer(layerId) : tex.layers[0];
  return Array.from(layer.pixels.subarray(0, 4)) as number[];
};

function texDoc(fill: [number, number, number, number] = [10, 100, 250, 255]) {
  const doc = new FacetDocument();
  const { id, layerId } = run(doc, { type: "texture.create", width: 4, height: 4, fill })!;
  return { doc, id: id as string, layerId: layerId as string };
}

describe("texture.adjust", () => {
  it("inverts the default (top) layer and keeps alpha", () => {
    const { doc, id } = texDoc();
    run(doc, { type: "texture.adjust", textureId: id, op: "invert" });
    expect(first(doc, id)).toEqual([245, 155, 5, 255]);
  });

  it("targets an explicit layer", () => {
    const { doc, id, layerId } = texDoc([200, 50, 50, 255]);
    run(doc, { type: "texture.adjust", textureId: id, layerId, op: "grayscale" });
    const [r, g, b] = first(doc, id, layerId);
    expect(r).toBe(g);
    expect(g).toBe(b);
  });

  it("brightness and contrast apply the amount", () => {
    const { doc, id } = texDoc([100, 100, 100, 255]);
    run(doc, { type: "texture.adjust", textureId: id, op: "brightness", amount: 0.2 });
    expect(first(doc, id)).toEqual([151, 151, 151, 255]);
    run(doc, { type: "texture.adjust", textureId: id, op: "contrast", amount: -1 });
    expect(first(doc, id)).toEqual([128, 128, 128, 255]);
  });

  it("undo and redo restore the pixels exactly", () => {
    const { doc, id } = texDoc();
    const before = state(doc);
    run(doc, { type: "texture.adjust", textureId: id, op: "invert" });
    const after = state(doc);
    expect(after).not.toBe(before);
    doc.undo();
    expect(state(doc)).toBe(before);
    doc.redo();
    expect(state(doc)).toBe(after);
  });

  it("is deterministic across identical documents and survives save/load", () => {
    const a = texDoc();
    const b = texDoc();
    for (const d of [a, b]) run(d.doc, { type: "texture.adjust", textureId: d.id, op: "contrast", amount: 0.5 });
    expect(state(a.doc)).toBe(state(b.doc));
    const loaded = FacetDocument.fromText(a.doc.serialize());
    expect(first(loaded, a.id)).toEqual(first(a.doc, a.id));
  });

  it("a no-op adjustment adds no undo step", () => {
    const { doc, id } = texDoc([80, 80, 80, 255]);
    doc.undo(); // drop texture.create so we can observe the stack clearly
    doc.redo();
    run(doc, { type: "texture.adjust", textureId: id, op: "grayscale" }); // already grey
    expect(doc.undo()).toBe(true); // undoes texture.create, not the no-op
    expect(doc.objects.size).toBe(0);
    expect((doc as any).textures.has(id)).toBe(false);
  });

  it("rejects invalid input without changing the document", () => {
    const { doc, id, layerId } = texDoc();
    const before = state(doc);
    expect(fail(doc, { type: "texture.adjust", textureId: "t99", op: "invert" })).toContain("Unknown texture");
    expect(fail(doc, { type: "texture.adjust", textureId: id, layerId: "t1-l99", op: "invert" })).toContain("unknown layer");
    expect(fail(doc, { type: "texture.adjust", textureId: id, op: "brightness" })).toContain("amount");
    expect(fail(doc, { type: "texture.adjust", textureId: id, op: "contrast" })).toContain("amount");
    expect(fail(doc, { type: "texture.adjust", textureId: id, op: "brightness", amount: 2 })).toContain("amount");
    expect(fail(doc, { type: "texture.adjust", textureId: id, op: "sepia" as never })).toContain("op");
    expect(fail(doc, { type: "texture.adjust", textureId: id, layerId, op: "invert", amount: Number.NaN })).toContain("amount");
    expect(state(doc)).toBe(before);
  });
});
