import {
  add,
  buildTopology,
  distance,
  dot,
  lerp,
  normalize,
  scale,
  sub,
  type EditMesh,
  type Topology,
  type Vec3,
} from "@facet/core";

export type SculptBrushType = "draw" | "smooth" | "inflate" | "flatten" | "pinch" | "grab";

export interface SculptBrush {
  type: SculptBrushType;
  /** Radius in object-local units. */
  radius: number;
  /** 0..1 */
  strength: number;
  /** Reverses the effect (carve instead of build, push instead of pull, ...). */
  invert?: boolean;
}

/** A brush touch on the surface, in the object's local space. */
export interface Dab {
  point: Vec3;
  normal: Vec3;
}

/** Smooth bell falloff: 1 at the centre, 0 at the radius. */
export function falloff(distanceToCenter: number, radius: number): number {
  if (distanceToCenter >= radius) return 0;
  const t = 1 - (distanceToCenter / radius) ** 2;
  return t * t;
}

/**
 * Deforms a mesh in place. Topology is read once; call `refresh()` if faces change.
 * Vertex search uses a uniform spatial grid (rebuilt on refresh, updated for
 * moved vertices after each dab), so a dab costs O(cells overlapped + hits)
 * instead of O(V); very large brushes fall back to a full scan.
 */
export class SculptSession {
  readonly mesh: EditMesh;
  private topo: Topology;
  private grab: { vertices: number[]; weights: number[]; origins: Vec3[] } | null = null;
  private grid = new Map<string, Set<number>>();
  private cellSize = 1;
  private vertexCell: string[] = [];

  constructor(mesh: EditMesh) {
    this.mesh = mesh;
    this.topo = buildTopology(mesh);
    this.rebuildGrid();
  }

  refresh(): void {
    this.topo = buildTopology(this.mesh);
    this.rebuildGrid();
  }

  private cellKey(p: Vec3): string {
    return `${Math.floor(p[0] / this.cellSize)},${Math.floor(p[1] / this.cellSize)},${Math.floor(p[2] / this.cellSize)}`;
  }

  private rebuildGrid(): void {
    const { min, max } = this.mesh.bounds();
    const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
    this.cellSize = Math.max(diag / 24, 1e-4);
    this.grid = new Map();
    this.vertexCell = this.mesh.positions.map((p, v) => {
      const key = this.cellKey(p);
      let set = this.grid.get(key);
      if (!set) this.grid.set(key, (set = new Set()));
      set.add(v);
      return key;
    });
  }

  /** Keeps the grid truthful after vertices moved (dab/grab). */
  private reindex(vertices: number[]): void {
    for (const v of vertices) {
      const key = this.cellKey(this.mesh.positions[v]);
      if (key === this.vertexCell[v]) continue;
      this.grid.get(this.vertexCell[v])?.delete(v);
      let set = this.grid.get(key);
      if (!set) this.grid.set(key, (set = new Set()));
      set.add(v);
      this.vertexCell[v] = key;
    }
  }

  private normalAt(v: number): Vec3 {
    let x = 0;
    let y = 0;
    let z = 0;
    for (const f of this.topo.vertexFaces[v]) {
      const n = this.mesh.faceNormalRaw(f);
      x += n[0];
      y += n[1];
      z += n[2];
    }
    return normalize([x, y, z]);
  }

  private region(center: Vec3, radius: number): { vertices: number[]; weights: number[] } {
    const vertices: number[] = [];
    const weights: number[] = [];
    const consider = (v: number) => {
      const w = falloff(distance(this.mesh.positions[v], center), radius);
      if (w > 0) {
        vertices.push(v);
        weights.push(w);
      }
    };
    const lo = [0, 1, 2].map((i) => Math.floor((center[i] - radius) / this.cellSize));
    const hi = [0, 1, 2].map((i) => Math.floor((center[i] + radius) / this.cellSize));
    const cells = (hi[0] - lo[0] + 1) * (hi[1] - lo[1] + 1) * (hi[2] - lo[2] + 1);
    if (cells > Math.max(512, this.mesh.vertexCount)) {
      for (let v = 0; v < this.mesh.vertexCount; v++) consider(v);
    } else {
      for (let x = lo[0]; x <= hi[0]; x++)
        for (let y = lo[1]; y <= hi[1]; y++)
          for (let z = lo[2]; z <= hi[2]; z++) {
            const set = this.grid.get(`${x},${y},${z}`);
            if (set) for (const v of set) consider(v);
          }
    }
    return { vertices, weights };
  }

