import { distance, sub, dot, scale, add, normalize, proportionalWeights, rotateAroundAxis, type EditMesh, type Vec3 } from "@facet/core";
import { applyTransform } from "@facet/engine";
import { SculptSession } from "@facet/sculpt";
import { StrokeSession, defaultBrush, seamBridgeWorthIt, uvSeamBreakNeeded } from "@facet/texture";
import { activeClip, keySelected } from "./anim";
import { app, edgeKeyOf, run, runBatch, select, selectedIds, selectedObject, setActiveDrag, toast, emit, undo } from "./state";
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

/**
 * Albedo colour under a hit: painted texture pixel (composited layers,
 * multiplied by material colour like the renderer) or the material base
 * colour, or the viewport default. Not the shaded screen pixel, so the
 * picked colour paints back the same.
 */
export function sampleHitColor(hit: Hit): [number, number, number] | null {
  const obj = app.doc.objects.get(hit.objectId);
  if (!obj) return null;
  const slot = obj.mesh.materialIds[hit.face] ?? 0;
  const matId = obj.slots[slot];
  const mat = matId ? app.doc.materials.get(matId) : undefined;
  if (!mat) return [185, 190, 200];
  const base: [number, number, number] = [
    Math.round(mat.baseColor[0] * 255),
    Math.round(mat.baseColor[1] * 255),
    Math.round(mat.baseColor[2] * 255),
  ];
  const tex = mat.textureId ? app.doc.textures.get(mat.textureId) : undefined;
  if (!tex || !hit.uv) return base;
  const { width, height } = tex.doc;
  const px = Math.min(width - 1, Math.max(0, Math.floor(hit.uv[0] * width)));
  const py = Math.min(height - 1, Math.max(0, Math.floor((1 - hit.uv[1]) * height)));
  const flat = tex.doc.flatten();
  const i = (py * width + px) * 4;
  const alpha = flat[i + 3] / 255;
  return [0, 1, 2].map((k) =>
    Math.round((flat[i + k] * alpha + 255 * (1 - alpha)) * (base[k] / 255)),
  ) as [number, number, number];
}

