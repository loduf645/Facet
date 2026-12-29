import { DEFAULT_CREASE_ANGLE_DEG, EditMesh, buildIndexedTriangles, weldVertices, type Vec2 } from "@facet/core";
import { ByteWriter, base64ToBytes, bytesToBase64, utf8Decode, utf8Encode } from "./bytes";
import { encodePng } from "./png";
import { safeName, type ExportAnimation, type ExportFile, type ExportMaterial, type ExportObject, type ImportResult, type ImportedMaterial, type ImportedObject } from "./types";

const FLOAT = 5126;
const UINT = 5125;
const ARRAY_BUFFER = 34962;
const ELEMENT_ARRAY_BUFFER = 34963;

interface Built {
  json: Record<string, unknown>;
  bin: Uint8Array;
}

function build(objects: ExportObject[], opts: { animations?: ExportAnimation[] }): Built {
  const bin = new ByteWriter();
  const bufferViews: Record<string, unknown>[] = [];
  const accessors: Record<string, unknown>[] = [];
  const nodes: Record<string, unknown>[] = [];
  const meshes: Record<string, unknown>[] = [];
  const materials: Record<string, unknown>[] = [];
  const textures: Record<string, unknown>[] = [];
  const images: Record<string, unknown>[] = [];
  const materialIndex = new Map<ExportMaterial, number>();
  const imageIndex = new Map<ExportMaterial, number>();
  const nodeByKey = new Map<string, number>();

  const addView = (data: Uint8Array, target?: number): number => {
    bin.align(4);
    const view: Record<string, unknown> = { buffer: 0, byteOffset: bin.length, byteLength: data.length };
    if (target) view.target = target;
    bin.bytes(data);
    bufferViews.push(view);
    return bufferViews.length - 1;
  };
  const addAccessor = (view: number, componentType: number, count: number, type: string, extra: Record<string, unknown> = {}): number => {
    accessors.push({ bufferView: view, componentType, count, type, ...extra });
    return accessors.length - 1;
  };
  const f32Bytes = (arr: Float32Array) => new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  const u32Bytes = (arr: Uint32Array) => new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);

  const materialFor = (m: ExportMaterial): number => {
    const cached = materialIndex.get(m);
    if (cached !== undefined) return cached;
    const pbr: Record<string, unknown> = {
      baseColorFactor: [...m.baseColor],
      metallicFactor: m.metallic,
      roughnessFactor: m.roughness,
    };
    if (m.texture) {
      let img = imageIndex.get(m);
      if (img === undefined) {
        const png = encodePng(m.texture.width, m.texture.height, m.texture.pixels);
        images.push({ bufferView: addView(png), mimeType: "image/png", name: m.texture.name });
        img = images.length - 1;
        imageIndex.set(m, img);
      }
      textures.push({ source: img, sampler: 0 });
      pbr.baseColorTexture = { index: textures.length - 1 };
    }
    const material: Record<string, unknown> = { name: m.name, pbrMetallicRoughness: pbr };
    if ((m.transmission ?? 0) > 0) {
      material.extensions = { KHR_materials_transmission: { transmissionFactor: m.transmission } };
    }
    if (m.baseColor[3] < 1) material.alphaMode = "BLEND";
    if (m.emissive) material.emissiveFactor = [...m.emissive];
    materials.push(material);
    materialIndex.set(m, materials.length - 1);
    return materials.length - 1;
  };

  for (const obj of objects) {
    // Same crease rule as the viewport, so the export shades like the app.
    const t = buildIndexedTriangles(obj.mesh, { creaseAngleDeg: DEFAULT_CREASE_ANGLE_DEG, creaseGuide: obj.creaseGuide });
    if (t.indices.length === 0) continue;

    const vertexCount = t.positions.length / 3;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < vertexCount; i++) {
      for (let k = 0; k < 3; k++) {
        const v = t.positions[i * 3 + k];
        if (v < min[k]) min[k] = v;
        if (v > max[k]) max[k] = v;
      }
    }
    const attributes: Record<string, number> = {};
    attributes.POSITION = addAccessor(addView(f32Bytes(t.positions), ARRAY_BUFFER), FLOAT, vertexCount, "VEC3", { min, max });
    attributes.NORMAL = addAccessor(addView(f32Bytes(t.normals), ARRAY_BUFFER), FLOAT, vertexCount, "VEC3");
    if (t.uvs) {
      const flipped = new Float32Array(t.uvs.length);
      for (let i = 0; i < t.uvs.length; i += 2) {
        flipped[i] = t.uvs[i];
        flipped[i + 1] = 1 - t.uvs[i + 1]; // glTF UV origin is top-left
      }
      attributes.TEXCOORD_0 = addAccessor(addView(f32Bytes(flipped), ARRAY_BUFFER), FLOAT, vertexCount, "VEC2");
    }

    const byMaterial = new Map<number, number[]>();
    for (let tri = 0; tri < t.triangleMaterial.length; tri++) {
      const m = t.triangleMaterial[tri];
      const list = byMaterial.get(m);
      if (list) list.push(tri);
      else byMaterial.set(m, [tri]);
    }
    const primitives: Record<string, unknown>[] = [];
    for (const [matId, tris] of [...byMaterial].sort((a, b) => a[0] - b[0])) {
      const idx = new Uint32Array(tris.length * 3);
      tris.forEach((tri, i) => {
        idx[i * 3] = t.indices[tri * 3];
        idx[i * 3 + 1] = t.indices[tri * 3 + 1];
        idx[i * 3 + 2] = t.indices[tri * 3 + 2];
      });
      const primitive: Record<string, unknown> = {
        attributes,
        indices: addAccessor(addView(u32Bytes(idx), ELEMENT_ARRAY_BUFFER), UINT, idx.length, "SCALAR"),
        mode: 4,
      };
      const material = obj.materials?.[matId];
      if (material) primitive.material = materialFor(material);
      primitives.push(primitive);
    }
    meshes.push({ name: safeName(obj.name), primitives });
    const node: Record<string, unknown> = { name: safeName(obj.name), mesh: meshes.length - 1 };
    if (obj.local) {
      node.translation = [...obj.local.position];
      node.rotation = [...obj.local.rotation];
      node.scale = [...obj.local.scale];
    }
    nodes.push(node);
    if (obj.key !== undefined) nodeByKey.set(obj.key, nodes.length - 1);
  }

  const animations: Record<string, unknown>[] = [];
  for (const anim of opts.animations ?? []) {
    const samplers: Record<string, unknown>[] = [];
    const channels: Record<string, unknown>[] = [];
    for (const ch of anim.channels) {
      const node = nodeByKey.get(ch.objectKey);
      if (node === undefined || ch.times.length === 0) continue;
      const input = addAccessor(addView(f32Bytes(new Float32Array(ch.times))), FLOAT, ch.times.length, "SCALAR", {
        min: [ch.times[0]],
        max: [ch.times[ch.times.length - 1]],
      });
      const output = addAccessor(addView(f32Bytes(new Float32Array(ch.values))), FLOAT, ch.times.length, ch.path === "rotation" ? "VEC4" : "VEC3");
      samplers.push({ input, output, interpolation: "LINEAR" });
      channels.push({ sampler: samplers.length - 1, target: { node, path: ch.path } });
    }
    if (channels.length > 0) animations.push({ name: safeName(anim.name, "Animation"), samplers, channels });
  }

  bin.align(4);
  const json: Record<string, unknown> = {
    asset: { version: "2.0", generator: "Facet" },
    scene: 0,
    scenes: [{ name: "Facet scene", nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes,
    buffers: [{ byteLength: bin.length }],
    bufferViews,
    accessors,
  };
  if (materials.length > 0) json.materials = materials;
  if (materials.some((m) => (m as { extensions?: object }).extensions)) {
    json.extensionsUsed = ["KHR_materials_transmission"];
  }
  if (animations.length > 0) json.animations = animations;
  if (textures.length > 0) {
    json.textures = textures;
    json.images = images;
    json.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }];
  }
  if (nodes.length === 0) {
    // an empty but valid file: glTF forbids empty arrays
    for (const key of ["nodes", "meshes", "bufferViews", "accessors", "buffers"]) delete json[key];
    json.scenes = [{ name: "Facet scene" }];
  }
  return { json, bin: bin.toBytes() };
}

