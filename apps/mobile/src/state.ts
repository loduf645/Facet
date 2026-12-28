import { FacetDocument } from "@facet/engine";
import type { Command, Operation } from "@facet/protocol";
import type { ExecuteResult } from "@facet/engine";
import type { SyncClient } from "./sync";

export type Mode = "object" | "edit" | "sculpt" | "paint" | "animate";
export type SculptKind = "draw" | "smooth" | "inflate" | "flatten" | "pinch";

export interface AppState {
  doc: FacetDocument;
  mode: Mode;
  selectedObject: string | null;
  /** Extra objects in a multi-selection (primary is selectedObject). */
  multiSelected: Set<string>;
  /** Object-mode taps toggle multi-selection instead of replacing it. */
  multiSelectMode: boolean;
  selectedFaces: Set<number>;
  /** Edit-mode component selection: faces, edges ("min:max" pairs), or points. */
  selectKind: "face" | "edge" | "vertex";
  selectedEdges: Set<string>;
  selectedVertices: Set<number>;
  /** Vertex drag axis lock, in world axes. */
  vertexAxis: "free" | "x" | "y" | "z";
  /** Proportional vertex drag: radius is a fraction of the object diagonal. */
  proportional: { on: boolean; radius: number };
  moveTool: boolean;
  /** Object-move axis lock, in world axes. */
  moveAxis: "free" | "x" | "y" | "z";
  /** Grid snap for object move: primary object lands on step multiples. */
  snap: { on: boolean; step: number };
  /** True while an MCP preview pose is on the doc; autosave must skip it. */
  transientPose: boolean;
  loopCutTool: boolean;
  /** Edit-mode box selection armed: next drag draws a selection rectangle. */
  boxSelect: boolean;
  /** Object waiting for a surface tap (Place on surface), or null. */
  placeTargetId: string | null;
  /** Fraction of the object's size used by extrude / inset. */
  amount: number;
  sculpt: { type: SculptKind; radius: number; strength: number; invert: boolean; symmetry: boolean };
  paint: { color: [number, number, number]; size: number; hardness: number; opacity: number; erase: boolean; layerId: string | null; picking: boolean };
  anim: { clipId: string | null; time: number; playing: boolean; autoKey: boolean };
  sync: SyncClient | null;
  /** Active sculpt/paint/move gesture mutating the doc outside execute() . */
  activeDrag: { objectId: string; kind: "sculpt" | "paint" | "move" | "vertex" } | null;
}

export const app: AppState = {
  doc: new FacetDocument(),
  mode: "object",
  selectedObject: null,
  multiSelected: new Set(),
  multiSelectMode: false,
  selectedFaces: new Set(),
  selectKind: "face",
  selectedEdges: new Set(),
  selectedVertices: new Set(),
  vertexAxis: "free",
  proportional: { on: false, radius: 0.35 },
  moveTool: true,
  moveAxis: "free",
  snap: { on: false, step: (() => { try { const v = Number(localStorage.getItem("facet.snapStep")); return [0.1, 0.25, 0.5, 1].includes(v) ? v : 0.25; } catch { return 0.25; } })() },
  loopCutTool: false,
  boxSelect: false,
  placeTargetId: null,
  amount: 0.25,
  sculpt: { type: "draw", radius: 0.3, strength: 0.5, invert: false, symmetry: false },
  paint: { color: [230, 60, 60], size: 48, hardness: 0.7, opacity: 1, erase: false, layerId: null, picking: false },
  anim: { clipId: null, time: 0, playing: false, autoKey: true },
  sync: null,
  activeDrag: null,
  transientPose: false,
};

const dragEndListeners = new Set<() => void>();
export const onDragEnd = (fn: () => void): (() => void) => (dragEndListeners.add(fn), () => dragEndListeners.delete(fn));
export function setActiveDrag(drag: AppState["activeDrag"]): void {
  app.activeDrag = drag;
  if (!drag) for (const fn of dragEndListeners) fn();
}

type Listener = () => void;
const listeners = new Set<Listener>();
export const onChange = (fn: Listener): (() => void) => (listeners.add(fn), () => listeners.delete(fn));
export function emit(): void {
  for (const fn of listeners) fn();
}

/** Lightweight "transforms changed" signal for scrubbing/playback (no full UI rebuild). */
const poseListeners = new Set<Listener>();
export const onPose = (fn: Listener): (() => void) => (poseListeners.add(fn), () => poseListeners.delete(fn));
export function emitPose(): void {
  for (const fn of poseListeners) fn();
}

export interface ToastOptions {
  /** Label for a tappable action on the toast (e.g. "Undo" after a delete). */
  actionLabel?: string;
  onAction?: () => void;
  /** Override how long the toast stays (long warnings need more than 2.6s). */
  durationMs?: number;
}
let toastHandler: (message: string, kind?: "info" | "error", opts?: ToastOptions) => void = () => {};
export const setToastHandler = (fn: typeof toastHandler) => (toastHandler = fn);
export const toast = (message: string, kind: "info" | "error" = "info", opts?: ToastOptions) => toastHandler(message, kind, opts);

/** Engine errors are precise but terse; translate the ones users actually hit. */
export function friendlyError(error: string): string {
  if (/^Unknown (object|material|texture|clip) /.test(error)) return "That item no longer exists — it may have been deleted or replaced.";
  if (/out of range/.test(error)) return "That selection no longer matches the model. Select again and retry.";
  if (/^mesh\.faces: /.test(error) || /: Required$/.test(error)) return "That edit could not be applied to this model.";
  return error;
}

