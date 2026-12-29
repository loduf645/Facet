import { EditMesh, buildIndexedTriangles, cross, dot, normalize, sub, type Vec3 } from "@facet/core";
import { ByteWriter, utf8Decode, utf8Encode } from "./bytes";
import { exportObj } from "./obj";
import { encodePng } from "./png";
import { safeName, type ExportFile, type ExportMaterial, type ExportObject, type ImportResult } from "./types";

/**
 * Roblox binary model (.rbxm) support.
 *
 * What Roblox allows: a MeshPart's geometry lives in a Roblox *asset* (MeshId), not in the file.
 * So the exporter offers two honest modes:
 *   - "meshpart": writes a Model of MeshParts (sized/placed correctly, MeshId empty unless you pass
 *     `meshIds`) plus one companion .obj per object, scaled to studs and centred, to upload through
 *     Studio's 3D Importer. Re-export with `meshIds` once you have the asset ids.
 *   - "wedges" (experimental): rebuilds each triangle from two WedgeParts so the geometry is
 *     visible with no upload. Expensive in part count and not verified inside Roblox Studio.
 * Chunks are written uncompressed (allowed by the format); the reader also understands LZ4.
 */

const MAGIC = "<roblox!";
const SIGNATURE = [0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a];

const T = { string: 0x01, bool: 0x02, int32: 0x03, float: 0x04, vector3: 0x0e, cframe: 0x10, enum: 0x12, ref: 0x13, color3uint8: 0x1a } as const;

/** 1 Facet unit is treated as 1 metre; 1 stud = 0.28 m. */
export const DEFAULT_STUDS_PER_UNIT = 3.5714;

// ---------------------------------------------------------------------------------------------
// low-level encodings
// ---------------------------------------------------------------------------------------------

const zigzag = (n: number): number => ((n << 1) ^ (n >> 31)) >>> 0;
const unzigzag = (n: number): number => (n >>> 1) ^ -(n & 1);

const f32Bits = (() => {
  const dv = new DataView(new ArrayBuffer(4));
  return {
    toBits(v: number): number {
      dv.setFloat32(0, v, false);
      return dv.getUint32(0, false);
    },
    fromBits(b: number): number {
      dv.setUint32(0, b >>> 0, false);
      return dv.getFloat32(0, false);
    },
  };
})();

const rotateFloat = (v: number): number => {
  const bits = f32Bits.toBits(v);
  return ((bits << 1) | (bits >>> 31)) >>> 0;
};
const unrotateFloat = (r: number): number => f32Bits.fromBits(((r >>> 1) | (r << 31)) >>> 0);

/** Writes 32-bit values big-endian, byte-plane by byte-plane ("interleaved"). */
function interleave(values: number[]): Uint8Array {
  const n = values.length;
  const out = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    const v = values[i] >>> 0;
    out[i] = (v >>> 24) & 0xff;
    out[n + i] = (v >>> 16) & 0xff;
    out[2 * n + i] = (v >>> 8) & 0xff;
    out[3 * n + i] = v & 0xff;
  }
  return out;
}

function deinterleave(bytes: Uint8Array, offset: number, n: number): number[] {
  const out: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    out[i] =
      ((bytes[offset + i] << 24) | (bytes[offset + n + i] << 16) | (bytes[offset + 2 * n + i] << 8) | bytes[offset + 3 * n + i]) >>> 0;
  }
  return out;
}

const encodeRefs = (refs: number[]): Uint8Array => {
  let prev = 0;
  return interleave(
    refs.map((r) => {
      const d = r - prev;
      prev = r;
      return zigzag(d);
    }),
  );
};

function decodeRefs(bytes: Uint8Array, offset: number, n: number): number[] {
  let acc = 0;
  return deinterleave(bytes, offset, n).map((v) => (acc += unzigzag(v)));
}

function lengthPrefixed(s: string): Uint8Array {
  const b = utf8Encode(s);
  return new ByteWriter().u32(b.length).bytes(b).toBytes();
}

