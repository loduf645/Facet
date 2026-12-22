import { EditMesh, edgeKey, removeUnusedVertices, type Vec2, type Vec3 } from "@facet/core";

/**
 * Mesh repair for the problems beginners hit most: flipped/inconsistent normals, duplicate and
 * zero-area faces, small holes, stray vertices. Pure and deterministic (fixed iteration order,
 * only +, -, *, / and comparisons). The input mesh is never modified.
 *
 * Hole filling only caps a boundary loop whose polygon covers less than half the area of the surface
 * around it, so open sheets and bowls keep their intentional borders.
 *
 * Steps, in this order: degenerate faces -> duplicate faces -> orientation -> hole filling -> loose vertices.
 */

export interface RepairOptions {
  /** Drop faces that collapse to < 3 distinct vertices or have ~zero area (default true). */
  removeDegenerate?: boolean;
  /** Drop faces that reuse the same vertex set as an earlier face (default true). */
  removeDuplicates?: boolean;
  /** Make winding consistent per connected piece and point closed pieces outward (default true). */
  orient?: boolean;
  /** Fill boundary loops with at most this many edges with one polygon; 0 disables (default 8). */
  maxHoleEdges?: number;
  /** Remove vertices no face uses (default true). */
  removeLooseVertices?: boolean;
}

export interface RepairReport {
  removedDegenerateFaces: number;
  removedDuplicateFaces: number;
  flippedFaces: number;
  filledHoles: number;
  removedVertices: number;
  /** State of the result: edges used by exactly one face / by 3+ faces, and whether every edge is shared by exactly two. */
  openEdges: number;
  nonManifoldEdges: number;
  closed: boolean;
  /** Pieces whose winding could not be made consistent (e.g. Moebius-like) and were left as they were. */
  nonOrientablePieces: number;
  /** True when the mesh changed at all. */
  changed: boolean;
}

export interface RepairResult {
  mesh: EditMesh;
  report: RepairReport;
}

const AREA_EPS = 1e-24; // squared-length scale; faces below this have no usable normal

