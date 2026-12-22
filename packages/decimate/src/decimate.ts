import { EditMesh, edgeKey, removeUnusedVertices, type Vec3 } from "@facet/core";

/**
 * Mesh decimation by quadric vertex clustering.
 *
 * The bounding box is cut into an R x R x R grid; every vertex in a cell is merged into one
 * vertex placed where the summed plane-distance quadrics of its faces are smallest (so flat
 * areas stay flat and corners stay sharp), faces that collapse are dropped. R is searched
 * (binary search, <= 11 passes) for the finest grid that stays within the triangle budget.
 *
 * Cheap on purpose: O(V + F) per pass, no priority queue, no adjacency structures, so it is
 * fine for phones. Trade-off versus edge collapse: the result is not guaranteed manifold and
 * quality is a little lower at extreme ratios. UVs are dropped (re-unwrap afterwards);
 * material ids of surviving faces are kept.
 *
 * Deterministic: only +, -, *, / , Math.floor and Math.sqrt, fixed iteration order.
 */

export interface DecimateOptions {
  /** Triangle budget (polygons count as n-2 triangles). Give exactly one of targetTriangles / ratio. */
  targetTriangles?: number;
  /** Fraction of the current triangle count to keep, in (0, 1]. */
  ratio?: number;
  /** Keep open borders in place (default true). */
  protectBoundary?: boolean;
}

export interface MeshStats {
  vertices: number;
  faces: number;
  /** Triangle count if every polygon were triangulated. */
  triangles: number;
}

export interface DecimateResult {
  mesh: EditMesh;
  before: MeshStats;
  after: MeshStats;
  /** False when the budget is below what clustering can reach; the smallest valid result is returned. */
  reachedTarget: boolean;
}

const MAX_RESOLUTION = 2048; // R^3 stays far below 2^53, so integer cell keys are exact
const BOUNDARY_WEIGHT = 10;
const REGULARIZATION = 1e-3;

export function meshStats(mesh: EditMesh): MeshStats {
  let triangles = 0;
  for (const face of mesh.faces) triangles += Math.max(0, face.length - 2);
  return { vertices: mesh.vertexCount, faces: mesh.faceCount, triangles };
}

// Quadric layout: [a2, ab, ac, ad, b2, bc, bd, c2, cd, d2] for plane ax + by + cz + d = 0.
function addPlane(q: Float64Array, v: number, a: number, b: number, c: number, d: number, w: number): void {
  const o = v * 10;
  q[o] += w * a * a;
  q[o + 1] += w * a * b;
  q[o + 2] += w * a * c;
  q[o + 3] += w * a * d;
  q[o + 4] += w * b * b;
  q[o + 5] += w * b * c;
  q[o + 6] += w * b * d;
  q[o + 7] += w * c * c;
  q[o + 8] += w * c * d;
  q[o + 9] += w * d * d;
}

function validateInput(mesh: EditMesh): void {
  const n = mesh.vertexCount;
  for (const p of mesh.positions) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) throw new RangeError("mesh has non-finite positions");
  }
  for (const face of mesh.faces) {
    if (face.length < 3) throw new RangeError("mesh has a face with fewer than 3 vertices");
    for (const v of face) if (!Number.isInteger(v) || v < 0 || v >= n) throw new RangeError(`mesh face references invalid vertex ${v}`);
  }
}

function resolveTarget(tris: number, options: DecimateOptions): number {
  const { targetTriangles, ratio } = options;
  if ((targetTriangles === undefined) === (ratio === undefined)) throw new RangeError("give exactly one of targetTriangles or ratio");
  if (targetTriangles !== undefined) {
    if (!Number.isInteger(targetTriangles) || targetTriangles < 1) throw new RangeError("targetTriangles must be an integer >= 1");
    return targetTriangles;
  }
  if (!Number.isFinite(ratio) || (ratio as number) <= 0 || (ratio as number) > 1) throw new RangeError("ratio must be in (0, 1]");
  return Math.max(1, Math.floor(tris * (ratio as number)));
}