export function lz4Decompress(src: Uint8Array, outLen: number): Uint8Array {
  // A chunk header must not be able to claim a huge allocation: cap the
  // decompressed size absolutely and by expansion ratio over the input.
  if (!Number.isInteger(outLen) || outLen < 0 || outLen > 64 * 1024 * 1024 || outLen > src.length * 300 + 1024) {
    throw new Error("lz4: declared output size is implausible");
  }
  const out = new Uint8Array(outLen);
  let ip = 0;
  let op = 0;
  while (ip < src.length) {
    const token = src[ip++];
    let lit = token >> 4;
    if (lit === 15) {
      let b: number;
      do {
        b = src[ip++];
        lit += b;
      } while (b === 255);
    }
    if (op + lit > outLen || ip + lit > src.length) throw new Error("lz4: literal overrun");
    out.set(src.subarray(ip, ip + lit), op);
    ip += lit;
    op += lit;
    if (ip >= src.length) break;
    if (ip + 1 >= src.length) throw new Error("lz4: truncated match offset");
    const offset = src[ip] | (src[ip + 1] << 8);
    ip += 2;
    if (offset === 0 || offset > op) throw new Error("lz4: bad match offset");
    let ml = token & 15;
    if (ml === 15) {
      let b: number;
      do {
        b = src[ip++];
        ml += b;
      } while (b === 255);
    }
    ml += 4;
    if (op + ml > outLen) throw new Error("lz4: match overrun");
    for (let i = 0; i < ml; i++) {
      out[op] = out[op - offset];
      op++;
    }
  }
  if (op !== outLen) throw new Error("lz4: output size mismatch");
  return out;
}

// ---------------------------------------------------------------------------------------------
// writer
// ---------------------------------------------------------------------------------------------

type CFrameValue = { pos: Vec3; rot: number[] }; // rot = row-major R00 R01 R02 R10 ... R22
type PropValue =
  | { t: "string"; v: string }
  | { t: "bool"; v: boolean }
  | { t: "float"; v: number }
  | { t: "enum"; v: number }
  | { t: "vec3"; v: Vec3 }
  | { t: "cframe"; v: CFrameValue }
  | { t: "color3u8"; v: [number, number, number] };

interface Inst {
  cls: string;
  parent: number; // index into the instance list, -1 for root
  props: Record<string, PropValue>;
}

const IDENTITY_ROT = [1, 0, 0, 0, 1, 0, 0, 0, 1];

function chunk(name: string, data: Uint8Array): Uint8Array {
  const w = new ByteWriter();
  w.ascii(name.padEnd(4, "\0")).u32(0).u32(data.length).u32(0).bytes(data);
  return w.toBytes();
}

function encodeProp(type: number, values: PropValue[]): Uint8Array {
  const w = new ByteWriter();
  w.u8(type);
  switch (type) {
    case T.string:
      for (const v of values) w.bytes(lengthPrefixed((v as { v: string }).v));
      break;
    case T.bool:
      for (const v of values) w.u8((v as { v: boolean }).v ? 1 : 0);
      break;
    case T.float:
      w.bytes(interleave(values.map((v) => rotateFloat((v as { v: number }).v))));
      break;
    case T.enum:
      w.bytes(interleave(values.map((v) => (v as { v: number }).v)));
      break;
    case T.vector3:
      for (let axis = 0; axis < 3; axis++) w.bytes(interleave(values.map((v) => rotateFloat((v as { v: Vec3 }).v[axis]))));
      break;
    case T.color3uint8:
      for (let c = 0; c < 3; c++) for (const v of values) w.u8((v as { v: number[] }).v[c]);
      break;
    case T.cframe: {
      const frames = values.map((v) => (v as { v: CFrameValue }).v);
      for (const f of frames) {
        w.u8(0); // explicit 3x3 rotation follows
        for (const r of f.rot) w.f32(r);
      }
      for (let axis = 0; axis < 3; axis++) w.bytes(interleave(frames.map((f) => rotateFloat(f.pos[axis]))));
      break;
    }
    default:
      throw new Error(`unsupported property type ${type}`);
  }
  return w.toBytes();
}

const TYPE_OF: Record<PropValue["t"], number> = {
  string: T.string,
  bool: T.bool,
  float: T.float,
  enum: T.enum,
  vec3: T.vector3,
  cframe: T.cframe,
  color3u8: T.color3uint8,
};

