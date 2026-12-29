import {
  bakeClip,
  cloneClip,
  createClip,
  eulerToQuaternion,
  moveKey,
  removeKey,
  sampleClip,
  setKey,
  validateClip,
  type Channel,
  type Clip,
  type Pose,
} from "@facet/anim";
import {
  EditMesh,
  bevelEdges,
  booleanMeshes,
  isWatertight,
  bevelFaces,
  createCapsule,
  createCone,
  createCrystal,
  createCube,
  createCylinder,
  createStairs,
  createTorus,
  createPlane,
  createUVSphere,
  deleteFaces,
  extrudeFaces,
  flipFaces,
  insetFaces,
  loopCut,
  proportionalTranslateInPlace,
  rotateAroundAxis,
  subdivideFaces,
  subdivideSmooth,
  translateVerticesInPlace,
  weldVertices,
  type MeshJSON,
  type Vec3,
} from "@facet/core";
import { deformMesh } from "@facet/deform";
import { eulerMatrix, mulVec } from "./transform";
import { decimateMesh } from "@facet/decimate";
import { exportScene, type ExportAnimation, type ExportFile, type ExportFormat, type ExportMaterial, type ExportObject, type ImportedObject, type RbxmExportOptions } from "@facet/io";
import type { Command } from "@facet/protocol";
import { commandSchema } from "@facet/protocol";
import { applyMask, maskSummary, maskWeights, type MaskSpec } from "@facet/mask";
import { repairMesh } from "@facet/repair";
import { SculptSession } from "@facet/sculpt";
import {
  StrokeSession,
  base64ToBytes,
  makePatch,
  TextureDoc,
  adjustLayer,
  applyPatch,
  defaultBrush,
  fillChecker,
  fillLayer,
  packUVs,
  unwrapBox,
  unwrapPlanar,
  unwrapSmart,
  type TextureDocJSON,
  type TexturePatch,
} from "@facet/texture";
import { CommandError, type Change, type ExecuteResult, type Material, type Group, type SceneObject, type SceneSummary } from "./types";

const FILE_FORMAT = "facet";
export const FILE_VERSION = 1;
const HISTORY_LIMIT = 200;
/**
 * Undo memory budget : 200 steps of full mesh snapshots on a
 * 20k-tri model would keep hundreds of MB alive and OOM the Android WebView.
 * Oldest steps drop first once estimated history bytes pass this; the newest
 * step is always kept so the last big operation stays undoable.
 */
export const HISTORY_BYTE_LIMIT = 64 * 1024 * 1024;
const LIGHT_CHANGE_BYTES = 1024;

/** Rough heap size of a mesh snapshot (JS number arrays, V8 64-bit). */
function meshBytes(mesh: EditMesh): number {
  let bytes = mesh.positions.length * 72 + mesh.materialIds.length * 16;
  for (const f of mesh.faces) bytes += 56 + f.length * 16;
  if (mesh.uvs) for (const f of mesh.uvs) bytes += 56 + f.length * 56;
  return bytes;
}

function groupBytes(changes: Change[]): number {
  return changes.reduce((sum, c) => sum + (c.bytes ?? LIGHT_CHANGE_BYTES), 0);
}

export interface FacetFile {
  format: typeof FILE_FORMAT;
  version: number;
  counters: Record<string, number>;
  objects: {
    id: string;
    name: string;
    mesh: MeshJSON;
    position: Vec3;
    rotation: Vec3;
    scale: Vec3;
    slots: string[];
    renderOrder?: number;
    mirrorOf?: { sourceId: string; axis: "x" | "y" | "z"; plane: number };
    /** Absent in older files and when visible. */
    visible?: boolean;
    /** Absent in older files and when unlocked. */
    locked?: boolean;
  }[];
  materials: Material[];
  textures: { id: string; name: string; doc: TextureDocJSON }[];
  /** Added with the animation engine; absent in older files. */
  clips?: Clip[];
  /** Added with groups ; absent in older files. */
  groups?: Group[];
}

interface Handled {
  changes: Change[];
  result?: unknown;
}

const DEFAULT_MATERIAL: ExportMaterial = { name: "Default", baseColor: [0.8, 0.8, 0.8, 1], metallic: 0, roughness: 0.6 };

/** World-space position of a local point for the given TRS (rotation order matches three.js 'XYZ'). */
export function applyTransform(p: Vec3, position: Vec3, rotation: Vec3, scale: Vec3): Vec3 {
  let v: Vec3 = [p[0] * scale[0], p[1] * scale[1], p[2] * scale[2]];
  v = rotateAroundAxis(v, [0, 0, 1], rotation[2]);
  v = rotateAroundAxis(v, [0, 1, 0], rotation[1]);
  v = rotateAroundAxis(v, [1, 0, 0], rotation[0]);
  return [v[0] + position[0], v[1] + position[1], v[2] + position[2]];
}

/** Euler XYZ rotation that turns unit axis `from` onto unit normal `to`. */
export function alignAxisToNormal(from: Vec3, to: Vec3): Vec3 {
  const dotP = from[0] * to[0] + from[1] * to[1] + from[2] * to[2];
  let q: [number, number, number, number];
  if (dotP < -0.999999) {
    // Opposite directions: 180 degrees around any perpendicular axis.
    const axis: Vec3 = Math.abs(from[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1];
    q = [axis[0], axis[1], axis[2], 0];
  } else {
    q = [
      from[1] * to[2] - from[2] * to[1],
      from[2] * to[0] - from[0] * to[2],
      from[0] * to[1] - from[1] * to[0],
      1 + dotP,
    ];
    const len = Math.hypot(...q);
    q = q.map((v) => v / len) as [number, number, number, number];
  }
  const [x, y, z, w] = q;
  const m = [
    1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y),
  ];
  // Extract Euler XYZ (R = Rx * Ry * Rz, matching applyTransform/eulerMatrix).
  const ey = Math.asin(Math.max(-1, Math.min(1, m[2])));
  const ex = Math.atan2(-m[5], m[8]);
  const ez = Math.atan2(-m[1], m[0]);
  return [ex, ey, ez];
}

/** Deep-replaces "$<index>.id" strings with the id returned by that earlier batch command. */
function resolveRefs(value: unknown, results: unknown[]): unknown {
  if (typeof value === "string") {
    const m = /^\$(\d+)\.id$/.exec(value);
    if (m) {
      const r = results[Number(m[1])] as { id?: unknown } | undefined;
      if (typeof r?.id !== "string") throw new CommandError(`Batch reference ${value} has no id`);
      return r.id;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, results));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveRefs(v, results)]));
  }
  return value;
}

/** Entity caps shared by load() and creation paths, so a scene that can be built can always be reopened. */
export const ENTITY_CAPS = { objects: 5_000, materials: 2_000, textures: 2_000, clips: 1_000, groups: 1_000 } as const;

export class FacetDocument {
  objects = new Map<string, SceneObject>();
  materials = new Map<string, Material>();
  textures = new Map<string, { name: string; doc: TextureDoc }>();
  clips = new Map<string, Clip>();
  groups = new Map<string, Group>();

  private counters: Record<string, number> = {};
  private undoStack: Change[][] = [];
  private redoStack: Change[][] = [];
  private suppressMirrorSync = false;
  private listeners = new Set<() => void>();
  /** Bumps on every state change; cheap "did anything change" check for UIs. */
  version = 0;

  // ------------------------------------------------------------------ plumbing

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify(): void {
    this.version++;
    for (const fn of this.listeners) fn();
  }

  private nextId(prefix: string): string {
    this.counters[prefix] = (this.counters[prefix] ?? 0) + 1;
    return `${prefix}${this.counters[prefix]}`;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** Drops undo/redo history (after loading a document from elsewhere ). */
  resetHistory(): void {
    this.undoStack = [];
    this.redoStack = [];
  }

  /**
   * Pushes one undo step and enforces both history bounds: at most
   * HISTORY_LIMIT steps and roughly HISTORY_BYTE_LIMIT estimated bytes
   * across undo+redo. The newest step is never dropped, so one huge
   * operation always stays undoable even if it alone busts the budget.
   */
  private pushUndo(changes: Change[]): void {
    this.undoStack.push(changes);
    this.redoStack = [];
    let bytes = 0;
    for (const g of this.undoStack) bytes += groupBytes(g);
    while (this.undoStack.length > 1 && (this.undoStack.length > HISTORY_LIMIT || bytes > HISTORY_BYTE_LIMIT)) {
      bytes -= groupBytes(this.undoStack.shift()!);
    }
  }

  private object(id: string): SceneObject {
    const o = this.objects.get(id);
    if (!o) throw new CommandError(`Unknown object "${id}"`);
    return o;
  }
  private material(id: string): Material {
    const m = this.materials.get(id);
    if (!m) throw new CommandError(`Unknown material "${id}"`);
    return m;
  }
  private clip(id: string): Clip {
    const c = this.clips.get(id);
    if (!c) throw new CommandError(`Unknown clip "${id}"`);
    return c;
  }
  private texture(id: string) {
    const t = this.textures.get(id);
    if (!t) throw new CommandError(`Unknown texture "${id}"`);
    return t;
  }

  /** Validates and applies one command atomically. On error the document is left untouched. */
  execute(input: Command): ExecuteResult {
    const parsed = commandSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ") };
    }
    let handled: Handled;
    try {
      handled = this.handle(parsed.data);
    } catch (e) {
      if (e instanceof CommandError || e instanceof RangeError) return { ok: false, error: e.message };
      throw e;
    }
    for (const change of handled.changes) change.redo();
    if (handled.changes.length > 0) this.pushUndo(handled.changes);
    if (!this.suppressMirrorSync) this.syncMirrors();
    this.notify();
    return { ok: true, result: handled.result };
  }

  /**
   * Applies commands atomically as ONE undo step. On any failure every command
   * already applied in the batch is rolled back and the error names its index.
   */
  executeBatch(inputs: Command[]): { ok: true; results: unknown[] } | { ok: false; error: string; index: number } {
    const savedRedo = this.redoStack;
    // execute() enforces history bounds per command; without restoring the
    // pre-batch stack, a batch at a full history would evict one old step
    // per command (and rollback could not bring them back). The batch is
    // ONE step, so bounds apply once, at the end .
    const savedUndo = this.undoStack.slice();
    const batchGroups: Change[][] = [];
    const results: unknown[] = [];
    // anim.setTime writes poses with no Change record (not an undo step),
    // so a failed batch containing it used to keep the pose (1.3.0).
    // Snapshot transforms up front only when the batch can move poses.
    const poseSnapshot = inputs.some((c) => (c as Command).type === "anim.setTime")
      ? new Map([...this.objects.values()].map((o) => [o.id, { position: [...o.position], rotation: [...o.rotation], scale: [...o.scale] }]))
      : null;
    const rollback = () => {
      // Undo first, pose snapshot last: a transform/delete after setTime
      // records the posed values, so restoring the pose first let undo
      // write the pose back (audit 1.3.0, DeepSeek+Sonnet).
      for (let g = batchGroups.length - 1; g >= 0; g--) {
        for (let i = batchGroups[g].length - 1; i >= 0; i--) batchGroups[g][i].undo();
      }
      if (poseSnapshot) {
        for (const [id, t] of poseSnapshot) {
          const o = this.objects.get(id);
          if (o) { o.position = t.position as Vec3; o.rotation = t.rotation as Vec3; o.scale = t.scale as Vec3; }
        }
      }
      this.undoStack = savedUndo;
      this.redoStack = savedRedo;
      this.suppressMirrorSync = false;
      this.syncMirrors();
      this.notify();
    };
    this.suppressMirrorSync = true;
    for (let i = 0; i < inputs.length; i++) {
      let cmd: Command;
      try {
        cmd = resolveRefs(inputs[i], results) as Command;
      } catch (e) {
        rollback();
        return { ok: false, error: e instanceof Error ? e.message : String(e), index: i };
      }
      const topBefore = this.undoStack[this.undoStack.length - 1];
      const res = this.execute(cmd);
      const topAfter = this.undoStack[this.undoStack.length - 1];
      if (topAfter && topAfter !== topBefore) batchGroups.push(topAfter);
      if (!res.ok) {
        rollback();
        return { ok: false, error: res.error, index: i };
      }
      results.push(res.result);
    }
    this.suppressMirrorSync = false;
    if (batchGroups.length > 0) {
      this.undoStack = savedUndo;
      this.pushUndo(batchGroups.flat());
    } else {
      this.redoStack = savedRedo;
    }
    this.syncMirrors();
    this.notify();
    return { ok: true, results };
  }

