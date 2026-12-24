import { EditMesh, buildIndexedTriangles, cross, normalize, sub, weldVertices, type Vec3 } from "@facet/core";
import { ByteWriter, utf8Decode } from "./bytes";
import { safeName, type ExportFile, type ExportObject, type ImportResult } from "./types";

/** Binary STL containing every object's triangles (STL has no materials or UVs). */
export function exportStl(objects: ExportObject[], opts: { baseName?: string } = {}): ExportFile {
  const tris: number[] = [];
  let count = 0;
  for (const obj of objects) {
    const t = buildIndexedTriangles(obj.mesh, { smooth: false });
    for (let i = 0; i < t.indices.length; i += 3) {
      const p: Vec3[] = [0, 1, 2].map((k) => {
        const idx = t.indices[i + k] * 3;
        return [t.positions[idx], t.positions[idx + 1], t.positions[idx + 2]] as Vec3;
      });
      const n = normalize(cross(sub(p[1], p[0]), sub(p[2], p[0])));
      tris.push(n[0], n[1], n[2], ...p[0], ...p[1], ...p[2]);
      count++;
    }
  }
  const w = new ByteWriter();
  w.ascii("Facet binary STL".padEnd(80, " "));
  w.u32(count);
  for (let i = 0; i < count; i++) {
    for (let k = 0; k < 12; k++) w.f32(tris[i * 12 + k]);
    w.u16(0);
  }
  return { name: `${safeName(opts.baseName ?? "facet-scene", "facet-scene")}.stl`, mime: "model/stl", data: w.toBytes() };
}

/** Reads binary or ASCII STL into one welded mesh. */
export function importStl(data: Uint8Array, name = "Imported"): ImportResult {
  const warnings: string[] = [];
  const triangles: Vec3[][] = [];
  let nonFinite = 0;
  const pushTri = (tri: Vec3[]) => {
    if (tri.some((p) => !p.every(Number.isFinite))) { nonFinite++; return; }
    if (triangles.length >= 2_000_000) throw new Error("STL file is too large (over 2M triangles)");
    triangles.push(tri);
  };

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const binaryCount = data.length >= 84 ? view.getUint32(80, true) : -1;
  const isBinary = data.length >= 84 && 84 + binaryCount * 50 === data.length;

  if (isBinary) {
    for (let i = 0; i < binaryCount; i++) {
      const o = 84 + i * 50 + 12;
      const tri: Vec3[] = [];
      for (let k = 0; k < 3; k++) {
        const b = o + k * 12;
        tri.push([view.getFloat32(b, true), view.getFloat32(b + 4, true), view.getFloat32(b + 8, true)]);
      }
      pushTri(tri);
    }
  } else {
    const text = utf8Decode(data);
    if (!/^\s*solid/i.test(text)) throw new Error("Not a valid STL file");
    const re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/gi;
    const verts: Vec3[] = [];
    for (let m = re.exec(text); m; m = re.exec(text)) verts.push([parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3])]);
    if (verts.length % 3 !== 0) warnings.push("ASCII STL vertex count is not a multiple of 3; trailing vertices ignored");
    for (let i = 0; i + 2 < verts.length; i += 3) pushTri([verts[i], verts[i + 1], verts[i + 2]]);
  }

  if (nonFinite > 0) warnings.push(`${nonFinite} triangle(s) with non-finite coordinates skipped`);
  if (triangles.length === 0) return { objects: [], warnings: [...warnings, "No triangles found in STL file"] };

  const soup = new EditMesh();
  for (const tri of triangles) soup.addFace(tri.map((p) => soup.addVertex(p)));
  const { min, max } = soup.bounds();
  const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  const mesh = weldVertices(soup, Math.max(diag * 1e-6, 1e-9));
  return {
    objects: [{ name, mesh, materials: [{ name: "default", baseColor: [0.8, 0.8, 0.8, 1], metallic: 0, roughness: 0.5 }] }],
    warnings,
  };
}
