import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createCube, createCylinder, createUVSphere, isWatertight, weldVertices } from "@facet/core";
import { unwrapBox } from "@facet/texture";
import {
  encodePng,
  exportGlb,
  exportGltf,
  exportObj,
  exportRbxm,
  exportScene,
  exportStl,
  importGltf,
  importObj,
  importRbxm,
  importStl,
  lz4Decompress,
  readRbxm,
  triangleToWedges,
  utf8Decode,
  type ExportMaterial,
  type ExportObject,
} from "../src";

const red: ExportMaterial = { name: "Red Paint", baseColor: [1, 0, 0, 1], metallic: 0.2, roughness: 0.7 };

function cubeObject(): ExportObject {
  const mesh = createCube(2);
  mesh.uvs = unwrapBox(mesh);
  return { name: "My Cube", mesh, materials: [red] };
}

describe("png", () => {
  it("produces a valid PNG that inflates back to the pixels", () => {
    const px = new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 9, 9, 9, 128]);
    const png = encodePng(2, 2, px);
    expect(Array.from(png.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // locate IDAT
    const text = Buffer.from(png);
    const idat = text.indexOf("IDAT");
    const len = text.readUInt32BE(idat - 4);
    const raw = inflateSync(text.subarray(idat + 4, idat + 4 + len));
    expect(raw.length).toBe(2 * (1 + 8));
    expect(Array.from(raw.subarray(1, 9))).toEqual(Array.from(px.subarray(0, 8)));
    expect(Array.from(raw.subarray(10, 18))).toEqual(Array.from(px.subarray(8, 16)));
  });
});

describe("obj", () => {
  it("round-trips geometry, uvs and material names", () => {
    const files = exportObj([cubeObject()], { baseName: "scene" });
    expect(files.map((f) => f.name)).toEqual(["scene.obj", "scene.mtl"]);
    const text = files[0].data as string;
    expect(text).toContain("usemtl Red_Paint");
    expect(files[1].data as string).toContain("Kd 1 0 0");
    const { objects, warnings } = importObj(text);
    expect(warnings).toEqual([]);
    expect(objects).toHaveLength(1);
    const mesh = objects[0].mesh;
    expect(mesh.validate()).toEqual([]);
    expect(mesh.vertexCount).toBe(8);
    expect(mesh.faceCount).toBe(6);
    expect(mesh.uvs).not.toBeNull();
    expect(mesh.signedVolume()).toBeCloseTo(8);
    expect(objects[0].materials[0].name).toBe("Red_Paint");
  });

  it("handles negative indices, slashes without uv, and multiple objects", () => {
    const text = [
      "o A", "v 0 0 0", "v 1 0 0", "v 0 1 0", "f 1//1 2//1 3//1",
      "o B", "v 0 0 1", "v 1 0 1", "v 0 1 1", "f -3 -2 -1",
    ].join("\n");
    const { objects } = importObj(text);
    expect(objects.map((o) => o.name)).toEqual(["A", "B"]);
    expect(objects[1].mesh.positions[0]).toEqual([0, 0, 1]);
  });

  it("skips degenerate faces with a warning", () => {
    const { objects, warnings } = importObj("v 0 0 0\nv 1 0 0\nf 1 1 2\nf 1 2 99");
    expect(objects).toHaveLength(0);
    expect(warnings.join(" ")).toMatch(/degenerate/);
  });

  it("bakes vertex colours and scale when asked", () => {
    const files = exportObj([cubeObject()], { baseName: "vc", vertexColors: true, scale: 2 });
    const text = files[0].data as string;
    const vLines = text.split("\n").filter((l) => l.startsWith("v "));
    expect(vLines.length).toBeGreaterThan(0);
    for (const l of vLines) expect(l.split(" ")).toHaveLength(7); // v x y z r g b
    expect(vLines.some((l) => l.endsWith("1 0 0"))).toBe(true); // red material
    const { objects } = importObj(text);
    expect(objects[0].mesh.signedVolume()).toBeCloseTo(64); // 8 * 2^3
  });

  it("vertex colours bake the paint texture, not just the base colour", () => {
    // 2x1 texture: left half red paint, right half blue; base colour is
    // grey, so grey output would prove the texture was ignored (the
    // painted-dragon bug found on device, 25 Des 2026).
    const tex = {
      name: "paint", width: 2, height: 1,
      pixels: new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255]),
    };
    const mesh = createCube(2);
    mesh.uvs = mesh.faces.map((face) => face.map((_, c) => [c % 2, 0.5] as [number, number]));
    const files = exportObj(
      [{ name: "Painted", mesh, materials: [{ name: "Grey", baseColor: [1, 1, 1, 1], metallic: 0, roughness: 0.5, texture: tex }] }],
      { baseName: "painted", vertexColors: true },
    );
    const vLines = (files[0].data as string).split("\n").filter((l) => l.startsWith("v "));
    const colours = vLines.map((l) => l.split(" ").slice(4).map(Number));
    // Some vertices must carry red-dominant and some blue-dominant paint;
    // none may be plain grey (which is what base-colour-only produced).
    expect(colours.some(([r, g, b]) => r > 0.6 && b < 0.4)).toBe(true);
    expect(colours.some(([r, g, b]) => b > 0.6 && r < 0.4)).toBe(true);
    expect(colours.every(([r, g, b]) => Math.abs(r - g) > 0.05 || Math.abs(b - g) > 0.05)).toBe(true);
  });

  it("vertex-colour export returns no empty mtl", () => {
    const files = exportObj([cubeObject()], { baseName: "vc", vertexColors: true });
    expect(files.map((f) => f.name)).toEqual(["vc.obj"]);
  });

  it("writes texture PNGs next to the mtl", () => {
    const tex = { name: "paint", width: 1, height: 1, pixels: new Uint8ClampedArray([1, 2, 3, 255]) };
    const files = exportObj([{ ...cubeObject(), materials: [{ ...red, texture: tex }] }], { baseName: "t" });
    expect(files.map((f) => f.name)).toContain("paint.png");
    expect(files[1].data as string).toContain("map_Kd paint.png");
  });
});

