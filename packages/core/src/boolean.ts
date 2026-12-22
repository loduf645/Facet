import { EditMesh } from "./mesh";
import { triangulatePolygon } from "./triangulate";
import type { Vec2, Vec3 } from "./math";

/**
 * Destructive solid boolean (union / subtract / intersect) via BSP-tree CSG.
 *
 * Both meshes must be closed solids with outward winding (the engine checks
 * watertightness before calling). Faces are triangulated first, so the result
 * is a triangle mesh; coplanar neighbours are not merged back into n-gons.
 * Material slot indices and per-corner UVs ride along: split points
 * interpolate UVs, and mesh B's material ids are shifted by
 * `bMaterialOffset` so the caller can append B's slots after A's.
 */

export type BooleanOp = "union" | "subtract" | "intersect";

const EPSILON = 1e-5;

interface BVertex {
  pos: Vec3;
  uv: Vec2;
}

interface BPolygon {
  verts: BVertex[];
  material: number;
  normal: Vec3;
  w: number;
}

function cloneVertex(v: BVertex): BVertex {
  return { pos: [v.pos[0], v.pos[1], v.pos[2]], uv: [v.uv[0], v.uv[1]] };
}

function lerpVertex(a: BVertex, b: BVertex, t: number): BVertex {
  return {
    pos: [
      a.pos[0] + (b.pos[0] - a.pos[0]) * t,
      a.pos[1] + (b.pos[1] - a.pos[1]) * t,
      a.pos[2] + (b.pos[2] - a.pos[2]) * t,
    ],
    uv: [a.uv[0] + (b.uv[0] - a.uv[0]) * t, a.uv[1] + (b.uv[1] - a.uv[1]) * t],
  };
}

function makePolygon(verts: BVertex[], material: number): BPolygon | null {
  if (verts.length < 3) return null;
  const a = verts[0].pos;
  const b = verts[1].pos;
  const c = verts[2].pos;
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
  const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  let nx = uy * vz - uz * vy;
  let ny = uz * vx - ux * vz;
  let nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz);
  if (len < 1e-12) return null;
  nx /= len; ny /= len; nz /= len;
  return { verts, material, normal: [nx, ny, nz], w: nx * a[0] + ny * a[1] + nz * a[2] };
}

function flipPolygon(p: BPolygon): void {
  p.verts.reverse();
  p.normal = [-p.normal[0], -p.normal[1], -p.normal[2]];
  p.w = -p.w;
}

const COPLANAR = 0;
const FRONT = 1;
const BACK = 2;
const SPANNING = 3;

/** Splits `polygon` by the plane (normal, w) into coplanar/front/back lists. */
function splitPolygon(
  polygon: BPolygon,
  normal: Vec3,
  w: number,
  coplanarFront: BPolygon[],
  coplanarBack: BPolygon[],
  front: BPolygon[],
  back: BPolygon[],
): void {
  const types: number[] = [];
  let polygonType = 0;
  for (const v of polygon.verts) {
    const t = normal[0] * v.pos[0] + normal[1] * v.pos[1] + normal[2] * v.pos[2] - w;
    const type = t < -EPSILON ? BACK : t > EPSILON ? FRONT : COPLANAR;
    types.push(type);
    polygonType |= type;
  }
  switch (polygonType) {
    case COPLANAR: {
      const dot = normal[0] * polygon.normal[0] + normal[1] * polygon.normal[1] + normal[2] * polygon.normal[2];
      (dot > 0 ? coplanarFront : coplanarBack).push(polygon);
      break;
    }
    case FRONT:
      front.push(polygon);
      break;
    case BACK:
      back.push(polygon);
      break;
    case SPANNING: {
      const f: BVertex[] = [];
      const b: BVertex[] = [];
      const n = polygon.verts.length;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const ti = types[i];
        const tj = types[j];
        const vi = polygon.verts[i];
        const vj = polygon.verts[j];
        if (ti !== BACK) f.push(cloneVertex(vi));
        if (ti !== FRONT) b.push(ti !== BACK ? cloneVertex(vi) : vi);
        if ((ti | tj) === SPANNING) {
          const denom =
            normal[0] * (vj.pos[0] - vi.pos[0]) +
            normal[1] * (vj.pos[1] - vi.pos[1]) +
            normal[2] * (vj.pos[2] - vi.pos[2]);
          const t = (w - (normal[0] * vi.pos[0] + normal[1] * vi.pos[1] + normal[2] * vi.pos[2])) / denom;
          const v = lerpVertex(vi, vj, t);
          f.push(v);
          b.push(cloneVertex(v));
        }
      }
      if (f.length >= 3) {
        const p = makePolygon(f, polygon.material);
        if (p) front.push(p);
      }
      if (b.length >= 3) {
        const p = makePolygon(b, polygon.material);
        if (p) back.push(p);
      }
      break;
    }
  }
}

