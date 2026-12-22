import { add, rotateAroundAxis, sub, type Vec3 } from "./math";
import type { EditMesh } from "./mesh";

/** Unique vertex indices used by the given faces. */
export function facesToVertices(mesh: EditMesh, faceIds: number[]): number[] {
  const set = new Set<number>();
  for (const f of faceIds) for (const v of mesh.faces[f] ?? []) set.add(v);
  return [...set].sort((a, b) => a - b);
}

export function translateVerticesInPlace(mesh: EditMesh, vertices: number[], delta: Vec3): void {
  for (const v of vertices) mesh.positions[v] = add(mesh.positions[v], delta);
}

export function scaleVerticesInPlace(mesh: EditMesh, vertices: number[], pivot: Vec3, factor: Vec3): void {
  for (const v of vertices) {
    const d = sub(mesh.positions[v], pivot);
    mesh.positions[v] = [pivot[0] + d[0] * factor[0], pivot[1] + d[1] * factor[1], pivot[2] + d[2] * factor[2]];
  }
}

export function rotateVerticesInPlace(mesh: EditMesh, vertices: number[], pivot: Vec3, axis: Vec3, angle: number): void {
  for (const v of vertices) {
    mesh.positions[v] = add(pivot, rotateAroundAxis(sub(mesh.positions[v], pivot), axis, angle));
  }
}
