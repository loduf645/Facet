import { describe, expect, it } from "vitest";
import { bytesToBase64 } from "@facet/texture";
import { FacetDocument } from "../src/document";

function docWithTexture() {
  const doc = new FacetDocument();
  const res = doc.execute({ type: "texture.create", name: "Paint", width: 8, height: 8, fill: [255, 0, 0, 255] });
  const { id, layerId } = (res as { result: { id: string; layerId: string } }).result;
  return { doc, textureId: id, baseLayerId: layerId };
}

describe("texture layers + image import", () => {
  it("add/update/move/delete layers with undo", () => {
    const { doc, textureId, baseLayerId } = docWithTexture();
    const added = doc.execute({ type: "texture.addLayer", textureId, name: "Detail" });
    const layerId = (added as { result: { layerId: string } }).result.layerId;
    let layers = doc.describe().textures[0].layers;
    expect(layers.map((l) => l.name)).toEqual(["Background", "Detail"]);

    doc.execute({ type: "texture.updateLayer", textureId, layerId, opacity: 0.5, blend: "multiply", visible: false });
    layers = doc.describe().textures[0].layers;
    expect(layers[1]).toMatchObject({ opacity: 0.5, blend: "multiply", visible: false });

    doc.execute({ type: "texture.moveLayer", textureId, layerId, toIndex: 0 });
    expect(doc.describe().textures[0].layers[0].id).toBe(layerId);
    doc.undo();
    expect(doc.describe().textures[0].layers[1].id).toBe(layerId);

    doc.execute({ type: "texture.deleteLayer", textureId, layerId });
    expect(doc.describe().textures[0].layers).toHaveLength(1);
    doc.undo();
    expect(doc.describe().textures[0].layers).toHaveLength(2);

    // The last layer is protected; unknown layers error without side effects.
    doc.execute({ type: "texture.deleteLayer", textureId, layerId });
    const last = doc.execute({ type: "texture.deleteLayer", textureId, layerId: baseLayerId });
    expect(last.ok).toBe(false);
    expect(doc.describe().textures[0].layers).toHaveLength(1);
  });

  it("importImage writes a new layer, flattens over UV colour, undoes cleanly", () => {
    const { doc, textureId } = docWithTexture();
    const pixels = new Uint8Array(8 * 8 * 4);
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = 0; pixels[i + 1] = 255; pixels[i + 2] = 0; pixels[i + 3] = 128;
    }
    const res = doc.execute({
      type: "texture.importImage", textureId, width: 8, height: 8,
      name: "Photo", pixels: bytesToBase64(pixels),
    });
    expect(res.ok).toBe(true);
    const tex = doc.textures.get(textureId)!.doc;
    expect(tex.layers.map((l) => l.name)).toEqual(["Background", "Photo"]);
    const flat = tex.flatten();
    // 50% green over opaque red.
    expect(flat[0]).toBeGreaterThan(100);
    expect(flat[0]).toBeLessThan(160);
    expect(flat[1]).toBeGreaterThan(100);
    expect(flat[3]).toBe(255);
    doc.undo();
    expect(tex.layers).toHaveLength(1);
    doc.redo();
    expect(tex.layers).toHaveLength(2);

    // Wrong dimensions / payload are rejected with actionable errors.
    const bad = doc.execute({ type: "texture.importImage", textureId, width: 4, height: 4, pixels: bytesToBase64(new Uint8Array(64)) });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toMatch(/scale the image/);
    const short = doc.execute({ type: "texture.importImage", textureId, width: 8, height: 8, pixels: bytesToBase64(new Uint8Array(16)) });
    expect(short.ok).toBe(false);
  });

  it("imported image survives serialize round-trip", () => {
    const { doc, textureId } = docWithTexture();
    const pixels = new Uint8Array(8 * 8 * 4).fill(200);
    doc.execute({ type: "texture.importImage", textureId, width: 8, height: 8, pixels: bytesToBase64(pixels) });
    const restored = FacetDocument.fromText(doc.serialize());
    const layers = restored.describe().textures[0].layers;
    expect(layers).toHaveLength(2);
    expect(restored.textures.get(textureId)!.doc.flatten()[0]).toBeGreaterThan(190);
  });
});

describe("pre-1.0: atomic load", () => {
  it("corrupt file never half-replaces the live scene; duplicate ids and lying counters are caught", () => {
    const doc = new FacetDocument();
    doc.execute({ type: "object.add", primitive: "cube", size: 1, name: "Keep" });
    const good = JSON.parse(doc.serialize());

    const dup = structuredClone(good);
    dup.objects.push(structuredClone(dup.objects[0]));
    expect(() => doc.load(JSON.stringify(dup))).toThrow(/duplicate object id/);
    expect([...doc.objects.values()].map((o) => o.name)).toEqual(["Keep"]);

    const badGroup = structuredClone(good);
    badGroup.groups = [{ id: "g1", name: "Broken", objectIds: "not-a-list" }];
    expect(() => doc.load(JSON.stringify(badGroup))).toThrow(/invalid member list/);
    expect([...doc.objects.values()].map((o) => o.name)).toEqual(["Keep"]);

    const lying = structuredClone(good);
    lying.counters = { o: 0 };
    doc.load(JSON.stringify(lying));
    const added = doc.execute({ type: "object.add", primitive: "cube", size: 1, name: "Next" });
    const newId = (added as { result: { id: string } }).result.id;
    expect(newId).not.toBe(good.objects[0].id);
    expect(doc.objects.size).toBe(2);
  });
});
