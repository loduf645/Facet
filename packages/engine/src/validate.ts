import { length, type Vec3 } from "@facet/core";
import { applyTransform } from "./document";
import type { SceneObject } from "./types";

/**
 * Pure scene validation for the agent-facing `facet_validate` tool. Runs
 * wherever the document lives, never mutates. Issue list is capped; counts in
 * messages stay exact even when individual issues are truncated.
 */

export interface ValidateOptions {
  preset?: "roblox" | "gltf" | "none";
  /** Scene-wide triangle total when validating one page of a larger scene (roblox wedge guidance). */
  sceneTriangles?: number;
}

export interface ValidationIssue {
  severity: "error" | "warning" | "info";
  code: string;
  objectId?: string;
  face?: number;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
  truncated: boolean;
  stats: { objects: number; faces: number; vertices: number; triangles: number };
  /** Per-object kind: a closed solid, or an open surface/sheet (valid by design, e.g. a panel). */
  objects: { objectId: string; name: string; kind: "solid" | "open-surface"; watertight: boolean; openEdges: number; triangles: number }[];
}

const MAX_ISSUES = 100;
const ROBLOX_MESHPART_TRIANGLE_GUIDANCE = 20_000;
const ROBLOX_WEDGE_PART_GUIDANCE = 5_000;

function newellArea(verts: Vec3[], face: number[]): number {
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
  return length([x, y, z]) / 2;
}