function writeRbxm(instances: Inst[]): Uint8Array {
  const classOrder: string[] = [];
  for (const inst of instances) if (!classOrder.includes(inst.cls)) classOrder.push(inst.cls);

  const out = new ByteWriter();
  out.ascii(MAGIC);
  for (const b of SIGNATURE) out.u8(b);
  out.u16(0).i32(classOrder.length).i32(instances.length);
  out.u32(0).u32(0);

  classOrder.forEach((cls, classId) => {
    const members = instances.map((inst, ref) => ({ inst, ref })).filter((m) => m.inst.cls === cls);
    const inst = new ByteWriter();
    inst.u32(classId).bytes(lengthPrefixed(cls)).u8(0).u32(members.length).bytes(encodeRefs(members.map((m) => m.ref)));
    out.bytes(chunk("INST", inst.toBytes()));

    const propNames = Object.keys(members[0].inst.props);
    for (const name of propNames) {
      const values = members.map((m) => {
        const v = m.inst.props[name];
        if (!v) throw new Error(`instance of ${cls} is missing property ${name}`);
        return v;
      });
      const type = TYPE_OF[values[0].t];
      const prop = new ByteWriter();
      prop.u32(classId).bytes(lengthPrefixed(name)).bytes(encodeProp(type, values));
      out.bytes(chunk("PROP", prop.toBytes()));
    }
  });

  const prnt = new ByteWriter();
  prnt.u8(0).u32(instances.length);
  prnt.bytes(encodeRefs(instances.map((_, i) => i)));
  prnt.bytes(encodeRefs(instances.map((i) => i.parent)));
  out.bytes(chunk("PRNT", prnt.toBytes()));
  out.bytes(chunk("END", utf8Encode("</roblox>")));
  return out.toBytes();
}

// ---------------------------------------------------------------------------------------------
// triangle -> wedge geometry
// ---------------------------------------------------------------------------------------------

export interface WedgeSpec {
  size: Vec3;
  /** Row-major rotation (R00 R01 R02 R10 ...) with columns right, up, back. */
  rot: number[];
  pos: Vec3;
}

const MIN_THICKNESS = 0.05;

/**
 * Splits a triangle into two right-triangle wedges (the standard "triangle from wedges"
 * construction). The wedges' summed area equals the triangle's area.
 */
export function triangleToWedges(p0: Vec3, p1: Vec3, p2: Vec3): [WedgeSpec, WedgeSpec] | null {
  let a = p0;
  let b = p1;
  let c = p2;
  const len = (u: Vec3, v: Vec3) => dot(sub(v, u), sub(v, u));
  const abd = len(a, b);
  const acd = len(a, c);
  const bcd = len(b, c);
  if (abd > acd && abd > bcd) [c, a] = [a, c];
  else if (acd > bcd && acd > abd) [a, b] = [b, a];

  const ab = sub(b, a);
  const ac = sub(c, a);
  const bc = sub(c, b);
  const rightRaw = cross(ac, ab);
  if (dot(rightRaw, rightRaw) < 1e-18) return null;
  const right = normalize(rightRaw);
  const up = normalize(cross(bc, right));
  const back = normalize(bc);
  const height = Math.abs(dot(ab, up));
  const mid = (u: Vec3, v: Vec3): Vec3 => [(u[0] + v[0]) / 2, (u[1] + v[1]) / 2, (u[2] + v[2]) / 2];
  const neg = (v: Vec3): Vec3 => [-v[0], -v[1], -v[2]];
  const rotOf = (r: Vec3, u: Vec3, k: Vec3) => [r[0], u[0], k[0], r[1], u[1], k[1], r[2], u[2], k[2]];

  return [
    { size: [MIN_THICKNESS, height, Math.abs(dot(ab, back))], rot: rotOf(right, up, back), pos: mid(a, b) },
    { size: [MIN_THICKNESS, height, Math.abs(dot(ac, back))], rot: rotOf(neg(right), up, neg(back)), pos: mid(a, c) },
  ];
}

// ---------------------------------------------------------------------------------------------
// export
// ---------------------------------------------------------------------------------------------

export interface RbxmExportOptions {
  mode?: "meshpart" | "wedges";
  studsPerUnit?: number;
  modelName?: string;
  /** Object name -> "rbxassetid://123" for MeshPart mode. */
  meshIds?: Record<string, string>;
  /** Wedge mode safety cap (each triangle becomes two parts). */
  maxTriangles?: number;
  baseName?: string;
  /**
   * MeshPart mode only: also write `<name>-textured.obj` (UVs, no vertex
   * colours) + `<name>-texture.png` for objects whose faces all use one
   * textured material, so paint detail survives via MeshPart TextureID
   * instead of per-vertex colours. Additive: the vertex-colour companion
   * is unchanged. Off by default because the PNG is uncompressed and can
   * blow size-capped transports (the MCP export limit); the app enables it.
   */
  texturePng?: boolean;
}

