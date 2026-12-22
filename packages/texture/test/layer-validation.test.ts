import { describe, expect, it } from "vitest";
import { TextureDoc, type TextureDocJSON } from "../src";

// TextureDoc.fromJSON must validate layer metadata, not just
// pixels — corrupt blend/opacity/id used to crash or silently corrupt
// flatten(), and duplicate ids made layer commands hit the wrong layer.

function validJSON(): TextureDocJSON {
  const doc = new TextureDoc(4, 4);
  doc.addLayer("Base", [255, 0, 0, 255]);
  return JSON.parse(JSON.stringify(doc.toJSON())) as TextureDocJSON;
}

describe("TextureDoc.fromJSON layer metadata validation", () => {
  it("round-trips a valid document", () => {
    const doc = TextureDoc.fromJSON(validJSON());
    expect(doc.layers).toHaveLength(1);
    expect(doc.layers[0].name).toBe("Base");
    expect(Array.from(doc.flatten().slice(0, 4))).toEqual([255, 0, 0, 255]);
  });

  it("rejects unknown and prototype blend modes", () => {
    for (const blend of ["bogus", "toString", "constructor"]) {
      const json = validJSON();
      (json.layers[0] as { blend: string }).blend = blend;
      expect(() => TextureDoc.fromJSON(json)).toThrow(RangeError);
    }
  });

  it("rejects out-of-range / non-finite opacity and non-boolean visible", () => {
    for (const opacity of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, -0.1, "1"]) {
      const json = validJSON();
      (json.layers[0] as { opacity: unknown }).opacity = opacity;
      expect(() => TextureDoc.fromJSON(json)).toThrow(RangeError);
    }
    const json = validJSON();
    (json.layers[0] as { visible: unknown }).visible = "false";
    expect(() => TextureDoc.fromJSON(json)).toThrow(RangeError);
  });

  it("rejects duplicate, empty and non-string layer ids", () => {
    const dup = validJSON();
    dup.layers.push({ ...dup.layers[0] });
    expect(() => TextureDoc.fromJSON(dup)).toThrow(RangeError);
    for (const id of ["", 7, null]) {
      const json = validJSON();
      (json.layers[0] as { id: unknown }).id = id;
      expect(() => TextureDoc.fromJSON(json)).toThrow(RangeError);
    }
  });

  it("rejects non-array layers and non-object entries", () => {
    const json = validJSON();
    (json as { layers: unknown }).layers = {};
    expect(() => TextureDoc.fromJSON(json)).toThrow(RangeError);
    const json2 = validJSON();
    (json2.layers as unknown[])[0] = null;
    expect(() => TextureDoc.fromJSON(json2)).toThrow(RangeError);
  });

  it("sanitises a missing layer name instead of rejecting the file", () => {
    const json = validJSON();
    (json.layers[0] as { name: unknown }).name = undefined;
    const doc = TextureDoc.fromJSON(json);
    expect(doc.layers[0].name).toBe("Layer 1");
  });

  it("does not copy foreign fields onto layers", () => {
    const json = validJSON();
    (json.layers[0] as Record<string, unknown>).evil = true;
    const doc = TextureDoc.fromJSON(json);
    expect("evil" in doc.layers[0]).toBe(false);
  });
});
