import { add, lerp, normalize, scale, type Vec3 } from "./math";
import { EditMesh, edgeFromKey, edgeKey } from "./mesh";
import { buildTopology } from "./topology";

/** Result of a topology edit: the new mesh plus the faces the operation produced (to re-select). */
export interface OpResult {
  mesh: EditMesh;
  faces: number[];
  /** New side/ring faces the operation created around `faces` (extrude walls, inset/bevel ring). */
  sideFaces?: number[];
}

function uniqueFaces(mesh: EditMesh, ids: number[]): number[] {
  const set = new Set<number>();
  for (const f of ids) {
    if (!Number.isInteger(f) || f < 0 || f >= mesh.faces.length) throw new RangeError(`invalid face index ${f}`);
    set.add(f);
  }
  return [...set].sort((a, b) => a - b);
}

/** Drops vertices not referenced by any face and remaps indices (in place). */
export function removeUnusedVertices(m: EditMesh): void {
  const used = new Uint8Array(m.positions.length);
  for (const face of m.faces) for (const v of face) used[v] = 1;
  const remap = new Int32Array(m.positions.length).fill(-1);
  const kept: Vec3[] = [];
  m.positions.forEach((p, i) => {
    if (used[i]) {
      remap[i] = kept.length;
      kept.push(p);
    }
  });
  if (kept.length === m.positions.length) return;
  m.positions = kept;
  m.faces = m.faces.map((face) => face.map((v) => remap[v]));
}

/** Inserts the given edge midpoints into a polygon so neighbours of a split edge stay watertight. */
function insertEdgeVerts(face: number[], mids: Map<number, number>): number[] {
  const out: number[] = [];
  for (let i = 0; i < face.length; i++) {
    const a = face[i];
    const b = face[(i + 1) % face.length];
    out.push(a);
    const mid = mids.get(edgeKey(a, b));
    if (mid !== undefined) out.push(mid);
  }
  return out;
}

/**
 * Extrudes a region of faces along their average normal. Side walls are created along the
 * region boundary; the selected faces move with the new vertices.
 * UVs are cleared — re-unwrap after topology edits.
 */
export function extrudeFaces(mesh: EditMesh, faceIds: number[], distance: number): OpResult {
  const sel = uniqueFaces(mesh, faceIds);
  if (sel.length === 0) return { mesh: mesh.clone(), faces: [] };
  const m = mesh.clone();
  m.uvs = null;

  let n: Vec3 = [0, 0, 0];
  for (const f of sel) n = add(n, mesh.faceNormalRaw(f));
  n = normalize(n);
  if (n[0] === 0 && n[1] === 0 && n[2] === 0) n = [0, 1, 0];

  const edgeUse = new Map<number, number>();
  for (const f of sel) {
    const face = mesh.faces[f];
    for (let i = 0; i < face.length; i++) {
      const key = edgeKey(face[i], face[(i + 1) % face.length]);
      edgeUse.set(key, (edgeUse.get(key) ?? 0) + 1);
    }
  }

  const moved = new Map<number, number>();
  for (const f of sel) {
    for (const v of mesh.faces[f]) {
      if (!moved.has(v)) moved.set(v, m.addVertex(add(mesh.positions[v], scale(n, distance))));
    }
  }

  const sideFaces: number[] = [];
  for (const f of sel) {
    const face = mesh.faces[f];
    for (let i = 0; i < face.length; i++) {
      const a = face[i];
      const b = face[(i + 1) % face.length];
      if (edgeUse.get(edgeKey(a, b)) === 1) {
        sideFaces.push(m.addFace([a, b, moved.get(b)!, moved.get(a)!], mesh.materialIds[f]));
      }
    }
    m.faces[f] = face.map((v) => moved.get(v)!);
  }

  removeUnusedVertices(m); // remaps vertices only; face indices stay valid
  return { mesh: m, faces: sel, sideFaces };
}

/**
 * Insets each selected face individually. `amount` is the fraction (0..0.95) each corner moves
 * toward the face centroid. The inner faces are returned as the new selection.
 */
