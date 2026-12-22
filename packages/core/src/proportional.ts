import type { Vec3 } from "./math";
import type { EditMesh } from "./mesh";

/** Falloff curves for proportional editing. All are polynomial, so results are bit-identical across JS engines. */
export const falloffKinds = ["smooth", "linear", "sharp", "constant"] as const;
export type Falloff = (typeof falloffKinds)[number];

/** Weight 1 at distance 0 falling to 0 at `t = 1` (t = distance / radius, already clamped to [0, 1]). */
function weightFor(kind: Falloff, t: number): number {
  switch (kind) {
    case "smooth": // 1 - smoothstep(t)
      return 1 - t * t * (3 - 2 * t);
    case "linear":
      return 1 - t;
    case "sharp": {
      const k = 1 - t;
      return k * k;
    }
    case "constant":
      return 1;
  }
}

/**
 * Weight (0..1) of every vertex in the mesh for a proportional edit around `selected`:
 * selected vertices get 1, other vertices within `radius` of the nearest selected vertex
 * get the falloff weight, the rest 0. Distances are Euclidean in mesh-local space.
 *
 * Deterministic: only +, -, *, / and one correctly-rounded `Math.sqrt` per candidate pair
 * (no `Math.hypot` / `Math.pow`), and the result does not depend on the order of `selected`.
 * A spatial hash keeps this near-linear for large meshes.
 */
export function proportionalWeights(mesh: EditMesh, selected: number[], radius: number, falloff: Falloff = "smooth"): Float64Array {
  if (!Number.isFinite(radius) || radius <= 0) throw new RangeError("radius must be a positive finite number");
  if (!falloffKinds.includes(falloff)) throw new RangeError(`unknown falloff "${String(falloff)}"`);
  const weights = new Float64Array(mesh.vertexCount);
  const picked = new Uint8Array(mesh.vertexCount);
  const cellOf = (p: Vec3): [number, number, number] => [Math.floor(p[0] / radius), Math.floor(p[1] / radius), Math.floor(p[2] / radius)];

  const grid = new Map<string, number[]>();
  for (const v of selected) {
    if (!Number.isInteger(v) || v < 0 || v >= mesh.vertexCount) throw new RangeError(`invalid vertex index ${v}`);
    if (picked[v]) continue;
    picked[v] = 1;
    const [cx, cy, cz] = cellOf(mesh.positions[v]);
    const key = `${cx},${cy},${cz}`;
    const bucket = grid.get(key);
    if (bucket) bucket.push(v);
    else grid.set(key, [v]);
  }

  const r2 = radius * radius;
  for (let i = 0; i < mesh.vertexCount; i++) {
    if (picked[i]) {
      weights[i] = 1;
      continue;
    }
    const p = mesh.positions[i];
    const [cx, cy, cz] = cellOf(p);
    let best = Infinity;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = grid.get(`${cx + dx},${cy + dy},${cz + dz}`);
          if (!bucket) continue;
          for (const s of bucket) {
            const q = mesh.positions[s];
            const ex = p[0] - q[0];
            const ey = p[1] - q[1];
            const ez = p[2] - q[2];
            const d2 = ex * ex + ey * ey + ez * ez;
            if (d2 < best) best = d2;
          }
        }
      }
    }
    if (best < r2) weights[i] = weightFor(falloff, Math.sqrt(best) / radius);
  }
  return weights;
}

/**
 * Proportional edit: moves `selected` by `delta` and nearby vertices by `delta * weight`.
 * Mutates `mesh` in place (positions only); UVs and topology are untouched.
 * Returns how many vertices actually moved (weight > 0).
 */
export function proportionalTranslateInPlace(
  mesh: EditMesh,
  selected: number[],
  delta: Vec3,
  radius: number,
  falloff: Falloff = "smooth",
): number {
  const weights = proportionalWeights(mesh, selected, radius, falloff);
  let moved = 0;
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i];
    if (w <= 0) continue;
    const p = mesh.positions[i];
    mesh.positions[i] = [p[0] + delta[0] * w, p[1] + delta[1] * w, p[2] + delta[2] * w];
    moved++;
  }
  return moved;
}
