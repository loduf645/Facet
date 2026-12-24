import { add, clamp, distance, lerp, scale, type Vec2, type Vec3 } from "./math";
import type { EditMesh } from "./mesh";
import type { OpResult } from "./ops";

/**
 * Chamfers selected faces: each face is inset toward its centroid by
 * `amount` (fraction 0..0.9) and the inset ring is recessed along the
 * inward face normal by roughly the inset distance, then connected back
 * to the original boundary with quads. The original face is replaced by
 * the (smaller, recessed) inset face. Pure: the input mesh is not mutated.
 *
 * Adjacent selected faces bevel independently (no merged corner patch),
 * which stays watertight but leaves a crease along shared edges.
 */
export function bevelFaces(mesh: EditMesh, faceIds: number[], amount: number): OpResult {
  const t = Number.isFinite(amount) ? clamp(amount, 0, 0.9) : 0;
  const m = mesh.clone();
  const sel = [...new Set(faceIds)].filter(
    (f) => Number.isInteger(f) && f >= 0 && f < mesh.faces.length && mesh.faces[f].length >= 3,
  );
  if (t === 0) return { mesh: m, faces: sel, sideFaces: [] };
  const sideFaces: number[] = [];

  for (const f of sel) {
    const face = mesh.faces[f];
    const centroid = mesh.faceCentroid(f);
    const normal = mesh.faceNormal(f);
    // Recess depth ~ inset distance from edge to ring, for a ~45° chamfer.
    let edgeDist = 0;
    for (let i = 0; i < face.length; i++) {
      const mid = lerp(mesh.positions[face[i]], mesh.positions[face[(i + 1) % face.length]], 0.5);
      edgeDist += distance(centroid, mid);
    }
    const depth = (edgeDist / face.length) * t;
    const recess: Vec3 = scale(normal, -depth);

    const inner = face.map((v) => m.addVertex(add(lerp(mesh.positions[v], centroid, t), recess)));

    // UVs: inset corners lerp toward the face's UV centroid; ring quads
    // reuse the boundary and inset corner UVs.
    let innerUvs: Vec2[] | null = null;
    if (mesh.uvs && m.uvs) {
      const src = mesh.uvs[f];
      const c: Vec2 = [
        src.reduce((s, uv) => s + uv[0], 0) / src.length,
        src.reduce((s, uv) => s + uv[1], 0) / src.length,
      ];
      innerUvs = src.map((uv) => [uv[0] + (c[0] - uv[0]) * t, uv[1] + (c[1] - uv[1]) * t] as Vec2);
    }

    for (let i = 0; i < face.length; i++) {
      const j = (i + 1) % face.length;
      sideFaces.push(m.addFace([face[i], face[j], inner[j], inner[i]], mesh.materialIds[f]));
      if (innerUvs && mesh.uvs && m.uvs) {
        m.uvs.push([mesh.uvs[f][i], mesh.uvs[f][j], innerUvs[j], innerUvs[i]]);
      }
    }
    m.faces[f] = inner;
    if (innerUvs && m.uvs) m.uvs[f] = innerUvs;
  }
  return { mesh: m, faces: sel, sideFaces };
}