  /** Applies one dab. Returns how many vertices were touched. */
  applyDab(dab: Dab, brush: SculptBrush): number {
    if (brush.type === "grab") return 0; // grab works through beginGrab/moveGrab
    const { vertices, weights } = this.region(dab.point, brush.radius);
    if (vertices.length === 0) return 0;
    const dir = brush.invert ? -1 : 1;
    const strength = Math.min(1, Math.max(0, brush.strength));
    const pos = this.mesh.positions;

    // Compute all displacements from the current state first, then apply, so results do not
    // depend on vertex order.
    const next: Vec3[] = [];
    let regionNormal: Vec3 = [0, 0, 0];
    let regionCenter: Vec3 = [0, 0, 0];
    if (brush.type === "draw" || brush.type === "flatten") {
      let totalW = 0;
      for (let i = 0; i < vertices.length; i++) {
        regionNormal = add(regionNormal, scale(this.normalAt(vertices[i]), weights[i]));
        regionCenter = add(regionCenter, scale(pos[vertices[i]], weights[i]));
        totalW += weights[i];
      }
      regionCenter = scale(regionCenter, 1 / (totalW || 1));
      // Draw follows the area-averaged surface normal; flatten uses the hit normal as its plane.
      regionNormal = brush.type === "flatten" ? normalize(dab.normal) : normalize(regionNormal);
      if (regionNormal[0] === 0 && regionNormal[1] === 0 && regionNormal[2] === 0) regionNormal = normalize(dab.normal);
    }

    vertices.forEach((v, i) => {
      const w = weights[i] * strength;
      const p = pos[v];
      switch (brush.type) {
        case "draw":
          next.push(add(p, scale(regionNormal, brush.radius * 0.1 * w * dir)));
          break;
        case "inflate":
          next.push(add(p, scale(this.normalAt(v), brush.radius * 0.1 * w * dir)));
          break;
        case "smooth": {
          const neighbors = this.topo.vertexNeighbors[v];
          if (neighbors.length === 0) {
            next.push(p);
            break;
          }
          let avg: Vec3 = [0, 0, 0];
          for (const n of neighbors) avg = add(avg, pos[n]);
          avg = scale(avg, 1 / neighbors.length);
          next.push(lerp(p, avg, Math.min(1, w)));
          break;
        }
        case "flatten": {
          const offset = dot(sub(p, regionCenter), regionNormal);
          next.push(sub(p, scale(regionNormal, offset * Math.min(1, w) * dir)));
          break;
        }
        case "pinch": {
          const toPoint = sub(dab.point, p);
          const n = normalize(dab.normal);
          const tangential = sub(toPoint, scale(n, dot(toPoint, n)));
          next.push(add(p, scale(tangential, Math.min(1, w) * 0.5 * dir)));
          break;
        }
        default:
          next.push(p);
      }
    });
    vertices.forEach((v, i) => {
      pos[v] = next[i];
    });
    this.reindex(vertices);
    return vertices.length;
  }

  /** Starts a grab: captures the vertices under the brush and their weights. */
  beginGrab(dab: Dab, brush: SculptBrush): number {
    const { vertices, weights } = this.region(dab.point, brush.radius);
    this.grab = { vertices, weights, origins: vertices.map((v) => [...this.mesh.positions[v]] as Vec3) };
    return vertices.length;
  }

  /** Moves the captured vertices by `delta` (total offset since beginGrab), weighted by falloff. */
  moveGrab(delta: Vec3): void {
    if (!this.grab) return;
    const g = this.grab;
    g.vertices.forEach((v, i) => {
      this.mesh.positions[v] = add(g.origins[i], scale(delta, g.weights[i]));
    });
    this.reindex(g.vertices);
  }

  endGrab(): void {
    this.grab = null;
  }
}
export * from "./engine-info";