export function insetFaces(mesh: EditMesh, faceIds: number[], amount: number): OpResult {
  const sel = uniqueFaces(mesh, faceIds);
  const t = Math.min(0.95, Math.max(0, amount));
  const m = mesh.clone();
  m.uvs = null;
  const sideFaces: number[] = [];
  for (const f of sel) {
    const face = mesh.faces[f];
    const c = mesh.faceCentroid(f);
    const inner = face.map((v) => m.addVertex(lerp(mesh.positions[v], c, t)));
    for (let i = 0; i < face.length; i++) {
      const j = (i + 1) % face.length;
      sideFaces.push(m.addFace([face[i], face[j], inner[j], inner[i]], mesh.materialIds[f]));
    }
    m.faces[f] = inner;
  }
  return { mesh: m, faces: sel, sideFaces };
}

/** Splits each selected n-gon into n quads (simple subdivision, positions are not smoothed). */
export function subdivideFaces(mesh: EditMesh, faceIds?: number[]): OpResult {
  const sel = uniqueFaces(mesh, faceIds ?? mesh.faces.map((_, i) => i));
  const selected = new Set(sel);
  const m = mesh.clone();
  m.uvs = null;
  const original = mesh.faces;
  const originalCount = original.length;
  const mids = new Map<number, number>();
  const midOf = (a: number, b: number): number => {
    const key = edgeKey(a, b);
    let idx = mids.get(key);
    if (idx === undefined) {
      idx = m.addVertex(lerp(mesh.positions[a], mesh.positions[b], 0.5));
      mids.set(key, idx);
    }
    return idx;
  };

  const produced: number[] = [];
  for (const f of sel) {
    const face = original[f];
    const n = face.length;
    const center = m.addVertex(mesh.faceCentroid(f));
    const edgeMids = face.map((v, i) => midOf(v, face[(i + 1) % n]));
    for (let i = 0; i < n; i++) {
      const quad = [face[i], edgeMids[i], center, edgeMids[(i + n - 1) % n]];
      if (i === 0) {
        m.faces[f] = quad;
        produced.push(f);
      } else {
        produced.push(m.addFace(quad, mesh.materialIds[f]));
      }
    }
  }
  for (let f = 0; f < originalCount; f++) {
    if (!selected.has(f)) m.faces[f] = insertEdgeVerts(m.faces[f], mids);
  }
  return { mesh: m, faces: produced };
}

/** One level of Catmull-Clark subdivision over the whole mesh (rounds the shape). */
export function subdivideSmooth(mesh: EditMesh): EditMesh {
  const topo = buildTopology(mesh);
  const out = new EditMesh();
  const V = mesh.positions.length;

  const facePoints = mesh.faces.map((_, f) => mesh.faceCentroid(f));
  const mid = (a: number, b: number): Vec3 => lerp(mesh.positions[a], mesh.positions[b], 0.5);

  // 1) updated original vertices (indices preserved)
  for (let v = 0; v < V; v++) {
    const p = mesh.positions[v];
    const neighbors = topo.vertexNeighbors[v];
    const faces = topo.vertexFaces[v];
    const n = neighbors.length;
    if (n === 0 || faces.length === 0) {
      out.addVertex(p);
      continue;
    }
    const boundaryNeighbors = neighbors.filter((w) => (topo.edgeFaces.get(edgeKey(v, w))?.length ?? 0) === 1);
    if (boundaryNeighbors.length > 0) {
      if (boundaryNeighbors.length === 2) {
        const a = mesh.positions[boundaryNeighbors[0]];
        const b = mesh.positions[boundaryNeighbors[1]];
        out.addVertex([
          (6 * p[0] + a[0] + b[0]) / 8,
          (6 * p[1] + a[1] + b[1]) / 8,
          (6 * p[2] + a[2] + b[2]) / 8,
        ]);
      } else {
        out.addVertex(p);
      }
      continue;
    }
    let F: Vec3 = [0, 0, 0];
    for (const f of faces) F = add(F, facePoints[f]);
    F = scale(F, 1 / faces.length);
    let R: Vec3 = [0, 0, 0];
    for (const w of neighbors) R = add(R, mid(v, w));
    R = scale(R, 1 / n);
    out.addVertex([
      (F[0] + 2 * R[0] + (n - 3) * p[0]) / n,
      (F[1] + 2 * R[1] + (n - 3) * p[1]) / n,
      (F[2] + 2 * R[2] + (n - 3) * p[2]) / n,
    ]);
  }

  // 2) face points
  const faceIndex = facePoints.map((fp) => out.addVertex(fp));

  // 3) edge points
  const edgeIndex = new Map<number, number>();
  for (const [key, faces] of topo.edgeFaces) {
    const [a, b] = edgeFromKey(key);
    const pa = mesh.positions[a];
    const pb = mesh.positions[b];
    if (faces.length === 2) {
      const f1 = facePoints[faces[0]];
      const f2 = facePoints[faces[1]];
      edgeIndex.set(
        key,
        out.addVertex([
          (pa[0] + pb[0] + f1[0] + f2[0]) / 4,
          (pa[1] + pb[1] + f1[1] + f2[1]) / 4,
          (pa[2] + pb[2] + f1[2] + f2[2]) / 4,
        ]),
      );
    } else {
      edgeIndex.set(key, out.addVertex(mid(a, b)));
    }
  }

  // 4) faces
  mesh.faces.forEach((face, f) => {
    const n = face.length;
    for (let i = 0; i < n; i++) {
      const prev = face[(i + n - 1) % n];
      const cur = face[i];
      const next = face[(i + 1) % n];
      out.addFace(
        [cur, edgeIndex.get(edgeKey(cur, next))!, faceIndex[f], edgeIndex.get(edgeKey(prev, cur))!],
        mesh.materialIds[f],
      );
    }
  });
  return out;
}