/** Per-vertex quadrics from face planes (area weighted) and, optionally, border-edge planes. */
function vertexQuadrics(mesh: EditMesh, protectBoundary: boolean): Float64Array {
  const q = new Float64Array(mesh.vertexCount * 10);
  const edges = new Map<number, { count: number; a: number; b: number; nx: number; ny: number; nz: number }>();
  for (const face of mesh.faces) {
    // Newell normal: |n| / 2 is the polygon area.
    let nx = 0;
    let ny = 0;
    let nz = 0;
    for (let i = 0; i < face.length; i++) {
      const p = mesh.positions[face[i]];
      const r = mesh.positions[face[(i + 1) % face.length]];
      nx += (p[1] - r[1]) * (p[2] + r[2]);
      ny += (p[2] - r[2]) * (p[0] + r[0]);
      nz += (p[0] - r[0]) * (p[1] + r[1]);
    }
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (!(len > 1e-30)) continue;
    const ux = nx / len;
    const uy = ny / len;
    const uz = nz / len;
    const p0 = mesh.positions[face[0]];
    const d = -(ux * p0[0] + uy * p0[1] + uz * p0[2]);
    const area = len / 2;
    for (const v of face) addPlane(q, v, ux, uy, uz, d, area);
    if (!protectBoundary) continue;
    for (let i = 0; i < face.length; i++) {
      const a = face[i];
      const b = face[(i + 1) % face.length];
      const key = edgeKey(a, b);
      const e = edges.get(key);
      if (e) e.count++;
      else edges.set(key, { count: 1, a, b, nx: ux, ny: uy, nz: uz });
    }
  }
  for (const e of edges.values()) {
    if (e.count !== 1) continue;
    const pa = mesh.positions[e.a];
    const pb = mesh.positions[e.b];
    const ex = pb[0] - pa[0];
    const ey = pb[1] - pa[1];
    const ez = pb[2] - pa[2];
    // Constraint plane contains the edge and is perpendicular to the face: normal = e x n.
    let mx = ey * e.nz - ez * e.ny;
    let my = ez * e.nx - ex * e.nz;
    let mz = ex * e.ny - ey * e.nx;
    const ml = Math.sqrt(mx * mx + my * my + mz * mz);
    if (!(ml > 1e-30)) continue;
    mx /= ml;
    my /= ml;
    mz /= ml;
    const d = -(mx * pa[0] + my * pa[1] + mz * pa[2]);
    const w = BOUNDARY_WEIGHT * ml * ml; // ml = |e| (face normal is unit), so w ~ BOUNDARY_WEIGHT * length^2
    addPlane(q, e.a, mx, my, mz, d, w);
    addPlane(q, e.b, mx, my, mz, d, w);
  }
  return q;
}

interface Context {
  mesh: EditMesh;
  quadrics: Float64Array;
  used: Uint8Array;
  min: Vec3;
  extent: number;
}

function cluster(ctx: Context, resolution: number): { mesh: EditMesh; triangles: number } {
  const { mesh, quadrics, used, min, extent } = ctx;
  const cell = extent / resolution;
  const cellOf = new Int32Array(mesh.vertexCount).fill(-1);
  const keyToCell = new Map<number, number>();
  const cx: number[] = [];
  const cy: number[] = [];
  const cz: number[] = [];
  const clampIdx = (x: number, lo: number): number => Math.min(resolution - 1, Math.max(0, Math.floor((x - lo) / cell)));

  for (let v = 0; v < mesh.vertexCount; v++) {
    if (!used[v]) continue;
    const p = mesh.positions[v];
    const ix = clampIdx(p[0], min[0]);
    const iy = clampIdx(p[1], min[1]);
    const iz = clampIdx(p[2], min[2]);
    const key = (ix * resolution + iy) * resolution + iz;
    let c = keyToCell.get(key);
    if (c === undefined) {
      c = cx.length;
      keyToCell.set(key, c);
      cx.push(ix);
      cy.push(iy);
      cz.push(iz);
    }
    cellOf[v] = c;
  }

  const count = cx.length;
  const sums = new Float64Array(count * 10);
  const centroid = new Float64Array(count * 3);
  const members = new Int32Array(count);
  for (let v = 0; v < mesh.vertexCount; v++) {
    const c = cellOf[v];
    if (c < 0) continue;
    for (let k = 0; k < 10; k++) sums[c * 10 + k] += quadrics[v * 10 + k];
    const p = mesh.positions[v];
    centroid[c * 3] += p[0];
    centroid[c * 3 + 1] += p[1];
    centroid[c * 3 + 2] += p[2];
    members[c]++;
  }

  const positions: Vec3[] = new Array(count);
  for (let c = 0; c < count; c++) {
    const m = members[c];
    const mx = centroid[c * 3] / m;
    const my = centroid[c * 3 + 1] / m;
    const mz = centroid[c * 3 + 2] / m;
    const o = c * 10;
    const a2 = sums[o];
    const ab = sums[o + 1];
    const ac = sums[o + 2];
    const ad = sums[o + 3];
    const b2 = sums[o + 4];
    const bc = sums[o + 5];
    const bd = sums[o + 6];
    const c2 = sums[o + 7];
    const cd = sums[o + 8];
    const tr = a2 + b2 + c2;
    let pos: Vec3 = [mx, my, mz];
    if (tr > 0) {
      // Minimise quadric + eps * |x - centroid|^2 : (A + eps I) x = -b + eps * centroid.
      // eps keeps rank-deficient cells (flat, edges) well-posed and close to the centroid.
      const eps = REGULARIZATION * tr;
      const m00 = a2 + eps;
      const m11 = b2 + eps;
      const m22 = c2 + eps;
      const r0 = -ad + eps * mx;
      const r1 = -bd + eps * my;
      const r2 = -cd + eps * mz;
      const det = m00 * (m11 * m22 - bc * bc) - ab * (ab * m22 - bc * ac) + ac * (ab * bc - m11 * ac);
      if (det > 0) {
        const x = (r0 * (m11 * m22 - bc * bc) - ab * (r1 * m22 - bc * r2) + ac * (r1 * bc - m11 * r2)) / det;
        const y = (m00 * (r1 * m22 - bc * r2) - r0 * (ab * m22 - bc * ac) + ac * (ab * r2 - r1 * ac)) / det;
        const z = (m00 * (m11 * r2 - r1 * bc) - ab * (ab * r2 - r1 * ac) + r0 * (ab * bc - m11 * ac)) / det;
        // Only accept a solution near the cell; otherwise a near-singular cell could spike outward.
        const slack = 0.5 * cell;
        const lx = min[0] + cx[c] * cell - slack;
        const ly = min[1] + cy[c] * cell - slack;
        const lz = min[2] + cz[c] * cell - slack;
        if (x >= lx && x <= lx + 2 * slack + cell && y >= ly && y <= ly + 2 * slack + cell && z >= lz && z <= lz + 2 * slack + cell) {
          pos = [x, y, z];
        }
      }
    }
    positions[c] = pos;
  }

  const faces: number[][] = [];
  const materialIds: number[] = [];
  const seen = new Set<string>();
  let triangles = 0;
  mesh.faces.forEach((face, f) => {
    let ring = face.map((v) => cellOf[v]);
    // Remove consecutive duplicates (cyclic): an edge collapsed into one cell.
    ring = ring.filter((c, i) => c !== ring[(i + ring.length - 1) % ring.length]);
    if (ring.length < 3 || new Set(ring).size !== ring.length) return; // collapsed or pinched polygon
    const key = [...ring].sort((a, b) => a - b).join(",");
    if (seen.has(key)) return; // duplicate (or back-to-back) face
    seen.add(key);
    faces.push(ring);
    materialIds.push(mesh.materialIds[f] ?? 0);
    triangles += ring.length - 2;
  });

  const out = new EditMesh(positions, faces, materialIds, null);
  removeUnusedVertices(out);
  return { mesh: out, triangles };
}

