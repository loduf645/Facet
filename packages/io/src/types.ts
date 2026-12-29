import type { EditMesh } from "@facet/core";

export interface ExportTexture {
  name: string;
  width: number;
  height: number;
  /** RGBA8, straight alpha, row 0 = top. */
  pixels: Uint8ClampedArray | Uint8Array;
}

export interface ExportMaterial {
  name: string;
  /** RGBA, 0-1. */
  baseColor: [number, number, number, number];
  metallic: number;
  roughness: number;
  emissive?: [number, number, number];
  /** 0-1; Roblox has no transmission, exporters warn instead of dropping it silently. */
  transmission?: number;
  texture?: ExportTexture;
}

/** Node transform used when an object is exported un-baked (animated glTF). Rotation is a quaternion (x, y, z, w). */
export interface ExportLocalTransform {
  position: [number, number, number];
  rotation: [number, number, number, number];
  scale: [number, number, number];
}

/** One animated property. `values` holds 3 floats per time (4 for rotation quaternions). */
export interface ExportAnimationChannel {
  /** Matches `ExportObject.key`. */
  objectKey: string;
  path: "translation" | "rotation" | "scale";
  times: number[];
  values: number[];
}

export interface ExportAnimation {
  name: string;
  channels: ExportAnimationChannel[];
}

/**
 * An object whose mesh is in world space (transforms baked before export), unless `local` is
 * set: then the mesh is in local space and the glTF node carries the transform (needed for animation).
 */
export interface ExportObject {
  name: string;
  key?: string;
  local?: ExportLocalTransform;
  mesh: EditMesh;
  /** Pre-bake local mesh deciding crease smooth/sharp grouping (non-uniform scale). */
  creaseGuide?: EditMesh;
  /** Indexed by `mesh.materialIds[face]`. Missing entries mean "default material". */
  materials?: (ExportMaterial | undefined)[];
}

export interface ExportFile {
  name: string;
  mime: string;
  data: Uint8Array | string;
}

export type ImportedMaterial = Omit<ExportMaterial, "texture">;

export interface ImportedObject {
  name: string;
  mesh: EditMesh;
  /** Indexed by `mesh.materialIds[face]`. */
  materials: ImportedMaterial[];
}

export interface ImportResult {
  objects: ImportedObject[];
  warnings: string[];
}

export function safeName(name: string, fallback = "object"): string {
  const cleaned = name.replace(/[^\p{L}\p{N}._-]+/gu, "_").replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}