export function validateScene(objects: Iterable<SceneObject>, opts: ValidateOptions = {}): ValidationResult {
  const preset = opts.preset ?? "none";
  const issues: ValidationIssue[] = [];
  let truncated = false;
  const push = (issue: ValidationIssue) => {
    if (issues.length >= MAX_ISSUES) {
      truncated = true;
      return;
    }
    issues.push(issue);
  };
  const stats = { objects: 0, faces: 0, vertices: 0, triangles: 0 };
  const objectKinds: ValidationResult["objects"] = [];
  let totalTriangles = 0;

  for (const obj of objects) {
    stats.objects++;
    stats.faces += obj.mesh.faces.length;
    stats.vertices += obj.mesh.positions.length;

    if (obj.scale.some((s) => s === 0)) {
      push({ severity: "error", code: "zero-scale", objectId: obj.id, message: `Object "${obj.name}" has a zero scale component; it collapses to a plane/line/point.` });
    } else if (obj.scale.some((s) => s < 0)) {
      push({ severity: "warning", code: "negative-scale", objectId: obj.id, message: `Object "${obj.name}" has negative scale (mirrored); winding flips on export.` });
    }
    if (![...obj.position, ...obj.rotation, ...obj.scale].every(Number.isFinite)) {
      push({ severity: "error", code: "nan-transform", objectId: obj.id, message: `Object "${obj.name}" transform contains NaN/Infinity.` });
    }
    const nanVerts = obj.mesh.positions.filter((p) => !p.every(Number.isFinite)).length;
    if (nanVerts > 0) {
      push({ severity: "error", code: "nan-positions", objectId: obj.id, message: `Object "${obj.name}" has ${nanVerts} vertex position(s) with NaN/Infinity.` });
    }

    const world = obj.mesh.positions.map((p) => applyTransform(p, obj.position, obj.rotation, obj.scale));
    // Undirected edge key -> directed uses, for manifold + winding checks.
    const edges = new Map<number, { count: number; forward: number; backward: number }>();
    const nv = obj.mesh.positions.length;
    let degenerateCount = 0;
    let signedVolume6 = 0;
    let objTriangles = 0;
    let ngonCount = 0;

    obj.mesh.faces.forEach((face, f) => {
      if (face.length < 3) {
        push({ severity: "error", code: "face-too-small", objectId: obj.id, face: f, message: `Face ${f} of "${obj.name}" has ${face.length} vertices (minimum 3).` });
        return;
      }
      if (new Set(face).size !== face.length) {
        push({ severity: "error", code: "repeated-vertex", objectId: obj.id, face: f, message: `Face ${f} of "${obj.name}" repeats a vertex index.` });
      }
      if (face.some((v) => v < 0 || v >= obj.mesh.positions.length)) {
        push({ severity: "error", code: "vertex-out-of-range", objectId: obj.id, face: f, message: `Face ${f} of "${obj.name}" references a vertex outside the mesh.` });
        return;
      }
      objTriangles += face.length - 2;
      if (face.length > 4) ngonCount++;
      const area = newellArea(world, face);
      if (area < 1e-10) degenerateCount++;
      for (let i = 1; i + 1 < face.length; i++) {
        const a = world[face[0]], b = world[face[i]], c = world[face[i + 1]];
        signedVolume6 += a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
      }
      for (let i = 0; i < face.length; i++) {
        const a = face[i];
        const b = face[(i + 1) % face.length];
        if (a === b) continue;
        const key = a < b ? a * nv + b : b * nv + a;
        const e = edges.get(key) ?? { count: 0, forward: 0, backward: 0 };
        e.count++;
        if (a < b) e.forward++;
        else e.backward++;
        edges.set(key, e);
      }
    });

    stats.triangles += objTriangles;
    totalTriangles += objTriangles;

    let openEdges = 0;
    let nonManifoldEdges = 0;
    let flippedEdges = 0;
    for (const e of edges.values()) {
      if (e.count === 1) openEdges++;
      else if (e.count > 2) nonManifoldEdges++;
      else if (e.forward === 2 || e.backward === 2) flippedEdges++;
    }
    if (degenerateCount > 0) {
      push({ severity: "warning", code: "degenerate-face", objectId: obj.id, message: `Object "${obj.name}" has ${degenerateCount} degenerate face(s) (world area < 1e-10).` });
    }
    // A sheet/panel encloses ~no volume; a solid with a hole encloses plenty.
    // Only the latter is a defect worth warning about.
    const bboxVol = (() => {
      if (world.length === 0) return 0;
      const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
      for (const v of world) for (let i = 0; i < 3; i++) { mn[i] = Math.min(mn[i], v[i]); mx[i] = Math.max(mx[i], v[i]); }
      return (mx[0] - mn[0]) * (mx[1] - mn[1]) * (mx[2] - mn[2]);
    })();
    const enclosed = Math.abs(signedVolume6) / 6;
    const kind: "solid" | "open-surface" = openEdges > 0 && enclosed <= Math.max(bboxVol * 0.01, 1e-12) ? "open-surface" : "solid";
    objectKinds.push({ objectId: obj.id, name: obj.name, kind, watertight: openEdges === 0 && edges.size > 0, openEdges, triangles: objTriangles });
    if (openEdges > 0 && kind === "open-surface") {
      push({ severity: "info", code: "open-surface", objectId: obj.id, message: `Object "${obj.name}" is an open surface/sheet (${openEdges} border edge(s)); valid as a panel/decoration, but it has no volume and some exporters shade it single-sided.` });
    } else if (openEdges > 0) {
      push({ severity: "warning", code: "open-edge", objectId: obj.id, message: `Object "${obj.name}" is not watertight: ${openEdges} open edge(s) used by only one face (or vertices are unwelded; try facet_weld_vertices).` });
    }
    if (openEdges === 0 && nonManifoldEdges === 0 && edges.size > 0 && signedVolume6 < 0) {
      push({ severity: "warning", code: "inverted-winding", objectId: obj.id, message: `Object "${obj.name}" appears inside-out (negative signed volume); run facet_flip_normals.` });
    }
    if (nonManifoldEdges > 0) {
      push({ severity: "warning", code: "non-manifold", objectId: obj.id, message: `Object "${obj.name}" has ${nonManifoldEdges} non-manifold edge(s) shared by more than two faces.` });
    }
    if (flippedEdges > 0) {
      push({ severity: "warning", code: "inconsistent-winding", objectId: obj.id, message: `Object "${obj.name}" has ${flippedEdges} edge(s) where neighbouring faces wind the same way (one face is flipped).` });
    }

    if (preset === "roblox" && objTriangles > ROBLOX_MESHPART_TRIANGLE_GUIDANCE) {
      push({ severity: "warning", code: "roblox-triangle-count", objectId: obj.id, message: `Object "${obj.name}" has ${objTriangles} triangles, over the ~${ROBLOX_MESHPART_TRIANGLE_GUIDANCE} MeshPart guidance; split or decimate before upload.` });
    }
    if (preset === "gltf") {
      if (ngonCount > 0) {
        push({ severity: "warning", code: "gltf-ngon", objectId: obj.id, message: `Object "${obj.name}" has ${ngonCount} n-gon face(s) (>4 vertices); glTF export triangulates them, which can change shading.` });
      }
      if (!obj.mesh.uvs) {
        push({ severity: "warning", code: "gltf-missing-uvs", objectId: obj.id, message: `Object "${obj.name}" has no UVs; textured materials will not map in glTF viewers. Run facet_unwrap_uv.` });
      }
    }
  }

  if (preset === "roblox") {
    const wedgeParts = (opts.sceneTriangles ?? totalTriangles) * 2;
    if (wedgeParts > ROBLOX_WEDGE_PART_GUIDANCE) {
      push({ severity: "warning", code: "roblox-wedge-count", message: `Wedges export would create ~${wedgeParts} WedgeParts (${totalTriangles} triangles); prefer MeshPart mode for this scene.` });
    }
  }

  return { ok: !issues.some((i) => i.severity === "error"), issues, truncated, stats, objects: objectKinds };
}