/**
 * Cuts a loop through the quad ring that contains edge (a, b). `ratio` (0..1) places the cut
 * along the edge direction a -> b. Non-quad neighbours get a T-junction vertex so the mesh
 * stays watertight.
 */
export function loopCut(mesh: EditMesh, edge: [number, number], ratio = 0.5): OpResult {
  const [a, b] = edge;
  const t = Math.min(0.99, Math.max(0.01, ratio));
  const m = mesh.clone();
  m.uvs = null;
  const topo = buildTopology(mesh);
  const startKey = edgeKey(a, b);
  if (!topo.edgeFaces.has(startKey)) throw new RangeError(`edge ${a}-${b} does not exist`);

  const ringEdges = new Map<number, [number, number]>();
  ringEdges.set(startKey, [a, b]);
  const queue: number[] = [startKey];
  const splitFaces = new Map<number, number>(); // face -> index of the first ring edge's start corner

  while (queue.length > 0) {
    const key = queue.pop()!;
    const [u, v] = ringEdges.get(key)!;
    for (const f of topo.edgeFaces.get(key) ?? []) {
      const face = mesh.faces[f];
      if (face.length !== 4 || splitFaces.has(f)) continue;
      let i = 0;
      for (; i < 4; i++) {
        const p = face[i];
        const q = face[(i + 1) % 4];
        if ((p === u && q === v) || (p === v && q === u)) break;
      }
      if (i === 4) continue;
      splitFaces.set(f, i);
      const p0 = face[i];
      const p2 = face[(i + 2) % 4];
      const p3 = face[(i + 3) % 4];
      const oppositeKey = edgeKey(p2, p3);
      if (!ringEdges.has(oppositeKey)) {
        // direction u->v maps onto p3->p2 when the face runs u->v, otherwise onto p2->p3
        ringEdges.set(oppositeKey, p0 === u ? [p3, p2] : [p2, p3]);
        queue.push(oppositeKey);
      }
    }
  }

  const mids = new Map<number, number>();
  for (const [key, [from, to]] of ringEdges) {
    mids.set(key, m.addVertex(lerp(mesh.positions[from], mesh.positions[to], t)));
  }

  const produced: number[] = [];
  const count = mesh.faces.length;
  for (let f = 0; f < count; f++) {
    const face = mesh.faces[f];
    const i = splitFaces.get(f);
    if (i === undefined) {
      m.faces[f] = insertEdgeVerts(face, mids);
      continue;
    }
    const p0 = face[i];
    const p1 = face[(i + 1) % 4];
    const p2 = face[(i + 2) % 4];
    const p3 = face[(i + 3) % 4];
    const m01 = mids.get(edgeKey(p0, p1))!;
    const m23 = mids.get(edgeKey(p2, p3))!;
    m.faces[f] = insertEdgeVerts([p0, m01, m23, p3], mids);
    produced.push(f);
    produced.push(m.addFace(insertEdgeVerts([m01, p1, p2, m23], mids), mesh.materialIds[f]));
  }
  return { mesh: m, faces: produced };
}