/**
 * The single textured material every face uses, or why the textured variant
 * cannot represent this object (one MeshPart has exactly one TextureID).
 */
function texturedVariantMaterial(obj: ExportObject): { material?: ExportMaterial; reason?: string } {
  const used = new Set<ExportMaterial | undefined>();
  for (const matId of obj.mesh.materialIds) used.add(obj.materials?.[matId ?? 0]);
  const textured = [...used].filter((m): m is ExportMaterial => !!m?.texture);
  if (textured.length === 0) return {};
  if (!obj.mesh.uvs) return { reason: "it has a texture but no UVs" };
  // Slots sharing one texture and base colour (e.g. after a boolean merge
  // split one material into two slots) still fit a single TextureID.
  const first = textured[0];
  const samePaint = (m: ExportMaterial | undefined) =>
    !!m?.texture && m.texture === first.texture && m.baseColor.every((c, i) => c === first.baseColor[i]);
  if (![...used].every(samePaint)) {
    return { reason: "it uses more than one texture/material, and a MeshPart has one TextureID" };
  }
  return { material: first };
}

/**
 * Paint composited over white × base colour, opaque — the same colour math
 * as the vertex-colour bake and glTF (the viewport itself shows textured
 * materials untinted). Capped at 2048px per side: the PNG encoder is
 * uncompressed, so a 4096² paint texture would add ~64 MB to one export.
 */
function compositeTexturePng(material: ExportMaterial): Uint8Array {
  const tex = material.texture!;
  const scale = Math.min(1, 2048 / Math.max(tex.width, tex.height));
  const width = Math.max(1, Math.round(tex.width * scale));
  const height = Math.max(1, Math.round(tex.height * scale));
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(tex.height - 1, Math.floor(y / scale));
    for (let x = 0; x < width; x++) {
      const sx = Math.min(tex.width - 1, Math.floor(x / scale));
      const src = (sy * tex.width + sx) * 4;
      const dst = (y * width + x) * 4;
      const alpha = (tex.pixels[src + 3] ?? 255) / 255;
      for (let c = 0; c < 3; c++) {
        out[dst + c] = ((tex.pixels[src + c] * alpha + 255 * (1 - alpha)) / 255) * material.baseColor[c] * 255;
      }
      out[dst + 3] = 255;
    }
  }
  return encodePng(width, height, out);
}

const PLASTIC_SMOOTH = 272;

function partColor(obj: ExportObject, matId: number): [number, number, number] {
  const c = obj.materials?.[matId]?.baseColor ?? [0.64, 0.64, 0.64, 1];
  return [0, 1, 2].map((i) => Math.max(0, Math.min(255, Math.round(c[i] * 255)))) as [number, number, number];
}