export function createHooks(getViewport: () => Viewport): ViewportHooks {
  return {
    pointerDown(x, y, hit) {
      const vp = getViewport();
      const obj = selectedObject();
      if (!obj) return null;
      if (app.mode === "paint" && app.paint.picking) return null; // tap samples, drag orbits
      if (app.mode === "edit" && app.boxSelect) return boxDrag(vp, obj.id, x, y);
      if (obj.locked && hit?.objectId === obj.id) {
        toast(`"${obj.name}" is locked — unlock it in Menu → Objects`, "error");
        return null;
      }
      if (app.mode === "edit" && app.selectKind === "vertex") return vertexDrag(vp, obj.id, x, y, hit);
      if (!hit || hit.objectId !== obj.id) return null;
      // Same arbitration table as the viewport (edge strip / hold-then-drag
      // orbit is decided there before this hook is called).
      const action = decideGesture({ pointerCount: 1, hitSelected: true, mode: app.mode, moveTool: app.moveTool, edgeDistancePx: Infinity });
      if (action === "move") return moveDrag(vp, obj.id, x, y);
      if (action === "sculpt") return sculptDrag(vp, obj.id, hit);
      if (action === "paint") return paintDrag(vp, obj.id, hit, x, y);
      return null;
    },

    tap(x, y, hit) {
      if (app.mode === "paint" && app.paint.picking) {
        app.paint.picking = false;
        const rgb = hit ? sampleHitColor(hit) : null;
        if (rgb) {
          app.paint.color = rgb;
          app.paint.erase = false;
          const hex = rgb.map((c) => c.toString(16).padStart(2, "0")).join("").toUpperCase();
          toast(`Picked #${hex}`);
        } else {
          toast("No colour picked — tap the model surface", "error");
        }
        emit();
        return;
      }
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
        // Object/Animate: tap empty deselects. Edit: a missed tap must not
        // wipe a face/edge selection built tap by tap -- Clear is explicit.
        if (app.mode === "object" || app.mode === "animate") select(null);
        return;
      }
      if (hit.objectId !== selected) {
        const target = app.doc.objects.get(hit.objectId);
        if (target?.locked) {
          toast(`"${target.name}" is locked — unlock it in Menu → Objects`, "error");
          return;
        }
        select(hit.objectId);
        return;
      }
      if (app.mode === "edit" && app.selectKind === "vertex") {
        const v = getViewport().pickVertex(x, y, hit);
        if (v === null) return; // missed every point: keep the selection
        const vertices = new Set(app.selectedVertices);
        if (!vertices.delete(v)) vertices.add(v);
        app.selectedVertices = vertices;
        emit();
      } else if (app.mode === "edit" && app.selectKind === "edge") {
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

/**
 * Axis-lock + grid-snap for an object-move delta (world space). Snap lands
 * the primary object's position on step multiples; the whole multi-selection
 * shares the adjusted delta so relative placement never changes.
 */
export function constrainMoveDelta(
  from: Vec3,
  delta: Vec3,
  axis: "free" | "x" | "y" | "z",
  snapStep: number | null,
): Vec3 {
  const out: Vec3 = [...delta] as Vec3;
  if (axis !== "free") {
    const i = { x: 0, y: 1, z: 2 }[axis];
    for (let k = 0; k < 3; k++) if (k !== i) out[k] = 0;
  }
  if (snapStep && snapStep > 0) {
    for (let k = 0; k < 3; k++) {
      if (axis !== "free" && k !== { x: 0, y: 1, z: 2 }[axis]) continue;
      out[k] = Math.round((from[k] + out[k]) / snapStep) * snapStep - from[k];
    }
  }
  return out;
}
function moveDrag(vp: Viewport, id: string, x: number, y: number): Drag | null {
  const node = vp.objectNode(id);
  if (!node) return null;
  const startPos = node.position.clone();
  const start = vp.screenToPlane(x, y, startPos);
  if (!start) return null;
  // Multi-selection drags together (Object mode): every selected object
  // previews by the same delta and commits as ONE batch = one Undo.
  // Live-mirror copies are excluded: they follow their source, and the
  // engine rejects direct transforms on them (which would fail the batch).
  const ids = app.mode === "object"
    ? selectedIds().filter((oid) => !app.doc.objects.get(oid)?.mirrorOf)
    : [id];
  const movers = (ids.includes(id) ? ids : [id])
    .map((oid) => ({ oid, node: vp.objectNode(oid), from: vp.objectNode(oid)?.position.clone() }))
    .filter((m): m is { oid: string; node: NonNullable<typeof m.node>; from: NonNullable<typeof m.from> } => !!m.node && !!m.from);
  let delta = startPos.clone().sub(startPos); // zero vector, same type
  setActiveDrag({ objectId: id, kind: "move" });
  return {
    move(mx, my) {
      const p = vp.screenToPlane(mx, my, startPos);
      if (!p) return;
      const raw = p.sub(start);
      const constrained = constrainMoveDelta(
        [startPos.x, startPos.y, startPos.z],
        [raw.x, raw.y, raw.z],
        app.mode === "animate" ? "free" : app.moveAxis,
        app.mode === "animate" || !app.snap.on ? null : app.snap.step,
      );
      delta = raw.set(constrained[0], constrained[1], constrained[2]);
      for (const m of movers) m.node.position.copy(m.from).add(delta);
      vp.refreshSelectionBoxes();
      vp.requestRender();
    },
    end() {
      if (delta.length() >= 1e-6) {
        const cmds: Command[] = movers.map((m) => {
          const to = m.from.clone().add(delta);
          return { type: "object.transform", id: m.oid, position: [to.x, to.y, to.z] as [number, number, number] };
        });
        if (cmds.length === 1) run(cmds[0]);
        else runBatch(cmds);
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
      for (const m of movers) m.node.position.copy(m.from);
      vp.refreshSelectionBoxes();
      vp.requestRender();
      setActiveDrag(null);
    },
  };
}


/**
 * World-space drag delta -> object-local delta. Axis lock applies in world
 * axes (the gizmo axes the user sees), then the delta is un-rotated
 * (forward is Rz, then Ry, then Rx) and un-scaled.
 */
export function worldDeltaToLocal(
  delta: Vec3,
  rotation: Vec3,
  objectScale: Vec3,
  axis: "free" | "x" | "y" | "z",
): Vec3 {
  let d: Vec3 = [...delta] as Vec3;
  if (axis !== "free") {
    const i = { x: 0, y: 1, z: 2 }[axis];
    d = [0, 0, 0];
    d[i] = delta[i];
  }
  d = rotateAroundAxis(d, [1, 0, 0], -rotation[0]);
  d = rotateAroundAxis(d, [0, 1, 0], -rotation[1]);
  d = rotateAroundAxis(d, [0, 0, 1], -rotation[2]);
  return [d[0] / (objectScale[0] || 1), d[1] / (objectScale[1] || 1), d[2] / (objectScale[2] || 1)];
}

function vertexDrag(vp: Viewport, id: string, x: number, y: number, hit: Hit | null): Drag | null {
  const obj = app.doc.objects.get(id);
  if (!obj) return null;
  const grabbed = vp.pickVertex(x, y, hit);
  if (grabbed === null) return null; // not on a point: the drag orbits
  if (obj.mirrorOf) {
    toast("This is a live mirror copy — edit the source object's points", "error");
    return null;
  }
  // Grabbing an unselected point moves just it; grabbing a selected point
  // moves the whole selection. Either way the preview is positions-only
  // and the commit is ONE command = one Undo (sculpt pattern).
  const wasSelected = app.selectedVertices.has(grabbed);
  const prevSelection = app.selectedVertices;
  if (!wasSelected) {
    app.selectedVertices = new Set([grabbed]);
    emit();
  }
  const selected = [...app.selectedVertices];
  const original = obj.mesh.positions.map((p) => [p[0], p[1], p[2]] as Vec3);
  const axis = app.vertexAxis;
  const soft = app.proportional.on;
  const radius = Math.max(1e-6, app.proportional.radius * diagonal(obj.mesh));
  const weights = soft ? proportionalWeights(obj.mesh, selected, radius, "smooth") : null;
  const anchor = vp.worldPoint(id, original[grabbed]);
  if (!anchor) return null;
  const start = vp.screenToPlane(x, y, anchor);
  if (!start) return null;
  let localDelta: Vec3 = [0, 0, 0];
  let moved = false;
  setActiveDrag({ objectId: id, kind: "vertex" });

  const restore = () => {
    obj.mesh.positions = original.map((p) => [p[0], p[1], p[2]] as Vec3);
  };
  const preview = () => {
    if (weights) {
      for (let i = 0; i < original.length; i++) {
        const w = weights[i];
        if (w <= 0) continue;
        const o = original[i];
        obj.mesh.positions[i] = [o[0] + localDelta[0] * w, o[1] + localDelta[1] * w, o[2] + localDelta[2] * w];
      }
    } else {
      for (const i of selected) {
        const o = original[i];
        obj.mesh.positions[i] = [o[0] + localDelta[0], o[1] + localDelta[1], o[2] + localDelta[2]];
      }
    }
    vp.refreshObjectGeometry(id);
    vp.syncVertexOverlay();
    vp.requestRender();
  };
  return {
    move(mx, my) {
      const p = vp.screenToPlane(mx, my, anchor);
      if (!p) return;
      const world = p.sub(start);
      localDelta = worldDeltaToLocal([world.x, world.y, world.z], obj.rotation, obj.scale, axis);
      if (Math.hypot(...localDelta) > 1e-9) moved = true;
      preview();
    },
    end() {
      restore();
      if (moved && Math.hypot(...localDelta) >= 1e-9) {
        const res = soft
          ? run({ type: "mesh.proportionalTranslate", id, vertices: selected, delta: localDelta, radius, falloff: "smooth" })
          : run({ type: "mesh.translateVertices", id, vertices: selected, delta: localDelta });
        if (!res.ok) {
          vp.refreshObjectGeometry(id);
          vp.syncVertexOverlay();
        }
      } else {
        // A tap (no drag): grabbing an unselected point selected it at
        // pointerdown; tapping a selected point toggles it off.
        if (wasSelected) {
          const next = new Set(app.selectedVertices);
          next.delete(grabbed);
          app.selectedVertices = next;
          emit();
        }
        vp.refreshObjectGeometry(id);
        vp.syncVertexOverlay();
      }
      setActiveDrag(null);
    },
    cancel() {
      // Long-press orbit / second finger: preview and grab-selection undo.
      restore();
      if (!wasSelected) {
        app.selectedVertices = prevSelection;
        emit();
      }
      vp.refreshObjectGeometry(id);
      vp.syncVertexOverlay();
      setActiveDrag(null);
    },
  };
}


/**
 * Box selection (Edit): drag a rectangle, everything whose centre/point
 * falls inside joins the current selection (Clear is explicit, like tap
 * selection). One-shot: the tool disarms after use or cancel so a later
 * orbit drag never surprises. Back-side components inside the rectangle
 * are included, matching Blender's default box select.
 */
export function insideBox(
  points: { x: number; y: number; behind: boolean }[],
  box: { left: number; top: number; right: number; bottom: number },
): number[] {
  const out: number[] = [];
  points.forEach((p, i) => {
    if (!p.behind && p.x >= box.left && p.x <= box.right && p.y >= box.top && p.y <= box.bottom) out.push(i);
  });
  return out;
}

function boxDrag(vp: Viewport, id: string, x: number, y: number): Drag | null {
  const obj = app.doc.objects.get(id);
  if (!obj) return null;
  const el = document.createElement("div");
  el.style.cssText =
    "position:fixed;z-index:30;pointer-events:none;border:1.5px solid #59d0ff;background:rgba(89,208,255,.14);border-radius:4px;";
  document.body.append(el);
  let cur = { x, y };
  const draw = () => {
    const left = Math.min(x, cur.x);
    const top = Math.min(y, cur.y);
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.style.width = `${Math.abs(cur.x - x)}px`;
    el.style.height = `${Math.abs(cur.y - y)}px`;
  };
  draw();
  setActiveDrag({ objectId: id, kind: "move" });
  const finish = (commit: boolean) => {
    el.remove();
    app.boxSelect = false;
    if (commit && Math.abs(cur.x - x) >= 8 && Math.abs(cur.y - y) >= 8) {
      const box = {
        left: Math.min(x, cur.x),
        top: Math.min(y, cur.y),
        right: Math.max(x, cur.x),
        bottom: Math.max(y, cur.y),
      };
      const mesh = obj.mesh;
      if (app.selectKind === "vertex") {
        const picked = insideBox(vp.projectLocalPoints(id, mesh.positions), box);
        app.selectedVertices = new Set([...app.selectedVertices, ...picked]);
        toast(`Selected ${app.selectedVertices.size} point${app.selectedVertices.size === 1 ? "" : "s"}`);
      } else if (app.selectKind === "edge") {
        const edges: [number, number][] = [];
        const seen = new Set<string>();
        for (const face of mesh.faces) {
          for (let i = 0; i < face.length; i++) {
            const a = face[i];
            const b = face[(i + 1) % face.length];
            const key = edgeKeyOf(a, b);
            if (seen.has(key)) continue;
            seen.add(key);
            edges.push([a, b]);
          }
        }
        const screen = vp.projectLocalPoints(id, mesh.positions);
        const inBox = new Set(insideBox(screen, box));
        // Any endpoint inside counts: a box over part of a long edge must
        // select it, not only boxes covering its exact midpoint.
        const picked = edges.flatMap(([a, b], i) => (inBox.has(a) || inBox.has(b) ? [i] : []));
        app.selectedEdges = new Set([...app.selectedEdges, ...picked.map((i) => edgeKeyOf(edges[i][0], edges[i][1]))]);
        toast(`Selected ${app.selectedEdges.size} edge${app.selectedEdges.size === 1 ? "" : "s"}`);
      } else {
        const screen = vp.projectLocalPoints(id, mesh.positions);
        const inBox = new Set(insideBox(screen, box));
        // Any corner inside counts (beta-63: a box over half a cube face
        // selected 0 faces because only the centre was tested).
        const picked = mesh.faces.flatMap((face, i) => (face.some((v) => inBox.has(v)) ? [i] : []));
        app.selectedFaces = new Set([...app.selectedFaces, ...picked]);
        toast(`Selected ${app.selectedFaces.size} face${app.selectedFaces.size === 1 ? "" : "s"}`);
      }
    }
    emit();
    setActiveDrag(null);
  };
  return {
    move(mx, my) {
      cur = { x: mx, y: my };
      draw();
    },
    end() {
      finish(true);
    },
    cancel() {
      finish(false);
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

