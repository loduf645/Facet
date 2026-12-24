import { distance, sub, dot, scale, add, normalize, rotateAroundAxis, type EditMesh, type Vec3 } from "@facet/core";
import { applyTransform } from "@facet/engine";
import { SculptSession } from "@facet/sculpt";
import { StrokeSession, defaultBrush, seamBridgeWorthIt, uvSeamBreakNeeded } from "@facet/texture";
import { activeClip, keySelected } from "./anim";
import { app, edgeKeyOf, run, runBatch, select, selectedObject, setActiveDrag, toast, emit, undo } from "./state";
import type { Command } from "@facet/protocol";
import { decideGesture, type Drag, type Hit, type Viewport, type ViewportHooks } from "./viewport";

function diagonal(mesh: EditMesh): number {
  const { min, max } = mesh.bounds();
  return Math.max(Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]), 1e-3);
}

/** Brush radius in object-local units; the slider is a fraction of the object's size. */
export function sculptRadius(mesh: EditMesh): number {
  return app.sculpt.radius * diagonal(mesh) * 0.35;
}

function nearestEdge(mesh: EditMesh, face: number, p: Vec3): [number, number] {
  const corners = mesh.faces[face];
  let best: [number, number] = [corners[0], corners[1]];
  let bestD = Infinity;
  for (let i = 0; i < corners.length; i++) {
    const a = corners[i];
    const b = corners[(i + 1) % corners.length];
    const pa = mesh.positions[a];
    const ab = sub(mesh.positions[b], pa);
    const t = Math.min(1, Math.max(0, dot(sub(p, pa), ab) / Math.max(dot(ab, ab), 1e-12)));
    const d = distance(p, add(pa, scale(ab, t)));
    if (d < bestD) {
      bestD = d;
      best = [a, b];
    }
  }
  return best;
}

/**
 * Makes sure the selected object has a material with a paintable texture; returns its ids.
 * Called lazily on the first stroke / Fill / Adjust — never just for opening the Paint tab,
 * so browsing tabs cannot change the model. Setup is ONE undo step, and an existing
 * material keeps its colour/metallic/roughness: the texture is filled with the material's
 * current colour and the material colour becomes white, so the model looks unchanged.
 */
export function ensurePaintTarget(): { textureId: string; layerId: string } | null {
  const obj = selectedObject();
  if (!obj) return null;
  for (const slotId of obj.slots) {
    const mat = slotId ? app.doc.materials.get(slotId) : undefined;
    const tex = mat?.textureId ? app.doc.textures.get(mat.textureId) : undefined;
    // A texture with zero layers (corrupt/hand-edited file) has no paint
    // target; fall through and create a fresh one instead of crashing.
    if (mat?.textureId && tex && tex.doc.layers.length > 0) {
      const active = app.paint.layerId && tex.doc.layers.some((l) => l.id === app.paint.layerId)
        ? app.paint.layerId
        : tex.doc.layers[tex.doc.layers.length - 1].id;
      return { textureId: mat.textureId, layerId: active };
    }
  }
  const existing = obj.slots.map((s) => (s ? app.doc.materials.get(s) : undefined)).find(Boolean);
  const fill: [number, number, number, number] = existing
    ? [Math.round(existing.baseColor[0] * 255), Math.round(existing.baseColor[1] * 255), Math.round(existing.baseColor[2] * 255), 255]
    : [185, 190, 200, 255]; // viewport default colour, so the model does not change shade
  const cmds: Command[] = [];
  if (!obj.mesh.uvs) cmds.push({ type: "uv.unwrap", id: obj.id, method: "smart" });
  const texIndex = cmds.length;
  cmds.push({ type: "texture.create", name: `${obj.name} paint`, width: 1024, height: 1024, fill });
  if (existing) {
    cmds.push({ type: "material.setTexture", materialId: existing.id, textureId: `$${texIndex}.id` });
    cmds.push({ type: "material.update", id: existing.id, baseColor: [1, 1, 1, existing.baseColor[3]] });
  } else {
    const matIndex = cmds.length;
    cmds.push({ type: "material.create", name: `${obj.name} paint`, baseColor: [1, 1, 1, 1], roughness: 0.6 });
    cmds.push({ type: "material.setTexture", materialId: `$${matIndex}.id`, textureId: `$${texIndex}.id` });
    cmds.push({ type: "material.assign", objectId: obj.id, materialId: `$${matIndex}.id` });
  }
  const res = runBatch(cmds);
  if (!res.ok) return null;
  const { id: textureId, layerId } = res.results[texIndex] as { id: string; layerId: string };
  toast("Paint layer added — Undo removes it");
  return { textureId, layerId };
}