export function exportRbxm(objects: ExportObject[], opts: RbxmExportOptions = {}): ExportFile[] {
  const mode = opts.mode ?? "meshpart";
  if (mode !== "meshpart" && mode !== "wedges") throw new RangeError(`Unknown rbxm mode "${String(mode)}"`);
  const s = opts.studsPerUnit ?? DEFAULT_STUDS_PER_UNIT;
  if (!(s > 0)) throw new RangeError("studsPerUnit must be positive");
  const baseName = safeName(opts.baseName ?? opts.modelName ?? "facet-model", "facet-model");

  const instances: Inst[] = [{ cls: "Model", parent: -1, props: { Name: { t: "string", v: opts.modelName ?? "Facet Model" } } }];
  const files: ExportFile[] = [];
  const smoothSurfaces = Object.fromEntries(
    ["TopSurface", "BottomSurface", "LeftSurface", "RightSurface", "FrontSurface", "BackSurface"].map((n) => [n, { t: "enum", v: 0 } as PropValue]),
  );

  const texturedNotes: string[] = [];
  if (mode === "meshpart") {
    const usedNames = new Set<string>();
    // Identical paint (same texture object + base colour) is written once
    // and shared by every object using it instead of duplicated per object.
    const sharedPng = new Map<object, Map<string, string>>();
    for (const obj of objects) {
      if (obj.mesh.faceCount === 0) continue;
      const { min, max } = obj.mesh.bounds();
      const center: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
      const size: Vec3 = [
        Math.max((max[0] - min[0]) * s, 0.001),
        Math.max((max[1] - min[1]) * s, 0.001),
        Math.max((max[2] - min[2]) * s, 0.001),
      ];
      // Two objects with the same name must not overwrite each other's
      // companion OBJ in the delivered file set. Variant names are only
      // reserved when a variant will actually be written.
      const variant = opts.texturePng ? texturedVariantMaterial(obj) : {};
      let name = safeName(obj.name);
      const taken = (candidate: string) =>
        usedNames.has(candidate) ||
        (!!variant.material && (usedNames.has(`${candidate}-textured`) || usedNames.has(`${candidate}-texture`)));
      if (taken(name)) {
        let n = 2;
        while (taken(`${name}_${n}`)) n++;
        name = `${name}_${n}`;
      }
      usedNames.add(name);
      if (variant.material) {
        usedNames.add(`${name}-textured`);
        usedNames.add(`${name}-texture`);
      }
      instances.push({
        cls: "MeshPart",
        parent: 0,
        props: {
          Name: { t: "string", v: obj.name },
          CFrame: { t: "cframe", v: { pos: [center[0] * s, center[1] * s, center[2] * s], rot: IDENTITY_ROT } },
          Size: { t: "vec3", v: size },
          InitialSize: { t: "vec3", v: size },
          MeshId: { t: "string", v: opts.meshIds?.[name] ?? opts.meshIds?.[obj.name] ?? "" },
          Color3uint8: { t: "color3u8", v: partColor(obj, obj.mesh.materialIds[0] ?? 0) },
          Anchored: { t: "bool", v: true },
          Material: { t: "enum", v: PLASTIC_SMOOTH },
        },
      });

      // companion OBJ: centred on the part and scaled so 1 OBJ unit == 1 stud
      const local = obj.mesh.clone();
      local.positions = local.positions.map((p) => [(p[0] - center[0]) * s, (p[1] - center[1]) * s, (p[2] - center[2]) * s] as Vec3);
      // Roblox reads vertex colours and ignores MTL: companion OBJ must
      // carry the colours and no mtllib/usemtl (audit 1.2.0 B1 — this
      // call used to drop materials, so painted models arrived grey).
      const objFile = exportObj([{ name, mesh: local, materials: obj.materials }], { baseName: name, vertexColors: true }).find((f) => f.name.endsWith(".obj"))!;
      files.push({ ...objFile, name: `${name}.obj` });
      if (opts.texturePng) {
        const { material, reason } = variant;
        const noteName = obj.name.replace(/[\r\n]+/g, " ");
        if (material?.texture) {
          const variant = exportObj([{ name, mesh: local, materials: obj.materials }], { baseName: `${name}-textured`, omitMaterialFiles: true })[0];
          files.push({ ...variant, name: `${name}-textured.obj` });
          const byBase = sharedPng.get(material.texture) ?? new Map<string, string>();
          sharedPng.set(material.texture, byBase);
          const baseKey = material.baseColor.join(",");
          let pngName = byBase.get(baseKey);
          if (!pngName) {
            pngName = `${name}-texture.png`;
            byBase.set(baseKey, pngName);
            files.push({ name: pngName, mime: "image/png", data: compositeTexturePng(material) });
          }
          texturedNotes.push(`- "${noteName}" (MeshPart ${name}.obj): textured variant ${name}-textured.obj + ${pngName} (full paint detail).`);
        } else if (reason) {
          texturedNotes.push(`- "${noteName}" (MeshPart ${name}.obj): no textured variant because ${reason}; its plain ${name}.obj carries the colours per vertex.`);
        }
      }
    }
  } else {
    const maxTriangles = opts.maxTriangles ?? 5000;
    const prepared = objects.map((obj) => ({ obj, tri: buildIndexedTriangles(obj.mesh, { smooth: false }) }));
    const total = prepared.reduce((n, p) => n + p.tri.indices.length / 3, 0);
    if (total > maxTriangles) {
      throw new RangeError(
        `Wedge mode would create ${total * 2} parts (${total} triangles, limit ${maxTriangles}). ` +
          `Reduce the mesh or use meshpart mode.`,
      );
    }
    for (const { obj, tri } of prepared) {
      const name = safeName(obj.name);
      for (let t = 0; t < tri.indices.length / 3; t++) {
        const p = [0, 1, 2].map((k) => {
          const i = tri.indices[t * 3 + k] * 3;
          return [tri.positions[i] * s, tri.positions[i + 1] * s, tri.positions[i + 2] * s] as Vec3;
        });
        const wedges = triangleToWedges(p[0], p[1], p[2]);
        if (!wedges) continue;
        const color = partColor(obj, tri.triangleMaterial[t]);
        wedges.forEach((w, k) => {
          instances.push({
            cls: "WedgePart",
            parent: 0,
            props: {
              Name: { t: "string", v: `${name}_${t}${k === 0 ? "a" : "b"}` },
              CFrame: { t: "cframe", v: { pos: w.pos, rot: w.rot } },
              Size: { t: "vec3", v: w.size },
              Color3uint8: { t: "color3u8", v: color },
              Anchored: { t: "bool", v: true },
              Material: { t: "enum", v: PLASTIC_SMOOTH },
              ...smoothSurfaces,
            },
          });
        });
      }
    }
  }

  const glassy = [...new Set(objects.flatMap((o) => (o.materials ?? []).filter((m) => (m?.transmission ?? 0) > 0).map((m) => m!.name)))];
  const transmissionWarning = glassy.length
    ? `WARNING: material(s) ${glassy.map((n) => `"${n.replace(/[\r\n]+/g, " ")}"`).join(", ")} use transmission (glass-like). Roblox has no transmission: set Transparency manually on the imported part(s).\n`
    : "";
  if (mode === "meshpart" && files.length > 0) {
    files.push({
      name: "README-roblox.txt",
      mime: "text/plain",
      data:
        transmissionWarning +
        "MeshPart mode: the .rbxm MeshParts have empty MeshId, so Studio shows bounding boxes until you:\n" +
        "1. Upload each object's .obj via Asset Manager / 3D Importer and note its asset id. (If a textured variant is listed below for an object, upload only ONE of its two .obj files — see Paint detail.)\n" +
        "2. Import the .rbxm, select each MeshPart, set MeshId = rbxassetid://<id of the matching .obj>.\n" +
        "3. Do not change Size (it matches InitialSize).\n" +
        (texturedNotes.length > 0
          ? "\nPaint detail (optional, per object below): the plain .obj carries colours per vertex, so fine paint detail can blur on low-poly meshes. Where a textured variant is listed, you can instead:\n" +
            "1. Upload the -textured.obj (not the plain .obj) and set MeshId to its asset id.\n" +
            "2. Upload the -texture.png as an image asset and set the MeshPart TextureID = rbxassetid://<image id>.\n" +
            "3. Set the MeshPart Color to white (255, 255, 255) so it does not tint the texture.\n" +
            "Note: the PNG is opaque paint only; material transparency and emissive do not travel with it (set Transparency manually if needed).\n" +
            texturedNotes.join("\n") + "\n"
          : "") +
        "Tip: wedges mode needs no upload but approximates triangles with parts.\n",
    });
  } else if (transmissionWarning) {
    files.push({ name: "README-roblox.txt", mime: "text/plain", data: transmissionWarning });
  }
  return [{ name: `${baseName}.rbxm`, mime: "application/octet-stream", data: writeRbxm(instances) }, ...files];
}