export function deleteFaces(mesh: EditMesh, faceIds: number[]): EditMesh {
  const doomed = new Set(uniqueFaces(mesh, faceIds));
  const keep = mesh.faces.map((_, i) => i).filter((i) => !doomed.has(i));
  const m = new EditMesh(
    mesh.positions.map((p) => [p[0], p[1], p[2]] as Vec3),
    keep.map((i) => mesh.faces[i].slice()),
    keep.map((i) => mesh.materialIds[i]),
    mesh.uvs ? keep.map((i) => mesh.uvs![i].map((uv) => [uv[0], uv[1]] as [number, number])) : null,
  );
  removeUnusedVertices(m);
  return m;
}

/** Reverses winding (and therefore normals). Defaults to every face. */
export function flipFaces(mesh: EditMesh, faceIds?: number[]): EditMesh {
  const sel = new Set(uniqueFaces(mesh, faceIds ?? mesh.faces.map((_, i) => i)));
  const m = mesh.clone();
  for (const f of sel) {
    m.faces[f].reverse();
    if (m.uvs) m.uvs[f].reverse();
  }
  return m;
}

/** Merges vertices closer than `distance` and removes faces that collapse. */
export function weldVertices(mesh: EditMesh, distance: number): EditMesh {
  const d = Math.max(distance, 1e-9);
  const cellOf = (p: Vec3): [number, number, number] => [
    Math.floor(p[0] / d),
    Math.floor(p[1] / d),
    Math.floor(p[2] / d),
  ];
  const grid = new Map<string, number[]>();
  const merged: Vec3[] = [];
  const remap = new Array<number>(mesh.positions.length);

  mesh.positions.forEach((p, i) => {
    const [cx, cy, cz] = cellOf(p);
    let found = -1;
    search: for (let x = cx - 1; x <= cx + 1; x++) {
      for (let y = cy - 1; y <= cy + 1; y++) {
        for (let z = cz - 1; z <= cz + 1; z++) {
          for (const r of grid.get(`${x},${y},${z}`) ?? []) {
            const q = merged[r];
            // Squared distance only: Math.hypot may differ by 1 ULP across JS engines,
            // which would make weld replay diverge between phone and Worker .
            const dx = p[0] - q[0];
            const dy = p[1] - q[1];
            const dz = p[2] - q[2];
            if (dx * dx + dy * dy + dz * dz <= d * d) {
              found = r;
              break search;
            }
          }
        }
      }
    }
    if (found < 0) {
      found = merged.length;
      merged.push([p[0], p[1], p[2]]);
      const key = `${cx},${cy},${cz}`;
      const cell = grid.get(key);
      if (cell) cell.push(found);
      else grid.set(key, [found]);
    }
    remap[i] = found;
  });

  const faces: number[][] = [];
  const materialIds: number[] = [];
  const uvs: [number, number][][] | null = mesh.uvs ? [] : null;
  mesh.faces.forEach((face, f) => {
    const keptCorners: number[] = [];
    face.forEach((v, c) => {
      const mapped = remap[v];
      if (keptCorners.length === 0 || remap[face[keptCorners[keptCorners.length - 1]]] !== mapped) keptCorners.push(c);
    });
    while (keptCorners.length > 1 && remap[face[keptCorners[0]]] === remap[face[keptCorners[keptCorners.length - 1]]]) {
      keptCorners.pop();
    }
    if (keptCorners.length < 3) return;
    faces.push(keptCorners.map((c) => remap[face[c]]));
    materialIds.push(mesh.materialIds[f]);
    if (uvs && mesh.uvs) uvs.push(keptCorners.map((c) => [mesh.uvs![f][c][0], mesh.uvs![f][c][1]] as [number, number]));
  });

  const out = new EditMesh(merged, faces, materialIds, uvs);
  removeUnusedVertices(out);
  return out;
}