/** Binary glTF 2.0. Textures are embedded as PNG; UVs are flipped to glTF's top-left origin. */
export function exportGlb(objects: ExportObject[], opts: { baseName?: string; animations?: ExportAnimation[] } = {}): ExportFile {
  const { json, bin } = build(objects, opts);
  const jsonBytes = utf8Encode(JSON.stringify(json));
  const jsonPadded = new ByteWriter().bytes(jsonBytes).align(4, 0x20).toBytes();
  const binPadded = new ByteWriter().bytes(bin).align(4).toBytes();
  const hasBin = json.buffers !== undefined;
  const total = 12 + 8 + jsonPadded.length + (hasBin ? 8 + binPadded.length : 0);
  const w = new ByteWriter();
  w.u32(0x46546c67).u32(2).u32(total);
  w.u32(jsonPadded.length).u32(0x4e4f534a).bytes(jsonPadded);
  if (hasBin) w.u32(binPadded.length).u32(0x004e4942).bytes(binPadded);
  return { name: `${safeName(opts.baseName ?? "facet-scene", "facet-scene")}.glb`, mime: "model/gltf-binary", data: w.toBytes() };
}

/** Self-contained .gltf (buffer embedded as a base64 data URI). */
export function exportGltf(objects: ExportObject[], opts: { baseName?: string; animations?: ExportAnimation[] } = {}): ExportFile {
  const { json, bin } = build(objects, opts);
  if (Array.isArray(json.buffers)) {
    (json.buffers as Record<string, unknown>[])[0].uri = `data:application/octet-stream;base64,${bytesToBase64(bin)}`;
  }
  return {
    name: `${safeName(opts.baseName ?? "facet-scene", "facet-scene")}.gltf`,
    mime: "model/gltf+json",
    data: JSON.stringify(json),
  };
}

