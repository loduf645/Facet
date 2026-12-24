import { add, cross, dot, normalize, scale, sub, type Vec2, type Vec3 } from "./math";

const EDGE_STRIDE = 67108864; // 2^26 — supports meshes up to ~67M vertices while keeping keys < 2^53

/** Order-independent numeric key for the undirected edge (a, b). */
export function edgeKey(a: number, b: number): number {
  return a < b ? a * EDGE_STRIDE + b : b * EDGE_STRIDE + a;
}

export function edgeFromKey(key: number): [number, number] {
  return [Math.floor(key / EDGE_STRIDE), key % EDGE_STRIDE];
}

/** Order-dependent numeric key for the directed edge a -> b. */
export function directedEdgeKey(a: number, b: number): number {
  return a * EDGE_STRIDE + b;
}

export interface MeshJSON {
  /** Flat xyz triples. */
  positions: number[];
  faces: number[][];
  materialIds?: number[];
  /** Per face, flat uv pairs (one pair per corner). */
  uvs?: number[][];
}

/**
 * Indexed polygon mesh (n-gons allowed). Faces are counter-clockwise when seen from outside.
 *
 * Topology edits are *pure*: operations in `ops.ts` return a new mesh, so undo history can
 * share unchanged meshes. Only vertex-position edits (sculpt, drag) have in-place variants.
 */
export class EditMesh {
  positions: Vec3[];
  faces: number[][];
  /** Material slot index per face (aligned with `faces`). */
  materialIds: number[];
  /** Per-corner UVs aligned with `faces`, or null when the mesh has not been unwrapped. */
  uvs: Vec2[][] | null;

  constructor(
    positions: Vec3[] = [],
    faces: number[][] = [],
    materialIds?: number[],
    uvs: Vec2[][] | null = null,
  ) {
    this.positions = positions;
    this.faces = faces;
    this.materialIds = materialIds ?? faces.map(() => 0);
    this.uvs = uvs;
  }

  get vertexCount(): number {
    return this.positions.length;
  }

  get faceCount(): number {
    return this.faces.length;
  }

  clone(): EditMesh {
    return new EditMesh(
      this.positions.map((p) => [p[0], p[1], p[2]] as Vec3),
      this.faces.map((f) => f.slice()),
      this.materialIds.slice(),
      this.uvs ? this.uvs.map((f) => f.map((uv) => [uv[0], uv[1]] as Vec2)) : null,
    );
  }

  addVertex(p: Vec3): number {
    this.positions.push([p[0], p[1], p[2]]);
    return this.positions.length - 1;
  }

  addFace(indices: number[], materialId = 0): number {
    this.faces.push(indices.slice());
    this.materialIds.push(materialId);
    return this.faces.length - 1;
  }

  /** Unnormalized face normal (Newell's method); its length is twice the face area. */
  faceNormalRaw(f: number): Vec3 {
    const face = this.faces[f];
    let x = 0;
    let y = 0;
    let z = 0;
    for (let i = 0; i < face.length; i++) {
      const p = this.positions[face[i]];
      const q = this.positions[face[(i + 1) % face.length]];
      x += (p[1] - q[1]) * (p[2] + q[2]);
      y += (p[2] - q[2]) * (p[0] + q[0]);
      z += (p[0] - q[0]) * (p[1] + q[1]);
    }
    return [x, y, z];
  }

  faceNormal(f: number): Vec3 {
    return normalize(this.faceNormalRaw(f));
  }

  faceArea(f: number): number {
    const n = this.faceNormalRaw(f);
    return Math.hypot(n[0], n[1], n[2]) / 2;
  }

  faceCentroid(f: number): Vec3 {
    const face = this.faces[f];
    let x = 0;
    let y = 0;
    let z = 0;
    for (const v of face) {
      const p = this.positions[v];
      x += p[0];
      y += p[1];
      z += p[2];
    }
    const n = face.length || 1;
    return [x / n, y / n, z / n];
  }