// ---------------------------------------------------------------------------------------------
// reader
// ---------------------------------------------------------------------------------------------

export interface RbxInstance {
  ref: number;
  className: string;
  /** Referent of the parent, or -1 for top level. */
  parent: number;
  props: Record<string, unknown>;
}

export function readRbxm(data: Uint8Array): { instances: RbxInstance[]; warnings: string[] } {
  const warnings: string[] = [];
  if (data.length < 32 || utf8Decode(data.subarray(0, 8)) !== MAGIC) throw new Error("Not a Roblox binary model (.rbxm)");
  for (let i = 0; i < 6; i++) if (data[8 + i] !== SIGNATURE[i]) throw new Error("Corrupt .rbxm header");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const classCount = view.getInt32(16, true);
  const instanceCount = view.getInt32(20, true);
  if (classCount < 0 || classCount > 10_000 || instanceCount < 0 || instanceCount > 100_000) {
    throw new Error("Corrupt .rbxm header (implausible class/instance count)");
  }

  const classes = new Map<number, { name: string; refs: number[] }>();
  const byRef = new Map<number, RbxInstance>();
  let offset = 32;
  const readStr = (bytes: Uint8Array, o: number): [string, number] => {
    if (o < 0 || o + 4 > bytes.length) throw new Error("Truncated .rbxm string");
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = dv.getUint32(o, true);
    if (len > bytes.length - (o + 4)) throw new Error("Truncated .rbxm string");
    return [utf8Decode(bytes.subarray(o + 4, o + 4 + len)), o + 4 + len];
  };
  const need = (body: Uint8Array, o: number, bytes: number, what: string) => {
    if (o < 0 || bytes < 0 || o + bytes > body.length) throw new Error(`Truncated .rbxm ${what}`);
  };

  while (offset + 16 <= data.length) {
    const name = utf8Decode(data.subarray(offset, offset + 4)).replace(/\0+$/, "");
    const compLen = view.getUint32(offset + 4, true);
    const rawLen = view.getUint32(offset + 8, true);
    offset += 16;
    const stored = compLen === 0 ? rawLen : compLen;
    if (rawLen > 64 * 1024 * 1024) throw new Error("Corrupt .rbxm chunk (declared size too large)");
    if (offset + stored > data.length) throw new Error("Truncated .rbxm chunk");
    const body = compLen === 0 ? data.subarray(offset, offset + rawLen) : lz4Decompress(data.subarray(offset, offset + compLen), rawLen);
    offset += stored;
    const bv = new DataView(body.buffer, body.byteOffset, body.byteLength);

    if (name === "END") break;
    if (name === "INST") {
      need(body, 0, 4, "INST chunk");
      const classId = bv.getUint32(0, true);
      const [className, next] = readStr(body, 4);
      need(body, next, 5, "INST chunk");
      const count = bv.getUint32(next + 1, true);
      if (count > 100_000) throw new Error("Corrupt .rbxm INST count");
      need(body, next + 5, count * 4, "INST refs");
      const refs = decodeRefs(body, next + 5, count);
      classes.set(classId, { name: className, refs });
      for (const ref of refs) byRef.set(ref, { ref, className, parent: -1, props: {} });
    } else if (name === "PROP") {
      const classId = bv.getUint32(0, true);
      const cls = classes.get(classId);
      if (!cls) continue;
      need(body, 0, 4, "PROP chunk");
      const [propName, next] = readStr(body, 4);
      need(body, next, 1, "PROP chunk");
      const type = body[next];
      let o = next + 1;
      const n = cls.refs.length;
      let values: unknown[] | null = null;
      switch (type) {
        case T.string:
          values = cls.refs.map(() => {
            const [s, after] = readStr(body, o);
            o = after;
            return s;
          });
          break;
        case T.bool:
          need(body, o, n, "PROP bool values");
          values = Array.from(body.subarray(o, o + n), (b) => b !== 0);
          break;
        case T.int32:
          need(body, o, n * 4, "PROP int values");
          values = deinterleave(body, o, n).map(unzigzag);
          break;
        case T.float:
          need(body, o, n * 4, "PROP float values");
          values = deinterleave(body, o, n).map(unrotateFloat);
          break;
        case T.enum:
          need(body, o, n * 4, "PROP enum values");
          values = deinterleave(body, o, n);
          break;
        case T.vector3: {
          need(body, o, n * 12, "PROP vector3 values");
          const planes = [0, 1, 2].map((k) => deinterleave(body, o + k * n * 4, n).map(unrotateFloat));
          values = cls.refs.map((_, i) => [planes[0][i], planes[1][i], planes[2][i]]);
          break;
        }
        case T.color3uint8:
          need(body, o, n * 3, "PROP color values");
          values = cls.refs.map((_, i) => [body[o + i], body[o + n + i], body[o + 2 * n + i]]);
          break;
        case T.cframe: {
          need(body, o, n + n * 12, "PROP cframe values");
          const rots: number[][] = [];
          for (let i = 0; i < n; i++) {
            const id = body[o++];
            if (id === 0) {
              need(body, o, 36, "PROP cframe rotation");
              const r: number[] = [];
              for (let k = 0; k < 9; k++, o += 4) r.push(bv.getFloat32(o, true));
              rots.push(r);
            } else {
              if (id !== 0x02) warnings.push(`CFrame rotation id 0x${id.toString(16)} on ${cls.name}.${propName} is not decoded; identity assumed`);
              rots.push(IDENTITY_ROT);
            }
          }
          need(body, o, n * 12, "PROP cframe positions");
          const planes = [0, 1, 2].map((k) => deinterleave(body, o + k * n * 4, n).map(unrotateFloat));
          values = rots.map((rot, i) => ({ pos: [planes[0][i], planes[1][i], planes[2][i]] as Vec3, rot }));
          break;
        }
        default:
          values = null; // unknown type: skip this property
      }
      if (values) cls.refs.forEach((ref, i) => (byRef.get(ref)!.props[propName] = values![i]));
    } else if (name === "PRNT") {
      need(body, 0, 5, "PRNT chunk");
      const count = bv.getUint32(1, true);
      if (count > 100_000) throw new Error("Corrupt .rbxm PRNT count");
      need(body, 5, count * 8, "PRNT refs");
      const children = decodeRefs(body, 5, count);
      const parents = decodeRefs(body, 5 + count * 4, count);
      children.forEach((child, i) => {
        const inst = byRef.get(child);
        if (inst) inst.parent = parents[i];
      });
    }
  }

  if (byRef.size !== instanceCount) warnings.push(`Header declared ${instanceCount} instances but ${byRef.size} were found`);
  if (classes.size !== classCount) warnings.push(`Header declared ${classCount} classes but ${classes.size} were found`);
  return { instances: [...byRef.values()], warnings };
}