// ---------------------------------------------------------------------------------------------
// import
// ---------------------------------------------------------------------------------------------

type Mat4 = number[]; // column-major

const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function mul(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = s;
    }
  }
  return out;
}

function trs(t: number[] = [0, 0, 0], q: number[] = [0, 0, 0, 1], s: number[] = [1, 1, 1]): Mat4 {
  const [x, y, z, w] = q;
  return [
    (1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0], 0,
    2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1], 0,
    2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}

const det3 = (m: Mat4): number =>
  m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);

interface GltfJson {
  scene?: number;
  scenes?: { nodes?: number[] }[];
  nodes?: { name?: string; mesh?: number; children?: number[]; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }[];
  meshes?: { name?: string; primitives: { attributes: Record<string, number>; indices?: number; material?: number; mode?: number }[] }[];
  materials?: {
    name?: string;
    emissiveFactor?: number[];
    pbrMetallicRoughness?: { baseColorFactor?: number[]; metallicFactor?: number; roughnessFactor?: number; baseColorTexture?: unknown };
  }[];
  accessors?: {
    bufferView?: number;
    byteOffset?: number;
    componentType: number;
    count: number;
    type: string;
    normalized?: boolean;
    sparse?: unknown;
  }[];
  bufferViews?: { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number }[];
  buffers?: { uri?: string; byteLength: number }[];
}

const TYPE_SIZE: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const COMPONENT_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };

