import type { Vec3 } from "./math";
import type { EditMesh } from "./mesh";

/**
 * Auto-smooth (crease-angle) corner normals, shared by the viewport and the
 * glTF exporter so an exported model shades like it does in the app:
 * faces meeting at a vertex within the crease angle share an averaged normal
 * (spheres/cylinders/sculpt read smooth), sharper meetings stay flat (cube
 * edges stay sharp). Face normals are unit and unweighted, matching the
 * viewport behaviour this was extracted from.
 */
export const DEFAULT_CREASE_ANGLE_DEG = 40;
export const CREASE_COS = Math.cos((DEFAULT_CREASE_ANGLE_DEG * Math.PI) / 180);

/** Faces touching each vertex, in face order. */
export function vertexFaceAdjacency(mesh: EditMesh): number[][] {
  const adj: number[][] = mesh.positions.map(() => []);
  mesh.faces.forEach((face, f) => {
    for (const v of face) adj[v]?.push(f);
  });
  return adj;
}

export function creaseCornerNormal(
  faceNormals: Vec3[],
  adj: number[][],
  vertex: number,
  face: number,
  cos: number = CREASE_COS,
  groupNormals: Vec3[] = faceNormals,
): Vec3 {
  const base = faceNormals[face];
  const groupBase = groupNormals[face] ?? base;
  let x = 0;
  let y = 0;
  let z = 0;
  for (const f of adj[vertex] ?? [face]) {
    const n = faceNormals[f];
    const g = groupNormals[f];
    if (!n || !g) continue;
    // Grouping (smooth vs sharp) may be decided in another space than the
    // averaged normals: baked non-uniform scale must not flip the decision
    // the viewport made on the local mesh.
    if (g[0] * groupBase[0] + g[1] * groupBase[1] + g[2] * groupBase[2] >= cos) {
      x += n[0];
      y += n[1];
      z += n[2];
    }
  }
  const len = Math.hypot(x, y, z);
  if (len > 1e-9) return [x / len, y / len, z / len];
  // Degenerate face (zero normal): glTF requires unit normals, so borrow a
  // neighbour's or fall back to +Y instead of emitting a zero vector.
  for (const f of adj[vertex] ?? []) {
    const n = faceNormals[f];
    if (n && Math.hypot(n[0], n[1], n[2]) > 1e-9) return n;
  }
  return Math.hypot(base[0], base[1], base[2]) > 1e-9 ? base : [0, 1, 0];
}
