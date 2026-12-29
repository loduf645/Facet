import { creaseCornerNormal, vertexFaceAdjacency } from "./crease";
import type { EditMesh } from "./mesh";
import { triangulatePolygon } from "./triangulate";

/** Non-indexed (per-corner) buffers: what a renderer wants for flat/smooth shading with UVs. */
export interface RenderBuffers {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array | null;
  /** Source face for each triangle — used to turn a raycast hit into a face selection. */
  triangleFace: Uint32Array;
  triangleMaterial: Uint32Array;
  triangleCount: number;
}

export function buildRenderBuffers(mesh: EditMesh, opts: { smooth?: boolean } = {}): RenderBuffers {
  const smooth = opts.smooth ?? false;
  const vertexNormals = smooth ? mesh.vertexNormals() : null;

  const pos: number[] = [];
  const nor: number[] = [];
  const uv: number[] = [];
  const triFace: number[] = [];
  const triMat: number[] = [];

  mesh.faces.forEach((face, f) => {
    const corners = face.map((v) => mesh.positions[v]);
    const faceNormal = vertexNormals ? null : mesh.faceNormal(f);
    const faceUv = mesh.uvs ? mesh.uvs[f] : null;
    for (const [i, j, k] of triangulatePolygon(corners)) {
      for (const c of [i, j, k]) {
        const p = corners[c];
        pos.push(p[0], p[1], p[2]);
        const n = vertexNormals ? vertexNormals[face[c]] : faceNormal!;
        nor.push(n[0], n[1], n[2]);
        if (faceUv) uv.push(faceUv[c][0], faceUv[c][1]);
      }
      triFace.push(f);
      triMat.push(mesh.materialIds[f] ?? 0);
    }
  });

  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(nor),
    uvs: mesh.uvs ? new Float32Array(uv) : null,
    triangleFace: new Uint32Array(triFace),
    triangleMaterial: new Uint32Array(triMat),
    triangleCount: triFace.length,
  };
}

/** Indexed triangle soup with shared vertices — used by exporters (GLB, STL, ...). */
export interface IndexedTriangles {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array | null;
  indices: Uint32Array;
  triangleFace: Uint32Array;
  triangleMaterial: Uint32Array;
}

export function buildIndexedTriangles(
  mesh: EditMesh,
  opts: { smooth?: boolean; creaseAngleDeg?: number; creaseGuide?: EditMesh } = {},
): IndexedTriangles {
  const smooth = opts.smooth ?? false;
  const vertexNormals = smooth ? mesh.vertexNormals() : null;
  // Crease mode: corner normals averaged across faces meeting within the
  // angle (the viewport rule), shared only where vertex, UV and the resulting
  // normal all agree — sharp edges keep separate corners. `creaseGuide`
  // (the pre-bake local mesh) decides smooth-vs-sharp grouping so baked
  // non-uniform scale cannot flip the viewport's decision.
  const creaseCos = opts.creaseAngleDeg !== undefined ? Math.cos((opts.creaseAngleDeg * Math.PI) / 180) : null;
  const creaseFaceNormals = creaseCos !== null ? mesh.faces.map((_, f) => mesh.faceNormal(f)) : null;
  const guide = opts.creaseGuide && opts.creaseGuide.faces.length === mesh.faces.length ? opts.creaseGuide : null;
  const creaseGroupNormals = creaseCos !== null && guide ? guide.faces.map((_, f) => guide.faceNormal(f)) : undefined;
  const creaseAdj = creaseCos !== null ? vertexFaceAdjacency(mesh) : null;
  const creaseCache = new Map<number, [number, number, number]>();
  const lookup = new Map<string, number>();
  const pos: number[] = [];
  const nor: number[] = [];
  const uv: number[] = [];
  const indices: number[] = [];
  const triFace: number[] = [];
  const triMat: number[] = [];

  mesh.faces.forEach((face, f) => {
    const corners = face.map((v) => mesh.positions[v]);
    const faceNormal = vertexNormals ? null : mesh.faceNormal(f);
    const faceUv = mesh.uvs ? mesh.uvs[f] : null;

    const cornerIndex = (c: number): number => {
      const v = face[c];
      const u = faceUv ? faceUv[c] : null;
      let creaseNormal: [number, number, number] | null = null;
      if (creaseCos !== null && creaseFaceNormals && creaseAdj) {
        const cacheKey = v * mesh.faces.length + f;
        creaseNormal = creaseCache.get(cacheKey) ?? creaseCornerNormal(creaseFaceNormals, creaseAdj, v, f, creaseCos, creaseGroupNormals);
        creaseCache.set(cacheKey, creaseNormal);
      }
      const key = creaseNormal
        ? `${v}|${u ? `${u[0]},${u[1]}` : ""}|${creaseNormal.map((x) => Math.round(x * 1e5)).join(",")}`
        : vertexNormals
          ? `${v}|${u ? `${u[0]},${u[1]}` : ""}`
          : `${f}|${v}`; // flat shading: never share vertices across faces
      const existing = lookup.get(key);
      if (existing !== undefined) return existing;
      const index = pos.length / 3;
      const p = corners[c];
      pos.push(p[0], p[1], p[2]);
      const n = creaseNormal ?? (vertexNormals ? vertexNormals[v] : faceNormal!);
      nor.push(n[0], n[1], n[2]);
      if (u) uv.push(u[0], u[1]);
      lookup.set(key, index);
      return index;
    };

    for (const [i, j, k] of triangulatePolygon(corners)) {
      indices.push(cornerIndex(i), cornerIndex(j), cornerIndex(k));
      triFace.push(f);
      triMat.push(mesh.materialIds[f] ?? 0);
    }
  });

  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(nor),
    uvs: mesh.uvs ? new Float32Array(uv) : null,
    indices: new Uint32Array(indices),
    triangleFace: new Uint32Array(triFace),
    triangleMaterial: new Uint32Array(triMat),
  };
}