/**
 * Sets the selected object's base colour, creating+assigning a material lazily
 * when the object still uses the default one — picking a colour in the Material
 * sheet must not require a separate "Create material" tap first. Creation and
 * assignment are ONE undo step; an existing material is updated in place.
 */
export function applyBaseColor(rgb: [number, number, number], faces?: number[]): boolean {
  const obj = selectedObject();
  if (!obj) return false;
  const baseColor: [number, number, number, number] = [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, 1];
  const existing = obj.slots.map((s) => (s ? app.doc.materials.get(s) : undefined)).find(Boolean);
  if (existing) {
    return run({ type: "material.update", id: existing.id, baseColor: [...baseColor.slice(0, 3), existing.baseColor[3]] as [number, number, number, number] }).ok;
  }
  return runBatch([
    { type: "material.create", name: `${obj.name} material`, baseColor, roughness: 0.6 },
    { type: "material.assign", objectId: obj.id, materialId: "$0.id", faces },
  ]).ok;
}

/** World-space point + normal for a hit on an object (place-on-surface target). */
export function hitWorld(hit: Hit, obj: { position: Vec3; rotation: Vec3; scale: Vec3 }): { point: Vec3; normal: Vec3 } {
  const point = applyTransform(hit.localPoint, obj.position, obj.rotation, obj.scale);
  // Normal matrix for TRS: R * (n / scale), same rotation order as applyTransform.
  let n: Vec3 = [
    hit.localNormal[0] / (obj.scale[0] || 1),
    hit.localNormal[1] / (obj.scale[1] || 1),
    hit.localNormal[2] / (obj.scale[2] || 1),
  ];
  n = rotateAroundAxis(n, [0, 0, 1], obj.rotation[2]);
  n = rotateAroundAxis(n, [0, 1, 0], obj.rotation[1]);
  n = rotateAroundAxis(n, [1, 0, 0], obj.rotation[0]);
  return { point, normal: normalize(n) };
}

export function createHooks(getViewport: () => Viewport): ViewportHooks {
  return {
    pointerDown(x, y, hit) {
      const vp = getViewport();
      const obj = selectedObject();
      if (!obj || !hit || hit.objectId !== obj.id) return null;
      // Same arbitration table as the viewport (edge strip / hold-then-drag
      // orbit is decided there before this hook is called).
      const action = decideGesture({ pointerCount: 1, hitSelected: true, mode: app.mode, moveTool: app.moveTool, edgeDistancePx: Infinity });
      if (action === "move") return moveDrag(vp, obj.id, x, y);
      if (action === "sculpt") return sculptDrag(vp, obj.id, hit);
      if (action === "paint") return paintDrag(vp, obj.id, hit, x, y);
      return null;
    },

    tap(_x, _y, hit) {
      // Place on surface: the next tap on another object's surface is the
      // target. Empty-space taps keep it armed (orbiting to find the spot
      // must not cancel); tapping the object itself explains, not places.
      if (app.placeTargetId) {
        const placing = app.doc.objects.get(app.placeTargetId);
        if (!placing) {
          app.placeTargetId = null;
        } else if (!hit) {
          toast(`Tap a surface to place "${placing.name}" on it`);
          return;
        } else if (hit.objectId === placing.id) {
          toast("Tap a different object's surface", "error");
          return;
        } else {
          const target = app.doc.objects.get(hit.objectId);
          app.placeTargetId = null;
          if (target) {
            const { point, normal } = hitWorld(hit, target);
            // Offset so the object's underside rests on the surface instead
            // of its origin: align maps local +Y to the normal, so lift by
            // the origin-to-bottom distance (centre-origin primitives used
            // to sink half-way in).
            const minY = Math.min(...placing.mesh.positions.map((p) => p[1]));
            const offset = Math.max(0, -minY * placing.scale[1]);
            if (run({ type: "object.placeOnSurface", id: placing.id, point, normal, offset }).ok) {
              select(placing.id);
              toast(`Placed "${placing.name}" on "${target.name}" — Undo moves it back`, "info", { actionLabel: "Undo", onAction: undo });
            }
          }
          emit();
          return;
        }
      }
      const selected = app.selectedObject;
      if (app.mode === "object" && app.multiSelectMode) {
        if (!hit) { select(null); return; }
        if (!selected) { select(hit.objectId); return; }
        if (hit.objectId === selected) {
          const [next, ...rest] = [...app.multiSelected];
          app.selectedObject = next ?? null;
          app.multiSelected = new Set(rest);
        } else if (app.multiSelected.has(hit.objectId)) app.multiSelected.delete(hit.objectId);
        else app.multiSelected.add(hit.objectId);
        app.selectedFaces = new Set();
        app.selectedEdges = new Set();
        emit();
        return;
      }
      if (app.mode === "edit" && app.loopCutTool && hit && hit.objectId === selected) {
        const obj = selectedObject()!;
        const edge = nearestEdge(obj.mesh, hit.face, hit.localPoint);
        app.loopCutTool = false;
        run({ type: "mesh.loopCut", id: obj.id, edge, ratio: 0.5 });
        return;
      }
      if (!hit) {
        if (app.mode === "object" || app.mode === "animate") select(null);
        else if (app.mode === "edit" && (app.selectedFaces.size > 0 || app.selectedEdges.size > 0)) {
          app.selectedFaces = new Set();
          app.selectedEdges = new Set();
          emit();
        }
        return;
      }
      if (hit.objectId !== selected) {
        select(hit.objectId);
        return;
      }
      if (app.mode === "edit" && app.selectKind === "edge") {
        const obj = selectedObject()!;
        const [a, b] = nearestEdge(obj.mesh, hit.face, hit.localPoint);
        const edges = new Set(app.selectedEdges);
        const key = edgeKeyOf(a, b);
        if (!edges.delete(key)) edges.add(key);
        app.selectedEdges = edges;
        emit();
      } else if (app.mode === "edit") {
        const faces = new Set(app.selectedFaces);
        if (!faces.delete(hit.face)) faces.add(hit.face);
        app.selectedFaces = faces;
        emit();
      }
    },
  };
}

