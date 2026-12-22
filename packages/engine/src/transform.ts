import { sinCos } from "@facet/deform";
import type { Vec3 } from "@facet/core";

/** Row-major 3x3 rotation matrix for Euler XYZ radians (three.js default order). Uses deterministic sin/cos. */
export function eulerMatrix(r: Vec3): number[] {
  const [b, a] = sinCos(r[0]);
  const [d, c] = sinCos(r[1]);
  const [f, e] = sinCos(r[2]);
  const ae = a * e;
  const af = a * f;
  const be = b * e;
  const bf = b * f;
  return [c * e, -c * f, d, af + be * d, ae - bf * d, -b * c, bf - ae * d, be + af * d, a * c];
}

export function mulVec(m: number[], v: Vec3): Vec3 {
  return [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
}