class BspNode {
  planeNormal: Vec3 | null = null;
  planeW = 0;
  front: BspNode | null = null;
  back: BspNode | null = null;
  polygons: BPolygon[] = [];

  constructor(polygons?: BPolygon[]) {
    if (polygons && polygons.length > 0) this.build(polygons);
  }

  clone(): BspNode {
    const node = new BspNode();
    node.planeNormal = this.planeNormal ? [...this.planeNormal] as Vec3 : null;
    node.planeW = this.planeW;
    node.front = this.front?.clone() ?? null;
    node.back = this.back?.clone() ?? null;
    node.polygons = this.polygons.map((p) => {
      const copy = makePolygon(p.verts.map(cloneVertex), p.material);
      return copy ?? p;
    });
    return node;
  }

  invert(): void {
    for (const p of this.polygons) flipPolygon(p);
    if (this.planeNormal) {
      this.planeNormal = [-this.planeNormal[0], -this.planeNormal[1], -this.planeNormal[2]];
      this.planeW = -this.planeW;
    }
    this.front?.invert();
    this.back?.invert();
    const tmp = this.front;
    this.front = this.back;
    this.back = tmp;
  }

  /** Removes all polygons in this tree that lie inside `bsp`. */
  clipTo(bsp: BspNode): void {
    this.polygons = bsp.clipPolygons(this.polygons);
    this.front?.clipTo(bsp);
    this.back?.clipTo(bsp);
  }

  clipPolygons(polygons: BPolygon[]): BPolygon[] {
    if (!this.planeNormal) return polygons.slice();
    const front: BPolygon[] = [];
    const back: BPolygon[] = [];
    for (const polygon of polygons) {
      splitPolygon(polygon, this.planeNormal, this.planeW, front, back, front, back);
    }
    let result = this.front ? this.front.clipPolygons(front) : front;
    if (this.back) result = result.concat(this.back.clipPolygons(back));
    // No back node: everything behind this plane is inside the solid, drop it.
    return result;
  }

  allPolygons(): BPolygon[] {
    let polygons = this.polygons.slice();
    if (this.front) polygons = polygons.concat(this.front.allPolygons());
    if (this.back) polygons = polygons.concat(this.back.allPolygons());
    return polygons;
  }

  build(polygons: BPolygon[]): void {
    if (polygons.length === 0) return;
    if (!this.planeNormal) {
      this.planeNormal = [...polygons[0].normal] as Vec3;
      this.planeW = polygons[0].w;
    }
    const front: BPolygon[] = [];
    const back: BPolygon[] = [];
    for (const polygon of polygons) {
      splitPolygon(polygon, this.planeNormal, this.planeW, this.polygons, this.polygons, front, back);
    }
    if (front.length > 0) {
      if (!this.front) this.front = new BspNode();
      this.front.build(front);
    }
    if (back.length > 0) {
      if (!this.back) this.back = new BspNode();
      this.back.build(back);
    }
  }
}

function meshToPolygons(mesh: EditMesh, materialOffset: number): BPolygon[] {
  const polygons: BPolygon[] = [];
  for (let fi = 0; fi < mesh.faces.length; fi++) {
    const face = mesh.faces[fi];
    if (face.length < 3) continue;
    const corners = face.map((vi) => mesh.positions[vi]);
    const material = (mesh.materialIds[fi] ?? 0) + materialOffset;
    for (const [i, j, k] of triangulatePolygon(corners)) {
      const verts = [i, j, k].map((ci) => ({
        pos: [...corners[ci]] as Vec3,
        uv: (mesh.uvs?.[fi]?.[ci] ? [...mesh.uvs[fi][ci]] : [0, 0]) as Vec2,
      }));
      const polygon = makePolygon(verts, material);
      if (polygon) polygons.push(polygon);
    }
  }
  return polygons;
}