/** Box mesh (6 quads, outward-facing) for a Part with the given size. */
function boxMesh(size: Vec3, rot: number[], pos: Vec3): EditMesh {
  const h = [size[0] / 2, size[1] / 2, size[2] / 2];
  const corners: Vec3[] = [];
  for (const z of [-1, 1]) {
    for (const [x, y] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const l: Vec3 = [x * h[0], y * h[1], z * h[2]];
      corners.push([
        pos[0] + rot[0] * l[0] + rot[1] * l[1] + rot[2] * l[2],
        pos[1] + rot[3] * l[0] + rot[4] * l[1] + rot[5] * l[2],
        pos[2] + rot[6] * l[0] + rot[7] * l[1] + rot[8] * l[2],
      ]);
    }
  }
  const m = new EditMesh(corners, [
    [4, 5, 6, 7],
    [1, 0, 3, 2],
    [5, 1, 2, 6],
    [0, 4, 7, 3],
    [3, 7, 6, 2],
    [0, 1, 5, 4],
  ]);
  // a mirrored rotation would flip the surface inside-out
  return m.signedVolume() < 0 ? new EditMesh(m.positions, m.faces.map((f) => f.slice().reverse())) : m;
}

/**
 * Limited import: plain `Part` blocks become boxes (in studs divided by `studsPerUnit`).
 * MeshParts carry no geometry in the file, and other classes are skipped with a warning.
 */
