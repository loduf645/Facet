import { buildTopology, cross, dot, normalize, type EditMesh, type Vec2, type Vec3 } from "@facet/core";

export interface UnwrapOptions {
  /** Gap between islands as a fraction of the largest island's size (default 0.03). */
  margin?: number;
  /** Smart unwrap: max angle (degrees) between a face and its island's seed face (default 66). */
  angleLimitDeg?: number;
}

/** Right-handed tangent/bitangent for a normal, so UVs are never mirrored when viewed from outside. */
function basisFor(n: Vec3): [Vec3, Vec3] {
  const ax = Math.abs(n[0]);
  const ay = Math.abs(n[1]);
  const az = Math.abs(n[2]);
  const helper: Vec3 = ax <= ay && ax <= az ? [1, 0, 0] : ay <= az ? [0, 1, 0] : [0, 0, 1];
  const t = normalize(cross(helper, n));
  const b = cross(n, t);
  return [t, b];
}

interface Island {
  faces: number[];
  /** Per-face, per-corner UVs in island space (unpacked). */
  uvs: Vec2[][];
  minU: number;
  minV: number;
  maxU: number;
  maxV: number;
}

function projectIsland(mesh: EditMesh, faces: number[], normal: Vec3): Island {
  const [t, b] = basisFor(normal);
  const island: Island = { faces, uvs: [], minU: Infinity, minV: Infinity, maxU: -Infinity, maxV: -Infinity };
  for (const f of faces) {
    const corners: Vec2[] = mesh.faces[f].map((v) => {
      const p = mesh.positions[v];
      const uv: Vec2 = [dot(p, t), dot(p, b)];
      island.minU = Math.min(island.minU, uv[0]);
      island.maxU = Math.max(island.maxU, uv[0]);
      island.minV = Math.min(island.minV, uv[1]);
      island.maxV = Math.max(island.maxV, uv[1]);
      return uv;
    });
    island.uvs.push(corners);
  }
  return island;
}

/** Shelf-packs islands into the unit square with a uniform scale (keeps texel density equal). */
function pack(mesh: EditMesh, islands: Island[], margin: number): Vec2[][] {
  const result: Vec2[][] = mesh.faces.map((f) => f.map(() => [0, 0] as Vec2));
  if (islands.length === 0) return result;

  const sizes = islands.map((i) => ({ w: Math.max(i.maxU - i.minU, 1e-6), h: Math.max(i.maxV - i.minV, 1e-6) }));
  let largest = 0;
  let widest = 0; // loops, not Math.max(...array): spreading 100k+ islands overflows the call stack
  for (const s of sizes) {
    if (s.w > largest) largest = s.w;
    if (s.h > largest) largest = s.h;
    if (s.w > widest) widest = s.w;
  }
  const gap = largest * margin;
  const totalArea = sizes.reduce((sum, s) => sum + (s.w + gap) * (s.h + gap), 0);
  const side = Math.max(Math.sqrt(totalArea * 1.2), widest);

  const order = sizes.map((_, i) => i).sort((a, b) => sizes[b].h - sizes[a].h);
  const place: Vec2[] = new Array(islands.length);
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  let usedWidth = 0;
  for (const i of order) {
    const { w, h } = sizes[i];
    if (x > 0 && x + w > side) {
      y += rowHeight + gap;
      x = 0;
      rowHeight = 0;
    }
    place[i] = [x, y];
    x += w + gap;
    usedWidth = Math.max(usedWidth, x - gap);
    rowHeight = Math.max(rowHeight, h);
  }
  const usedHeight = y + rowHeight;
  const s = 1 / Math.max(usedWidth, usedHeight, 1e-9);

  islands.forEach((island, i) => {
    island.faces.forEach((f, k) => {
      result[f] = island.uvs[k].map((uv) => [
        (uv[0] - island.minU + place[i][0]) * s,
        (uv[1] - island.minV + place[i][1]) * s,
      ] as Vec2);
    });
  });
  return result;
}

function averageNormal(mesh: EditMesh, faces: number[]): Vec3 {
  let x = 0;
  let y = 0;
  let z = 0;
  for (const f of faces) {
    const n = mesh.faceNormalRaw(f);
    x += n[0];
    y += n[1];
    z += n[2];
  }
  const n = normalize([x, y, z]);
  return n[0] === 0 && n[1] === 0 && n[2] === 0 ? [0, 1, 0] : n;
}