describe("stl", () => {
  it("round-trips a closed mesh through binary STL", () => {
    const file = exportStl([{ name: "s", mesh: createUVSphere(1, 12, 8) }]);
    const { objects } = importStl(file.data as Uint8Array);
    const mesh = objects[0].mesh;
    expect(isWatertight(mesh)).toBe(true);
    expect(mesh.signedVolume()).toBeGreaterThan(0);
  });

  it("reads ASCII STL", () => {
    const ascii = `solid t
facet normal 0 0 1
outer loop
vertex 0 0 0
vertex 1 0 0
vertex 0 1 0
endloop
endfacet
endsolid t`;
    const { objects } = importStl(new TextEncoder().encode(ascii));
    expect(objects[0].mesh.faceCount).toBe(1);
  });

  it("rejects garbage", () => {
    expect(() => importStl(new Uint8Array([1, 2, 3]))).toThrow();
  });
});

describe("glb / gltf", () => {
  it("writes a structurally valid GLB", () => {
    const file = exportGlb([cubeObject()]);
    const data = file.data as Uint8Array;
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    expect(dv.getUint32(0, true)).toBe(0x46546c67);
    expect(dv.getUint32(4, true)).toBe(2);
    expect(dv.getUint32(8, true)).toBe(data.length);
    expect(data.length % 4).toBe(0);
    const jsonLen = dv.getUint32(12, true);
    const json = JSON.parse(utf8Decode(data.subarray(20, 20 + jsonLen)));
    expect(json.asset.version).toBe("2.0");
    expect(json.materials[0].name).toBe("Red Paint");
    expect(json.accessors[0].min).toEqual([-1, -1, -1]);
    expect(json.accessors[0].max).toEqual([1, 1, 1]);
    for (const key of Object.keys(json)) if (Array.isArray(json[key])) expect(json[key].length).toBeGreaterThan(0);
  });

  it("exports crease-smoothed normals: sphere blends, cube stays sharp", () => {
    const normalsOf = (data: Uint8Array): Float32Array => {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const jsonLen = dv.getUint32(12, true);
      const json = JSON.parse(utf8Decode(data.subarray(20, 20 + jsonLen)));
      const binStart = 20 + jsonLen + 8;
      const acc = json.accessors[json.meshes[0].primitives[0].attributes.NORMAL];
      const view = json.bufferViews[acc.bufferView];
      const start = binStart + (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
      return new Float32Array(data.buffer, data.byteOffset + start, acc.count * 3);
    };
    const sphereNormals = normalsOf(exportGlb([{ name: "ball", mesh: createUVSphere(1, 24, 16) }]).data as Uint8Array);
    let blended = 0;
    for (let i = 0; i < sphereNormals.length; i += 3) {
      const comps = [Math.abs(sphereNormals[i]), Math.abs(sphereNormals[i + 1]), Math.abs(sphereNormals[i + 2])].filter((c) => c > 0.05);
      if (comps.length >= 2) blended++;
    }
    expect(blended).toBeGreaterThan(50);
    // Shared crease corners: far fewer vertices than flat per-face corners (~1416).
    expect(sphereNormals.length / 3).toBeLessThan(600);
    const cubeNormals = normalsOf(exportGlb([{ name: "box", mesh: createCube(1) }]).data as Uint8Array);
    expect(cubeNormals.length / 3).toBe(24);
    for (let i = 0; i < cubeNormals.length; i += 3) {
      const comps = [Math.abs(cubeNormals[i]), Math.abs(cubeNormals[i + 1]), Math.abs(cubeNormals[i + 2])].sort((a, b) => b - a);
      expect(comps[0]).toBeCloseTo(1, 5);
      expect(comps[1]).toBeCloseTo(0, 5);
    }
  });

  it("round-trips geometry, materials and flipped UVs", () => {
    const obj = cubeObject();
    const { objects, warnings } = importGltf(exportGlb([obj]).data as Uint8Array);
    expect(warnings).toEqual([]);
    const mesh = objects[0].mesh;
    expect(mesh.validate()).toEqual([]);
    expect(mesh.faceCount).toBe(12); // quads come back as triangles
    expect(mesh.signedVolume()).toBeCloseTo(8);
    expect(objects[0].materials[0]).toMatchObject({ name: "Red Paint", metallic: 0.2, roughness: 0.7 });
    expect(mesh.uvs).not.toBeNull();
    const uvs = mesh.uvs!.flat();
    expect(Math.min(...uvs.map((u) => u[1]))).toBeGreaterThanOrEqual(-1e-6);
    expect(Math.max(...uvs.map((u) => u[1]))).toBeLessThanOrEqual(1 + 1e-6);
    // first cube face corner: original and imported v must match after the double flip
    const original = obj.mesh.uvs![0][0];
    const found = mesh.uvs!.flat().some((u) => Math.abs(u[0] - original[0]) < 1e-5 && Math.abs(u[1] - original[1]) < 1e-5);
    expect(found).toBe(true);
    expect(weldVertices(mesh, 1e-6).vertexCount).toBe(8);
  });

  it("imports the self-contained .gltf variant and embeds textures", () => {
    const tex = { name: "paint", width: 2, height: 2, pixels: new Uint8ClampedArray(16).fill(200) };
    const withTex = { ...cubeObject(), materials: [{ ...red, texture: tex }] };
    const file = exportGltf([withTex]);
    const json = JSON.parse(file.data as string);
    expect(json.images[0].mimeType).toBe("image/png");
    expect(json.buffers[0].uri.startsWith("data:application/octet-stream;base64,")).toBe(true);
    const { objects, warnings } = importGltf(file.data as string);
    expect(objects).toHaveLength(1);
    expect(warnings.join(" ")).toMatch(/Textures/);
  });

  it("bakes node transforms and flips winding for mirrored nodes", () => {
    const { json, bin } = (() => {
      const glb = exportGlb([{ name: "tri", mesh: createCube(1) }]).data as Uint8Array;
      const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
      const jl = dv.getUint32(12, true);
      return { json: JSON.parse(utf8Decode(glb.subarray(20, 20 + jl))), bin: glb.subarray(20 + jl + 8) };
    })();
    json.nodes[0].scale = [-1, 1, 1];
    json.nodes[0].translation = [10, 0, 0];
    json.buffers[0].uri = `data:application/octet-stream;base64,${Buffer.from(bin).toString("base64")}`;
    const { objects } = importGltf(JSON.stringify(json));
    const mesh = objects[0].mesh;
    expect(mesh.signedVolume()).toBeGreaterThan(0.99);
    expect(mesh.bounds().min[0]).toBeCloseTo(9.5);
    expect(mesh.bounds().max[0]).toBeCloseTo(10.5);
  });

  it("exports an empty scene as valid JSON without empty arrays", () => {
    const json = JSON.parse(exportGltf([]).data as string);
    expect(json.asset.version).toBe("2.0");
    expect(json.nodes).toBeUndefined();
  });
});

describe("rbxm", () => {
  it("meshpart mode writes a readable model plus companion OBJ", () => {
    const files = exportRbxm([cubeObject()], { modelName: "Test", studsPerUnit: 4, meshIds: { "My Cube": "rbxassetid://123" } });
    expect(files.map((f) => f.name)).toEqual(["Test.rbxm", "My_Cube.obj", "README-roblox.txt"]);
    const { instances, warnings } = readRbxm(files[0].data as Uint8Array);
    expect(warnings).toEqual([]);
    expect(instances).toHaveLength(2);
    const model = instances.find((i) => i.className === "Model")!;
    expect(model.props.Name).toBe("Test");
    expect(model.parent).toBe(-1);
    const part = instances.find((i) => i.className === "MeshPart")!;
    expect(part.parent).toBe(model.ref);
    expect(part.props.Name).toBe("My Cube");
    expect(part.props.MeshId).toBe("rbxassetid://123");
    const [sx, sy, sz] = part.props.Size as number[];
    expect([sx, sy, sz].every((v) => Math.abs(v - 8) < 1e-4)).toBe(true);
    expect(part.props.Color3uint8).toEqual([255, 0, 0]);
    expect(part.props.Anchored).toBe(true);
    // companion OBJ is centred and in studs: a 2-unit cube at 4 studs/unit spans +-4
    const companion = importObj(files[1].data as string).objects[0].mesh.bounds();
    expect(companion.min[0]).toBeCloseTo(-4);
    expect(companion.max[0]).toBeCloseTo(4);
  });

  it("companion OBJ carries vertex colours, no mtllib, and same names dedupe", () => {
    const files = exportRbxm([cubeObject(), cubeObject()], { modelName: "Test" });
    const objs = files.filter((f) => f.name.endsWith(".obj"));
    expect(objs.map((f) => f.name)).toEqual(["My_Cube.obj", "My_Cube_2.obj"]);
    for (const f of objs) {
      const text = f.data as string;
      expect(text).not.toContain("mtllib");
      expect(text).not.toContain("usemtl");
      const vLines = text.split("\n").filter((l) => l.startsWith("v "));
      for (const l of vLines) expect(l.split(" ")).toHaveLength(7);
      expect(vLines.some((l) => l.endsWith("1 0 0"))).toBe(true); // red material survives
    }
    expect(files.some((f) => f.name.endsWith(".mtl"))).toBe(false);
  });

  it("texturePng adds a textured OBJ + composited PNG beside the vertex-colour OBJ", () => {
    // Divergent fixture: orange base colour under red/green paint, so reading
    // the wrong source (base only, or paint only) fails the assertions.
    const tex = {
      name: "paint", width: 2, height: 1,
      pixels: new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 128]),
    };
    const mat: ExportMaterial = { name: "Painted", baseColor: [1, 0.5, 0, 1], metallic: 0, roughness: 0.7, texture: tex };
    const obj = { ...cubeObject(), materials: [mat] };
    const plain = exportRbxm([obj], { modelName: "Test" });
    const files = exportRbxm([obj], { modelName: "Test", texturePng: true });
    expect(files.map((f) => f.name)).toEqual([
      "Test.rbxm", "My_Cube.obj", "My_Cube-textured.obj", "My_Cube-texture.png", "README-roblox.txt",
    ]);
    // The verified vertex-colour companion is byte-identical.
    expect(files[1].data).toBe(plain[1].data);
    const variant = files[2].data as string;
    expect(variant).not.toContain("mtllib");
    expect(variant).not.toContain("usemtl");
    expect(variant).toContain("\nvt ");
    for (const l of variant.split("\n").filter((x) => x.startsWith("v "))) {
      expect(l.split(" ")).toHaveLength(4); // no vertex colours to tint the texture
    }
    // PNG pixels: paint composited over white, multiplied by base colour, opaque.
    const png = Buffer.from(files[3].data as Uint8Array);
    const idat = png.indexOf("IDAT");
    const len = png.readUInt32BE(idat - 4);
    const raw = inflateSync(png.subarray(idat + 4, idat + 4 + len));
    expect(Array.from(raw.subarray(1, 5))).toEqual([255, 0, 0, 255]);
    expect(Array.from(raw.subarray(5, 9))).toEqual([127, 128, 0, 255]);
    const readme = files[4].data as string;
    expect(readme).toContain("TextureID");
    expect(readme).toContain("My_Cube-textured.obj");
    expect(readme).toContain("255, 255, 255");
  });

  it("texturePng skips multi-texture and UV-less objects, and dedupes names", () => {
    const texA = { name: "a", width: 1, height: 1, pixels: new Uint8ClampedArray([255, 0, 0, 255]) };
    const texB = { name: "b", width: 1, height: 1, pixels: new Uint8ClampedArray([0, 0, 255, 255]) };
    const matA: ExportMaterial = { ...red, texture: texA };
    const matB: ExportMaterial = { ...red, name: "Blue", texture: texB };
    const multi = cubeObject();
    multi.mesh.materialIds = multi.mesh.materialIds.map((_, i) => (i % 2 === 0 ? 0 : 1));
    const multiFiles = exportRbxm([{ ...multi, materials: [matA, matB] }], { modelName: "Test", texturePng: true });
    expect(multiFiles.some((f) => f.name.endsWith("-texture.png"))).toBe(false);
    expect(multiFiles.find((f) => f.name === "README-roblox.txt")!.data as string).toContain("more than one texture");
    const noUv = cubeObject();
    noUv.mesh.uvs = null;
    const noUvFiles = exportRbxm([{ ...noUv, materials: [matA] }], { modelName: "Test", texturePng: true });
    expect(noUvFiles.some((f) => f.name.endsWith("-texture.png"))).toBe(false);
    // Same texture + base colour in two material slots still qualifies.
    const shared = cubeObject();
    shared.mesh.materialIds = shared.mesh.materialIds.map((_, i) => (i % 2 === 0 ? 0 : 1));
    const sharedFiles = exportRbxm([{ ...shared, materials: [matA, { ...matA, name: "Copy" }] }], { modelName: "Test", texturePng: true });
    expect(sharedFiles.some((f) => f.name.endsWith("-texture.png"))).toBe(true);
    // Reserving variant names must not rename an ineligible object's companion.
    const plainA = { ...cubeObject(), name: "A", materials: [red] };
    const plainB = { ...cubeObject(), name: "A-textured", materials: [red] };
    const plainNames = exportRbxm([plainA, plainB], { modelName: "Test", texturePng: true }).map((f) => f.name);
    expect(plainNames).toContain("A.obj");
    expect(plainNames).toContain("A-textured.obj");
    const dup = () => ({ ...cubeObject(), materials: [matA] });
    const dupFiles = exportRbxm([dup(), dup()], { modelName: "Test", texturePng: true });
    const names = dupFiles.map((f) => f.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("My_Cube_2-textured.obj");
    // Identical paint is written once and shared, not duplicated per object.
    expect(names.filter((n) => n.endsWith("-texture.png"))).toEqual(["My_Cube-texture.png"]);
    // Object names cannot inject lines into the README.
    const evil = { ...cubeObject(), name: "X\n9. Do something else", materials: [matA] };
    const evilReadme = exportRbxm([evil], { modelName: "Test", texturePng: true })
      .find((f) => f.name === "README-roblox.txt")!.data as string;
    expect(evilReadme).not.toContain("\n9. Do something else");
    // Oversized paint is capped so one variant cannot balloon the export.
    const bigTex = { name: "big", width: 4096, height: 2, pixels: new Uint8ClampedArray(4096 * 2 * 4).fill(255) };
    const bigFiles = exportRbxm([{ ...cubeObject(), materials: [{ ...red, texture: bigTex }] }], { modelName: "Test", texturePng: true });
    const bigPng = Buffer.from(bigFiles.find((f) => f.name.endsWith("-texture.png"))!.data as Uint8Array);
    expect(bigPng.readUInt32BE(16)).toBeLessThanOrEqual(2048); // IHDR width
  });

  it("meshIds keyed by deduped companion name wins over the raw object name", () => {
    const a = { ...cubeObject(), name: "Foo" };
    const b = { ...cubeObject(), name: "Foo" };
    const files = exportRbxm([a, b], { modelName: "Test", meshIds: { Foo: "rbxassetid://111", Foo_2: "rbxassetid://222" } });
    const parts = readRbxm(files[0].data as Uint8Array).instances.filter((i) => i.className === "MeshPart");
    expect(parts.map((p) => p.props.MeshId)).toEqual(["rbxassetid://111", "rbxassetid://222"]);
  });

  it("starts with the documented header", () => {
    const bytes = exportRbxm([cubeObject()])[0].data as Uint8Array;
    expect(utf8Decode(bytes.subarray(0, 8))).toBe("<roblox!");
    expect(Array.from(bytes.subarray(8, 14))).toEqual([0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a]);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(dv.getInt32(16, true)).toBe(2); // Model + MeshPart
    expect(dv.getInt32(20, true)).toBe(2);
    expect(utf8Decode(bytes.subarray(bytes.length - 9))).toBe("</roblox>");
  });

  it("wedge mode writes two wedges per triangle and refuses oversized meshes", () => {
    const tiny = { name: "cyl", mesh: createCylinder(0.5, 1, 4, true) };
    const files = exportRbxm([tiny], { mode: "wedges" });
    const { instances } = readRbxm(files[0].data as Uint8Array);
    const wedges = instances.filter((i) => i.className === "WedgePart");
    expect(wedges.length).toBe(2 * (4 * 2 + 2 * 2)); // 4 side quads + 2 square caps = 12 tris
    expect(() => exportRbxm([{ name: "big", mesh: createUVSphere(1, 32, 24) }], { mode: "wedges", maxTriangles: 100 })).toThrow(RangeError);
  });

  it("triangleToWedges preserves area and yields orthonormal frames", () => {
    const a = [0, 0, 0] as [number, number, number];
    const b = [4, 0, 0] as [number, number, number];
    const c = [1, 3, 2] as [number, number, number];
    const [w1, w2] = triangleToWedges(a, b, c)!;
    const area = 0.5 * Math.hypot(...[
      (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]),
      (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]),
      (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]),
    ]);
    expect(0.5 * w1.size[1] * w1.size[2] + 0.5 * w2.size[1] * w2.size[2]).toBeCloseTo(area, 6);
    for (const w of [w1, w2]) {
      const cols = [0, 1, 2].map((k) => [w.rot[k], w.rot[3 + k], w.rot[6 + k]]);
      for (const col of cols) expect(Math.hypot(...col)).toBeCloseTo(1, 6);
      expect(cols[0][0] * cols[1][0] + cols[0][1] * cols[1][1] + cols[0][2] * cols[1][2]).toBeCloseTo(0, 6);
      // right-handed: right x up = back
      const [r, u, k] = cols;
      const cr = [r[1] * u[2] - r[2] * u[1], r[2] * u[0] - r[0] * u[2], r[0] * u[1] - r[1] * u[0]];
      cr.forEach((v, i) => expect(v).toBeCloseTo(k[i], 6));
    }
    expect(triangleToWedges(a, a, b)).toBeNull();
  });

  it("imports Part blocks and reports skipped MeshParts", () => {
    // build a file by hand-assembling instances through the exporter: MeshPart gets skipped
    const { objects, warnings } = importRbxm(exportRbxm([cubeObject()])[0].data as Uint8Array);
    expect(objects).toHaveLength(0);
    expect(warnings.join(" ")).toMatch(/MeshPart/);
  });

  it("rejects non-rbxm data", () => {
    expect(() => readRbxm(new Uint8Array(40))).toThrow(/Roblox/);
  });

  it("decodes LZ4 blocks", () => {
    // "abcabcabcabc" -> literals "abc", then match offset 3, length 9
    const compressed = new Uint8Array([0x35, 0x61, 0x62, 0x63, 0x03, 0x00]);
    expect(utf8Decode(lz4Decompress(compressed, 12))).toBe("abcabcabcabc");
    expect(() => lz4Decompress(new Uint8Array([0x10, 0x61, 0x09, 0x00]), 3)).toThrow();
  });
});

