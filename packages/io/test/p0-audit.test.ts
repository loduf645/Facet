import { describe, expect, it } from "vitest";
import { importGltf, importObj, importStl, lz4Decompress, readRbxm } from "../src";

/** Minimal glTF with one triangle; overrides let each test break one thing. */
function gltf(overrides: Record<string, unknown> = {}): string {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const buf = Buffer.concat([Buffer.from(positions.buffer), Buffer.from(indices.buffer)]);
  const json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength },
    ],
    buffers: [{ uri: `data:application/octet-stream;base64,${buf.toString("base64")}`, byteLength: buf.length }],
    ...overrides,
  };
  return JSON.stringify(json);
}

describe("P0 audit blockers (io import)", () => {
  it("imports the sane triangle", () => {
    expect(importGltf(gltf()).objects).toHaveLength(1);
  });

  it("shared/cyclic glTF nodes do not expand exponentially", () => {
    // Each node lists the next twice: without a visited set, depth 12 is
    // 4096 visits and depth 30 is ~1e9. With it: one object, one warning.
    const nodes: { mesh?: number; children?: number[] }[] = [];
    for (let i = 0; i < 12; i++) nodes.push({ children: [i + 1, i + 1] });
    nodes.push({ mesh: 0 });
    const { objects, warnings } = importGltf(gltf({ nodes, scenes: [{ nodes: [0] }] }));
    expect(objects).toHaveLength(1);
    expect(warnings.join(" ")).toMatch(/shared\/cyclic/);
  });

  it("glTF accessor count is validated before allocation", () => {
    const bad = gltf({
      accessors: [
        { bufferView: 0, componentType: 5126, count: 50_000_000, type: "VEC3" },
        { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
      ],
    });
    expect(() => importGltf(bad)).toThrow(/count/);
    const overrun = gltf({
      accessors: [
        { bufferView: 0, componentType: 5126, count: 100, type: "VEC3" },
        { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
      ],
    });
    expect(() => importGltf(overrun)).toThrow(/overruns/);
  });

  it("glTF face indices must reference real vertices", () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const indices = new Uint16Array([0, 1, 99]);
    const buf = Buffer.concat([Buffer.from(positions.buffer), Buffer.from(indices.buffer)]);
    const bad = gltf({
      buffers: [{ uri: `data:application/octet-stream;base64,${buf.toString("base64")}`, byteLength: buf.length }],
    });
    expect(() => importGltf(bad)).toThrow(/vertex 99/);
  });

  it("OBJ non-finite vertices are skipped with a warning, not imported", () => {
    const text = ["v 0 0 0", "v 1 0 0", "v 0 1 0", "v NaN 1 0", "v 1e999 0 0", "f 1 2 3", "f 1 2 4", "f 1 2 5"].join("\n");
    const { objects, warnings } = importObj(text);
    expect(objects).toHaveLength(1);
    expect(objects[0].mesh.faceCount).toBe(1);
    expect(objects[0].mesh.positions.flat().every(Number.isFinite)).toBe(true);
    expect(warnings.join(" ")).toMatch(/non-finite/);
  });

  it("STL non-finite triangles are skipped with a warning", () => {
    const text = [
      "solid x",
      "facet normal 0 0 1",
      "outer loop",
      "vertex 0 0 0",
      "vertex 1 0 0",
      "vertex 0 1 0",
      "endloop",
      "endfacet",
      "facet normal 0 0 1",
      "outer loop",
      "vertex NaN 0 0",
      "vertex 1 0 0",
      "vertex 0 1 0",
      "endloop",
      "endfacet",
      "endsolid x",
    ].join("\n");
    const { objects, warnings } = importStl(new TextEncoder().encode(text));
    expect(objects).toHaveLength(1);
    expect(objects[0].mesh.positions.flat().every(Number.isFinite)).toBe(true);
    expect(warnings.join(" ")).toMatch(/non-finite/);
  });

  it("RBXM/LZ4 declared sizes cannot claim huge allocations", () => {
    expect(() => lz4Decompress(new Uint8Array([0x10, 0x61]), 300 * 1024 * 1024)).toThrow(/implausible/);
    // Hand-built header + one INST chunk claiming a 300 MB raw body.
    const head = new Uint8Array(32 + 16);
    head.set(new TextEncoder().encode("<roblox!"), 0);
    head.set([0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a], 8);
    const dv = new DataView(head.buffer);
    dv.setInt32(16, 1, true);
    dv.setInt32(20, 1, true);
    head.set(new TextEncoder().encode("INST"), 32);
    dv.setUint32(32 + 4, 4, true); // compressed length
    dv.setUint32(32 + 8, 300 * 1024 * 1024, true); // raw length claim
    expect(() => readRbxm(head)).toThrow(/too large|implausible|Truncated/);
  });
});
