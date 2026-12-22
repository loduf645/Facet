import { add, cross, dot, length, normalize, scale, sub, triangulatePolygon, type Vec3 } from "@facet/core";
import { applyTransform } from "./document";
import type { SceneObject } from "./types";

/**
 * Pure geometry queries over scene objects, in world space. These back the
 * agent-facing `facet_query_faces` / `facet_pick` tools: they run wherever the
 * document lives (the MCP Worker's Durable Object) and never mutate anything.
 *
 * World vertices come from `applyTransform` (scale, then Euler XYZ rotation,
 * then translation — three.js 'XYZ' order). Face normals and areas are derived
 * from the world-space vertices with Newell's method, which is exactly the
 * inverse-transpose result for non-uniform scale, so no special casing.
 */

export interface FaceQuery {
  objectId?: string;
  /** World-space direction; a face matches when dot(faceNormal, normalize(normal)) >= minDot. */
  normal?: Vec3;
  /** Default 0.9. */
  minDot?: number;
  /** World-space box; the face centroid must lie inside (inclusive). */
  withinBox?: { min: Vec3; max: Vec3 };
  /** Minimum world-space face area. */
  minArea?: number;
  /** Material id; matches the face's material slot (`slots[mesh.materialIds[face]]`). */
  materialId?: string;
  /** Maximum hits returned. Default 200. */
  limit?: number;
}

export interface FaceHit {
  objectId: string;
  face: number;
  /** World-space, normalized. Zero vector for a degenerate face. */
  normal: Vec3;
  /** World-space centroid (average of the face's vertices). */
  centroid: Vec3;
  /** World-space area. */
  area: number;
}

export interface PickCamera {
  position: Vec3;
  target: Vec3;
  /** Vertical field of view, degrees. */
  fovDeg: number;
  /** Width / height. */
  aspect: number;
  /** Camera up hint (default +Y, falling back to -Z when parallel to the view). */
  up?: Vec3;
  /** Near/far clip distances matching the screenshot camera. Defaults 0.05 / 500. */
  near?: number;
  far?: number;
}

export interface PickHit {
  objectId: string;
  face: number;
  /** World-space intersection point. */
  point: Vec3;
  /** World-space geometric face normal, normalized. */
  normal: Vec3;
  /** Distance from the camera position to the hit point. */
  distance: number;
}

function worldVertices(obj: SceneObject): Vec3[] {
  return obj.mesh.positions.map((p) => applyTransform(p, obj.position, obj.rotation, obj.scale));
}

/** Unnormalized Newell normal of a polygon; its length is twice the area. */
function newellNormal(verts: Vec3[], face: number[]): Vec3 {
  let x = 0;
  let y = 0;
  let z = 0;
  for (let i = 0; i < face.length; i++) {
    const p = verts[face[i]];
    const q = verts[face[(i + 1) % face.length]];
    x += (p[1] - q[1]) * (p[2] + q[2]);
    y += (p[2] - q[2]) * (p[0] + q[0]);
    z += (p[0] - q[0]) * (p[1] + q[1]);
  }
  return [x, y, z];
}

function faceCentroid(verts: Vec3[], face: number[]): Vec3 {
  let x = 0;
  let y = 0;
  let z = 0;
  for (const v of face) {
    x += verts[v][0];
    y += verts[v][1];
    z += verts[v][2];
  }
  const n = face.length || 1;
  return [x / n, y / n, z / n];
}

export function queryFaces(objects: Iterable<SceneObject>, q: FaceQuery): FaceHit[] {
  const limit = q.limit ?? 200;
  if (limit <= 0) return [];
  const wanted = q.normal ? normalize(q.normal) : null;
  const minDot = q.minDot ?? 0.9;
  const hits: FaceHit[] = [];

  for (const obj of objects) {
    if (q.objectId !== undefined && obj.id !== q.objectId) continue;
    const verts = worldVertices(obj);
    for (let f = 0; f < obj.mesh.faces.length; f++) {
      if (q.materialId !== undefined && obj.slots[obj.mesh.materialIds[f]] !== q.materialId) continue;
      const face = obj.mesh.faces[f];
      if (face.length < 3) continue;
      const raw = newellNormal(verts, face);
      const area = length(raw) / 2;
      if (area < 1e-12) continue; // degenerate face: no meaningful normal
      if (q.minArea !== undefined && area < q.minArea) continue;
      const normal = normalize(raw);
      if (wanted && dot(normal, wanted) < minDot) continue;
      const centroid = faceCentroid(verts, face);
      if (q.withinBox) {
        const { min, max } = q.withinBox;
        if (
          centroid[0] < min[0] || centroid[0] > max[0] ||
          centroid[1] < min[1] || centroid[1] > max[1] ||
          centroid[2] < min[2] || centroid[2] > max[2]
        ) {
          continue;
        }
      }
      hits.push({ objectId: obj.id, face: f, normal, centroid, area });
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}

/**
 * Raycasts a perspective camera through an NDC point (x right, y up, both
 * nominally -1..1) against every face, fan-triangulating n-gons, and returns
 * the nearest hit. Up is +Y; when the view direction is parallel to Y (top /
 * bottom views) the up hint falls back to -Z so the basis stays defined.
 */
export function pickFace(
  objects: Iterable<SceneObject>,
  camera: PickCamera,
  ndc: { x: number; y: number },
): PickHit | null {
  const forward = normalize(sub(camera.target, camera.position));
  if (length(forward) === 0) return null;
  let right = cross(forward, camera.up ?? [0, 1, 0]);
  if (length(right) < 1e-9) right = cross(forward, [0, 0, -1]);
  right = normalize(right);
  const up = cross(right, forward);
  const tanHalf = Math.tan(((camera.fovDeg * Math.PI) / 180) / 2);
  const dir = normalize(
    add(
      add(forward, scale(right, ndc.x * tanHalf * camera.aspect)),
      scale(up, ndc.y * tanHalf),
    ),
  );
  const origin = camera.position;

  let best: PickHit | null = null;
  for (const obj of objects) {
    const verts = worldVertices(obj);
    for (let f = 0; f < obj.mesh.faces.length; f++) {
      const face = obj.mesh.faces[f];
      if (face.length < 3) continue;
      const corners = face.map((v) => verts[v]);
      for (const [i, j, k] of triangulatePolygon(corners)) {
        const t = rayTriangle(origin, dir, corners[i], corners[j], corners[k]);
        if (t === null || t < (camera.near ?? 0.05) || t > (camera.far ?? 500)) continue;
        if (best && t >= best.distance) continue;
        best = {
          objectId: obj.id,
          face: f,
          point: add(origin, scale(dir, t)),
          normal: normalize(newellNormal(verts, face)),
          distance: t,
        };
      }
    }
  }
  return best;
}

/** Möller–Trumbore; returns ray parameter t (distance, dir is unit) or null. Double-sided. */
function rayTriangle(origin: Vec3, dir: Vec3, a: Vec3, b: Vec3, c: Vec3): number | null {
  const e1 = sub(b, a);
  const e2 = sub(c, a);
  const p = cross(dir, e2);
  const det = dot(e1, p);
  if (Math.abs(det) < 1e-12) return null;
  const invDet = 1 / det;
  const tv = sub(origin, a);
  const u = dot(tv, p) * invDet;
  if (u < -1e-9 || u > 1 + 1e-9) return null;
  const qv = cross(tv, e1);
  const v = dot(dir, qv) * invDet;
  if (v < -1e-9 || u + v > 1 + 1e-9) return null;
  const t = dot(e2, qv) * invDet;
  return t > 1e-9 ? t : null;
}