function parseContainer(data: Uint8Array | string, resources: Record<string, Uint8Array>): { json: GltfJson; buffers: Uint8Array[] } {
  let jsonText: string;
  let glbBin: Uint8Array | null = null;
  if (typeof data !== "string" && data.length >= 12 && new DataView(data.buffer, data.byteOffset).getUint32(0, true) === 0x46546c67) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let offset = 12;
    let text = "";
    while (offset + 8 <= data.length) {
      const len = view.getUint32(offset, true);
      if (offset + 8 + len > data.length) throw new Error("Truncated GLB chunk");
      const type = view.getUint32(offset + 4, true);
      const body = data.subarray(offset + 8, offset + 8 + len);
      if (type === 0x4e4f534a) text = utf8Decode(body);
      else if (type === 0x004e4942 && !glbBin) glbBin = body;
      offset += 8 + len + ((4 - (len % 4)) % 4);
    }
    jsonText = text;
  } else {
    jsonText = typeof data === "string" ? data : utf8Decode(data);
  }
  const json = JSON.parse(jsonText) as GltfJson;
  const buffers = (json.buffers ?? []).map((b, i) => {
    if (b.uri === undefined) {
      if (i === 0 && glbBin) return glbBin;
      throw new Error(`glTF buffer ${i} has no data`);
    }
    if (b.uri.startsWith("data:")) return base64ToBytes(b.uri.slice(b.uri.indexOf(",") + 1));
    const res = resources[decodeURIComponent(b.uri)];
    if (!res) throw new Error(`glTF references external buffer "${b.uri}" that was not provided`);
    return res;
  });
  return { json, buffers };
}

function readAccessor(json: GltfJson, buffers: Uint8Array[], index: number): { values: number[]; size: number } {
  const acc = json.accessors?.[index];
  if (!acc) throw new Error(`glTF accessor ${index} missing`);
  if (acc.sparse) throw new Error("Sparse accessors are not supported");
  const size = TYPE_SIZE[acc.type];
  const compBytes = COMPONENT_BYTES[acc.componentType];
  if (!size || !compBytes) throw new Error(`Unsupported accessor type ${acc.type}/${acc.componentType}`);
  // Validate counts and ranges BEFORE allocating: a header claiming tens of
  // millions of elements over a tiny buffer must fail fast, not allocate.
  if (!Number.isInteger(acc.count) || acc.count < 0 || acc.count > 2_000_000 || acc.count * size > 6_000_000) {
    throw new Error(`glTF accessor ${index} count ${acc.count} is out of range`);
  }
  const values = new Array<number>(acc.count * size).fill(0);
  if (acc.bufferView === undefined) return { values, size };
  const view = json.bufferViews?.[acc.bufferView];
  if (!view) throw new Error(`glTF bufferView ${acc.bufferView} missing`);
  const buffer = buffers[view.buffer];
  if (!buffer) throw new Error(`glTF buffer ${view.buffer} missing`);
  const viewStart = view.byteOffset ?? 0;
  if (!Number.isInteger(viewStart) || viewStart < 0 || !Number.isInteger(view.byteLength) || view.byteLength < 0 || viewStart + view.byteLength > buffer.length) {
    throw new Error(`glTF bufferView ${acc.bufferView} range is outside its buffer`);
  }
  const dv = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const stride = view.byteStride ?? size * compBytes;
  if (!Number.isInteger(stride) || stride < compBytes || stride > 1024) throw new Error(`glTF bufferView ${acc.bufferView} byteStride is invalid`);
  const accOffset = acc.byteOffset ?? 0;
  if (!Number.isInteger(accOffset) || accOffset < 0) throw new Error(`glTF accessor ${index} byteOffset is invalid`);
  const base = viewStart + accOffset;
  const needed = acc.count === 0 ? 0 : accOffset + (acc.count - 1) * stride + size * compBytes;
  if (needed > view.byteLength) throw new Error(`glTF accessor ${index} overruns its bufferView`);
  for (let i = 0; i < acc.count; i++) {
    for (let k = 0; k < size; k++) {
      const o = base + i * stride + k * compBytes;
      let v: number;
      switch (acc.componentType) {
        case 5126: v = dv.getFloat32(o, true); break;
        case 5125: v = dv.getUint32(o, true); break;
        case 5123: v = dv.getUint16(o, true); if (acc.normalized) v /= 65535; break;
        case 5122: v = dv.getInt16(o, true); if (acc.normalized) v = Math.max(v / 32767, -1); break;
        case 5121: v = dv.getUint8(o); if (acc.normalized) v /= 255; break;
        default: v = dv.getInt8(o); if (acc.normalized) v = Math.max(v / 127, -1); break;
      }
      values[i * size + k] = v;
    }
  }
  return { values, size };
}