  /** Area-weighted vertex normals. Isolated vertices get the zero vector. */
  vertexNormals(): Vec3[] {
    const acc: Vec3[] = this.positions.map(() => [0, 0, 0]);
    for (let f = 0; f < this.faces.length; f++) {
      const n = this.faceNormalRaw(f);
      for (const v of this.faces[f]) {
        const a = acc[v];
        a[0] += n[0];
        a[1] += n[1];
        a[2] += n[2];
      }
    }
    return acc.map(normalize);
  }

  bounds(): { min: Vec3; max: Vec3 } {
    if (this.positions.length === 0) return { min: [0, 0, 0], max: [0, 0, 0] };
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const p of this.positions) {
      for (let i = 0; i < 3; i++) {
        if (p[i] < min[i]) min[i] = p[i];
        if (p[i] > max[i]) max[i] = p[i];
      }
    }
    return { min, max };
  }

  /** Signed volume via the divergence theorem. Positive for a closed, outward-facing mesh. */
  signedVolume(): number {
    let vol = 0;
    for (const face of this.faces) {
      const p0 = this.positions[face[0]];
      for (let i = 1; i < face.length - 1; i++) {
        const p1 = this.positions[face[i]];
        const p2 = this.positions[face[i + 1]];
        vol += dot(p0, cross(p1, p2)) / 6;
      }
    }
    return vol;
  }

  /** Returns a list of problems (empty when the mesh is structurally valid). */
  validate(): string[] {
    const errors: string[] = [];
    const n = this.positions.length;
    for (let i = 0; i < n; i++) {
      const p = this.positions[i];
      if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) {
        errors.push(`vertex ${i} has a non-finite position`);
        if (errors.length >= 20) return errors;
      }
    }
    if (this.materialIds.length !== this.faces.length) errors.push("materialIds length differs from faces length");
    if (this.uvs && this.uvs.length !== this.faces.length) errors.push("uvs length differs from faces length");
    this.faces.forEach((face, f) => {
      if (face.length < 3) errors.push(`face ${f} has fewer than 3 vertices`);
      for (let i = 0; i < face.length; i++) {
        const v = face[i];
        if (!Number.isInteger(v) || v < 0 || v >= n) errors.push(`face ${f} references invalid vertex ${v}`);
        if (face[(i + 1) % face.length] === v) errors.push(`face ${f} repeats vertex ${v} consecutively`);
      }
      if (this.uvs && this.uvs[f] && this.uvs[f].length !== face.length) errors.push(`face ${f} uv count mismatch`);
      if (this.uvs?.[f]?.some((uv) => !Number.isFinite(uv[0]) || !Number.isFinite(uv[1]))) errors.push(`face ${f} has a non-finite uv`);
      const slot = this.materialIds[f];
      if (!Number.isInteger(slot) || slot < 0) errors.push(`face ${f} has invalid material slot ${slot}`);
    });
    return errors;
  }

  toJSON(): MeshJSON {
    const out: MeshJSON = {
      positions: this.positions.flatMap((p) => [p[0], p[1], p[2]]),
      faces: this.faces.map((f) => f.slice()),
      materialIds: this.materialIds.slice(),
    };
    if (this.uvs) out.uvs = this.uvs.map((f) => f.flatMap((uv) => [uv[0], uv[1]]));
    return out;
  }

  static fromJSON(data: MeshJSON): EditMesh {
    const positions: Vec3[] = [];
    for (let i = 0; i + 2 < data.positions.length; i += 3) {
      positions.push([data.positions[i], data.positions[i + 1], data.positions[i + 2]]);
    }
    const uvs = data.uvs
      ? data.uvs.map((flat) => {
          const corners: Vec2[] = [];
          for (let i = 0; i + 1 < flat.length; i += 2) corners.push([flat[i], flat[i + 1]]);
          return corners;
        })
      : null;
    return new EditMesh(
      positions,
      data.faces.map((f) => f.slice()),
      data.materialIds ? data.materialIds.slice() : undefined,
      uvs,
    );
  }
}

/** Convenience used by operations: translate a point along a direction. */
export function offset(p: Vec3, dir: Vec3, distance: number): Vec3 {
  return add(p, scale(dir, distance));
}

export function directionBetween(a: Vec3, b: Vec3): Vec3 {
  return normalize(sub(b, a));
}
