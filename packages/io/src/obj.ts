import { EditMesh, type Vec2, type Vec3 } from "@facet/core";
import { encodePng } from "./png";
import { safeName, type ExportFile, type ExportMaterial, type ImportResult, type ImportedMaterial } from "./types";
import type { ExportObject } from "./types";

const num = (n: number): string => {
  const s = n.toFixed(6);
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
};

/** Wavefront OBJ (+ MTL, + PNG textures). UVs use v-up, matching Facet. */
export interface ObjExportOptions {
  baseName?: string;
  /** Append material colour as vertex colour (`v x y z r g b`); Roblox 3D Importer reads this but ignores MTL. */
  vertexColors?: boolean;
  /** Uniform scale applied to positions (e.g. 3.5714 for Roblox studs). */
  scale?: number;
}

export function exportObj(objects: ExportObject[], opts: ObjExportOptions = {}): ExportFile[] {
  const baseName = safeName(opts.baseName ?? "facet-scene", "facet-scene");
  const lines: string[] = opts.vertexColors ? [`# Facet OBJ export (vertex colours)`] : [`# Facet OBJ export`, `mtllib ${baseName}.mtl`];
  const mtl: string[] = ["# Facet MTL export"];
  const files: ExportFile[] = [];
  const writtenMaterials = new Set<string>();

  let vBase = 1;
  let vtBase = 1;
  for (const obj of objects) {
    const mesh = obj.mesh;
    lines.push(`o ${safeName(obj.name)}`);
    const scale = opts.scale ?? 1;
    // a vertex shared by faces of different materials takes the first face's colour
    const vertexMat = new Map<number, number>();
    if (opts.vertexColors) {
      mesh.faces.forEach((face, f) => {
        for (const v of face) if (!vertexMat.has(v)) vertexMat.set(v, mesh.materialIds[f] ?? 0);
      });
    }
    mesh.positions.forEach((p, i) => {
      let line = `v ${num(p[0] * scale)} ${num(p[1] * scale)} ${num(p[2] * scale)}`;
      if (opts.vertexColors) {
        const c = obj.materials?.[vertexMat.get(i) ?? 0]?.baseColor ?? [0.8, 0.8, 0.8, 1];
        line += ` ${num(c[0])} ${num(c[1])} ${num(c[2])}`;
      }
      lines.push(line);
    });

    const uvIndex = new Map<string, number>();
    let uvCount = 0;
    const faceUv: number[][] | null = mesh.uvs ? [] : null;
    if (mesh.uvs && faceUv) {
      for (const corners of mesh.uvs) {
        faceUv.push(
          corners.map((uv) => {
            const key = `${num(uv[0])} ${num(uv[1])}`;
            let idx = uvIndex.get(key);
            if (idx === undefined) {
              idx = uvCount++;
              uvIndex.set(key, idx);
              lines.push(`vt ${key}`);
            }
            return vtBase + idx;
          }),
        );
      }
    }

    // group faces by material to keep `usemtl` runs short
    const order = mesh.faces.map((_, i) => i).sort((a, b) => mesh.materialIds[a] - mesh.materialIds[b] || a - b);
    let currentMat = -1;
    for (const f of order) {
      const matId = mesh.materialIds[f] ?? 0;
      if (matId !== currentMat) {
        currentMat = matId;
        const material = obj.materials?.[matId];
        const matName = safeName(material?.name ?? `default_${matId}`);
        if (!opts.vertexColors) lines.push(`usemtl ${matName}`);
        if (!writtenMaterials.has(matName)) {
          writtenMaterials.add(matName);
          writeMaterial(mtl, files, matName, material);
        }
      }
      const corners = mesh.faces[f].map((v, c) => (faceUv ? `${vBase + v}/${faceUv[f][c]}` : `${vBase + v}`));
      lines.push(`f ${corners.join(" ")}`);
    }
    vBase += mesh.positions.length;
    vtBase += uvCount;
  }

  return [
    { name: `${baseName}.obj`, mime: "model/obj", data: lines.join("\n") + "\n" },
    { name: `${baseName}.mtl`, mime: "text/plain", data: mtl.join("\n") + "\n" },
    ...files,
  ];
}

function writeMaterial(mtl: string[], files: ExportFile[], name: string, m: ExportMaterial | undefined): void {
  const c = m?.baseColor ?? [0.8, 0.8, 0.8, 1];
  mtl.push(`newmtl ${name}`);
  mtl.push(`Kd ${num(c[0])} ${num(c[1])} ${num(c[2])}`);
  mtl.push(`d ${num(c[3])}`);
  if (m?.emissive) mtl.push(`Ke ${num(m.emissive[0])} ${num(m.emissive[1])} ${num(m.emissive[2])}`);
  mtl.push(`Ns ${num(Math.max(0, 1 - (m?.roughness ?? 0.5)) * 1000)}`);
  if (m?.texture) {
    const fileName = `${safeName(m.texture.name, name)}.png`;
    mtl.push(`map_Kd ${fileName}`);
    if (!files.some((f) => f.name === fileName)) {
      files.push({
        name: fileName,
        mime: "image/png",
        data: encodePng(m.texture.width, m.texture.height, m.texture.pixels),
      });
    }
  }
  mtl.push("");
}

