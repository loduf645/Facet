import type { EditMesh, Vec3 } from "@facet/core";

export interface Material {
  id: string;
  name: string;
  baseColor: [number, number, number, number];
  metallic: number;
  roughness: number;
  emissive: [number, number, number];
  /** Clearcoat layer 0-1 (visual V3); absent/0 = plain standard material. */
  clearcoat?: number;
  /** Glass transmission 0-1 (visual V5); absent/0 = no transmission pass. */
  transmission?: number;
  textureId: string | null;
}

export interface SceneObject {
  id: string;
  name: string;
  mesh: EditMesh;
  position: Vec3;
  /** Euler XYZ radians (same convention as three.js' default). */
  rotation: Vec3;
  scale: Vec3;
  /** Material ids indexed by `mesh.materialIds[face]`. Slot 0 is "" (default material) until assigned. */
  slots: string[];
  /** Draw-order layer (visual V5): higher renders later. Absent = 0. */
  renderOrder?: number;
  /** Live mirror link: this object is a mirrored copy that follows its source. */
  mirrorOf?: { sourceId: string; axis: "x" | "y" | "z"; plane: number };
  /** Hidden in viewport, picking and export. Absent = visible. */
  visible?: boolean;
  /** Locked against editing commands (rename/hide/unlock still allowed). Absent = unlocked. */
  locked?: boolean;
}

/** Named collection of objects (organisation + statistics; no transform link). */
export interface Group {
  id: string;
  name: string;
  objectIds: string[];
}

/** A reversible state change. `redo` performs it; `undo` reverts it. */
export interface Change {
  undo(): void;
  redo(): void;
  /**
   * Rough bytes this change keeps alive in history (mesh snapshots, texture
   * patches). Heavy handlers set it; light ones omit it and count as a small
   * default. Drives the undo memory budget .
   */
  bytes?: number;
}

export class CommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandError";
  }
}

export type ExecuteResult = { ok: true; result?: unknown } | { ok: false; error: string };

export interface SceneSummary {
  objects: {
    id: string;
    name: string;
    vertexCount: number;
    faceCount: number;
    bounds: { min: Vec3; max: Vec3 };
    position: Vec3;
    rotation: Vec3;
    scale: Vec3;
    materials: string[];
    hasUVs: boolean;
    mirrorOf?: { sourceId: string; axis: "x" | "y" | "z"; plane: number };
  }[];
  materials: Material[];
  groups: Group[];
  textures: { id: string; name: string; width: number; height: number; layers: { id: string; name: string; visible: boolean; opacity: number; blend: string }[] }[];
}
