import type { Vec3 } from "./math";

/**
 * Triangulates a (planar-ish) polygon given by its corner positions.
 * Returns triples of *local* corner indices that keep the polygon's winding.
 * Uses ear clipping so concave polygons work; falls back to a fan for degenerate input.
 */
export function triangulatePolygon(points: Vec3[]): [number, number, number][] {
  const n = points.length;
  if (n < 3) return [];
  if (n === 3) return [[0, 1, 2]];

  // Project onto the plane by dropping the axis along which the polygon normal is largest.
  let nx = 0;
  let ny = 0;
  let nz = 0;
  for (let i = 0; i < n; i++) {
    const p = points[i];
    const q = points[(i + 1) % n];
    nx += (p[1] - q[1]) * (p[2] + q[2]);
    ny += (p[2] - q[2]) * (p[0] + q[0]);
    nz += (p[0] - q[0]) * (p[1] + q[1]);
  }
  const ax = Math.abs(nx);
  const ay = Math.abs(ny);
  const az = Math.abs(nz);
  const drop = ax >= ay && ax >= az ? 0 : ay >= az ? 1 : 2;
  const pts2: [number, number][] = points.map((p) =>
    drop === 0 ? [p[1], p[2]] : drop === 1 ? [p[2], p[0]] : [p[0], p[1]],
  );

  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const p = pts2[i];
    const q = pts2[(i + 1) % n];
    area2 += p[0] * q[1] - q[0] * p[1];
  }
  const reversed = area2 < 0;
  const order: number[] = Array.from({ length: n }, (_, i) => i);
  if (reversed) order.reverse();

  const cross2 = (a: [number, number], b: [number, number], c: [number, number]) =>
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

  const inside = (p: [number, number], a: [number, number], b: [number, number], c: [number, number]) =>
    cross2(a, b, p) >= 0 && cross2(b, c, p) >= 0 && cross2(c, a, p) >= 0;

  const result: [number, number, number][] = [];
  const emit = (a: number, b: number, c: number) => {
    result.push(reversed ? [c, b, a] : [a, b, c]);
  };

  let guard = n * n + 8;
  while (order.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let i = 0; i < order.length; i++) {
      const ia = order[(i + order.length - 1) % order.length];
      const ib = order[i];
      const ic = order[(i + 1) % order.length];
      const a = pts2[ia];
      const b = pts2[ib];
      const c = pts2[ic];
      if (cross2(a, b, c) <= 1e-14) continue; // reflex or degenerate corner
      let hasInside = false;
      for (const other of order) {
        if (other === ia || other === ib || other === ic) continue;
        if (inside(pts2[other], a, b, c)) {
          hasInside = true;
          break;
        }
      }
      if (hasInside) continue;
      emit(ia, ib, ic);
      order.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }

  if (order.length === 3) {
    emit(order[0], order[1], order[2]);
  } else {
    // Degenerate: fan the remaining vertices so no area is silently dropped.
    for (let i = 1; i < order.length - 1; i++) emit(order[0], order[i], order[i + 1]);
  }
  return result;
}