let autoKeyToastShown = false;
function moveDrag(vp: Viewport, id: string, x: number, y: number): Drag | null {
  const node = vp.objectNode(id);
  if (!node) return null;
  const startPos = node.position.clone();
  const start = vp.screenToPlane(x, y, startPos);
  if (!start) return null;
  let latest = startPos.clone();
  setActiveDrag({ objectId: id, kind: "move" });
  return {
    move(mx, my) {
      const p = vp.screenToPlane(mx, my, startPos);
      if (!p) return;
      latest = startPos.clone().add(p.sub(start));
      node.position.copy(latest);
      vp.requestRender();
    },
    end() {
      if (latest.distanceTo(startPos) >= 1e-6) {
        run({ type: "object.transform", id, position: [latest.x, latest.y, latest.z] });
        if (app.mode === "animate" && app.anim.autoKey && activeClip()) {
          keySelected(["position"]);
          if (!autoKeyToastShown) {
            autoKeyToastShown = true;
            toast(`Keyframe added at ${app.anim.time.toFixed(2)}s — Auto-key is on`);
          }
        }
      }
      setActiveDrag(null);
    },
    cancel() {
      node.position.copy(startPos);
      vp.requestRender();
      setActiveDrag(null);
    },
  };
}

function sculptDrag(vp: Viewport, id: string, first: Hit): Drag | null {
  const obj = app.doc.objects.get(id);
  if (!obj) return null;
  const original = obj.mesh.positions.map((p) => [p[0], p[1], p[2]] as Vec3);
  const session = new SculptSession(obj.mesh);
  const radius = sculptRadius(obj.mesh);
  const brush = { type: app.sculpt.type, radius, strength: app.sculpt.strength, invert: app.sculpt.invert };
  const symmetry = app.sculpt.symmetry; // captured at drag start: preview and commit must agree
  const dabs: { point: Vec3; normal: Vec3 }[] = [];
  let last: Vec3 | null = null;
  let frameQueued = false;

  const dab = (hit: Hit) => {
    if (last && distance(last, hit.localPoint) < radius * 0.25) return;
    last = hit.localPoint;
    const d = { point: hit.localPoint, normal: hit.localNormal };
    dabs.push(d);
    session.applyDab(d, brush);
    if (symmetry && Math.abs(d.point[0]) > 1e-6) {
      session.applyDab({ point: [-d.point[0], d.point[1], d.point[2]], normal: [-d.normal[0], d.normal[1], d.normal[2]] }, brush);
    }
    if (!frameQueued) {
      frameQueued = true;
      requestAnimationFrame(() => {
        frameQueued = false;
        // In-place position/normal attribute update; no BufferGeometry or
        // material rebuild per frame (audit 6.6).
        vp.refreshObjectGeometry(id);
      });
    }
  };
  dab(first);
  setActiveDrag({ objectId: id, kind: "sculpt" });

  const restore = () => {
    obj.mesh.positions = original.map((p) => [p[0], p[1], p[2]] as Vec3);
  };
  return {
    move(x, y) {
      const hit = vp.pick(x, y);
      if (hit && hit.objectId === id) dab(hit);
    },
    end() {
      restore();
      // Local gesture strokes can exceed the 300-dab command cap :
      // chunk them, but commit as ONE undo step / sync op  —
      // a long stroke used to need one Undo tap per 300 dabs.
      const cmds: Command[] = [];
      for (let i = 0; i < dabs.length; i += 300) {
        cmds.push({ type: "sculpt.stroke", id, dabs: dabs.slice(i, i + 300), brush, ...(symmetry ? { symmetry: "x" as const } : {}) });
      }
      if (cmds.length === 1) run(cmds[0]);
      else if (cmds.length > 1) runBatch(cmds);
      if (dabs.length === 0) vp.refreshObjectGeometry(id);
      setActiveDrag(null);
    },
    cancel() {
      restore();
      vp.refreshObjectGeometry(id);
      setActiveDrag(null);
    },
  };
}

