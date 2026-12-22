import type { EditMesh, Vec3 } from "@facet/core";

/**
 * Simple deformers along an axis of the mesh's bounding box: twist, bend, taper.
 * Topology, UVs and materials are untouched; only positions move. Quality depends on the
 * mesh density along the axis (subdivide first for smooth bends).
 *
 * Deterministic: uses its own sin/cos (polynomial, fixed range reduction) instead of Math.sin/cos,
 * whose last digit can differ between JS engines and versions.
 */

export type DeformKind = "twist" | "bend" | "taper";
export type Axis = "x" | "y" | "z";

export interface DeformOptions {
  kind: DeformKind;
  /** Axis the deformation runs along (the mesh's length direction). */
  axis: Axis;
  /**
   * twist: total angle in degrees across the full length (-720..720), zero at the middle.
   * bend: total angle in degrees across the full length (-360..360); positive curves toward +direction.
   * taper: scale change from the start to the end of the axis, -0.95..10 (cross-section is 1 at the start, 1+amount at the end).
   */
  amount: number;
  /** bend only: axis the mesh curves toward (default: the axis after `axis`, x -> y -> z -> x). Must differ from `axis`. */
  direction?: Axis;
}

const AXES: Record<Axis, number> = { x: 0, y: 1, z: 2 };
const LIMITS: Record<DeformKind, [number, number]> = { twist: [-720, 720], bend: [-360, 360], taper: [-0.95, 10] };
const DEG = Math.PI / 180;

// fdlibm constants for pi/2 split into a head (33 bits, so k * head is exact) and a tail.
const PIO2_1 = 1.5707963267341256;
const PIO2_1T = 6.077100506506192e-11;

/** Deterministic [sin(x), cos(x)] for |x| up to ~1e5 (accurate to ~1e-16). */
export function sinCos(x: number): [number, number] {
  if (!Number.isFinite(x) || Math.abs(x) > 1e5) throw new RangeError("angle out of range");
  const k = Math.round(x / (Math.PI / 2));
  const r = x - k * PIO2_1 - k * PIO2_1T; // |r| <= pi/4
  const r2 = r * r;
  const s = r * (1 + r2 * (-1 / 6 + r2 * (1 / 120 + r2 * (-1 / 5040 + r2 * (1 / 362880 + r2 * (-1 / 39916800 + r2 * (1 / 6227020800 + r2 * (-1 / 1307674368000)))))))); // up to r^15
  const c = 1 + r2 * (-1 / 2 + r2 * (1 / 24 + r2 * (-1 / 720 + r2 * (1 / 40320 + r2 * (-1 / 3628800 + r2 * (1 / 479001600 + r2 * (-1 / 87178291200))))))); // up to r^14
  switch (((k % 4) + 4) % 4) {
    case 0:
      return [s, c];
    case 1:
      return [c, -s];
    case 2:
      return [-s, -c];
    default:
      return [-c, s];
  }
}

function bounds(mesh: EditMesh): { min: Vec3; max: Vec3 } {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const p of mesh.positions) {
    for (let k = 0; k < 3; k++) {
      if (p[k] < min[k]) min[k] = p[k];
      if (p[k] > max[k]) max[k] = p[k];
    }
  }
  return { min, max };
}

/** Returns a deformed copy of `mesh`; the input is never modified. */
export function deformMesh(mesh: EditMesh, options: DeformOptions): EditMesh {
  const { kind, amount } = options;
  const limits = LIMITS[kind];
  if (!limits) throw new RangeError(`unknown deformer "${String(kind)}"`);
  if (!(options.axis in AXES)) throw new RangeError(`unknown axis "${String(options.axis)}"`);
  if (!Number.isFinite(amount) || amount < limits[0] || amount > limits[1]) {
    throw new RangeError(`${kind} amount must be between ${limits[0]} and ${limits[1]}`);
  }
  const a = AXES[options.axis];
  let d = (a + 1) % 3;
  if (kind === "bend" && options.direction !== undefined) {
    if (!(options.direction in AXES)) throw new RangeError(`unknown direction "${String(options.direction)}"`);
    d = AXES[options.direction];
    if (d === a) throw new RangeError("direction must differ from axis");
  }
  const out = mesh.clone();
  if (out.vertexCount === 0 || amount === 0) return out;
  for (const p of out.positions) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) throw new RangeError("mesh has non-finite positions");
  }
  const { min, max } = bounds(out);
  const length = max[a] - min[a];
  if (!(length > 0)) return out; // nothing to deform along a zero-length axis
  const mid = (min[a] + max[a]) / 2;

  if (kind === "bend") {
    const phi = amount * DEG;
    const radius = length / phi; // signed
    const dMid = (min[d] + max[d]) / 2;
    for (const p of out.positions) {
      const alpha = (phi * (p[a] - mid)) / length;
      const [sin, cos] = sinCos(alpha);
      const k = p[d] - dMid;
      p[a] = mid + (radius - k) * sin;
      p[d] = dMid + radius - (radius - k) * cos;
    }
    return out;
  }

  // twist and taper work in the cross-section plane (u, v), right-handed around the axis.
  const u = (a + 1) % 3;
  const v = (a + 2) % 3;
  const cu = (min[u] + max[u]) / 2;
  const cv = (min[v] + max[v]) / 2;
  for (const p of out.positions) {
    const du = p[u] - cu;
    const dv = p[v] - cv;
    if (kind === "twist") {
      const [sin, cos] = sinCos((amount * DEG * (p[a] - mid)) / length);
      p[u] = cu + du * cos - dv * sin;
      p[v] = cv + du * sin + dv * cos;
    } else {
      const f = 1 + (amount * (p[a] - min[a])) / length;
      p[u] = cu + du * f;
      p[v] = cv + dv * f;
    }
  }
  return out;
}
