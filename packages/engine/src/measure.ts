import { cross, dot, length, sub, triangulatePolygon, type Vec3 } from "@facet/core";
import { applyTransform } from "./document";
import type { SceneObject } from "./types";

/**
 * Pure world-space measurements over scene objects. Backs the agent-facing
 * `facet_measure` tool: runs wherever the document lives and never mutates.
 * Units are metres; studs use the Roblox convention 1 stud = 0.28 m.
 */

export const STUDS_PER_METRE = 1 / 0.28;

export interface MeasureOptions {
  objectId?: string;
  from?: Vec3;
  to?: Vec3;
  /** true: totals + scene bounds only, no per-object list (small agent response). */
  summary?: boolean;
}

export interface ObjectMeasure {
  objectId: string;
  name: string;
  bounds: { min: Vec3; max: Vec3; size: Vec3; sizeStuds: Vec3 };
  /** Signed-tetrahedra volume (m³); null when the mesh is not watertight. */
  volume: number | null;
  watertight: boolean;
  hasNaN: boolean;
  surfaceArea: number;
  faces: number;
  triangles: number;
}

export interface SceneMeasure {
  bounds: { min: Vec3; max: Vec3; size: Vec3; sizeStuds: Vec3 };
  /** Empty in summary mode; totals below always cover the measured scope. */
  objects: ObjectMeasure[];
  objectCount: number;
  totalFaces: number;
  totalTriangles: number;
  totalVolume: number;
  totalSurfaceArea: number;
  distance?: number;
}

const toStuds = (v: Vec3): Vec3 => v.map((n) => n * STUDS_PER_METRE) as Vec3;

export function measureScene(objects: Iterable<SceneObject>, opts: MeasureOptions = {}): SceneMeasure {
  const measured: ObjectMeasure[] = [];
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];

  for (const obj of objects) {
    if (opts.objectId !== undefined && obj.id !== opts.objectId) continue;
    const verts = obj.mesh.positions.map((p) => applyTransform(p, obj.position, obj.rotation, obj.scale));
    const oMin: Vec3 = [Infinity, Infinity, Infinity];
    const oMax: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const v of verts) {
      for (let i = 0; i < 3; i++) {
        oMin[i] = Math.min(oMin[i], v[i]);
        oMax[i] = Math.max(oMax[i], v[i]);
        min[i] = Math.min(min[i], v[i]);
        max[i] = Math.max(max[i], v[i]);
      }
    }
    if (verts.length === 0) {
      oMin.fill(0);
      oMax.fill(0);
    }

    let volume6 = 0;
    let surfaceArea = 0;
    let triangles = 0;
    const hasNaN = verts.some((v) => !v.every(Number.isFinite));
    const edgeUse = new Map<number, number>();
    const nv = verts.length;
    for (const face of obj.mesh.faces) {
      if (face.length < 3 || face.some((v) => v < 0 || v >= nv)) continue;
      for (let e = 0; e < face.length; e++) {
        const a = face[e], b = face[(e + 1) % face.length];
        const key = a < b ? a * nv + b : b * nv + a;
        edgeUse.set(key, (edgeUse.get(key) ?? 0) + 1);
      }
      const corners = face.map((v) => verts[v]);
      for (const [i, j, k] of triangulatePolygon(corners)) {
        const a = corners[i];
        const b = corners[j];
        const c = corners[k];
        volume6 += dot(a, cross(b, c));
        surfaceArea += length(cross(sub(b, a), sub(c, a))) / 2;
        triangles++;
      }
    }

    const watertight = edgeUse.size > 0 && [...edgeUse.values()].every((n) => n === 2);
    const size = oMax.map((v, i) => v - oMin[i]) as Vec3;
    measured.push({
      objectId: obj.id,
      name: obj.name,
      bounds: { min: oMin, max: oMax, size, sizeStuds: toStuds(size) },
      volume: watertight && !hasNaN ? Math.abs(volume6) / 6 : null,
      watertight,
      hasNaN,
      surfaceArea,
      faces: obj.mesh.faces.length,
      triangles,
    });
  }

  const empty = measured.length === 0 || !Number.isFinite(min[0]);
  const sceneMin: Vec3 = empty ? [0, 0, 0] : min;
  const sceneMax: Vec3 = empty ? [0, 0, 0] : max;
  const size = sceneMax.map((v, i) => v - sceneMin[i]) as Vec3;

  return {
    bounds: { min: sceneMin, max: sceneMax, size, sizeStuds: toStuds(size) },
    objects: opts.summary ? [] : measured,
    objectCount: measured.length,
    totalFaces: measured.reduce((n, o) => n + o.faces, 0),
    totalTriangles: measured.reduce((n, o) => n + o.triangles, 0),
    totalVolume: measured.reduce((n, o) => n + (o.volume ?? 0), 0),
    totalSurfaceArea: measured.reduce((n, o) => n + o.surfaceArea, 0),
    ...(opts.from && opts.to ? { distance: length(sub(opts.to, opts.from)) } : {}),
  };
}