function resolve(options: RepairOptions) {
  const maxHole = options.maxHoleEdges ?? 8;
  if (!Number.isInteger(maxHole) || maxHole < 0 || maxHole > 1024) throw new RangeError("maxHoleEdges must be an integer between 0 and 1024");
  return {
    degenerate: options.removeDegenerate ?? true,
    duplicates: options.removeDuplicates ?? true,
    orient: options.orient ?? true,
    maxHole,
    loose: options.removeLooseVertices ?? true,
  };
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

function newellLengthSq(positions: Vec3[], face: number[]): number {
  let nx = 0;
  let ny = 0;
  let nz = 0;
  for (let i = 0; i < face.length; i++) {
    const p = positions[face[i]];
    const r = positions[face[(i + 1) % face.length]];
    nx += (p[1] - r[1]) * (p[2] + r[2]);
    ny += (p[2] - r[2]) * (p[0] + r[0]);
    nz += (p[0] - r[0]) * (p[1] + r[1]);
  }
  return nx * nx + ny * ny + nz * nz;
}

interface Pieces {
  faces: number[][];
  uvs: Vec2[][] | null;
  materialIds: number[];
}

function edgeStats(faces: number[][]): { open: number; nonManifold: number; closed: boolean } {
  const counts = new Map<number, number>();
  for (const face of faces) for (let i = 0; i < face.length; i++) {
    const k = edgeKey(face[i], face[(i + 1) % face.length]);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  let open = 0;
  let nonManifold = 0;
  for (const c of counts.values()) {
    if (c === 1) open++;
    else if (c > 2) nonManifold++;
  }
  return { open, nonManifold, closed: faces.length > 0 && open === 0 && nonManifold === 0 };
}

/** Returns how many faces were flipped and how many pieces could not be oriented. */
function orientFaces(positions: Vec3[], p: Pieces): { flipped: number; nonOrientable: number } {
  const faces = p.faces;
  const edgeFaces = new Map<number, number[]>();
  faces.forEach((face, f) => {
    for (let i = 0; i < face.length; i++) {
      const k = edgeKey(face[i], face[(i + 1) % face.length]);
      const list = edgeFaces.get(k);
      if (list) list.push(f);
      else edgeFaces.set(k, [f]);
    }
  });
  /** Does face f traverse a -> b (in its raw, unflipped order)? */
  const hasDirected = (f: number, a: number, b: number): boolean => {
    const face = faces[f];
    for (let i = 0; i < face.length; i++) if (face[i] === a && face[(i + 1) % face.length] === b) return true;
    return false;
  };

  const flip = new Uint8Array(faces.length);
  const visited = new Uint8Array(faces.length);
  let nonOrientable = 0;
  const toFlip: number[] = [];

  for (let start = 0; start < faces.length; start++) {
    if (visited[start]) continue;
    const piece: number[] = [start];
    visited[start] = 1;
    let conflict = false;
    let closed = true;
    for (let qi = 0; qi < piece.length; qi++) {
      const f = piece[qi];
      const face = faces[f];
      for (let i = 0; i < face.length; i++) {
        const a = face[i];
        const b = face[(i + 1) % face.length];
        const sharing = edgeFaces.get(edgeKey(a, b)) as number[];
        if (sharing.length !== 2) {
          closed = false;
          continue; // border or non-manifold edge: do not propagate across it
        }
        const g = sharing[0] === f ? sharing[1] : sharing[0];
        // f's effective direction on this edge:
        const fa = flip[f] ? b : a;
        const fb = flip[f] ? a : b;
        // g must run the opposite way: effective g direction is fb -> fa.
        const gRawMatches = hasDirected(g, fb, fa); // raw g already runs fb -> fa => no flip needed
        const needFlip = gRawMatches ? 0 : 1;
        if (!visited[g]) {
          visited[g] = 1;
          flip[g] = needFlip;
          piece.push(g);
        } else if (flip[g] !== needFlip) {
          conflict = true;
        }
      }
    }
    if (conflict) {
      nonOrientable++;
      for (const f of piece) flip[f] = 0; // leave this piece as it was
      continue;
    }
    if (closed) {
      // Outward = positive signed volume of the piece under the chosen orientation.
      let vol = 0;
      for (const f of piece) {
        const face = flip[f] ? [...faces[f]].reverse() : faces[f];
        const p0 = positions[face[0]];
        for (let i = 1; i < face.length - 1; i++) {
          const p1 = positions[face[i]];
          const p2 = positions[face[i + 1]];
          vol += (p0[0] * (p1[1] * p2[2] - p1[2] * p2[1]) + p0[1] * (p1[2] * p2[0] - p1[0] * p2[2]) + p0[2] * (p1[0] * p2[1] - p1[1] * p2[0])) / 6;
        }
      }
      if (vol < 0) for (const f of piece) flip[f] ^= 1;
    } else {
      // Open piece: there is no inside to test, so keep the orientation most faces already have.
      let flips = 0;
      for (const f of piece) flips += flip[f];
      if (flips * 2 > piece.length) for (const f of piece) flip[f] ^= 1;
    }
  }
  for (let f = 0; f < faces.length; f++) if (flip[f]) toFlip.push(f);
  for (const f of toFlip) {
    faces[f].reverse();
    if (p.uvs) p.uvs[f].reverse();
  }
  return { flipped: toFlip.length, nonOrientable };
}

/** Fraction of the surrounding surface a hole's cap may cover; bigger openings look intentional (sheet borders, bowls). */
const MAX_CAP_RATIO = 0.5;

/** Fills simple boundary loops of <= maxEdges edges with one polygon each. Returns the number filled. */
function fillHoles(positions: Vec3[], p: Pieces, maxEdges: number): number {
  const faces = p.faces;
  // Connected pieces (faces linked by any shared edge) and their surface area, to tell holes from open borders.
  const parent = faces.map((_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const owner = new Map<number, number>();
  faces.forEach((face, f) => {
    for (let i = 0; i < face.length; i++) {
      const k = edgeKey(face[i], face[(i + 1) % face.length]);
      const o = owner.get(k);
      if (o === undefined) owner.set(k, f);
      else parent[find(f)] = find(o);
    }
  });
  const pieceArea = new Map<number, number>();
  faces.forEach((face, f) => {
    const r = find(f);
    pieceArea.set(r, (pieceArea.get(r) ?? 0) + Math.sqrt(newellLengthSq(positions, face)) / 2);
  });
  const counts = new Map<number, number>();
  for (const face of faces) for (let i = 0; i < face.length; i++) {
    const k = edgeKey(face[i], face[(i + 1) % face.length]);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  // Reversed boundary half-edges: a hole polygon must run b -> a for a border edge a -> b.
  const out = new Map<number, { to: number; face: number }[]>();
  faces.forEach((face, f) => {
    for (let i = 0; i < face.length; i++) {
      const a = face[i];
      const b = face[(i + 1) % face.length];
      if (counts.get(edgeKey(a, b)) !== 1) continue;
      const list = out.get(b);
      if (list) list.push({ to: a, face: f });
      else out.set(b, [{ to: a, face: f }]);
    }
  });
  const used = new Set<number>();
  let filled = 0;
  const starts = [...out.keys()];
  for (const s0 of starts) {
    for (const first of out.get(s0) as { to: number; face: number }[]) {
      if (used.has(s0 * 67108864 + first.to)) continue;
      const loop: number[] = [s0];
      const edgesUsed: number[] = [s0 * 67108864 + first.to];
      let cur = first.to;
      let ok = true;
      while (cur !== s0) {
        const next = out.get(cur);
        if (!next || next.length !== 1 || loop.length >= maxEdges) {
          ok = false;
          break;
        }
        loop.push(cur);
        edgesUsed.push(cur * 67108864 + next[0].to);
        cur = next[0].to;
      }
      for (const e of edgesUsed) used.add(e); // never retry a loop, whether filled or skipped
      if (!ok || loop.length < 3 || new Set(loop).size !== loop.length || maxEdges === 0) continue;
      const cap = Math.sqrt(newellLengthSq(positions, loop)) / 2;
      if (!(cap < MAX_CAP_RATIO * (pieceArea.get(find(first.face)) ?? 0))) continue; // an opening, not a hole
      faces.push(loop);
      p.materialIds.push(p.materialIds[first.face] ?? 0);
      if (p.uvs) p.uvs.push(loop.map((): Vec2 => [0, 0]));
      filled++;
    }
  }
  return filled;
}

export function repairMesh(mesh: EditMesh, options: RepairOptions = {}): RepairResult {
  validateInput(mesh);
  const o = resolve(options);
  const work = mesh.clone();
  const p: Pieces = { faces: work.faces, uvs: work.uvs, materialIds: work.materialIds };
  let removedDegenerate = 0;
  let removedDuplicates = 0;

  const keep = (predicate: (face: number[], f: number) => boolean): number => {
    const faces: number[][] = [];
    const mats: number[] = [];
    const uvs: Vec2[][] | null = p.uvs ? [] : null;
    p.faces.forEach((face, f) => {
      if (!predicate(face, f)) return;
      faces.push(face);
      mats.push(p.materialIds[f]);
      if (uvs && p.uvs) uvs.push(p.uvs[f]);
    });
    const removed = p.faces.length - faces.length;
    p.faces = faces;
    p.materialIds = mats;
    p.uvs = uvs;
    return removed;
  };

  if (o.degenerate) {
    removedDegenerate = keep((face) => new Set(face).size === face.length && newellLengthSq(work.positions, face) > AREA_EPS);
  }
  if (o.duplicates) {
    const seen = new Set<string>();
    removedDuplicates = keep((face) => {
      const key = [...face].sort((a, b) => a - b).join(",");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  let flipped = 0;
  let nonOrientable = 0;
  if (o.orient) ({ flipped, nonOrientable } = orientFaces(work.positions, p));
  let filledHoles = 0;
  if (o.maxHole > 0) filledHoles = fillHoles(work.positions, p, o.maxHole);
  if (o.orient && filledHoles > 0) {
    // Pieces that just became closed can now be pointed outward.
    const again = orientFaces(work.positions, p);
    flipped += again.flipped;
  }

  const out = new EditMesh(work.positions, p.faces, p.materialIds, p.uvs);
  let removedVertices = 0;
  if (o.loose) {
    const before = out.vertexCount;
    removeUnusedVertices(out);
    removedVertices = before - out.vertexCount;
  }
  const stats = edgeStats(out.faces);
  const changed = removedDegenerate + removedDuplicates + flipped + filledHoles + removedVertices > 0;
  return {
    mesh: out,
    report: {
      removedDegenerateFaces: removedDegenerate,
      removedDuplicateFaces: removedDuplicates,
      flippedFaces: flipped,
      filledHoles,
      removedVertices,
      openEdges: stats.open,
      nonManifoldEdges: stats.nonManifold,
      closed: stats.closed,
      nonOrientablePieces: nonOrientable,
      changed,
    },
  };
}