function polygonsToMesh(polygons: BPolygon[], withUvs: boolean): EditMesh {
  const positions: Vec3[] = [];
  const faces: number[][] = [];
  const materialIds: number[] = [];
  const uvs: Vec2[][] = [];
  const weld = new Map<string, number>();
  const vertexIndex = (v: BVertex): number => {
    const key = `${Math.round(v.pos[0] * 1e6)},${Math.round(v.pos[1] * 1e6)},${Math.round(v.pos[2] * 1e6)}`;
    let index = weld.get(key);
    if (index === undefined) {
      index = positions.length;
      weld.set(key, index);
      positions.push([v.pos[0], v.pos[1], v.pos[2]]);
    }
    return index;
  };
  interface Frag { idx: number[]; uv: Vec2[]; material: number }
  let frags: Frag[] = [];
  for (const polygon of polygons) {
    const idx = polygon.verts.map(vertexIndex);
    if (new Set(idx).size < 3) continue;
    frags.push({ idx, uv: polygon.verts.map((v) => [v.uv[0], v.uv[1]] as Vec2), material: polygon.material });
  }
  frags = stitchTJunctions(positions, frags);
  for (const frag of frags) {
    // Split fragments can be quads; fan-triangulate (fragments are convex).
    for (let i = 1; i + 1 < frag.idx.length; i++) {
      const indices = [frag.idx[0], frag.idx[i], frag.idx[i + 1]];
      if (indices[0] === indices[1] || indices[1] === indices[2] || indices[0] === indices[2]) continue;
      faces.push(indices);
      materialIds.push(frag.material);
      uvs.push([frag.uv[0], frag.uv[i], frag.uv[i + 1]]);
    }
  }
  // Drop vertices no surviving face references (degenerate fragments).
  const used = new Array<boolean>(positions.length).fill(false);
  for (const face of faces) for (const vi of face) used[vi] = true;
  const remap = new Map<number, number>();
  const keptPositions: Vec3[] = [];
  positions.forEach((p, i) => {
    if (used[i]) {
      remap.set(i, keptPositions.length);
      keptPositions.push(p);
    }
  });
  const keptFaces = faces.map((face) => face.map((vi) => remap.get(vi)!));
  return new EditMesh(keptPositions, keptFaces, materialIds, withUvs ? uvs : null);
}

/**
 * BSP fragments meet at T-junctions: a vertex created by splitting one side
 * lies in the middle of an edge on the other side, which breaks edge pairing.
 * Insert such vertices into the polygons whose edge they lie on (splitting
 * the polygon fan) until every edge is shared by exactly two fragments.
 */