export function importRbxm(data: Uint8Array, opts: { studsPerUnit?: number } = {}): ImportResult {
  const s = opts.studsPerUnit ?? DEFAULT_STUDS_PER_UNIT;
  if (!Number.isFinite(s) || s <= 0) throw new Error("studsPerUnit must be a positive finite number");
  const { instances, warnings } = readRbxm(data);
  const objects: ImportResult["objects"] = [];
  const skipped = new Map<string, number>();

  for (const inst of instances) {
    if (inst.className === "Part") {
      const size = inst.props.Size as Vec3 | undefined;
      const cf = inst.props.CFrame as CFrameValue | undefined;
      if (!size || !cf) continue;
      if (![...size, ...cf.pos, ...cf.rot].every(Number.isFinite)) {
        warnings.push(`Part "${String(inst.props.Name ?? "Part")}" skipped: non-finite size/position`);
        continue;
      }
      const mesh = boxMesh(
        [size[0] / s, size[1] / s, size[2] / s],
        cf.rot,
        [cf.pos[0] / s, cf.pos[1] / s, cf.pos[2] / s],
      );
      const c = (inst.props.Color3uint8 as number[] | undefined) ?? [163, 162, 165];
      objects.push({
        name: (inst.props.Name as string) ?? "Part",
        mesh,
        materials: [{ name: "default", baseColor: [c[0] / 255, c[1] / 255, c[2] / 255, 1], metallic: 0, roughness: 0.5 }],
      });
    } else if (inst.className !== "Model" && inst.className !== "Folder") {
      skipped.set(inst.className, (skipped.get(inst.className) ?? 0) + 1);
    }
  }
  for (const [cls, n] of skipped) {
    warnings.push(
      cls === "MeshPart"
        ? `${n} MeshPart(s) skipped: Roblox stores mesh geometry in assets, not in the .rbxm file`
        : `${n} ${cls} instance(s) skipped (unsupported class)`,
    );
  }
  if (objects.length === 0) warnings.push("No importable Part instances found");
  return { objects, warnings };
}
