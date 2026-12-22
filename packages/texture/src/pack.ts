import { edgeKey, type EditMesh, type Vec2 } from "@facet/core";
import { uvSignedArea } from "./unwrap";

export interface PackOptions {
  /** Gap between islands (and half of it at the border) as a fraction of the largest island's size (default 0.03). */
  margin?: number;
  /** Allow turning tall islands 90 degrees to pack tighter (default false: keeps painting direction). */
  rotate?: boolean;
}

export interface PackResult {
  /** New per-corner UVs aligned with `mesh.faces`. */
  uvs: Vec2[][];
  islands: number;
  /** Sum of UV face areas in the unit square (0..1 for non-overlapping layouts). */
  coverage: number;
  /** Uniform scale applied to every island, relative to the incoming UV size. */
  scale: number;
}

const SEAM_EPS = 1e-7;
const MARGIN_CANDIDATES = [1, 1.1, 1.2, 1.35, 1.5, 1.75, 2, 2.5];

function checkUvs(mesh: EditMesh): Vec2[][] {
  const uvs = mesh.uvs;
  if (!uvs) throw new RangeError("mesh has no UVs; unwrap first");
  if (uvs.length !== mesh.faces.length) throw new RangeError("mesh UVs do not match its faces");
  uvs.forEach((corners, f) => {
    if (corners.length !== mesh.faces[f].length) throw new RangeError("mesh UVs do not match its faces");
    for (const uv of corners) if (!Number.isFinite(uv[0]) || !Number.isFinite(uv[1])) throw new RangeError("mesh has non-finite UVs");
  });
  return uvs;
}

/**
 * UV islands: groups of faces joined across shared edges whose UV coordinates agree on both ends
 * (a UV seam splits an island). Each group lists face indices ascending; groups are ordered by
 * their lowest face index.
 */
export function uvIslands(mesh: EditMesh): number[][] {
  const uvs = checkUvs(mesh);
  const parent = mesh.faces.map((_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  type Entry = { f: number; lo: Vec2; hi: Vec2 };
  const edges = new Map<number, Entry[]>();
  mesh.faces.forEach((face, f) => {
    for (let i = 0; i < face.length; i++) {
      const j = (i + 1) % face.length;
      const a = face[i];
      const b = face[j];
      const entry: Entry = a < b ? { f, lo: uvs[f][i], hi: uvs[f][j] } : { f, lo: uvs[f][j], hi: uvs[f][i] };
      const k = edgeKey(a, b);
      const list = edges.get(k);
      if (list) list.push(entry);
      else edges.set(k, [entry]);
    }
  });
  const same = (p: Vec2, q: Vec2) => Math.abs(p[0] - q[0]) <= SEAM_EPS && Math.abs(p[1] - q[1]) <= SEAM_EPS;
  for (const list of edges.values()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if (same(list[i].lo, list[j].lo) && same(list[i].hi, list[j].hi)) {
          const ra = find(list[i].f);
          const rb = find(list[j].f);
          if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
        }
      }
    }
  }
  const groups = new Map<number, number[]>();
  for (let f = 0; f < mesh.faces.length; f++) {
    const r = find(f);
    const g = groups.get(r);
    if (g) g.push(f);
    else groups.set(r, [f]);
  }
  return [...groups.values()];
}

interface Packed {
  faces: number[];
  /** Corner UVs with the island's minimum moved to (0, 0), after the optional rotation. */
  local: Vec2[][];
  w: number;
  h: number;
}

function shelf(items: Packed[], order: number[], side: number, gap: number) {
  const place: Vec2[] = new Array(items.length);
  let x = 0;
  let y = 0;
  let rowH = 0;
  let usedW = 0;
  for (const i of order) {
    const { w, h } = items[i];
    if (x > 0 && x + w > side) {
      y += rowH + gap;
      x = 0;
      rowH = 0;
    }
    place[i] = [x, y];
    x += w + gap;
    usedW = Math.max(usedW, x - gap);
    rowH = Math.max(rowH, h);
  }
  return { place, usedW, usedH: y + rowH };
}

/**
 * Re-packs the existing UV islands of a mesh into the unit square without overlap.
 * Relative island sizes are kept (equal texel density), shapes are not distorted, and
 * face orientation in UV space is never mirrored. Several shelf widths are tried and the
 * tightest layout wins. Deterministic: only +, -, *, /, comparisons and one Math.sqrt.
 * The input mesh is not modified.
 */
export function packUVs(mesh: EditMesh, options: PackOptions = {}): PackResult {
  const margin = options.margin ?? 0.03;
  if (!Number.isFinite(margin) || margin < 0 || margin > 0.5) throw new RangeError("margin must be between 0 and 0.5");
  const uvs = checkUvs(mesh);
  const out: Vec2[][] = uvs.map((c) => c.map((uv): Vec2 => [uv[0], uv[1]]));
  const groups = uvIslands(mesh);
  if (groups.length === 0) return { uvs: out, islands: 0, coverage: 0, scale: 1 };

  const items: Packed[] = groups.map((faces) => {
    let minU = Infinity;
    let minV = Infinity;
    let maxU = -Infinity;
    let maxV = -Infinity;
    for (const f of faces) for (const uv of uvs[f]) {
      minU = Math.min(minU, uv[0]);
      maxU = Math.max(maxU, uv[0]);
      minV = Math.min(minV, uv[1]);
      maxV = Math.max(maxV, uv[1]);
    }
    const turn = (options.rotate ?? false) && maxV - minV > maxU - minU;
    // 90 degree turn (u, v) -> (-v, u) keeps handedness, so faces are never mirrored.
    const local = faces.map((f) =>
      uvs[f].map((uv): Vec2 => (turn ? [maxV - uv[1], uv[0] - minU] : [uv[0] - minU, uv[1] - minV])),
    );
    const w = turn ? maxV - minV : maxU - minU;
    const h = turn ? maxU - minU : maxV - minV;
    return { faces, local, w: Math.max(w, 1e-6), h: Math.max(h, 1e-6) };
  });

  let largest = 0;
  let maxW = 0; // loops, not Math.max(...array): spreading 100k+ islands overflows the call stack
  for (const i of items) {
    if (i.w > largest) largest = i.w;
    if (i.h > largest) largest = i.h;
    if (i.w > maxW) maxW = i.w;
  }
  const gap = largest * margin;
  const totalArea = items.reduce((sum, i) => sum + (i.w + gap) * (i.h + gap), 0);
  const order = items.map((_, i) => i).sort((a, b) => items[b].h - items[a].h || a - b);

  let best: ReturnType<typeof shelf> | null = null;
  let bestSize = Infinity;
  for (const k of MARGIN_CANDIDATES) {
    const side = Math.max(Math.sqrt(totalArea * k), maxW);
    const layout = shelf(items, order, side, gap);
    const size = Math.max(layout.usedW, layout.usedH);
    if (size < bestSize) {
      best = layout;
      bestSize = size;
    }
  }
  const layout = best!;
  const s = 1 / (bestSize + gap);
  const half = gap / 2;
  let coverage = 0;
  items.forEach((island, i) => {
    island.faces.forEach((f, k) => {
      out[f] = island.local[k].map((uv): Vec2 => [(uv[0] + layout.place[i][0] + half) * s, (uv[1] + layout.place[i][1] + half) * s]);
      coverage += Math.abs(uvSignedArea(out[f]));
    });
  });
  return { uvs: out, islands: items.length, coverage, scale: s };
}