/** Parses OBJ text. Groups (`o`/`g`) become separate objects; n-gons are kept. */
export function importObj(text: string, fallbackName = "Imported"): ImportResult {
  const warnings: string[] = [];
  const positions: Vec3[] = [];
  const texcoords: Vec2[] = [];
  const invalidVerts = new Set<number>();
  let invalidUv = 0;

  interface Group {
    name: string;
    faces: { v: number[]; vt: (number | null)[]; mat: number }[];
    materialNames: string[];
  }
  const groups: Group[] = [];
  let current: Group | null = null;
  let currentMat = 0;
  const startGroup = (name: string) => {
    if (current && current.faces.length === 0) {
      current.name = name;
      return;
    }
    current = { name, faces: [], materialNames: [] };
    currentMat = 0;
    groups.push(current);
  };

  const resolve = (token: string, count: number): number => {
    const n = parseInt(token, 10);
    if (!Number.isFinite(n) || n === 0) return -1;
    return n > 0 ? n - 1 : count + n;
  };

  let skipped = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    switch (parts[0]) {
      case "v": {
        if (positions.length >= 2_000_000) throw new Error("OBJ file is too large (over 2M vertices)");
        const p: Vec3 = [parseFloat(parts[1]), parseFloat(parts[2]), parseFloat(parts[3])];
        // Keep index alignment, but faces using a non-finite vertex are
        // skipped below instead of importing NaN into the document.
        if (!p.every(Number.isFinite)) invalidVerts.add(positions.length);
        positions.push(p);
        break;
      }
      case "vt": {
        if (texcoords.length >= 2_000_000) throw new Error("OBJ file is too large (over 2M texcoords)");
        const t: Vec2 = [parseFloat(parts[1]), parseFloat(parts[2] ?? "0")];
        if (!t.every(Number.isFinite)) invalidUv++;
        texcoords.push(t);
        break;
      }
      case "o":
      case "g":
        startGroup(parts.slice(1).join(" ") || fallbackName);
        break;
      case "usemtl": {
        if (!current) startGroup(fallbackName);
        const g = current as unknown as Group;
        const name = parts.slice(1).join(" ");
        let idx = g.materialNames.indexOf(name);
        if (idx < 0) {
          idx = g.materialNames.length;
          g.materialNames.push(name);
        }
        currentMat = idx;
        break;
      }
      case "f": {
        if (!current) startGroup(fallbackName);
        const v: number[] = [];
        const vt: (number | null)[] = [];
        for (const token of parts.slice(1)) {
          const [vi, ti] = token.split("/");
          const vIdx = resolve(vi, positions.length);
          if (vIdx < 0 || vIdx >= positions.length || invalidVerts.has(vIdx)) {
            v.length = 0;
            break;
          }
          v.push(vIdx);
          const tIdx = ti ? resolve(ti, texcoords.length) : -1;
          const uvOk = tIdx >= 0 && tIdx < texcoords.length && texcoords[tIdx].every(Number.isFinite);
          vt.push(uvOk ? tIdx : null);
        }
        // drop consecutive duplicate corners (including wrap-around)
        const cv: number[] = [];
        const ct: (number | null)[] = [];
        v.forEach((idx, i) => {
          if (cv.length === 0 || cv[cv.length - 1] !== idx) {
            cv.push(idx);
            ct.push(vt[i]);
          }
        });
        while (cv.length > 1 && cv[0] === cv[cv.length - 1]) {
          cv.pop();
          ct.pop();
        }
        if (cv.length < 3) skipped++;
        else (current as unknown as Group).faces.push({ v: cv, vt: ct, mat: currentMat });
        break;
      }
      default:
        break; // vn, s, mtllib, l, p ... are ignored
    }
  }
  if (skipped > 0) warnings.push(`${skipped} degenerate or invalid face(s) skipped`);
  if (invalidVerts.size > 0) warnings.push(`${invalidVerts.size} non-finite vertex position(s) in OBJ; faces using them were skipped`);
  if (invalidUv > 0) warnings.push(`${invalidUv} non-finite texcoord(s) in OBJ were ignored`);

  const objects = groups
    .filter((g) => g.faces.length > 0)
    .map((g) => {
      const remap = new Map<number, number>();
      const mesh = new EditMesh();
      const hasUv = g.faces.some((f) => f.vt.some((t) => t !== null));
      const uvs: Vec2[][] = [];
      for (const face of g.faces) {
        mesh.addFace(
          face.v.map((idx) => {
            let local = remap.get(idx);
            if (local === undefined) {
              local = mesh.addVertex(positions[idx]);
              remap.set(idx, local);
            }
            return local;
          }),
          face.mat,
        );
        if (hasUv) uvs.push(face.vt.map((t) => (t === null ? ([0, 0] as Vec2) : ([texcoords[t][0], texcoords[t][1]] as Vec2))));
      }
      if (hasUv) mesh.uvs = uvs;
      const materialNames = g.materialNames.length > 0 ? g.materialNames : ["default"];
      const materials: ImportedMaterial[] = materialNames.map((name) => ({
        name,
        baseColor: [0.8, 0.8, 0.8, 1],
        metallic: 0,
        roughness: 0.5,
      }));
      return { name: g.name, mesh, materials };
    });

  if (objects.length === 0) warnings.push("No faces found in OBJ file");
  return { objects, warnings };
}