function stitchTJunctions<F extends { idx: number[]; uv: Vec2[]; material: number }>(
  positions: Vec3[],
  frags: F[],
): F[] {
  if (positions.length === 0) return frags;
  let min = [...positions[0]] as Vec3;
  let max = [...positions[0]] as Vec3;
  for (const p of positions) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], p[i]);
      max[i] = Math.max(max[i], p[i]);
    }
  }
  const diag = Math.max(Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]), 1e-6);
  const cell = diag / 48;
  const grid = new Map<string, number[]>();
  const cellKey = (x: number, y: number, z: number) => `${x},${y},${z}`;
  positions.forEach((p, i) => {
    const key = cellKey(Math.floor(p[0] / cell), Math.floor(p[1] / cell), Math.floor(p[2] / cell));
    const list = grid.get(key);
    if (list) list.push(i);
    else grid.set(key, [i]);
  });
  const candidatesNearSegment = (a: Vec3, b: Vec3): Set<number> => {
    const found = new Set<number>();
    const length = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const steps = Math.max(1, Math.ceil(length / cell));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const cx = Math.floor((a[0] + (b[0] - a[0]) * t) / cell);
      const cy = Math.floor((a[1] + (b[1] - a[1]) * t) / cell);
      const cz = Math.floor((a[2] + (b[2] - a[2]) * t) / cell);
      for (let dx = -1; dx <= 1; dx++)
        for (let dy = -1; dy <= 1; dy++)
          for (let dz = -1; dz <= 1; dz++) {
            const list = grid.get(cellKey(cx + dx, cy + dy, cz + dz));
            if (list) for (const i of list) found.add(i);
          }
    }
    return found;
  };
  const EPS = Math.max(diag * 1e-7, 1e-9);
  let current = frags;
  for (let pass = 0; pass < 24; pass++) {
    let changed = false;
    const next: F[] = [];
    for (const frag of current) {
      let split: { edge: number; vertex: number; t: number } | null = null;
      const n = frag.idx.length;
      outer: for (let e = 0; e < n; e++) {
        const ai = frag.idx[e];
        const bi = frag.idx[(e + 1) % n];
        const a = positions[ai];
        const b = positions[bi];
        const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
        const len2 = abx * abx + aby * aby + abz * abz;
        if (len2 < 1e-18) continue;
        for (const vi of candidatesNearSegment(a, b)) {
          if (vi === ai || vi === bi || frag.idx.includes(vi)) continue;
          const p = positions[vi];
          const t = ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby + (p[2] - a[2]) * abz) / len2;
          if (t < 1e-6 || t > 1 - 1e-6) continue;
          const dx = p[0] - (a[0] + abx * t);
          const dy = p[1] - (a[1] + aby * t);
          const dz = p[2] - (a[2] + abz * t);
          if (dx * dx + dy * dy + dz * dz < EPS * EPS) {
            split = { edge: e, vertex: vi, t };
            break outer;
          }
        }
      }
      if (!split) {
        next.push(frag);
        continue;
      }
      changed = true;
      const { edge, vertex, t } = split;
      const uvA = frag.uv[edge];
      const uvB = frag.uv[(edge + 1) % n];
      const uvV: Vec2 = [uvA[0] + (uvB[0] - uvA[0]) * t, uvA[1] + (uvB[1] - uvA[1]) * t];
      // Insert the vertex into the boundary, then fan-split the polygon at it
      // so the long edge becomes two edges matching the neighbour's split.
      const idx = [...frag.idx.slice(0, edge + 1), vertex, ...frag.idx.slice(edge + 1)];
      const uv = [...frag.uv.slice(0, edge + 1), uvV, ...frag.uv.slice(edge + 1)];
      const at = edge + 1;
      const m = idx.length;
      for (let i = 1; i + 1 < m; i++) {
        const tri = [idx[at], idx[(at + i) % m], idx[(at + i + 1) % m]];
        if (new Set(tri).size < 3) continue;
        next.push({
          ...frag,
          idx: tri,
          uv: [uv[at], uv[(at + i) % m], uv[(at + i + 1) % m]],
        });
      }
    }
    current = next;
    if (!changed) break;
  }
  return current;
}

/**
 * Boolean of two closed solids already expressed in the same coordinate
 * space. Returns a triangle mesh (possibly empty when the result is void,
 * e.g. subtracting a solid from itself).
 */
export function booleanMeshes(a: EditMesh, b: EditMesh, op: BooleanOp, bMaterialOffset = 0): EditMesh {
  const aNode = new BspNode(meshToPolygons(a, 0));
  const bNode = new BspNode(meshToPolygons(b, bMaterialOffset));
  if (op === "union") {
    aNode.clipTo(bNode);
    bNode.clipTo(aNode);
    bNode.invert();
    bNode.clipTo(aNode);
    bNode.invert();
    aNode.build(bNode.allPolygons());
  } else if (op === "subtract") {
    aNode.invert();
    aNode.clipTo(bNode);
    bNode.clipTo(aNode);
    bNode.invert();
    bNode.clipTo(aNode);
    bNode.invert();
    aNode.build(bNode.allPolygons());
    aNode.invert();
  } else {
    aNode.invert();
    bNode.clipTo(aNode);
    bNode.invert();
    aNode.clipTo(bNode);
    bNode.clipTo(aNode);
    aNode.build(bNode.allPolygons());
    aNode.invert();
  }
  return polygonsToMesh(aNode.allPolygons(), a.uvs !== null || b.uvs !== null);
}