/** Projects the whole mesh along one axis into [0,1]². Overlaps are expected for closed shapes. */
export function unwrapPlanar(mesh: EditMesh, axis: "x" | "y" | "z" = "y"): Vec2[][] {
  const normal: Vec3 = axis === "x" ? [1, 0, 0] : axis === "y" ? [0, 1, 0] : [0, 0, 1];
  const all = mesh.faces.map((_, i) => i);
  const island = projectIsland(mesh, all, normal);
  const range = Math.max(island.maxU - island.minU, island.maxV - island.minV, 1e-9);
  return island.uvs.reduce<Vec2[][]>((acc, corners, k) => {
    acc[all[k]] = corners.map((uv) => [(uv[0] - island.minU) / range, (uv[1] - island.minV) / range] as Vec2);
    return acc;
  }, mesh.faces.map(() => []));
}

/** Six-axis box projection; faces are grouped by their dominant normal axis and packed. */
export function unwrapBox(mesh: EditMesh, options: UnwrapOptions = {}): Vec2[][] {
  const groups = new Map<string, number[]>();
  const axes: Record<string, Vec3> = {
    "+x": [1, 0, 0],
    "-x": [-1, 0, 0],
    "+y": [0, 1, 0],
    "-y": [0, -1, 0],
    "+z": [0, 0, 1],
    "-z": [0, 0, -1],
  };
  mesh.faces.forEach((_, f) => {
    const n = mesh.faceNormal(f);
    const ax = Math.abs(n[0]);
    const ay = Math.abs(n[1]);
    const az = Math.abs(n[2]);
    const key = ax >= ay && ax >= az ? (n[0] >= 0 ? "+x" : "-x") : ay >= az ? (n[1] >= 0 ? "+y" : "-y") : n[2] >= 0 ? "+z" : "-z";
    const list = groups.get(key);
    if (list) list.push(f);
    else groups.set(key, [f]);
  });
  const islands = [...groups].map(([key, faces]) => projectIsland(mesh, faces, axes[key]));
  return pack(mesh, islands, options.margin ?? 0.03);
}

/** Angle-based islands (region growing across edges), each flattened onto its average plane. */
export function unwrapSmart(mesh: EditMesh, options: UnwrapOptions = {}): Vec2[][] {
  const limit = Math.cos(((options.angleLimitDeg ?? 66) * Math.PI) / 180);
  const topo = buildTopology(mesh);
  const normals = mesh.faces.map((_, f) => mesh.faceNormal(f));
  const assigned = new Int32Array(mesh.faces.length).fill(-1);
  const groups: number[][] = [];

  for (let seed = 0; seed < mesh.faces.length; seed++) {
    if (assigned[seed] >= 0) continue;
    const id = groups.length;
    const group: number[] = [seed];
    assigned[seed] = id;
    const stack = [seed];
    while (stack.length > 0) {
      const f = stack.pop()!;
      const face = mesh.faces[f];
      for (let i = 0; i < face.length; i++) {
        const a = face[i];
        const b = face[(i + 1) % face.length];
        for (const g of topo.vertexFaces[a]) {
          if (assigned[g] >= 0) continue;
          // only grow across shared edges (a,b), not merely shared vertices
          const gf = mesh.faces[g];
          const shares = gf.includes(a) && gf.includes(b);
          if (!shares) continue;
          if (dot(normals[g], normals[seed]) < limit) continue;
          assigned[g] = id;
          group.push(g);
          stack.push(g);
        }
      }
    }
    groups.push(group);
  }

  const islands = groups.map((faces) => projectIsland(mesh, faces, averageNormal(mesh, faces)));
  return pack(mesh, islands, options.margin ?? 0.03);
}

/** Signed UV area of one face (positive when the UV winding matches the 3D winding). */
export function uvSignedArea(corners: Vec2[]): number {
  let a = 0;
  for (let i = 0; i < corners.length; i++) {
    const p = corners[i];
    const q = corners[(i + 1) % corners.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

export function uvBounds(uvs: Vec2[][]): { min: Vec2; max: Vec2 } {
  const min: Vec2 = [Infinity, Infinity];
  const max: Vec2 = [-Infinity, -Infinity];
  for (const face of uvs) {
    for (const uv of face) {
      min[0] = Math.min(min[0], uv[0]);
      min[1] = Math.min(min[1], uv[1]);
      max[0] = Math.max(max[0], uv[0]);
      max[1] = Math.max(max[1], uv[1]);
    }
  }
  return { min, max };
}
