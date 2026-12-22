import { buildTopology, type EditMesh, type Vec3 } from "@facet/core";

/**
 * Procedural masks: a per-vertex weight in [0, 1] computed from a small spec, used to limit how much
 * an edit (sculpt, deform, proportional move) affects each vertex: 1 = edit fully, 0 = leave alone.
 * Nothing is stored in the document, so the project file format does not change.
 *
 * Deterministic: only +, -, *, / , comparisons and Math.sqrt, fixed iteration order.
 */

export interface MaskCommon {
  /** Flip the mask (edit what was protected and vice versa). */
  invert?: boolean;
  /** Blur passes over the mesh graph, 0..10 (default 0); each pass averages a vertex with its neighbours. */
  soften?: number;
}
export type MaskSpec =
  | ({ kind: "gradient"; axis: "x" | "y" | "z"; from: number; to: number } & MaskCommon)
  | ({ kind: "sphere"; center: Vec3; radius: number; softness?: number } & MaskCommon)
  | ({ kind: "facing"; direction: Vec3; threshold?: number; softness?: number } & MaskCommon);

export interface MaskSummary {
  /** Vertices edited at full strength (weight 1), partly (0 < w < 1) and not at all (0). */
  full: number;
  partial: number;
  none: number;
}

const AXES = { x: 0, y: 1, z: 2 } as const;
const smooth = (t: number): number => t * t * (3 - 2 * t);
const clamp01 = (t: number): number => (t < 0 ? 0 : t > 1 ? 1 : t);

function finite(...values: number[]): boolean {
  return values.every(Number.isFinite);
}

function vertexNormals(mesh: EditMesh): Vec3[] {
  const topo = buildTopology(mesh);
  return mesh.positions.map((_, v) => {
    let x = 0;
    let y = 0;
    let z = 0;
    for (const f of topo.vertexFaces[v]) {
      const n = mesh.faceNormalRaw(f);
      x += n[0];
      y += n[1];
      z += n[2];
    }
    const len = Math.sqrt(x * x + y * y + z * z);
    return len > 0 ? [x / len, y / len, z / len] : [0, 0, 0];
  });
}

/** Weight per vertex (same order as `mesh.positions`). Throws RangeError for an invalid spec. */
export function maskWeights(mesh: EditMesh, spec: MaskSpec): Float64Array {
  const n = mesh.vertexCount;
  const w = new Float64Array(n);
  const soften = spec.soften ?? 0;
  if (!Number.isInteger(soften) || soften < 0 || soften > 10) throw new RangeError("soften must be an integer between 0 and 10");

  switch (spec.kind) {
    case "gradient": {
      if (!(spec.axis in AXES)) throw new RangeError(`unknown axis "${String(spec.axis)}"`);
      if (!finite(spec.from, spec.to) || spec.from === spec.to) throw new RangeError("gradient needs finite, different from and to");
      const a = AXES[spec.axis];
      for (let i = 0; i < n; i++) w[i] = smooth(clamp01((mesh.positions[i][a] - spec.from) / (spec.to - spec.from)));
      break;
    }
    case "sphere": {
      const softness = spec.softness ?? 0.5;
      if (!Array.isArray(spec.center) || spec.center.length !== 3 || !finite(...spec.center)) throw new RangeError("sphere center must be 3 finite numbers");
      if (!Number.isFinite(spec.radius) || spec.radius <= 0) throw new RangeError("sphere radius must be positive");
      if (!Number.isFinite(softness) || softness < 0 || softness > 1) throw new RangeError("softness must be between 0 and 1");
      const inner = spec.radius * (1 - softness);
      for (let i = 0; i < n; i++) {
        const p = mesh.positions[i];
        const dx = p[0] - spec.center[0];
        const dy = p[1] - spec.center[1];
        const dz = p[2] - spec.center[2];
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        w[i] = dist >= spec.radius ? 0 : dist <= inner ? 1 : 1 - smooth((dist - inner) / (spec.radius - inner));
      }
      break;
    }
    case "facing": {
      const threshold = spec.threshold ?? 0.5;
      const softness = spec.softness ?? 0.25;
      if (!Array.isArray(spec.direction) || spec.direction.length !== 3 || !finite(...spec.direction)) throw new RangeError("direction must be 3 finite numbers");
      const len = Math.sqrt(spec.direction[0] * spec.direction[0] + spec.direction[1] * spec.direction[1] + spec.direction[2] * spec.direction[2]);
      if (!(len > 0)) throw new RangeError("direction must not be zero");
      if (!Number.isFinite(threshold) || threshold < -1 || threshold > 1) throw new RangeError("threshold must be between -1 and 1");
      if (!Number.isFinite(softness) || softness < 0 || softness > 2) throw new RangeError("softness must be between 0 and 2");
      const dir: Vec3 = [spec.direction[0] / len, spec.direction[1] / len, spec.direction[2] / len];
      const normals = vertexNormals(mesh);
      for (let i = 0; i < n; i++) {
        const dot = normals[i][0] * dir[0] + normals[i][1] * dir[1] + normals[i][2] * dir[2];
        w[i] = dot >= threshold ? 1 : softness > 0 && dot > threshold - softness ? smooth((dot - (threshold - softness)) / softness) : 0;
      }
      break;
    }
    default:
      throw new RangeError(`unknown mask kind "${String((spec as { kind: unknown }).kind)}"`);
  }

  let cur = w;
  if (soften > 0) {
    const neighbors = buildTopology(mesh).vertexNeighbors;
    for (let pass = 0; pass < soften; pass++) {
      const next = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const nb = neighbors[i];
        if (nb.length === 0) {
          next[i] = cur[i];
          continue;
        }
        let sum = 0;
        for (const j of nb) sum += cur[j];
        next[i] = 0.5 * cur[i] + (0.5 * sum) / nb.length;
      }
      cur = next;
    }
  }
  if (spec.invert) for (let i = 0; i < n; i++) cur[i] = 1 - cur[i];
  return cur;
}

export function maskSummary(weights: Float64Array): MaskSummary {
  const s: MaskSummary = { full: 0, partial: 0, none: 0 };
  for (const w of weights) {
    if (w >= 1) s.full++;
    else if (w <= 0) s.none++;
    else s.partial++;
  }
  return s;
}

/**
 * Limits an edit: moves each vertex of `edited` back toward its position in `original` by (1 - weight).
 * Weight 1 keeps the edit exactly, weight 0 restores the original exactly. Mutates `edited`.
 */
export function applyMask(original: EditMesh, edited: EditMesh, weights: Float64Array): void {
  if (original.vertexCount !== edited.vertexCount || weights.length !== original.vertexCount) {
    throw new RangeError("mask, original and edited meshes must have the same vertex count");
  }
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i];
    if (w >= 1) continue;
    const a = original.positions[i];
    if (w <= 0) {
      edited.positions[i] = [a[0], a[1], a[2]];
      continue;
    }
    const b = edited.positions[i];
    edited.positions[i] = [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w, a[2] + (b[2] - a[2]) * w];
  }
}