  undo(): boolean {
    const group = this.undoStack.pop();
    if (!group) return false;
    for (let i = group.length - 1; i >= 0; i--) group[i].undo();
    this.redoStack.push(group);
    this.syncMirrors();
    this.notify();
    return true;
  }

  redo(): boolean {
    const group = this.redoStack.pop();
    if (!group) return false;
    for (const change of group) change.redo();
    this.undoStack.push(group);
    this.syncMirrors();
    this.notify();
    return true;
  }

  /**
   * Live mirror copies follow their source: mesh, slots and mirrored
   * transform are re-derived after every state change. Copies whose source
   * is gone are removed (object.delete records that removal in its undo
   * group, so undoing the delete brings both back).
   */
  private syncMirrors(): void {
    for (let pass = 0; pass < 4; pass++) {
      let changed = false;
      for (const obj of [...this.objects.values()]) {
        if (!obj.mirrorOf) continue;
        const src = this.objects.get(obj.mirrorOf.sourceId);
        if (!src || src === obj) {
          this.objects.delete(obj.id);
          changed = true;
          continue;
        }
        const axis = { x: 0, y: 1, z: 2 }[obj.mirrorOf.axis];
        const position = [...src.position] as Vec3;
        position[axis] = 2 * obj.mirrorOf.plane - position[axis];
        const scale = [...src.scale] as Vec3;
        scale[axis] = -scale[axis];
        const rotation = [...src.rotation] as Vec3;
        for (let i = 0; i < 3; i++) if (i !== axis) rotation[i] = -rotation[i];
        obj.mesh = src.mesh.clone();
        obj.slots = [...src.slots];
        obj.position = position;
        obj.rotation = rotation;
        obj.scale = scale;
        obj.renderOrder = src.renderOrder;
        changed = true;
      }
      if (!changed) break;
    }
  }

  // ------------------------------------------------------------------ command handlers