/** Reduces `mesh` to at most `targetTriangles` (or `ratio` of its triangles). The input is never modified. */
export function decimateMesh(mesh: EditMesh, options: DecimateOptions): DecimateResult {
  validateInput(mesh);
  const before = meshStats(mesh);
  const target = resolveTarget(before.triangles, options);
  const keep = (reached: boolean): DecimateResult => ({ mesh: mesh.clone(), before, after: before, reachedTarget: reached });
  if (before.triangles <= target) return keep(true);

  const used = new Uint8Array(mesh.vertexCount);
  for (const face of mesh.faces) for (const v of face) used[v] = 1;
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let v = 0; v < mesh.vertexCount; v++) {
    if (!used[v]) continue;
    for (let k = 0; k < 3; k++) {
      const x = mesh.positions[v][k];
      if (x < min[k]) min[k] = x;
      if (x > max[k]) max[k] = x;
    }
  }
  const extent = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  if (!(extent > 0)) return keep(false); // all vertices coincide: nothing meaningful to cluster

  const ctx: Context = { mesh, quadrics: vertexQuadrics(mesh, options.protectBoundary ?? true), used, min, extent };

  let best: { mesh: EditMesh; triangles: number } | null = null; // largest result within budget
  let smallest: { mesh: EditMesh; triangles: number } | null = null; // fallback when the budget is unreachable
  // Surface cells scale ~resolution^2, so the answer sits near sqrt(target);
  // start with a tight bracket instead of 1..2048 (11 passes -> ~6) and
  // widen only if the bracket misses. Stop early once within 1% of budget:
  // extra passes buy nothing visible but freeze the UI on big meshes.
  let lo = 1;
  let hi = Math.min(MAX_RESOLUTION, Math.max(16, Math.ceil(4 * Math.sqrt(target))));
  for (;;) {
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const pass = cluster(ctx, mid);
      if (pass.triangles <= target) {
        if (pass.triangles > 0 && (!best || pass.triangles > best.triangles)) best = pass;
        lo = mid + 1;
      } else {
        if (!smallest || pass.triangles < smallest.triangles) smallest = pass;
        hi = mid - 1;
      }
      if (best && best.triangles >= target * 0.99) break;
    }
    // Bracket too low: even the finest tried grid is within budget and may
    // not be the finest possible. Widen once (bounded by MAX_RESOLUTION).
    if (best && !smallest && hi < MAX_RESOLUTION && best.triangles < target * 0.99) {
      lo = hi + 1;
      hi = Math.min(MAX_RESOLUTION, hi * 4);
      continue;
    }
    break;
  }
  const chosen = best ?? smallest;
  if (!chosen) return keep(false);
  return { mesh: chosen.mesh, before, after: meshStats(chosen.mesh), reachedTarget: best !== null };
}