describe("exportScene", () => {
  it("dispatches every format", () => {
    const objs = [cubeObject()];
    expect(exportScene("obj", objs)[0].name).toBe("facet-scene.obj");
    expect(exportScene("stl", objs)[0].name).toBe("facet-scene.stl");
    expect(exportScene("glb", objs)[0].name).toBe("facet-scene.glb");
    expect(exportScene("gltf", objs)[0].name).toBe("facet-scene.gltf");
    expect(exportScene("rbxm", objs, { baseName: "m" })[0].name).toBe("m.rbxm");
  });
});

describe("obj material name collisions (audit final)", () => {
  it("same safeName materials keep separate newmtl entries and colours", () => {
    const mesh = createCube(2);
    const a: ExportMaterial = { name: "Red!", baseColor: [1, 0, 0, 1], metallic: 0, roughness: 0.5 };
    const b: ExportMaterial = { name: "Red?", baseColor: [0, 0, 1, 1], metallic: 0, roughness: 0.5 };
    const files = exportObj(
      [
        { name: "A", mesh, materials: [a] },
        { name: "B", mesh, materials: [b] },
      ],
      { baseName: "scene" },
    );
    const mtl = String(files.find((f) => f.name.endsWith(".mtl"))!.data);
    const obj = String(files.find((f) => f.name.endsWith(".obj"))!.data);
    expect(mtl).toContain("newmtl Red\n");
    expect(mtl).toContain("newmtl Red_2");
    expect(mtl).toContain("Kd 1 0 0");
    expect(mtl).toContain("Kd 0 0 1");
    expect(obj).toContain("usemtl Red\n");
    expect(obj).toContain("usemtl Red_2");
  });
});