function paintDrag(vp: Viewport, id: string, first: Hit, x: number, y: number): Drag | null {
  // When the mesh already has UVs but the hit carries none, re-pick BEFORE
  // ensurePaintTarget creates a texture/material — a stroke that cannot
  // start must not leave an undo step behind .
  if (!first.uv && app.doc.objects.get(id)?.mesh.uvs) {
    const repicked = vp.pick(x, y);
    if (repicked && repicked.objectId === id && repicked.uv) first = repicked;
    else {
      toast("This object has no UVs. Use Unwrap first.", "error");
      return null;
    }
  }
  const target = ensurePaintTarget();
  if (!target) return null;
  // ensurePaintTarget may have just unwrapped UVs; the original hit predates
  // that and has no uv, so re-pick instead of failing the first stroke.
  if (!first.uv) {
    const repicked = vp.pick(x, y);
    if (repicked && repicked.objectId === id && repicked.uv) first = repicked;
  }
  const tex = app.doc.textures.get(target.textureId);
  if (!tex) return null;
  const doc = tex.doc;
  const brush = {
    ...defaultBrush,
    size: app.paint.size,
    hardness: app.paint.hardness,
    opacity: app.paint.opacity,
    color: app.paint.color,
    mode: app.paint.erase ? ("erase" as const) : ("paint" as const),
  };
  const clipUvs = app.doc.objects.get(id)?.mesh.uvs ?? null;
  let stroke = new StrokeSession(doc, target.layerId, brush, clipUvs);
  let points: { u: number; v: number; break?: boolean; face?: number }[] = [];
  // The paintStroke schema caps points at 5000; a long stroke (edge-riding
  // subdivision adds several points per event) used to blow past it, the
  // commit was rejected after revert(), and the whole stroke vanished.
  // Commit in segments instead: revert live pixels, replay the segment
  // through the engine, start a fresh session on the committed pixels.
  // A very long stroke becomes a few Undo steps, never a total loss.
  const SEGMENT_POINTS = 4000;
  const flushSegment = () => {
    if (points.length === 0) return;
    stroke.revert();
    run({
      type: "texture.paintStroke",
      textureId: target.textureId,
      objectId: id,
      layerId: target.layerId,
      points,
      brush: { size: brush.size, hardness: brush.hardness, opacity: brush.opacity, color: brush.color, mode: brush.mode, spacing: brush.spacing },
    });
    points = [];
    stroke = new StrokeSession(doc, target.layerId, brush, clipUvs);
    vp.refreshObjectTexture(id);
  };
  let queued = false;
  // Last painted face/UV, for the seam test: crossing to a face whose UV
  // island sits elsewhere must lift the pen, or the brush interpolates a
  // stray line across the texture (every cube edge is a UV seam).
  let lastHit: { face: number; uv: [number, number] } | null = null;
  let penGap = false; // finger left the object (or hit another) mid-stroke
  // Last UV painted on each face this stroke. Riding an edge alternates
  // faces per pointer event; without bridging back to a face's last UV,
  // each seam break is an isolated dab and the edge line comes out dotted.
  const faceUv = new Map<number, [number, number]>();

  const add = (hit: Hit) => {
    if (!hit.uv) return;
    const mesh = app.doc.objects.get(id)?.mesh;
    const seam =
      lastHit !== null &&
      mesh !== undefined &&
      uvSeamBreakNeeded({
        faces: mesh.faces,
        uvs: mesh.uvs,
        prevFace: lastHit.face,
        nextFace: hit.face,
        prevUv: lastHit.uv,
        nextUv: hit.uv,
        brushSizePx: brush.size,
        textureWidth: doc.width,
        textureHeight: doc.height,
      });
    if (penGap || seam) {
      const prevOnFace = faceUv.get(hit.face);
      if (prevOnFace && seamBridgeWorthIt(prevOnFace, hit.uv, brush.size, doc.width, doc.height, penGap && !seam ? 1 : 4)) {
        const bridge = { u: prevOnFace[0], v: prevOnFace[1], break: true, face: hit.face };
        points.push(bridge);
        stroke.addPoint(bridge);
        const p = { u: hit.uv[0], v: hit.uv[1], face: hit.face };
        points.push(p);
        stroke.addPoint(p);
        penGap = false;
        lastHit = { face: hit.face, uv: hit.uv };
        faceUv.set(hit.face, hit.uv);
        queueRefresh();
        if (points.length >= SEGMENT_POINTS) flushSegment();
        return;
      }
    }
    const p = { u: hit.uv[0], v: hit.uv[1], face: hit.face, ...(penGap || seam ? { break: true } : {}) };
    penGap = false;
    lastHit = { face: hit.face, uv: hit.uv };
    faceUv.set(hit.face, hit.uv);
    points.push(p);
    stroke.addPoint(p);
    queueRefresh();
    if (points.length >= SEGMENT_POINTS) flushSegment();
  };
  const queueRefresh = () => {
    if (!queued) {
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        // Paint changes pixels only: update the GPU texture in place, never
        // rebuild geometry/material/overlay per frame (audit 6.2).
        vp.refreshObjectTexture(id);
      });
    }
  };
  if (!first.uv) {
    toast("This object has no UVs. Use Unwrap first.", "error");
    return null;
  }
  add(first);
  setActiveDrag({ objectId: id, kind: "paint" });
  let lastScreen = { x, y };

  return {
    move(x, y) {
      const hit = vp.pick(x, y);
      const onObject = hit && hit.objectId === id && hit.uv ? hit : null;
      // A seam break stamps only the landing point, discarding the whole
      // in-flight segment — with sparse pointer events that left unpainted
      // strips along edges and wedges at corners. When the face changes
      // (or the finger leaves) over a long screen jump, sample the segment
      // in between so each face gets its share of points up to the edge.
      // Inserted hits go through add() into points, so engine replay of the
      // committed stroke stays identical (it never re-picks).
      const dist = Math.hypot(x - lastScreen.x, y - lastScreen.y);
      const faceChanged = onObject !== null && lastHit !== null && onObject.face !== lastHit.face;
      if (dist > 10 && (faceChanged || (onObject === null && lastHit !== null))) {
        const steps = Math.min(8, Math.ceil(dist / 10));
        for (let i = 1; i < steps; i++) {
          const mid = vp.pick(lastScreen.x + ((x - lastScreen.x) * i) / steps, lastScreen.y + ((y - lastScreen.y) * i) / steps);
          if (mid && mid.objectId === id && mid.uv) add(mid);
          else if (lastHit) penGap = true;
        }
      }
      lastScreen = { x, y };
      if (onObject) add(onObject);
      else if (lastHit) penGap = true; // re-entry starts a new segment, not a line across the gap
    },
    end() {
      // Commit the final segment through the engine (see flushSegment).
      flushSegment();
      vp.refreshObjectTexture(id);
      setActiveDrag(null);
    },
    cancel() {
      stroke.revert();
      vp.refreshObjectTexture(id);
      setActiveDrag(null);
    },
  };
}