  /** Limits an edit with a procedural mask computed on the pre-edit mesh. Mutates `edited`; returns coverage. */
  private applyMaskSpec(base: EditMesh, edited: EditMesh, spec: MaskSpec) {
    try {
      const weights = maskWeights(base, spec);
      applyMask(base, edited, weights);
      return maskSummary(weights);
    } catch (e) {
      throw new CommandError(`Invalid mask: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Origin/transform baking would invalidate keyframes that store absolute position/rotation/scale. */
  private requireNotAnimated(objectId: string): void {
    for (const clip of this.clips.values()) {
      if (clip.tracks.some((t) => t.objectId === objectId)) throw new CommandError("Object is animated; delete its keyframes first");
    }
  }

  /**
   * Smart-unwraps a clone of `mesh` when it has no UVs. A textured material on
   * a UV-less mesh renders plain white with no error anywhere (primitives are
   * born without UVs), so putting a texture on an object generates UVs in the
   * same undo step instead of failing silently. Returns null when UVs exist.
   */
  private autoUnwrapped(mesh: EditMesh): EditMesh | null {
    if (mesh.uvs) return null;
    const next = mesh.clone();
    try {
      next.uvs = unwrapSmart(next);
    } catch (e) {
      throw new CommandError(`Object has no UVs and auto-unwrap failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    return next;
  }

  /** Topology ops clear UVs; say so in the result instead of letting the texture silently vanish. */
  private uvClearedResult(before: EditMesh, after: EditMesh): Record<string, unknown> {
    return before.uvs && !after.uvs
      ? { uvCleared: true, warning: "UVs were cleared by this edit; any texture will not show until you run facet_unwrap_uv again." }
      : {};
  }

  private replaceMesh(obj: SceneObject, next: EditMesh): Change {
    // Growth cap (1.3.0): no single operation may push a mesh past
    // 1M faces/vertices — repeated subdivide used to explode memory.
    // Only growth past the cap is refused: a mesh imported above 1M must
    // stay editable (flip/unwrap/decimate) instead of locking up.
    if ((next.faceCount > 1_000_000 && next.faceCount > obj.mesh.faceCount) ||
        (next.vertexCount > 1_000_000 && next.vertexCount > obj.mesh.vertexCount)) {
      throw new CommandError(`Result too large (${next.faceCount.toLocaleString()} faces, limit 1,000,000); decimate first`);
    }
    const prev = obj.mesh;
    return {
      undo: () => void (obj.mesh = prev),
      redo: () => void (obj.mesh = next),
      // Marginal cost in a linear chain is ~one snapshot (next[i] is
      // prev[i+1]); count the larger side once.
      bytes: Math.max(meshBytes(prev), meshBytes(next)),
    };
  }

  private handle(cmd: Command): Handled {
    // A live mirror copy's mesh/slots/transform are re-derived from its
    // source after every change, so editing the copy directly would report
    // ok and then be silently overwritten. Reject every mutating command
    // aimed at a copy (transform/place/boolean already had their own
    // messages; this covers mesh/uv/sculpt/material/anim paths too).
    const MIRROR_GUARDED = new Set([
      "object.setOrigin", "object.applyTransform",
      "mesh.extrude", "mesh.bevel", "mesh.bevelEdges", "mesh.inset", "mesh.subdivide",
      "mesh.loopCut", "mesh.deleteFaces", "mesh.translateVertices", "mesh.flipNormals",
      "mesh.weld", "mesh.repair", "mesh.decimate", "mesh.proportionalTranslate", "mesh.deform",
      "material.assign", "uv.unwrap", "uv.pack", "sculpt.stroke",
      "anim.setKey", "anim.keyObject",
    ]);
    if (MIRROR_GUARDED.has(cmd.type)) {
      const targetId = (cmd as { id?: string; objectId?: string }).objectId ?? (cmd as { id?: string }).id;
      const target = targetId ? this.objects.get(targetId) : undefined;
      if (target?.mirrorOf) {
        throw new CommandError(`"${target.name}" is a live mirror copy and follows its source; edit the source or delete the copy first`);
      }
    }
    if (cmd.type === "anim.setKeys") {
      for (const k of cmd.keys) {
        if (this.objects.get(k.objectId)?.mirrorOf) {
          throw new CommandError("Cannot keyframe a live mirror copy; it follows its source");
        }
      }
    }
    // Locked objects reject editing commands from every lane (human UI and
    // MCP agent alike): a lock the agent could silently bypass would be a
    // lie. Rename, hide/show, lock/unlock, duplicate (copy is unlocked)
    // and group membership stay allowed.
    const LOCK_GUARDED = new Set([
      ...MIRROR_GUARDED,
      "object.transform", "object.placeOnSurface", "object.delete",
      "object.boolean", "object.array",
    ]);
    if (LOCK_GUARDED.has(cmd.type)) {
      const ids = [
        (cmd as { objectId?: string }).objectId ?? (cmd as { id?: string }).id,
        (cmd as { otherId?: string }).otherId,
      ];
      for (const targetId of ids) {
        const target = targetId ? this.objects.get(targetId) : undefined;
        if (target?.locked) {
          throw new CommandError(`"${target.name}" is locked; unlock it before editing`);
        }
      }
    }
    if (cmd.type === "object.mirror" && cmd.apply && this.objects.get(cmd.id)?.locked) {
      throw new CommandError(`"${this.objects.get(cmd.id)!.name}" is locked; unlock it before editing`);
    }
    if (cmd.type === "anim.setKeys") {
      for (const k of cmd.keys) {
        const target = this.objects.get(k.objectId);
        if (target?.locked) throw new CommandError(`"${target.name}" is locked; unlock it before editing`);
      }
    }
    // Shared-resource lanes (audit 1.2.0): material/texture/clip commands
    // carry no object id, so the guard above never saw them — an agent
    // could repaint or recolour a locked object, or delete its keyframes.
    // A lock that only covers geometry is a lie; reject when a locked
    // object uses the material/texture or is tracked by the clip.
    const lockedUsingMaterial = (materialId: string) =>
      [...this.objects.values()].find((o) => o.locked && o.slots.includes(materialId));
    const rejectLocked = (o: { name: string } | undefined) => {
      if (o) throw new CommandError(`"${o.name}" is locked; unlock it before editing`);
    };
    if (cmd.type === "material.update") rejectLocked(lockedUsingMaterial(cmd.id));
    if (cmd.type === "material.setTexture") rejectLocked(lockedUsingMaterial(cmd.materialId));
    if (cmd.type.startsWith("texture.") && cmd.type !== "texture.create") {
      const textureId = (cmd as { textureId: string }).textureId;
      for (const m of this.materials.values()) {
        if (m.textureId === textureId) rejectLocked(lockedUsingMaterial(m.id));
      }
      const paintTarget = (cmd as { objectId?: string }).objectId;
      if (paintTarget) rejectLocked(this.objects.get(paintTarget)?.locked ? this.objects.get(paintTarget) : undefined);
    }
    if (cmd.type === "anim.deleteKey" || cmd.type === "anim.moveKey") {
      rejectLocked(this.objects.get(cmd.objectId)?.locked ? this.objects.get(cmd.objectId) : undefined);
    }
    if (cmd.type === "anim.deleteClip" || cmd.type === "anim.updateClip") {
      const clip = this.clips.get(cmd.id);
      if (clip) for (const t of clip.tracks) rejectLocked(this.objects.get(t.objectId)?.locked ? this.objects.get(t.objectId) : undefined);
    }
    // Creation caps mirror load() (audit 1.3.0): building past a cap used
    // to produce a file load() then refused to reopen.
    const capCheck = (kind: keyof typeof ENTITY_CAPS, delta: number) => {
      const size = { objects: this.objects.size, materials: this.materials.size, textures: this.textures.size, clips: this.clips.size, groups: this.groups.size }[kind];
      if (size + delta > ENTITY_CAPS[kind]) throw new CommandError(`Scene limit reached: ${ENTITY_CAPS[kind]} ${kind}; delete some first`);
    };
    if (cmd.type === "object.add" || cmd.type === "object.addMesh") capCheck("objects", 1);
    else if (cmd.type === "object.duplicate") capCheck("objects", new Set(cmd.ids?.length ? cmd.ids : [cmd.id]).size);
    else if (cmd.type === "object.mirror" && !cmd.apply) capCheck("objects", 1);
    else if (cmd.type === "object.array") capCheck("objects", Math.max(0, cmd.count - 1));
    else if (cmd.type === "material.create") capCheck("materials", 1);
    else if (cmd.type === "texture.create") capCheck("textures", 1);
    else if (cmd.type === "anim.createClip") capCheck("clips", 1);
    else if (cmd.type === "group.create") capCheck("groups", 1);

    switch (cmd.type) {
      case "object.add": {
        const kind = cmd.primitive;
        const mesh =
          kind === "cube"
            ? createCube(cmd.size ?? 1)
            : kind === "plane"
              ? createPlane(cmd.size ?? 1, cmd.subdivisions ?? 1)
              : kind === "sphere"
                ? createUVSphere(cmd.radius ?? 0.5, cmd.segments ?? 16, cmd.rings ?? 10)
                : kind === "cylinder"
                  ? createCylinder(cmd.radius ?? 0.5, cmd.height ?? 1, cmd.segments ?? 16, true)
                  : kind === "cone"
                    ? createCone(cmd.radius ?? 0.5, cmd.height ?? 1, cmd.segments ?? 16)
                    : kind === "torus"
                      ? createTorus(cmd.radius ?? 0.5, (cmd.size ?? 0.4) / 2, cmd.rings ?? 12, cmd.segments ?? 24)
                      : kind === "capsule"
                        ? createCapsule(cmd.radius ?? 0.5, cmd.height ?? 1, cmd.segments ?? 16, cmd.rings ?? 6)
                        : kind === "stairs"
                          ? createStairs(cmd.size ?? 1, cmd.height ?? 1, cmd.size ?? 1, cmd.subdivisions ?? 4)
                          : createCrystal(cmd.radius ?? 0.3, cmd.height ?? 1, cmd.segments ?? 6);
        const id = this.nextId("o");
        const obj = this.newObject(id, cmd.name ?? `${kind[0].toUpperCase()}${kind.slice(1)}`, mesh, cmd.position, cmd.rotation, cmd.scale);
        return { changes: [this.insertChange(obj)], result: { id } };
      }
      case "object.addMesh": {
        if (cmd.positions.length % 3 !== 0) throw new CommandError("positions length must be a multiple of 3");
        const mesh = EditMesh.fromJSON({ positions: cmd.positions, faces: cmd.faces });
        const problems = mesh.validate();
        if (problems.length > 0) throw new CommandError(`Invalid mesh: ${problems.slice(0, 3).join("; ")}`);
        const id = this.nextId("o");
        const obj = this.newObject(id, cmd.name ?? "Mesh", mesh, cmd.position, cmd.rotation, cmd.scale);
        return { changes: [this.insertChange(obj)], result: { id } };
      }
      case "object.delete": {
        const obj = this.object(cmd.id);
        // Remove animation tracks for the deleted object too ; undo restores the
        // exact previous clip objects, so tracks come back with the object.
        const clipChanges: Change[] = [];
        for (const clip of this.clips.values()) {
          if (!clip.tracks.some((t) => t.objectId === obj.id)) continue;
          const next = cloneClip(clip);
          next.tracks = next.tracks.filter((t) => t.objectId !== obj.id);
          clipChanges.push(this.replaceClip(clip, next));
        }
        const mirrorCopies = [...this.objects.values()].filter((o) => o.mirrorOf?.sourceId === obj.id);
        return {
          changes: [
            { undo: () => void this.objects.set(obj.id, obj), redo: () => void this.objects.delete(obj.id), bytes: meshBytes(obj.mesh) },
            ...mirrorCopies.map((copy) => ({
              undo: () => void this.objects.set(copy.id, copy),
              redo: () => void this.objects.delete(copy.id),
              bytes: meshBytes(copy.mesh),
            })),
            ...clipChanges,
          ],
        };
      }
      case "object.rename": {
        const obj = this.object(cmd.id);
        const prev = obj.name;
        return { changes: [{ undo: () => void (obj.name = prev), redo: () => void (obj.name = cmd.name) }] };
      }
      case "object.setVisible": {
        const obj = this.object(cmd.id);
        const prev = obj.visible;
        if ((prev !== false) === cmd.visible) return { changes: [], result: { visible: cmd.visible } };
        return {
          changes: [{ undo: () => void (obj.visible = prev), redo: () => void (obj.visible = cmd.visible ? undefined : false) }],
          result: { visible: cmd.visible },
        };
      }
      case "object.setLocked": {
        const obj = this.object(cmd.id);
        const prev = obj.locked;
        if (!!prev === cmd.locked) return { changes: [], result: { locked: cmd.locked } };
        return {
          changes: [{ undo: () => void (obj.locked = prev), redo: () => void (obj.locked = cmd.locked ? true : undefined) }],
          result: { locked: cmd.locked },
        };
      }
      case "object.duplicate": {
        // One object (id) or many (ids) in a single undo step, optionally
        // shifted by offset. group=true also copies every group whose
        // members are all being duplicated (partial groups are left alone,
        // so membership meaning never changes silently). Animation tracks
        // and live-mirror links are not copied.
        if ((cmd.id ? 1 : 0) + (cmd.ids?.length ? 1 : 0) !== 1) {
          throw new CommandError("duplicate needs exactly one of id or ids");
        }
        const sourceIds = [...new Set(cmd.ids?.length ? cmd.ids : [cmd.id!])]; // ids:[] beside id means id (agents emit leftover empty arrays)
        if (cmd.group) {
          const idSet = new Set(sourceIds);
          const copiedGroups = [...this.groups.values()].filter((g) => g.objectIds.length > 0 && g.objectIds.every((oid) => idSet.has(oid))).length;
          if (this.groups.size + copiedGroups > ENTITY_CAPS.groups) {
            throw new CommandError(`Scene limit reached: ${ENTITY_CAPS.groups} groups; delete some first`);
          }
        }
        const offset = cmd.offset ?? [0, 0, 0];
        const changes: Change[] = [];
        const idMap = new Map<string, string>();
        for (const sourceId of sourceIds) {
          const src = this.object(sourceId);
          const id = this.nextId("o");
          idMap.set(sourceId, id);
          const copy: SceneObject = {
            ...src,
            id,
            name: `${src.name} copy`,
            mesh: src.mesh.clone(),
            position: [src.position[0] + offset[0], src.position[1] + offset[1], src.position[2] + offset[2]],
            rotation: [...src.rotation],
            scale: [...src.scale],
            slots: [...src.slots],
            mirrorOf: undefined,
            visible: undefined,
            locked: undefined,
          };
          changes.push(this.insertChange(copy));
        }
        const groupIds: string[] = [];
        if (cmd.group) {
          for (const group of this.groups.values()) {
            if (group.objectIds.length === 0 || !group.objectIds.every((oid) => idMap.has(oid))) continue;
            const copy: Group = {
              id: this.nextId("g"),
              name: `${group.name} copy`,
              objectIds: group.objectIds.map((oid) => idMap.get(oid)!),
            };
            groupIds.push(copy.id);
            changes.push({ undo: () => void this.groups.delete(copy.id), redo: () => void this.groups.set(copy.id, copy) });
          }
        }
        const ids = sourceIds.map((sourceId) => idMap.get(sourceId)!);
        return { changes, result: { id: ids[0], ids, ...(cmd.group ? { groupIds } : {}) } };
      }
      case "object.mirror": {
        const src = this.object(cmd.id);
        if (cmd.live && cmd.apply) throw new CommandError("mirror live and apply are mutually exclusive");
        // Chained live mirrors lose the grandchild on delete+undo (only
        // direct copies are recorded), and apply-merge into a copy would be
        // overwritten by the next sync. A plain snapshot copy is fine.
        if (src.mirrorOf && cmd.live) throw new CommandError("Cannot make a live mirror of a live mirror copy; mirror the original source instead");
        if (src.mirrorOf && cmd.apply) throw new CommandError("Cannot merge a mirror into a live mirror copy; it follows its source");
        const axis = { x: 0, y: 1, z: 2 }[cmd.axis];
        const plane = cmd.plane ?? 0;
        if (cmd.apply) {
          // Merge the mirrored geometry into the source mesh (local space):
          // mirror in world space, then convert back through the inverse TRS.
          const mesh = src.mesh.clone();
          const base = mesh.positions.length;
          for (const p of src.mesh.positions) {
            const world = applyTransform(p, src.position, src.rotation, src.scale);
            world[axis] = 2 * plane - world[axis];
            let v: Vec3 = [world[0] - src.position[0], world[1] - src.position[1], world[2] - src.position[2]];
            v = rotateAroundAxis(v, [1, 0, 0], -src.rotation[0]);
            v = rotateAroundAxis(v, [0, 1, 0], -src.rotation[1]);
            v = rotateAroundAxis(v, [0, 0, 1], -src.rotation[2]);
            mesh.positions.push([v[0] / src.scale[0], v[1] / src.scale[1], v[2] / src.scale[2]]);
          }
          src.mesh.faces.forEach((face, f) => {
            mesh.faces.push(face.map((v) => base + v).reverse());
            mesh.materialIds.push(src.mesh.materialIds[f]);
            if (mesh.uvs && src.mesh.uvs) mesh.uvs.push(src.mesh.uvs[f].slice().reverse());
          });
          return { changes: [this.replaceMesh(src, mesh)], result: { id: src.id, applied: true } };
        }
        if (cmd.live) this.requireNotAnimated(src.id);
        const id = this.nextId("o");
        const position = [...src.position] as Vec3;
        position[axis] = 2 * plane - position[axis];
        const scale = [...src.scale] as Vec3;
        scale[axis] = -scale[axis];
        const rotation = [...src.rotation] as Vec3;
        for (let i = 0; i < 3; i++) if (i !== axis) rotation[i] = -rotation[i];
        const copy: SceneObject = {
          ...src, id, name: `${src.name} mirror`, mesh: src.mesh.clone(), position, rotation, scale,
          slots: [...src.slots],
          visible: undefined,
          locked: undefined,
          ...(cmd.live ? { mirrorOf: { sourceId: src.id, axis: cmd.axis, plane } } : { mirrorOf: undefined }),
        };
        return { changes: [this.insertChange(copy)], result: { id, ...(cmd.live ? { live: true } : {}) } };
      }
      case "object.placeOnSurface": {
        const obj = this.object(cmd.id);
        if (obj.mirrorOf) throw new CommandError("A live mirror copy follows its source; place the source or delete the copy first");
        const nLen = Math.hypot(cmd.normal[0], cmd.normal[1], cmd.normal[2]);
        if (!(nLen > 1e-9) || !cmd.point.every(Number.isFinite)) throw new CommandError("placeOnSurface needs a finite point and a non-zero normal");
        const n: Vec3 = [cmd.normal[0] / nLen, cmd.normal[1] / nLen, cmd.normal[2] / nLen];
        const offset = cmd.offset ?? 0;
        const position: Vec3 = [
          cmd.point[0] + n[0] * offset,
          cmd.point[1] + n[1] * offset,
          cmd.point[2] + n[2] * offset,
        ];
        const align = cmd.align ?? "y";
        const rotation = align === "none" ? obj.rotation : alignAxisToNormal(align === "y" ? [0, 1, 0] : [0, 0, 1], n);
        const prev = { p: obj.position, r: obj.rotation };
        return {
          changes: [{
            undo: () => { obj.position = prev.p; obj.rotation = prev.r; },
            redo: () => { obj.position = position; obj.rotation = rotation; },
          }],
          result: { position, rotation },
        };
      }

      case "object.boolean": {
        const a = this.object(cmd.id);
        const b = this.object(cmd.otherId);
        if (a.id === b.id) throw new CommandError("Boolean needs two different objects");
        if (a.mirrorOf || b.mirrorOf) throw new CommandError("Boolean cannot involve a live mirror copy; delete the copy or boolean its source");
        this.requireNotAnimated(a.id);
        this.requireNotAnimated(b.id);
        for (const o of [a, b]) {
          if (!isWatertight(o.mesh)) throw new CommandError(`Boolean needs closed solids: "${o.name}" is not watertight (open or non-manifold edges). Repair it first (facet_repair_mesh)`);
        }
        if (a.mesh.faceCount + b.mesh.faceCount > 30_000) throw new CommandError("Boolean input too large (over 30k faces combined); decimate first");
        const worldMesh = (o: SceneObject): EditMesh => {
          const mesh = o.mesh.clone();
          mesh.positions = mesh.positions.map((p) => applyTransform(p, o.position, o.rotation, o.scale));
          if (o.scale[0] * o.scale[1] * o.scale[2] < 0) mesh.faces = mesh.faces.map((f) => f.slice().reverse());
          return mesh;
        };
        const resultWorld = booleanMeshes(worldMesh(a), worldMesh(b), cmd.op, a.slots.length);
        if (resultWorld.faceCount === 0) throw new CommandError(`Boolean ${cmd.op} result is empty; no change made`);
        if (!isWatertight(resultWorld)) throw new CommandError("Boolean result was not watertight; no change made (try nudging one object slightly)");
        // Back into a's local space so a keeps its transform.
        const mesh = resultWorld;
        mesh.positions = mesh.positions.map((world) => {
          let v: Vec3 = [world[0] - a.position[0], world[1] - a.position[1], world[2] - a.position[2]];
          v = rotateAroundAxis(v, [1, 0, 0], -a.rotation[0]);
          v = rotateAroundAxis(v, [0, 1, 0], -a.rotation[1]);
          v = rotateAroundAxis(v, [0, 0, 1], -a.rotation[2]);
          return [v[0] / a.scale[0], v[1] / a.scale[1], v[2] / a.scale[2]] as Vec3;
        });
        if (a.scale[0] * a.scale[1] * a.scale[2] < 0) mesh.faces = mesh.faces.map((f) => f.slice().reverse());
        const prevSlots = a.slots;
        const nextSlots = [...a.slots, ...b.slots];
        const changes: Change[] = [
          this.replaceMesh(a, mesh),
          { undo: () => void (a.slots = prevSlots), redo: () => void (a.slots = nextSlots) },
        ];
        if (!cmd.keepOther) {
          changes.push({ undo: () => void this.objects.set(b.id, b), redo: () => void this.objects.delete(b.id), bytes: meshBytes(b.mesh) });
          for (const copy of [...this.objects.values()].filter((o) => o.mirrorOf?.sourceId === b.id)) {
            changes.push({ undo: () => void this.objects.set(copy.id, copy), redo: () => void this.objects.delete(copy.id), bytes: meshBytes(copy.mesh) });
          }
        }
        return { changes, result: { id: a.id, op: cmd.op, faceCount: mesh.faceCount, vertexCount: mesh.vertexCount } };
      }
      case "group.create": {
        const objectIds = [...new Set(cmd.objectIds)];
        for (const oid of objectIds) this.object(oid);
        const group: Group = { id: this.nextId("g"), name: cmd.name, objectIds };
        return {
          changes: [{ undo: () => void this.groups.delete(group.id), redo: () => void this.groups.set(group.id, group) }],
          result: { id: group.id },
        };
      }
      case "group.delete": {
        const group = this.groups.get(cmd.id);
        if (!group) throw new CommandError(`Unknown group "${cmd.id}"`);
        return { changes: [{ undo: () => void this.groups.set(group.id, group), redo: () => void this.groups.delete(group.id) }] };
      }
      case "group.setObjects": {
        const group = this.groups.get(cmd.id);
        if (!group) throw new CommandError(`Unknown group "${cmd.id}"`);
        const objectIds = [...new Set(cmd.objectIds)];
        for (const oid of objectIds) this.object(oid);
        const prev = { objectIds: group.objectIds, name: group.name };
        const next = { objectIds, name: cmd.name ?? group.name };
        return {
          changes: [{
            undo: () => { group.objectIds = prev.objectIds; group.name = prev.name; },
            redo: () => { group.objectIds = next.objectIds; group.name = next.name; },
          }],
        };
      }
      case "object.array": {
        const src = this.object(cmd.id);
        if ((cmd.count - 1) * src.mesh.positions.length > 2_000_000) throw new CommandError("Array too large: copies would exceed 2M vertices");
        const changes: Change[] = [];
        const ids: string[] = [];
        for (let i = 1; i < cmd.count; i++) {
          const id = this.nextId("o");
          ids.push(id);
          const copy: SceneObject = {
            ...src, id, name: `${src.name} ${i + 1}`, mesh: src.mesh.clone(),
            position: [src.position[0] + cmd.offset[0] * i, src.position[1] + cmd.offset[1] * i, src.position[2] + cmd.offset[2] * i],
            rotation: cmd.rotationStep ? [src.rotation[0] + cmd.rotationStep[0] * i, src.rotation[1] + cmd.rotationStep[1] * i, src.rotation[2] + cmd.rotationStep[2] * i] : [...src.rotation],
            scale: [...src.scale], slots: [...src.slots], mirrorOf: undefined,
          };
          changes.push(this.insertChange(copy));
        }
        return { changes, result: { ids } };
      }
      case "object.transform": {
        const obj = this.object(cmd.id);
        if (obj.mirrorOf) throw new CommandError("A live mirror copy follows its source; transform the source or delete the copy first");
        const prev = { p: obj.position, r: obj.rotation, s: obj.scale, o: obj.renderOrder ?? 0 };
        const next = { p: cmd.position ?? prev.p, r: cmd.rotation ?? prev.r, s: cmd.scale ?? prev.s, o: cmd.renderOrder ?? prev.o };
        return {
          changes: [
            {
              undo: () => {
                obj.position = prev.p;
                obj.rotation = prev.r;
                obj.scale = prev.s;
                obj.renderOrder = prev.o;
              },
              redo: () => {
                obj.position = next.p;
                obj.rotation = next.r;
                obj.scale = next.s;
                obj.renderOrder = next.o;
              },
            },
          ],
        };
      }

      case "object.setOrigin": {
        const obj = this.object(cmd.id);
        this.requireNotAnimated(obj.id);
        if (obj.mesh.vertexCount === 0) throw new CommandError("Object has no vertices");
        const min: Vec3 = [Infinity, Infinity, Infinity];
        const max: Vec3 = [-Infinity, -Infinity, -Infinity];
        for (const p of obj.mesh.positions) {
          for (let k = 0; k < 3; k++) {
            if (p[k] < min[k]) min[k] = p[k];
            if (p[k] > max[k]) max[k] = p[k];
          }
        }
        const o: Vec3 = [(min[0] + max[0]) / 2, cmd.origin === "bottom" ? min[1] : (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
        if (o[0] === 0 && o[1] === 0 && o[2] === 0) return { changes: [], result: { offset: o } };
        const next = obj.mesh.clone();
        next.positions = next.positions.map((p): Vec3 => [p[0] - o[0], p[1] - o[1], p[2] - o[2]]);
        // The old local point `o` becomes the new origin, so the object moves by R * (S * o).
        const w = mulVec(eulerMatrix(obj.rotation), [o[0] * obj.scale[0], o[1] * obj.scale[1], o[2] * obj.scale[2]]);
        const prevPos = obj.position;
        const nextPos: Vec3 = [prevPos[0] + w[0], prevPos[1] + w[1], prevPos[2] + w[2]];
        const meshChange = this.replaceMesh(obj, next);
        return {
          changes: [meshChange, { undo: () => void (obj.position = prevPos), redo: () => void (obj.position = nextPos) }],
          result: { offset: o },
        };
      }
      case "object.applyTransform": {
        const obj = this.object(cmd.id);
        this.requireNotAnimated(obj.id);
        const withRotation = cmd.includeRotation ?? true;
        const [sx, sy, sz] = obj.scale;
        const rotated = withRotation && (obj.rotation[0] !== 0 || obj.rotation[1] !== 0 || obj.rotation[2] !== 0);
        if (sx === 1 && sy === 1 && sz === 1 && !rotated) return { changes: [], result: { changed: false } };
        const m = rotated ? eulerMatrix(obj.rotation) : null;
        let next = obj.mesh.clone();
        next.positions = next.positions.map((p): Vec3 => {
          const s: Vec3 = [p[0] * sx, p[1] * sy, p[2] * sz];
          return m ? mulVec(m, s) : s;
        });
        const mirrored = (sx < 0 ? 1 : 0) + (sy < 0 ? 1 : 0) + (sz < 0 ? 1 : 0);
        if (mirrored % 2 === 1) next = flipFaces(next); // an odd number of negative axes reverses winding
        const prevS = obj.scale;
        const prevR = obj.rotation;
        const nextR: Vec3 = withRotation ? [0, 0, 0] : prevR;
        return {
          changes: [
            this.replaceMesh(obj, next),
            {
              undo: () => {
                obj.scale = prevS;
                obj.rotation = prevR;
              },
              redo: () => {
                obj.scale = [1, 1, 1];
                obj.rotation = nextR;
              },
            },
          ],
          result: { changed: true, flippedWinding: mirrored % 2 === 1 },
        };
      }

      case "mesh.extrude": {
        const obj = this.object(cmd.id);
        const { mesh, faces, sideFaces } = extrudeFaces(obj.mesh, cmd.faces, cmd.distance);
        return { changes: [this.replaceMesh(obj, mesh)], result: { ...this.selectResult(faces, cmd.includeSelectFaces, sideFaces), ...this.uvClearedResult(obj.mesh, mesh) } };
      }
      case "mesh.bevel": {
        const obj = this.object(cmd.id);
        const { mesh, faces, sideFaces } = bevelFaces(obj.mesh, cmd.faces, cmd.amount);
        return { changes: [this.replaceMesh(obj, mesh)], result: this.selectResult(faces, cmd.includeSelectFaces, sideFaces) };
      }
      case "mesh.bevelEdges": {
        const obj = this.object(cmd.id);
        let mesh: EditMesh;
        try {
          mesh = bevelEdges(obj.mesh, cmd.edges as [number, number][], cmd.width, cmd.segments ?? 1);
        } catch (e) {
          throw new CommandError(e instanceof Error ? e.message : String(e));
        }
        return { changes: [this.replaceMesh(obj, mesh)], result: { faces: mesh.faceCount, vertices: mesh.vertexCount } };
      }
      case "mesh.inset": {
        const obj = this.object(cmd.id);
        const { mesh, faces, sideFaces } = insetFaces(obj.mesh, cmd.faces, cmd.amount);
        return { changes: [this.replaceMesh(obj, mesh)], result: { ...this.selectResult(faces, cmd.includeSelectFaces, sideFaces), ...this.uvClearedResult(obj.mesh, mesh) } };
      }
      case "mesh.subdivide": {
        const obj = this.object(cmd.id);
        // Refuse before computing the exploded mesh, not after.
        // Exact: each selected n-gon becomes n faces (faces omitted = all).
        const selected = [...new Set(cmd.faces ?? obj.mesh.faces.map((_, i) => i))];
        const projected = cmd.smooth
          ? obj.mesh.faceCount * 4
          : obj.mesh.faceCount + selected.reduce((n, f) => n + Math.max(0, (obj.mesh.faces[f]?.length ?? 1) - 1), 0);
        // Vertices grow too (centre + edge midpoints per face). Smooth mode
        // processes the whole mesh regardless of cmd.faces, so count all.
        const counted = cmd.smooth ? obj.mesh.faces.map((_, i) => i) : selected;
        const projectedVerts = obj.mesh.vertexCount + counted.reduce((n, f) => n + 1 + (obj.mesh.faces[f]?.length ?? 0), 0);
        if (projected > 1_000_000 || projectedVerts > 1_000_000) {
          throw new CommandError(`Subdivide would exceed 1,000,000 faces/vertices (about ${projected.toLocaleString()} faces); decimate first`);
        }
        if (cmd.smooth) {
          const mesh = subdivideSmooth(obj.mesh);
          return { changes: [this.replaceMesh(obj, mesh)], result: this.uvClearedResult(obj.mesh, mesh) };
        }
        const { mesh, faces } = subdivideFaces(obj.mesh, cmd.faces);
        return { changes: [this.replaceMesh(obj, mesh)], result: { ...this.selectResult(faces, cmd.includeSelectFaces), ...this.uvClearedResult(obj.mesh, mesh) } };
      }
      case "mesh.loopCut": {
        const obj = this.object(cmd.id);
        const { mesh, faces } = loopCut(obj.mesh, cmd.edge, cmd.ratio ?? 0.5);
        return { changes: [this.replaceMesh(obj, mesh)], result: { ...this.selectResult(faces, cmd.includeSelectFaces), ...this.uvClearedResult(obj.mesh, mesh) } };
      }
      case "mesh.deleteFaces": {
        const obj = this.object(cmd.id);
        return { changes: [this.replaceMesh(obj, deleteFaces(obj.mesh, cmd.faces))] };
      }
      case "mesh.translateVertices": {
        const obj = this.object(cmd.id);
        for (const v of cmd.vertices) if (v >= obj.mesh.vertexCount) throw new CommandError(`Vertex ${v} out of range`);
        const next = obj.mesh.clone();
        translateVerticesInPlace(next, cmd.vertices, cmd.delta);
        return { changes: [this.replaceMesh(obj, next)] };
      }
      case "mesh.flipNormals": {
        const obj = this.object(cmd.id);
        return { changes: [this.replaceMesh(obj, flipFaces(obj.mesh, cmd.faces))] };
      }
      case "mesh.weld": {
        const obj = this.object(cmd.id);
        const mesh = weldVertices(obj.mesh, cmd.distance);
        const result = {
          verticesBefore: obj.mesh.vertexCount,
          verticesAfter: mesh.vertexCount,
          merged: obj.mesh.vertexCount - mesh.vertexCount,
          facesBefore: obj.mesh.faceCount,
          facesAfter: mesh.faceCount,
        };
        // Nothing merged or collapsed: no undo step for a no-op.
        if (result.merged === 0 && result.facesAfter === result.facesBefore) return { changes: [], result };
        return { changes: [this.replaceMesh(obj, mesh)], result };
      }
      case "mesh.repair": {
        const obj = this.object(cmd.id);
        const { id: _id, type: _type, ...options } = cmd;
        const { mesh, report } = repairMesh(obj.mesh, options);
        if (!report.changed) return { changes: [], result: report };
        return { changes: [this.replaceMesh(obj, mesh)], result: report };
      }
      case "mesh.decimate": {
        const obj = this.object(cmd.id);
        const res = decimateMesh(obj.mesh, { targetTriangles: cmd.targetTriangles, ratio: cmd.ratio, protectBoundary: cmd.protectBoundary });
        const changed = res.after.triangles !== res.before.triangles;
        const result = { before: res.before, after: res.after, reachedTarget: res.reachedTarget, ...(changed ? this.uvClearedResult(obj.mesh, res.mesh) : {}) };
        if (!changed) return { changes: [], result }; // already within budget
        return { changes: [this.replaceMesh(obj, res.mesh)], result };
      }
      case "mesh.proportionalTranslate": {
        const obj = this.object(cmd.id);
        for (const v of cmd.vertices) if (v >= obj.mesh.vertexCount) throw new CommandError(`Vertex ${v} out of range`);
        const next = obj.mesh.clone();
        const moved = proportionalTranslateInPlace(next, cmd.vertices, cmd.delta, cmd.radius, cmd.falloff ?? "smooth");
        const mask = cmd.mask ? this.applyMaskSpec(obj.mesh, next, cmd.mask) : undefined;
        return { changes: [this.replaceMesh(obj, next)], result: mask ? { moved, mask } : { moved } };
      }
      case "mesh.deform": {
        const obj = this.object(cmd.id);
        let next;
        try {
          next = deformMesh(obj.mesh, { kind: cmd.kind, axis: cmd.axis, amount: cmd.amount, direction: cmd.direction });
        } catch (e) {
          throw new CommandError(e instanceof Error ? e.message : String(e));
        }
        const mask = cmd.mask ? this.applyMaskSpec(obj.mesh, next, cmd.mask) : undefined;
        const result = mask ? { mask } : {};
        if (cmd.amount === 0 || next.positions.every((p, i) => p[0] === obj.mesh.positions[i][0] && p[1] === obj.mesh.positions[i][1] && p[2] === obj.mesh.positions[i][2])) {
          return { changes: [], result };
        }
        return { changes: [this.replaceMesh(obj, next)], result };
      }

      case "material.create": {
        const id = this.nextId("m");
        const material: Material = {
          id,
          name: cmd.name,
          baseColor: cmd.baseColor ?? [0.8, 0.8, 0.8, 1],
          metallic: cmd.metallic ?? 0,
          roughness: cmd.roughness ?? 0.5,
          emissive: cmd.emissive ?? [0, 0, 0],
          clearcoat: cmd.clearcoat ?? 0,
          transmission: cmd.transmission ?? 0,
          textureId: null,
        };
        return { changes: [{ undo: () => void this.materials.delete(id), redo: () => void this.materials.set(id, material) }], result: { id } };
      }
      case "material.update": {
        const m = this.material(cmd.id);
        const prev = { ...m };
        const next: Material = {
          ...m,
          name: cmd.name ?? m.name,
          baseColor: cmd.baseColor ?? m.baseColor,
          metallic: cmd.metallic ?? m.metallic,
          roughness: cmd.roughness ?? m.roughness,
          emissive: cmd.emissive ?? m.emissive,
          clearcoat: cmd.clearcoat ?? m.clearcoat ?? 0,
          transmission: cmd.transmission ?? m.transmission ?? 0,
        };
        return { changes: [{ undo: () => void Object.assign(m, prev), redo: () => void Object.assign(m, next) }] };
      }
      case "material.assign": {
        const obj = this.object(cmd.objectId);
        const mat = this.material(cmd.materialId);
        const prevSlots = obj.slots;
        const prevMesh = obj.mesh;
        // Textured material + no UVs = silently white. Generate UVs on the
        // same clone so assign + unwrap are one undo step.
        const unwrapped = mat.textureId ? this.autoUnwrapped(obj.mesh) : null;
        const next = unwrapped ?? obj.mesh.clone();
        const uvAutoUnwrapped = unwrapped ? [obj.id] : [];
        let slots = obj.slots;
        let slot = slots.indexOf(cmd.materialId);
        if (slot < 0) {
          slots = [...slots, cmd.materialId];
          slot = slots.length - 1;
        }
        const targets = cmd.faces ?? next.faces.map((_, i) => i);
        for (const f of targets) {
          if (f >= next.faceCount) throw new CommandError(`Face ${f} out of range`);
          next.materialIds[f] = slot;
        }
        return {
          changes: [
            {
              undo: () => {
                obj.slots = prevSlots;
                obj.mesh = prevMesh;
              },
              redo: () => {
                obj.slots = slots;
                obj.mesh = next;
              },
            },
          ],
          result: { uvAutoUnwrapped },
        };
      }
      case "material.setTexture": {
        const m = this.material(cmd.materialId);
        if (cmd.textureId !== null) this.texture(cmd.textureId);
        const prev = m.textureId;
        const changes: Change[] = [{ undo: () => void (m.textureId = prev), redo: () => void (m.textureId = cmd.textureId) }];
        const uvAutoUnwrapped: string[] = [];
        if (cmd.textureId !== null) {
          // Every object already wearing this material needs UVs or the new
          // texture renders white. Live-mirror copies derive mesh+slots from
          // their source, so unwrapping the source covers them.
          for (const obj of this.objects.values()) {
            if (obj.mirrorOf || !obj.slots.includes(cmd.materialId)) continue;
            const unwrapped = this.autoUnwrapped(obj.mesh);
            if (!unwrapped) continue;
            changes.push(this.replaceMesh(obj, unwrapped));
            uvAutoUnwrapped.push(obj.id);
          }
        }
        return { changes, result: { uvAutoUnwrapped } };
      }

      case "uv.unwrap": {
        const obj = this.object(cmd.id);
        const next = obj.mesh.clone();
        next.uvs =
          cmd.method === "box"
            ? unwrapBox(next, { margin: cmd.margin })
            : cmd.method === "planar"
              ? unwrapPlanar(next, cmd.axis ?? "y")
              : unwrapSmart(next, { margin: cmd.margin, angleLimitDeg: cmd.angleLimitDeg });
        return { changes: [this.replaceMesh(obj, next)] };
      }

      case "uv.pack": {
        const obj = this.object(cmd.id);
        if (!obj.mesh.uvs) throw new CommandError("Object has no UVs; run uv.unwrap first");
        const { uvs, islands, coverage, scale } = packUVs(obj.mesh, { margin: cmd.margin, rotate: cmd.rotate });
        const next = obj.mesh.clone();
        next.uvs = uvs;
        return { changes: [this.replaceMesh(obj, next)], result: { islands, coverage, scale } };
      }

      case "texture.create": {
        const id = this.nextId("t");
        const doc = new TextureDoc(cmd.width, cmd.height);
        doc.idPrefix = `${id}-`; // layer ids like "t1-l1": unique across textures 
        const layer = doc.addLayer("Background", cmd.fill ?? [255, 255, 255, 255]);
        if (cmd.checker) fillChecker(doc, layer.id);
        const entry = { name: cmd.name ?? `Texture ${id.slice(1)}`, doc };
        return {
          changes: [{ undo: () => void this.textures.delete(id), redo: () => void this.textures.set(id, entry) }],
          result: { id, layerId: layer.id },
        };
      }
      case "texture.paintStroke": {
        const { doc } = this.texture(cmd.textureId);
        const layerId = cmd.layerId ?? doc.layers[doc.layers.length - 1]?.id;
        if (!layerId) throw new CommandError("Texture has no layers");
        doc.getLayer(layerId); // throws RangeError for an unknown layer
        // Paint onto a scratch copy first so a failure cannot leave a half-painted layer.
        const layer = doc.getLayer(layerId);
        const backup = layer.pixels.slice();
        const clipUvs = cmd.objectId ? (this.objects.get(cmd.objectId)?.mesh.uvs ?? null) : null;
        const stroke = new StrokeSession(doc, layerId, { ...defaultBrush, ...stripUndefined(cmd.brush ?? {}) }, clipUvs);
        for (const p of cmd.points) stroke.addPoint(p);
        const patch = stroke.finish();
        layer.pixels.set(backup); // revert; the Change re-applies via patch
        return patchChange(doc, patch);
      }
      case "texture.fill": {
        const { doc } = this.texture(cmd.textureId);
        const layerId = cmd.layerId ?? doc.layers[doc.layers.length - 1]?.id;
        if (!layerId) throw new CommandError("Texture has no layers");
        const layer = doc.getLayer(layerId);
        const backup = layer.pixels.slice();
        const patch = fillLayer(doc, layerId, cmd.color);
        layer.pixels.set(backup);
        return patchChange(doc, patch);
      }

      case "texture.adjust": {
        const { doc } = this.texture(cmd.textureId);
        const layerId = cmd.layerId ?? doc.layers[doc.layers.length - 1]?.id;
        if (!layerId) throw new CommandError("Texture has no layers");
        const layer = doc.getLayer(layerId);
        const backup = layer.pixels.slice();
        const patch = adjustLayer(doc, layerId, cmd.op, cmd.amount); // validates before touching pixels
        layer.pixels.set(backup); // revert; the Change re-applies via patch
        return patchChange(doc, patch);
      }


      case "texture.addLayer": {
        const { doc } = this.texture(cmd.textureId);
        const layer = doc.addLayer(cmd.name, cmd.fill ?? [0, 0, 0, 0]);
        doc.layers.pop(); // Change re-applies; keep execute() side-effect free until redo
        doc.version++;
        return {
          changes: [{ undo: () => { doc.removeLayer(layer.id); }, redo: () => { doc.layers.push(layer); doc.version++; }, bytes: layer.pixels.length }],
          result: { layerId: layer.id },
        };
      }
      case "texture.deleteLayer": {
        const { doc } = this.texture(cmd.textureId);
        const index = doc.layers.findIndex((l) => l.id === cmd.layerId);
        if (index < 0) throw new CommandError(`Unknown layer "${cmd.layerId}"`);
        if (doc.layers.length <= 1) throw new CommandError("A texture needs at least one layer");
        const layer = doc.layers[index];
        return {
          changes: [{
            undo: () => { doc.layers.splice(index, 0, layer); doc.version++; },
            redo: () => { doc.removeLayer(layer.id); },
            bytes: layer.pixels.length,
          }],
        };
      }
      case "texture.moveLayer": {
        const { doc } = this.texture(cmd.textureId);
        const from = doc.layers.findIndex((l) => l.id === cmd.layerId);
        if (from < 0) throw new CommandError(`Unknown layer "${cmd.layerId}"`);
        const to = Math.max(0, Math.min(doc.layers.length - 1, cmd.toIndex));
        return {
          changes: [{
            undo: () => doc.moveLayer(cmd.layerId, from),
            redo: () => doc.moveLayer(cmd.layerId, to),
          }],
          result: { from, to },
        };
      }
      case "texture.updateLayer": {
        const { doc } = this.texture(cmd.textureId);
        const layer = doc.getLayer(cmd.layerId);
        const prev = { name: layer.name, visible: layer.visible, opacity: layer.opacity, blend: layer.blend };
        const next = {
          name: cmd.name ?? prev.name,
          visible: cmd.visible ?? prev.visible,
          opacity: cmd.opacity ?? prev.opacity,
          blend: cmd.blend ?? prev.blend,
        };
        const apply = (v: typeof prev) => { Object.assign(layer, v); doc.version++; };
        return { changes: [{ undo: () => apply(prev), redo: () => apply(next) }] };
      }
      case "texture.importImage": {
        const { doc } = this.texture(cmd.textureId);
        if (!cmd.pixels) throw new CommandError("texture.importImage needs pixels here; png/url are decoded by the MCP server (facet_texture_import_image)");
        if (cmd.width !== doc.width || cmd.height !== doc.height) {
          throw new CommandError(`Image is ${cmd.width}x${cmd.height} but the texture is ${doc.width}x${doc.height}; scale the image first`);
        }
        let bytes: Uint8Array;
        try { bytes = base64ToBytes(cmd.pixels); } catch { throw new CommandError("pixels is not valid base64"); }
        if (bytes.length !== doc.width * doc.height * 4) {
          throw new CommandError(`pixels must decode to ${doc.width * doc.height * 4} RGBA bytes, got ${bytes.length}`);
        }
        if (cmd.layerId) {
          const layer = doc.getLayer(cmd.layerId);
          const before = layer.pixels.slice();
          const after = new Uint8ClampedArray(bytes);
          const patch = makePatch(layer.id, before, after, doc.width, doc.height);
          return patchChange(doc, patch);
        }
        const layer = doc.addLayer(cmd.name ?? "Imported image");
        layer.pixels.set(bytes);
        doc.layers.pop();
        doc.version++;
        return {
          changes: [{ undo: () => { doc.removeLayer(layer.id); }, redo: () => { doc.layers.push(layer); doc.version++; }, bytes: layer.pixels.length }],
          result: { layerId: layer.id },
        };
      }
      case "sculpt.stroke": {
        const obj = this.object(cmd.id);
        const next = obj.mesh.clone();
        const session = new SculptSession(next);
        let touched = 0;
        for (const dab of cmd.dabs) {
          touched += session.applyDab(dab, cmd.brush);
          if (cmd.symmetry === "x" && Math.abs(dab.point[0]) > 1e-6) {
            touched += session.applyDab(
              { point: [-dab.point[0], dab.point[1], dab.point[2]], normal: [-dab.normal[0], dab.normal[1], dab.normal[2]] },
              cmd.brush,
            );
          }
        }
        const mask = cmd.mask ? this.applyMaskSpec(obj.mesh, next, cmd.mask) : undefined;
        return { changes: [this.replaceMesh(obj, next)], result: mask ? { touchedVertices: touched, mask } : { touchedVertices: touched } };
      }

      case "anim.createClip": {
        const id = this.nextId("c");
        // Default name reuses the smallest free "Clip N" (
        // delete/recreate jumped to Clip 7 because the name followed the
        // monotonic id counter). Ids stay monotonic/unique; only the
        // human name is recycled, and only when it is not taken.
        let defaultName = cmd.name;
        if (defaultName === undefined) {
          const taken = new Set([...this.clips.values()].map((c) => c.name));
          let n = 1;
          while (taken.has(`Clip ${n}`)) n++;
          defaultName = `Clip ${n}`;
        }
        const clip = createClip(id, defaultName, { duration: cmd.duration, fps: cmd.fps, loop: cmd.loop });
        return { changes: [{ undo: () => void this.clips.delete(id), redo: () => void this.clips.set(id, clip) }], result: { id } };
      }
      case "anim.deleteClip": {
        const clip = this.clip(cmd.id);
        return { changes: [{ undo: () => void this.clips.set(clip.id, clip), redo: () => void this.clips.delete(clip.id) }] };
      }
      case "anim.updateClip": {
        const prev = this.clip(cmd.id);
        const next = cloneClip(prev);
        if (cmd.name !== undefined) next.name = cmd.name;
        if (cmd.duration !== undefined) next.duration = cmd.duration;
        if (cmd.fps !== undefined) next.fps = cmd.fps;
        if (cmd.loop !== undefined) next.loop = cmd.loop;
        return { changes: [this.replaceClip(prev, next)] };
      }
      case "anim.setKey": {
        const prev = this.clip(cmd.clipId);
        this.object(cmd.objectId);
        if (cmd.channel === "scale" && cmd.value.some((v) => Math.abs(v) < 1e-6)) throw new CommandError("scale keyframe components must be non-zero");
        const next = cloneClip(prev);
        setKey(next, cmd.objectId, cmd.channel, cmd.time, cmd.value, cmd.interp, cmd.bezier);
        return { changes: [this.replaceClip(prev, next)] };
      }
      case "anim.setKeys": {
        const prev = this.clip(cmd.clipId);
        const next = cloneClip(prev);
        const dedup = new Map<string, (typeof cmd.keys)[number]>();
        for (const k of cmd.keys) dedup.set(`${k.objectId}|${k.channel}|${k.time}`, k);
        for (const k of dedup.values()) {
          this.object(k.objectId);
          if (k.channel === "scale" && k.value.some((v) => Math.abs(v) < 1e-6)) throw new CommandError("scale keyframe components must be non-zero");
          setKey(next, k.objectId, k.channel, k.time, k.value, k.interp);
        }
        return { changes: [this.replaceClip(prev, next)], result: { keys: dedup.size } };
      }
      case "anim.keyObject": {
        const prev = this.clip(cmd.clipId);
        const obj = this.object(cmd.objectId);
        const next = cloneClip(prev);
        const values: Record<Channel, Vec3> = { position: obj.position, rotation: obj.rotation, scale: obj.scale };
        const chans = cmd.channels ?? (["position", "rotation", "scale"] as Channel[]);
        for (const ch of chans) setKey(next, obj.id, ch, cmd.time, values[ch], cmd.interp);
        return { changes: [this.replaceClip(prev, next)], result: { channels: chans } };
      }
      case "anim.deleteKey": {
        const prev = this.clip(cmd.clipId);
        const next = cloneClip(prev);
        if (!removeKey(next, cmd.objectId, cmd.channel, cmd.time)) throw new CommandError("No keyframe at that time");
        return { changes: [this.replaceClip(prev, next)] };
      }
      case "anim.moveKey": {
        const prev = this.clip(cmd.clipId);
        const next = cloneClip(prev);
        if (!moveKey(next, cmd.objectId, cmd.channel, cmd.time, cmd.newTime)) throw new CommandError("No keyframe at that time");
        return { changes: [this.replaceClip(prev, next)] };
      }
      case "anim.setTime": {
        // Moves the playhead: not an undo step. Validation happens before anything is touched.
        const clip = this.clip(cmd.clipId);
        this.applyPose(clip, cmd.time);
        return { changes: [] };
      }
    }
  }

  private replaceClip(prev: Clip, next: Clip): Change {
    return { undo: () => void this.clips.set(prev.id, prev), redo: () => void this.clips.set(next.id, next) };
  }

  /**
   * Writes the clip's sampled pose into the animated objects' transforms. Not an undo step and
   * does not notify.
   */
  applyPose(clip: Clip, time: number): void {
    for (const [objectId, pose] of sampleClip(clip, time) as Map<string, Pose>) {
      const obj = this.objects.get(objectId);
      if (!obj || obj.mirrorOf || obj.locked) continue; // copies follow their source; locked objects never move
      if (pose.position) obj.position = pose.position;
      if (pose.rotation) obj.rotation = pose.rotation;
      if (pose.scale) obj.scale = pose.scale;
    }
    // Mirror copies follow the posed source (transform only; mesh/slots are
    // already synced and cloning them per preview frame would be wasteful).
    for (const obj of this.objects.values()) {
      if (!obj.mirrorOf) continue;
      const src = this.objects.get(obj.mirrorOf.sourceId);
      if (!src) continue;
      const axis = { x: 0, y: 1, z: 2 }[obj.mirrorOf.axis];
      const position = [...src.position] as Vec3;
      position[axis] = 2 * obj.mirrorOf.plane - position[axis];
      const scale = [...src.scale] as Vec3;
      scale[axis] = -scale[axis];
      const rotation = [...src.rotation] as Vec3;
      for (let i = 0; i < 3; i++) if (i !== axis) rotation[i] = -rotation[i];
      obj.position = position;
      obj.rotation = rotation;
      obj.scale = scale;
    }
  }

  /**
   * Playback/scrub helper: evaluates a clip locally (no command, no history, no `version`
   * bump, no notification). UIs redraw transforms themselves; commit with `anim.setTime`.
   */
  previewPose(clipId: string, time: number): void {
    this.applyPose(this.clip(clipId), time);
  }

  private newObject(id: string, name: string, mesh: EditMesh, position?: Vec3, rotation?: Vec3, scale?: Vec3): SceneObject {
    if (scale?.some((s) => s === 0)) throw new CommandError("scale components must be non-zero (a zero component collapses the object)");
    return {
      id, name, mesh,
      position: position ? [...position] : [0, 0, 0],
      rotation: rotation ? [...rotation] : [0, 0, 0],
      scale: scale ? [...scale] : [1, 1, 1],
      slots: [""],
    };
  }

  /** Result for topology ops that select their new faces; summary mode keeps agent responses small. */
  private selectResult(faces: number[], include?: boolean, sideFaces?: number[]): Record<string, unknown> {
    const out: Record<string, unknown> = include === false ? { selectFacesCount: faces.length } : { selectFaces: faces };
    if (sideFaces) {
      if (include === false) out.sideFacesCount = sideFaces.length;
      else out.sideFaces = sideFaces;
    }
    return out;
  }

  private insertChange(obj: SceneObject): Change {
    return {
      undo: () => void this.objects.delete(obj.id),
      redo: () => void this.objects.set(obj.id, obj),
      bytes: meshBytes(obj.mesh),
    };
  }

  // ------------------------------------------------------------------ import / export / inspect

  /**
   * Adds imported geometry (and its materials) as one undoable step. This is *not* a protocol
   * command: when a shared session is active, push the full document afterwards (a "load").
   */
  importObjects(imported: ImportedObject[]): string[] {
    const newMaterials = imported.reduce((n, i) => n + i.materials.length, 0);
    if (this.objects.size + imported.length > ENTITY_CAPS.objects) throw new CommandError(`Import would exceed ${ENTITY_CAPS.objects} objects; split it`);
    if (this.materials.size + newMaterials > ENTITY_CAPS.materials) throw new CommandError(`Import would exceed ${ENTITY_CAPS.materials} materials; split it`);
    // Validate everything before touching the document: a corrupt import
    // (NaN vertices, dangling face indices) must not enter the scene.
    for (const item of imported) {
      const problems = item.mesh.validate();
      if (problems.length > 0) throw new CommandError(`Invalid imported mesh "${item.name}": ${problems.slice(0, 3).join("; ")}`);
      for (const m of item.materials) {
        const nums = [...m.baseColor, m.metallic, m.roughness, ...(m.emissive ?? [])];
        if (!nums.every(Number.isFinite)) throw new CommandError(`Invalid imported material "${m.name}": non-finite value`);
      }
    }
    const ids: string[] = [];
    const changes: Change[] = [];
    for (const item of imported) {
      const slots: string[] = [""];
      const slotFor = item.materials.map((m) => {
        const id = this.nextId("m");
        const unit = (v: number) => Math.min(1, Math.max(0, v));
        const material: Material = {
          id,
          name: m.name,
          // Clamp to load()'s 0-1 contract: an out-of-range import must
          // not produce a file that is rejected when reopened.
          baseColor: m.baseColor.map(unit) as Material["baseColor"],
          metallic: unit(m.metallic),
          roughness: unit(m.roughness),
          emissive: (m.emissive ?? [0, 0, 0]).map(unit) as Material["emissive"],
          textureId: null,
        };
        changes.push({ undo: () => void this.materials.delete(id), redo: () => void this.materials.set(id, material) });
        slots.push(id);
        return slots.length - 1;
      });
      const mesh = item.mesh.clone();
      mesh.materialIds = mesh.materialIds.map((i) => slotFor[i] ?? 0);
      const id = this.nextId("o");
      const obj = this.newObject(id, item.name, mesh);
      obj.slots = slots;
      changes.push(this.insertChange(obj));
      ids.push(id);
    }
    for (const c of changes) c.redo();
    if (changes.length > 0) this.pushUndo(changes);
    this.notify();
    return ids;
  }

  /** Meshes baked to world space, with materials resolved (textures flattened to RGBA). */
  toExportObjects(objectIds?: string[], opts: { local?: boolean } = {}): ExportObject[] {
    const wanted = objectIds ? new Set(objectIds) : null;
    const out: ExportObject[] = [];
    // One flattened texture per textureId, shared by every slot/object using
    // it (boolean results repeat slots; identity matters for exporters that
    // group by texture, and flattening per slot wastes memory).
    const flattened = new Map<string, { name: string; width: number; height: number; pixels: Uint8ClampedArray }>();
    for (const obj of this.objects.values()) {
      if (obj.visible === false) continue; // hidden objects never export
      if (wanted && !wanted.has(obj.id)) continue;
      const mesh = obj.mesh.clone();
      const nonUniform = Math.abs(obj.scale[0]) !== Math.abs(obj.scale[1]) || Math.abs(obj.scale[1]) !== Math.abs(obj.scale[2]);
      const creaseGuide = !opts.local && nonUniform ? obj.mesh.clone() : undefined;
      if (!opts.local) mesh.positions = mesh.positions.map((p) => applyTransform(p, obj.position, obj.rotation, obj.scale));
      const flips = !opts.local && obj.scale.filter((s) => s < 0).length % 2 === 1;
      const final = flips ? new EditMesh(mesh.positions, mesh.faces.map((f) => f.slice().reverse()), mesh.materialIds, mesh.uvs?.map((f) => f.slice().reverse()) ?? null) : mesh;
      const materials = obj.slots.map((id): ExportMaterial | undefined => {
        const m = id ? this.materials.get(id) : undefined;
        if (!m) return undefined;
        const tex = m.textureId ? this.textures.get(m.textureId) : undefined;
        let texture = tex && m.textureId ? flattened.get(m.textureId) : undefined;
        if (tex && m.textureId && !texture) {
          texture = { name: tex.name, width: tex.doc.width, height: tex.doc.height, pixels: tex.doc.flatten() };
          flattened.set(m.textureId, texture);
        }
        return {
          name: m.name,
          baseColor: m.baseColor,
          metallic: m.metallic,
          roughness: m.roughness,
          emissive: m.emissive,
          transmission: m.transmission ?? 0,
          texture,
        };
      });
      out.push({
        name: obj.name,
        key: obj.id,
        mesh: final,
        ...(creaseGuide ? { creaseGuide } : {}),
        materials: materials.map((m) => m ?? undefined),
        ...(opts.local ? { local: { position: [...obj.position] as Vec3, rotation: eulerToQuaternion(obj.rotation), scale: [...obj.scale] as Vec3 } } : {}),
      });
    }
    return out;
  }

  /**
   * `clipId` (glb/gltf only) exports objects un-baked with the clip as a glTF animation.
   * Other formats have no animation, so they ignore it and bake the current pose.
   */
  exportAs(format: ExportFormat, opts: { objectIds?: string[]; baseName?: string; clipId?: string; rbxm?: RbxmExportOptions; obj?: { vertexColors?: boolean; scale?: number }; defaultMaterial?: boolean } = {}): ExportFile[] {
    const clip = opts.clipId !== undefined && (format === "glb" || format === "gltf") ? this.clip(opts.clipId) : undefined;
    // A clip with no keys on the objects actually exported must not switch the
    // export to un-baked nodes: it exports static and baked, as without a clip.
    // Empty meshes produce no glTF node, so their keys do not count either.
    const wanted = opts.objectIds ? new Set(opts.objectIds) : null;
    const exportedIds = new Set(
      [...this.objects.values()]
        .filter((o) => o.visible !== false && o.mesh.faceCount > 0 && (!wanted || wanted.has(o.id)))
        .map((o) => o.id),
    );
    // Bake only tracks that can appear in the file: exported, unlocked
    // objects (locked objects never move, in app or export), plus mirrored
    // tracks synthesized for live mirror copies of keyed sources so the
    // copy follows in the exported animation as it does in the app.
    const tracks = clip
      ? clip.tracks.flatMap((track) => {
          const src = this.objects.get(track.objectId);
          if (!src || src.locked || track.keys.length === 0) return [];
          const out = exportedIds.has(track.objectId) ? [track] : [];
          for (const copy of this.objects.values()) {
            if (copy.mirrorOf?.sourceId !== track.objectId || !exportedIds.has(copy.id)) continue;
            const axis = { x: 0, y: 1, z: 2 }[copy.mirrorOf.axis];
            const plane = copy.mirrorOf.plane;
            out.push({
              ...track,
              objectId: copy.id,
              keys: track.keys.map((k) => ({
                ...k,
                value: k.value.map((v, i) =>
                  track.channel === "position" && i === axis ? 2 * plane - v
                  : track.channel === "rotation" && i !== axis ? -v
                  : track.channel === "scale" && i === axis ? -v
                  : v,
                ) as Vec3,
              })),
            });
          }
          return out;
        })
      : [];
    const channels = clip
      ? bakeClip({ ...clip, tracks }).map((b) => ({
          objectKey: b.objectId,
          path: (b.channel === "position" ? "translation" : b.channel) as "translation" | "rotation" | "scale",
          times: b.times,
          values: b.values,
        }))
      : [];
    const withAnim = channels.length > 0;
    const objects = this.toExportObjects(opts.objectIds, { local: withAnim });
    // Objects without any material get the default so every exporter writes
    // the same look. The app menu passes defaultMaterial:false to preserve
    // its pre-1.3.1 output for material-less objects byte for byte.
    if (opts.defaultMaterial !== false) {
      for (const o of objects) {
        if (o.materials) o.materials = o.materials.map((m) => m ?? DEFAULT_MATERIAL);
      }
    }
    const animations: ExportAnimation[] | undefined = withAnim && clip ? [{ name: clip.name, channels }] : undefined;
    return exportScene(format, objects, { baseName: opts.baseName, animations, rbxm: opts.rbxm, obj: opts.obj });
  }

  /** Clip list, or one clip's keys (and its pose at `time`) for inspection by agents and UIs. */
  describeAnimation(clipId?: string, time?: number) {
    if (!clipId) {
      return [...this.clips.values()].map((c) => ({
        id: c.id,
        name: c.name,
        duration: c.duration,
        fps: c.fps,
        loop: c.loop,
        tracks: c.tracks.length,
        keys: c.tracks.reduce((n, t) => n + t.keys.length, 0),
      }));
    }
    const c = this.clip(clipId);
    const pose = time === undefined ? undefined : Object.fromEntries(sampleClip(c, time));
    return { ...c, ...(pose ? { time, pose } : {}) };
  }

  describe(): SceneSummary {
    return {
      objects: [...this.objects.values()].map((o) => ({
        id: o.id,
        name: o.name,
        vertexCount: o.mesh.vertexCount,
        faceCount: o.mesh.faceCount,
        bounds: o.mesh.bounds(),
        position: o.position,
        rotation: o.rotation,
        scale: o.scale,
        materials: o.slots.filter((s) => s !== ""),
        hasUVs: o.mesh.uvs !== null,
        ...(o.mirrorOf ? { mirrorOf: o.mirrorOf } : {}),
      })),
      materials: [...this.materials.values()],
      groups: [...this.groups.values()].map((g) => ({ ...g, objectIds: g.objectIds.filter((oid) => this.objects.has(oid)) })),
      textures: [...this.textures].map(([id, t]) => ({
        id,
        name: t.name,
        width: t.doc.width,
        height: t.doc.height,
        layers: t.doc.layers.map((l) => ({ id: l.id, name: l.name, visible: l.visible, opacity: l.opacity, blend: l.blend })),
      })),
    };
  }


  /** Groups with per-group statistics (member count, triangles, world bounds). */
  groupStats() {
    return [...this.groups.values()].map((g) => {
      const members = g.objectIds.map((oid) => this.objects.get(oid)).filter((o): o is SceneObject => !!o);
      let triangles = 0;
      let min: Vec3 | null = null;
      let max: Vec3 | null = null;
      for (const o of members) {
        for (const face of o.mesh.faces) triangles += Math.max(0, face.length - 2);
        const b = o.mesh.bounds();
        for (const corner of [
          [b.min[0], b.min[1], b.min[2]], [b.max[0], b.min[1], b.min[2]],
          [b.min[0], b.max[1], b.min[2]], [b.min[0], b.min[1], b.max[2]],
          [b.max[0], b.max[1], b.min[2]], [b.max[0], b.min[1], b.max[2]],
          [b.min[0], b.max[1], b.max[2]], [b.max[0], b.max[1], b.max[2]],
        ] as Vec3[]) {
          const w = applyTransform(corner, o.position, o.rotation, o.scale);
          if (!min || !max) { min = [...w] as Vec3; max = [...w] as Vec3; }
          else for (let i = 0; i < 3; i++) { min[i] = Math.min(min[i], w[i]); max[i] = Math.max(max[i], w[i]); }
        }
      }
      return { id: g.id, name: g.name, objectIds: members.map((o) => o.id), objectCount: members.length, triangles, bounds: min && max ? { min, max } : null };
    });
  }

  describeMesh(id: string, maxFaces = 500) {
    const obj = this.object(id);
    const faces = obj.mesh.faces.slice(0, maxFaces);
    return {
      id,
      vertexCount: obj.mesh.vertexCount,
      faceCount: obj.mesh.faceCount,
      truncated: obj.mesh.faceCount > faces.length,
      positions: obj.mesh.positions.map((p) => p.map((v) => Math.round(v * 1e5) / 1e5)),
      faces,
    };
  }

  // ------------------------------------------------------------------ serialization

  serialize(): string {
    const file: FacetFile = {
      format: FILE_FORMAT,
      version: FILE_VERSION,
      counters: { ...this.counters },
      objects: [...this.objects.values()].map((o) => ({
        id: o.id,
        name: o.name,
        mesh: o.mesh.toJSON(),
        position: o.position,
        rotation: o.rotation,
        scale: o.scale,
        slots: o.slots,
        ...(o.renderOrder ? { renderOrder: o.renderOrder } : {}),
        ...(o.mirrorOf ? { mirrorOf: o.mirrorOf } : {}),
        ...(o.visible === false ? { visible: false } : {}),
        ...(o.locked ? { locked: true } : {}),
      })),
      materials: [...this.materials.values()],
      textures: [...this.textures].map(([id, t]) => ({ id, name: t.name, doc: t.doc.toJSON() })),
      clips: [...this.clips.values()],
      groups: [...this.groups.values()],
    };
    return JSON.stringify(file);
  }

  /** Replaces the whole document (and clears history). Throws on malformed input. */
  load(text: string): void {
    const file = JSON.parse(text) as FacetFile;
    if (!file || typeof file !== "object" || file.format !== FILE_FORMAT) throw new Error("Not a Facet file");
    if (!Number.isInteger(file.version) || file.version < 1) throw new Error("Facet file has no valid version");
    if (file.version > FILE_VERSION) throw new Error(`Facet file version ${file.version} is newer than this app supports (${FILE_VERSION})`);
    for (const key of ["objects", "materials", "textures"] as const) {
      if (!Array.isArray(file[key])) throw new Error(`Facet file is corrupt: ${key} is not a list`);
    }
    if (file.clips !== undefined && !Array.isArray(file.clips)) throw new Error("Facet file is corrupt: clips is not a list");
    if (file.groups !== undefined && !Array.isArray(file.groups)) throw new Error("Facet file is corrupt: groups is not a list");
    // Count caps (1.3.0): generous for real scenes, fatal for crafted
    // files that would exhaust memory before any validation runs.
    const CAPS = ENTITY_CAPS;
    for (const key of Object.keys(CAPS) as (keyof typeof CAPS)[]) {
      const list = file[key] ?? [];
      if (list.length > CAPS[key]) throw new Error(`Facet file has too many ${key} (${list.length}, limit ${CAPS[key]})`);
    }

    // Build and validate everything into locals first; the live document
    // is only replaced once the whole file is known good (atomic load —
    // a corrupt file must never half-replace the current scene).
    const vec3ok = (v: unknown): v is [number, number, number] =>
      Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && Number.isFinite(n));
    const claim = (seen: Set<string>, id: unknown, kind: string): string => {
      if (typeof id !== "string" || id.length === 0) throw new Error(`Facet file is corrupt: ${kind} without a valid id`);
      if (seen.has(id)) throw new Error(`Facet file is corrupt: duplicate ${kind} id "${id}"`);
      seen.add(id);
      return id;
    };

    const objects = new Map<string, SceneObject>();
    const objectIds = new Set<string>();
    for (const o of file.objects) {
      const id = claim(objectIds, o.id, "object");
      if (!vec3ok(o.position) || !vec3ok(o.rotation) || !vec3ok(o.scale)) {
        throw new Error(`Object "${o.name}" is corrupt: invalid transform`);
      }
      if (!Array.isArray(o.slots) || !o.slots.every((x) => typeof x === "string")) {
        throw new Error(`Object "${o.name}" is corrupt: invalid material slots`);
      }
      const mesh = EditMesh.fromJSON(o.mesh);
      const problems = mesh.validate();
      if (problems.length > 0) throw new Error(`Object "${o.name}" is corrupt: ${problems[0]}`);
      if ((o.visible !== undefined && typeof o.visible !== "boolean") || (o.locked !== undefined && typeof o.locked !== "boolean")) {
        throw new Error(`Object "${o.name}" is corrupt: invalid visible/locked flag`);
      }
      objects.set(id, { id, name: o.name, mesh, position: o.position, rotation: o.rotation, scale: o.scale, slots: o.slots, renderOrder: o.renderOrder, mirrorOf: o.mirrorOf, visible: o.visible, locked: o.locked });
    }
    const textures = new Map<string, { name: string; doc: TextureDoc }>();
    const textureIds = new Set<string>();
    for (const t of file.textures) {
      const id = claim(textureIds, t.id, "texture");
      const doc = TextureDoc.fromJSON(t.doc);
      doc.idPrefix = `${id}-`;
      textures.set(id, { name: t.name, doc });
    }
    const materials = new Map<string, Material>();
    const materialIds = new Set<string>();
    const unit = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
    for (const m of file.materials) {
      const id = claim(materialIds, m.id, "material");
      // Material fields were trusted blindly (1.3.0): a crafted file
      // could carry NaN-ish/string values straight into the renderer.
      const bad =
        typeof m.name !== "string" ||
        !Array.isArray(m.baseColor) || m.baseColor.length !== 4 || !m.baseColor.every(unit) ||
        !unit(m.metallic) || !unit(m.roughness) ||
        (m.emissive !== undefined && (!vec3ok(m.emissive) || m.emissive.some((n) => n < 0))) ||
        (m.clearcoat !== undefined && !unit(m.clearcoat)) ||
        (m.transmission !== undefined && !unit(m.transmission)) ||
        (m.textureId !== undefined && m.textureId !== null && typeof m.textureId !== "string");
      if (bad) throw new Error(`Material "${m.name}" is corrupt: invalid material fields`);
      // Older files may omit emissive/textureId; a dangling textureId
      // degrades to no texture instead of rejecting the whole file.
      materials.set(id, { ...m, emissive: (m.emissive ?? [0, 0, 0]).map((n) => Math.min(1, n)) as [number, number, number], textureId: m.textureId && textures.has(m.textureId) ? m.textureId : null });
    }
    const groups = new Map<string, Group>();
    const groupIds = new Set<string>();
    for (const g of file.groups ?? []) {
      const id = claim(groupIds, g.id, "group");
      if (!Array.isArray(g.objectIds) || !g.objectIds.every((x) => typeof x === "string")) {
        throw new Error(`Group "${g.name}" is corrupt: invalid member list`);
      }
      groups.set(id, { id, name: g.name, objectIds: [...g.objectIds] });
    }
    const clips = new Map<string, Clip>();
    const clipIds = new Set<string>();
    for (const c of file.clips ?? []) {
      claim(clipIds, c.id, "clip");
      const problems = validateClip(c);
      if (problems.length > 0) throw new Error(`Clip "${c.name}" is corrupt: ${problems[0]}`);
      clips.set(c.id, c);
    }
    // Counters: trust the file only where it cannot collide with loaded
    // ids; otherwise derive from the highest numeric suffix present.
    const derive = (ids: Set<string>, prefix: string, claimed: unknown): number => {
      let max = 0;
      for (const id of ids) {
        const m = new RegExp(`^${prefix}(\\d+)$`).exec(id);
        if (m) max = Math.max(max, Number(m[1]));
      }
      const c = typeof claimed === "number" && Number.isInteger(claimed) && claimed >= 0 ? claimed : 0;
      return Math.max(c, max);
    };
    const raw = (file.counters ?? {}) as Record<string, unknown>;
    // Preserve the file's counter keys/order (round-trip stability), only
    // raising values that would collide with loaded ids.
    const counters: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "number" && Number.isInteger(v) && v >= 0) counters[k] = v;
    }
    const floors: [string, Set<string>][] = [["o", objectIds], ["m", materialIds], ["t", textureIds], ["g", groupIds], ["c", new Set(clips.keys())]];
    for (const [prefix, ids] of floors) {
      if (ids.size > 0 || prefix in counters) counters[prefix] = derive(ids, prefix, raw[prefix]);
    }

    this.objects = objects;
    this.groups = groups;
    this.clips = clips;
    this.materials = materials;
    this.textures = textures;
    this.counters = counters;
    this.undoStack = [];
    this.redoStack = [];
    this.syncMirrors();
    this.notify();
  }

  static fromText(text: string): FacetDocument {
    const doc = new FacetDocument();
    doc.load(text);
    return doc;
  }

  clear(): void {
    this.load(new FacetDocument().serialize());
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function patchChange(doc: TextureDoc, patch: TexturePatch | null): Handled {
  if (!patch) return { changes: [] };
  return {
    changes: [
      {
        undo: () => applyPatch(doc, patch, "undo"),
        redo: () => applyPatch(doc, patch, "redo"),
        bytes: patch.before.byteLength + patch.after.byteLength,
      },
    ],
  };
}