/**
 * Imports glTF/GLB geometry and material factors (triangle primitives only). Textures are not
 * imported — a warning is returned when the file has them. Node transforms are baked.
 */
export function importGltf(data: Uint8Array | string, opts: { resources?: Record<string, Uint8Array>; name?: string } = {}): ImportResult {
  const warnings: string[] = [];
  const { json, buffers } = parseContainer(data, opts.resources ?? {});
  const objects: ImportedObject[] = [];
  let sawTexture = false;
  let skippedModes = 0;

  const unit = (v: number | undefined, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fallback;
  const materialOf = (index: number | undefined): ImportedMaterial => {
    if (index !== undefined && (!Number.isInteger(index) || index < 0 || index >= (json.materials?.length ?? 0))) {
      throw new Error(`glTF material ${index} missing`);
    }
    const m = index === undefined ? undefined : json.materials?.[index];
    const pbr = m?.pbrMetallicRoughness;
    if (pbr?.baseColorTexture) sawTexture = true;
    const c = pbr?.baseColorFactor ?? [1, 1, 1, 1];
    return {
      name: m?.name ?? "default",
      baseColor: [unit(c[0], 1), unit(c[1], 1), unit(c[2], 1), unit(c[3], 1)],
      metallic: unit(pbr?.metallicFactor, 1),
      roughness: unit(pbr?.roughnessFactor, 1),
      emissive: m?.emissiveFactor ? [unit(m.emissiveFactor[0], 0), unit(m.emissiveFactor[1], 0), unit(m.emissiveFactor[2], 0)] : undefined,
    };
  };

  // A DAG of shared child nodes would otherwise expand exponentially
  // (depth 17 of shared pairs = 131k objects from <1 KB). glTF nodes form
  // a tree; a revisited node is malformed, so visit each at most once.
  const visitedNodes = new Set<number>();
  let totalVertices = 0;
  let totalFaces = 0;
  const visit = (nodeIndex: number, parent: Mat4, depth: number): void => {
    if (depth > 64) throw new Error("glTF node hierarchy too deep");
    if (visitedNodes.has(nodeIndex)) {
      if (!warnings.some((w) => w.includes("shared/cyclic"))) warnings.push("glTF node graph has shared/cyclic nodes; repeats were skipped");
      return;
    }
    visitedNodes.add(nodeIndex);
    if (objects.length > 500) throw new Error("glTF file has too many objects (over 500)");
    const node = json.nodes?.[nodeIndex];
    if (!node) return;
    const local = node.matrix && node.matrix.length === 16 ? node.matrix : trs(node.translation, node.rotation, node.scale);
    const world = mul(parent, local);
    if (node.mesh !== undefined) {
      const obj = meshToObject(json.meshes?.[node.mesh], node.name, world);
      if (obj) objects.push(obj);
    }
    for (const child of node.children ?? []) visit(child, world, depth + 1);
  };

  const meshToObject = (
    meshDef: NonNullable<GltfJson["meshes"]>[number] | undefined,
    nodeName: string | undefined,
    world: Mat4,
  ): ImportedObject | null => {
    if (!meshDef) return null;
    const mesh = new EditMesh();
    const uvs: Vec2[][] = [];
    let anyUv = false;
    const materials: ImportedMaterial[] = [];
    const slotOf = new Map<number | undefined, number>();

    for (const prim of meshDef.primitives) {
      if ((prim.mode ?? 4) !== 4) {
        skippedModes++;
        continue;
      }
      if (prim.attributes.POSITION === undefined) throw new Error("glTF primitive has no POSITION attribute");
      const pos = readAccessor(json, buffers, prim.attributes.POSITION);
      if (pos.size !== 3) throw new Error("glTF POSITION accessor must be VEC3");
      const uv = prim.attributes.TEXCOORD_0 !== undefined ? readAccessor(json, buffers, prim.attributes.TEXCOORD_0) : null;
      if (uv && uv.size !== 2) throw new Error("glTF TEXCOORD_0 accessor must be VEC2");
      const indexAcc = prim.indices !== undefined ? readAccessor(json, buffers, prim.indices) : null;
      if (indexAcc && indexAcc.size !== 1) throw new Error("glTF indices accessor must be SCALAR");
      const index = indexAcc?.values ?? null;
      const base = mesh.positions.length;
      const count = pos.values.length / 3;
      totalVertices += count;
      totalFaces += Math.floor((index ? index.length : count) / 3);
      if (totalVertices > 2_000_000 || totalFaces > 2_000_000) throw new Error("glTF file is too large (over 2M vertices/faces)");
      for (let i = 0; i < count; i++) {
        const x = pos.values[i * 3];
        const y = pos.values[i * 3 + 1];
        const z = pos.values[i * 3 + 2];
        const wx = world[0] * x + world[4] * y + world[8] * z + world[12];
        const wy = world[1] * x + world[5] * y + world[9] * z + world[13];
        const wz = world[2] * x + world[6] * y + world[10] * z + world[14];
        if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) throw new Error("glTF vertex position is not finite");
        mesh.addVertex([wx, wy, wz]);
      }
      let slot = slotOf.get(prim.material);
      if (slot === undefined) {
        slot = materials.length;
        materials.push(materialOf(prim.material));
        slotOf.set(prim.material, slot);
      }
      const flip = det3(world) < 0;
      const triCount = Math.floor((index ? index.length : count) / 3);
      for (let t = 0; t < triCount; t++) {
        const tri = [0, 1, 2].map((k) => (index ? index[t * 3 + k] : t * 3 + k));
        for (const v of tri) {
          if (!Number.isInteger(v) || v < 0 || v >= count) throw new Error(`glTF face references vertex ${v} but the primitive has ${count}`);
          if (uv && (!Number.isFinite(uv.values[v * 2]) || !Number.isFinite(uv.values[v * 2 + 1]))) throw new Error("glTF uv is not finite");
        }
        if (flip) tri.reverse();
        mesh.addFace(tri.map((v) => base + v), slot);
        if (uv) {
          anyUv = true;
          uvs.push(tri.map((v) => [uv.values[v * 2], 1 - uv.values[v * 2 + 1]] as Vec2));
        } else {
          uvs.push(tri.map(() => [0, 0] as Vec2));
        }
      }
    }
    if (mesh.faces.length === 0) return null;
    if (anyUv) mesh.uvs = uvs;
    const { min, max } = mesh.bounds();
    const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
    const welded = weldVertices(mesh, Math.max(diag * 1e-7, 1e-9));
    return { name: meshDef.name ?? nodeName ?? opts.name ?? "Imported", mesh: welded, materials };
  };

  const sceneNodes = json.scenes?.[json.scene ?? 0]?.nodes ?? (json.nodes ? json.nodes.map((_, i) => i) : []);
  for (const n of sceneNodes) visit(n, IDENTITY, 0);

  if (sawTexture) warnings.push("Textures in the glTF file were not imported (geometry and material factors only)");
  if (skippedModes > 0) warnings.push(`${skippedModes} non-triangle primitive(s) skipped`);
  if (objects.length === 0) warnings.push("No triangle meshes found in glTF file");
  return { objects, warnings };
}