export function selectedObject() {
  return app.selectedObject ? (app.doc.objects.get(app.selectedObject) ?? null) : null;
}

/** All selected object ids, primary first, stale ids dropped. */
export function selectedIds(): string[] {
  const ids = app.selectedObject ? [app.selectedObject, ...app.multiSelected] : [...app.multiSelected];
  return [...new Set(ids)].filter((id) => app.doc.objects.has(id));
}

export function select(id: string | null): void {
  app.selectedObject = id;
  app.multiSelected = new Set();
  app.selectedFaces = new Set();
  app.selectedEdges = new Set();
  app.selectedVertices = new Set();
  emit();
}

export function edgeKeyOf(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/** Applies a command locally (optimistic) and forwards it to the shared session. */
export function run(cmd: Command): ExecuteResult {
  const res = app.doc.execute(cmd);
  if (!res.ok) {
    toast(friendlyError(res.error), "error");
    return res;
  }
  app.sync?.sendOp({ kind: "cmd", cmd });
  const result = res.result as { selectFaces?: number[]; uvCleared?: boolean } | undefined;
  if (result?.uvCleared) toast("UVs were cleared by this edit — texture won't show until you Unwrap again", "error");
  if (result?.selectFaces) {
    app.selectedFaces = new Set(result.selectFaces);
    app.selectedEdges = new Set();
    app.selectedVertices = new Set();
  }
  else if (
    cmd.type.startsWith("mesh.") &&
    cmd.type !== "mesh.translateVertices" &&
    cmd.type !== "mesh.proportionalTranslate"
  ) {
    // Topology may have renumbered vertices: a kept index would point at a
    // different point. Pure vertex moves keep the selection for the next drag.
    app.selectedFaces = new Set();
    app.selectedEdges = new Set();
    app.selectedVertices = new Set();
  }
  validateSelection();
  emit();
  return res;
}

/** Applies commands as ONE undo step (and one sync op). "$<i>.id" refs resolve like the engine batch. */
export function runBatch(cmds: Command[]): { ok: true; results: unknown[] } | { ok: false; error: string; index: number } {
  const res = app.doc.executeBatch(cmds);
  if (!res.ok) {
    toast(friendlyError(res.error), "error");
    return res;
  }
  app.sync?.sendOp({ kind: "batch", cmds });
  validateSelection();
  emit();
  return res;
}

export function undo(): void {
  if (app.activeDrag) return toast("Finish the current gesture before undo", "error");
  if (!app.doc.undo()) return;
  app.sync?.sendOp({ kind: "undo" } satisfies Operation);
  app.selectedFaces = new Set();
  app.selectedEdges = new Set();
  app.selectedVertices = new Set();
  validateSelection();
  emit();
}

export function redo(): void {
  if (app.activeDrag) return toast("Finish the current gesture before redo", "error");
  if (!app.doc.redo()) return;
  app.sync?.sendOp({ kind: "redo" } satisfies Operation);
  app.selectedFaces = new Set();
  app.selectedEdges = new Set();
  app.selectedVertices = new Set();
  validateSelection();
  emit();
}

/** Drops selections that no longer exist (after undo, deletes, remote edits or reloads). */
export function validateSelection(): void {
  const obj = selectedObject();
  for (const id of app.multiSelected) if (!app.doc.objects.has(id) || id === app.selectedObject) app.multiSelected.delete(id);
  if (!obj) {
    app.selectedObject = null;
    app.selectedFaces = new Set();
    app.selectedEdges = new Set();
    app.selectedVertices = new Set();
    return;
  }
  for (const v of app.selectedVertices) if (v >= obj.mesh.vertexCount) app.selectedVertices.delete(v);
  for (const f of app.selectedFaces) if (f >= obj.mesh.faceCount) app.selectedFaces.delete(f);
  for (const e of app.selectedEdges) {
    const [a, b] = e.split(":").map(Number);
    if (!(a < obj.mesh.vertexCount && b < obj.mesh.vertexCount)) app.selectedEdges.delete(e);
  }
}

/**
 * Clears interaction state that points into the previous scene. Object ids
 * restart per project, so a stale Place target / multi-select / animation
 * clip can silently act on a different object that happens to share the id.
 * `full` is for wholesale scene replacement (open/new/download-by-choice);
 * routine session reloads keep selection and animation, only dropping the
 * armed one-shot tools.
 */
export function resetTransientState(full = false): void {
  app.transientPose = false; // a stuck preview flag must never kill autosave for the session
  app.placeTargetId = null;
  app.loopCutTool = false;
  app.boxSelect = false;
  if (full) {
    app.multiSelectMode = false;
    app.multiSelected = new Set();
    app.selectedFaces = new Set();
    app.selectedEdges = new Set();
    app.selectedVertices = new Set();
    app.paint.layerId = null;
    app.anim.playing = false;
    app.anim.clipId = null;
    app.anim.time = 0;
  }
  validateSelection();
}

/** Call after a change that is not a protocol command (open file, import, new project). */
export function documentReplaced(): void {
  resetTransientState(true);
  emit();
  void app.sync?.uploadDocument();
}
