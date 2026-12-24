import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { triangulatePolygon, type EditMesh, type Vec3 } from "@facet/core";
import type { TextureDoc } from "@facet/texture";
import { app, onChange, onPose, toast, type Mode } from "./state";
import { onRenderResume, renderPaused, setCanvasInteracting } from "./render-gate";

export interface Hit {
  objectId: string;
  face: number;
  /** Object-local hit point and surface normal. */
  localPoint: Vec3;
  localNormal: Vec3;
  /** Texture coordinate at the hit (v up) or null when the mesh has no UVs. */
  uv: [number, number] | null;
  distance: number;
}

/** A drag that a tool has claimed; the camera ignores the pointer while it is active. */
export interface Drag {
  move(x: number, y: number): void;
  end(): void;
  cancel(): void;
}

export interface ViewportHooks {
  /** Return a Drag to take the gesture, or null to let the camera orbit. */
  pointerDown(x: number, y: number, hit: Hit | null): Drag | null;
  tap(x: number, y: number, hit: Hit | null): void;
}

const DEFAULT_COLOR = new THREE.Color(0xb9bec8);

/**
 * Emissive display rule (viewport only — document material data and exports
 * are never touched; global tone mapping stays ACES at exposure 1.15).
 *
 * ACES desaturates strong emissive toward white (a saturated green emissive
 * renders pale), so a material with any emissive opts out of tone mapping
 * (`toneMapped = false`) and its base colour is dimmed in proportion to the
 * emissive strength (strongest channel): full emissive -> black base, weak
 * emissive -> base almost unchanged. Without the dimming, the un-tonemapped
 * diffuse would blow out brighter than its ACES neighbours.
 *
 * Textured materials keep a base floor: material.color multiplies the map,
 * so a black base would erase the texture entirely. At full emissive the
 * texture still shows at 25% diffuse over the glow.
 */
export const EMISSIVE_TEXTURE_BASE_FLOOR = 0.25;

export function emissiveDisplay(
  emissive: readonly [number, number, number] | undefined,
  textured: boolean,
): { strength: number; toneMapped: boolean; baseScale: number } {
  const strength = Math.min(1, Math.max(0, emissive?.[0] ?? 0, emissive?.[1] ?? 0, emissive?.[2] ?? 0));
  if (strength <= 0) return { strength: 0, toneMapped: true, baseScale: 1 };
  const baseScale = textured ? Math.max(1 - strength, EMISSIVE_TEXTURE_BASE_FLOOR) : 1 - strength;
  return { strength, toneMapped: false, baseScale };
}

// ------------------------------------------------------------------ gesture arbitration (audit Muse-9)

/** Drags starting this close to the left/right canvas edge orbit, even on the model. */
export const EDGE_ORBIT_PX = 28;
/** Holding a claimed drag still this long converts it to orbit (preview is cancelled/restored). */
export const LONG_PRESS_ORBIT_MS = 450;
export const LONG_PRESS_SLOP_PX = 12;
export const TAP_MAX_MOVE_PX = 14;
export const TAP_MAX_MS = 600;

export type GestureAction = "orbit" | "camera" | "move" | "sculpt" | "paint";

export interface GestureInput {
  pointerCount: number;
  /** The drag started on the selected object (only it can be moved/sculpted/painted). */
  hitSelected: boolean;
  /** Reserved: Facet has no draggable gizmo yet; a gizmo hit would win over the edge strip. */
  hitGizmo?: boolean;
  mode: Mode;
  moveTool: boolean;
  /** Distance to the nearest left/right canvas edge, px. */
  edgeDistancePx: number;
  /** The pointer was held still past LONG_PRESS_ORBIT_MS before dragging. */
  longPress?: boolean;
}

/**
 * Who owns a one-finger drag. Orbit must stay reachable when the model fills
 * the screen and Move is on, so empty space, the edge strip, and
 * hold-then-drag always orbit; only a drag starting on the selected object
 * (away from the edge, without the hold) belongs to the active tool. Two
 * fingers are the camera (pinch/pan) and commit any stroke in progress.
 */
export function decideGesture(g: GestureInput): GestureAction {
  if (g.pointerCount >= 2) return "camera";
  if (g.longPress) return "orbit";
  if (g.hitGizmo) return "move";
  if (g.edgeDistancePx <= EDGE_ORBIT_PX) return "orbit";
  if (!g.hitSelected) return "orbit"; // empty space or another object: drag orbits, tap selects
  if (g.mode === "sculpt") return "sculpt";
  if (g.mode === "paint") return "paint";
  if ((g.mode === "object" || g.mode === "animate") && g.moveTool) return "move";
  return "orbit"; // edit mode, or Move off
}

/** A release counts as a tap (select / toggle face) only if it stayed small and short. */
export function isTapGesture(movedPx: number, durationMs: number): boolean {
  return movedPx < TAP_MAX_MOVE_PX && durationMs < TAP_MAX_MS;
}

/**
 * Preview/commit split for document sliders (audit Muse-11), same pattern as
 * the colour picker: `input` previews on the rendered object/material only,
 * `change` commits exactly once per gesture — and not at all when the value
 * returns to where the gesture started, so no no-op undo step is created.
 */
export function createSliderGesture(
  initial: number,
  preview: (v: number) => void,
  commit: (v: number) => void,
): { input(v: number): void; change(v: number): void } {
  let committed = initial;
  return {
    input(v) {
      preview(v);
    },
    change(v) {
      if (v === committed) return;
      committed = v;
      commit(v);
    },
  };
}

/**
 * Per-material-slot triangle index for one rendered mesh child: which mesh
 * vertices/faces each non-indexed corner came from. Built once per node
 * rebuild so sculpt frames can rewrite position/normal attributes in place
 * instead of disposing and rebuilding geometry/material/texture every rAF
 * (audit 6.6). The triangulation (quad diagonal) is fixed at build time;
 * that also stops diagonals flickering mid-stroke.
 */
export interface TriIndex {
  slot: number;
  corners: Uint32Array;
  faces: Uint32Array;
  uvs: Float32Array | null;
}

export function buildTriIndex(mesh: EditMesh): TriIndex[] {
  const bySlot = new Map<number, { corners: number[]; faces: number[]; uvs: number[] }>();
  mesh.faces.forEach((face, f) => {
    const slot = mesh.materialIds[f] ?? 0;
    let entry = bySlot.get(slot);
    if (!entry) {
      entry = { corners: [], faces: [], uvs: [] };
      bySlot.set(slot, entry);
    }
    const corners = face.map((v) => mesh.positions[v]);
    for (const tri of triangulatePolygon(corners)) {
      for (const c of tri) {
        entry.corners.push(face[c]);
        entry.faces.push(f);
        if (mesh.uvs) entry.uvs.push(mesh.uvs[f][c][0], mesh.uvs[f][c][1]);
      }
    }
  });
  return [...bySlot].map(([slot, e]) => ({
    slot,
    corners: new Uint32Array(e.corners),
    faces: new Uint32Array(e.faces),
    uvs: mesh.uvs ? new Float32Array(e.uvs) : null,
  }));
}

/**
 * Visual wave V2: auto-smooth (crease-angle) corner normals. Faces meeting
 * at a vertex within CREASE_COS of each other share an averaged normal, so
 * spheres/cylinders/sculpt read smooth while cube edges stay sharp.
 * Adjacency is cached per faces array; normals recompute from positions so
 * in-place sculpt/paint updates stay correct.
 */
export const CREASE_COS = Math.cos((40 * Math.PI) / 180);
const adjacencyCache = new WeakMap<number[][], number[][]>();

function vertexFaces(mesh: EditMesh): number[][] {
  let adj = adjacencyCache.get(mesh.faces);
  if (!adj || adj.length !== mesh.positions.length) {
    adj = mesh.positions.map(() => []);
    mesh.faces.forEach((face, f) => {
      for (const v of face) adj![v]?.push(f);
    });
    adjacencyCache.set(mesh.faces, adj);
  }
  return adj;
}

export function creaseCornerNormal(
  mesh: EditMesh,
  faceNormals: Vec3[],
  adj: number[][],
  vertex: number,
  face: number,
): Vec3 {
  const base = faceNormals[face];
  let x = 0;
  let y = 0;
  let z = 0;
  for (const f of adj[vertex] ?? [face]) {
    const n = faceNormals[f];
    if (!n) continue;
    if (n[0] * base[0] + n[1] * base[1] + n[2] * base[2] >= CREASE_COS) {
      x += n[0];
      y += n[1];
      z += n[2];
    }
  }
  const len = Math.hypot(x, y, z);
  return len > 1e-9 ? [x / len, y / len, z / len] : base;
}

export interface NormalContext {
  faceNormals: Vec3[];
  adj: number[][];
  cornerCache: Map<number, Vec3>;
}

/** Compute once per mesh update and share across material slots (review Claude V2). */
export function normalContext(mesh: EditMesh): NormalContext {
  return {
    faceNormals: mesh.faces.map((_, f) => mesh.faceNormal(f)),
    adj: vertexFaces(mesh),
    cornerCache: new Map(),
  };
}

/** Rewrites position/normal arrays (auto-smooth shading) from current mesh positions. */
export function writeTriPositions(
  mesh: EditMesh,
  index: TriIndex,
  positions: Float32Array,
  normals: Float32Array,
  ctx: NormalContext = normalContext(mesh),
): void {
  const { faceNormals, adj, cornerCache } = ctx;
  for (let k = 0; k < index.corners.length; k++) {
    const v = index.corners[k];
    const p = mesh.positions[v];
    positions[k * 3] = p[0];
    positions[k * 3 + 1] = p[1];
    positions[k * 3 + 2] = p[2];
    const key = v * mesh.faces.length + index.faces[k];
    let n = cornerCache.get(key);
    if (!n) {
      n = creaseCornerNormal(mesh, faceNormals, adj, v, index.faces[k]);
      cornerCache.set(key, n);
    }
    normals[k * 3] = n[0];
    normals[k * 3 + 1] = n[1];
    normals[k * 3 + 2] = n[2];
  }
}

/**
 * Cheap structural signature (topology + material assignment + UVs, not
 * positions). An in-place update is only safe when this is unchanged; a
 * sculpt commit clones the mesh with identical structure, an unwrap or
 * topology edit changes it and forces a full node rebuild.
 */
export function meshStructureSignature(mesh: EditMesh): string {
  let h = 2166136261;
  const mix = (n: number) => {
    h ^= n & 0xffffffff;
    h = Math.imul(h, 16777619);
  };
  mix(mesh.positions.length);
  mix(mesh.faces.length);
  mesh.faces.forEach((face, f) => {
    mix(face.length);
    mix(mesh.materialIds[f] ?? 0);
    for (const v of face) mix(v + 1);
    if (mesh.uvs) for (const uv of mesh.uvs[f]) mix(Math.round(uv[0] * 1e6) ^ Math.round(uv[1] * 1e6));
  });
  return `${mesh.uvs ? "uv" : "nouv"}:${(h >>> 0).toString(36)}`;
}

export interface CachedTexture {
  /** Owning document: version+size alone collide across projects/snapshots. */
  doc?: TextureDoc;
  version: string;
  tex: THREE.CanvasTexture;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  img: ImageData;
}

/**
 * Brings a cached GPU texture up to date with the document texture, reusing
 * the same canvas/ImageData/CanvasTexture objects when the size is unchanged
 * (audit 6.2: paint frames used to dispose and recreate all three, plus the
 * geometry and material). Returns the cache entry, or null without a 2d ctx.
 */
export function syncCachedTexture(
  cached: CachedTexture | undefined,
  doc: TextureDoc,
  makeCanvas: () => HTMLCanvasElement = () => document.createElement("canvas"),
): CachedTexture | null {
  const version = `${doc.version}:${doc.width}x${doc.height}`;
  if (cached && cached.canvas.width === doc.width && cached.canvas.height === doc.height) {
    if (cached.doc !== doc || cached.version !== version) {
      cached.doc = doc;
      doc.flattenInto(cached.img.data);
      cached.ctx.putImageData(cached.img, 0, 0);
      cached.tex.needsUpdate = true;
      cached.version = version;
    }
    return cached;
  }
  cached?.tex.dispose();
  const canvas = makeCanvas();
  canvas.width = doc.width;
  canvas.height = doc.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const img = ctx.createImageData(doc.width, doc.height);
  doc.flattenInto(img.data);
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  // Visual V4: sharp paint at grazing angles; mipmaps explicit so distant
  // painted surfaces do not shimmer.
  tex.anisotropy = 8;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  return { doc, version, tex, canvas, ctx, img };
}

/** Camera distance so a sphere fits the tighter of vertical/horizontal FOV, with margin. */
export function frameDistance(radius: number, fovDeg: number, aspect: number, margin: number): number {
  const tanHalf = Math.tan((fovDeg * Math.PI) / 360) * Math.min(1, aspect);
  return (radius / Math.max(tanHalf, 1e-6)) * margin;
}

/**
 * Closest pinch/wheel zoom distance (zooming entered the
 * mesh until one surface filled the screen). Relative to the scene
 * bounding radius so a ~1 m model stops just outside itself (~0.9x
 * radius from its centre target), while the 2.5 m cap still allows
 * close detail work in large scenes and the 0.3 m floor keeps tiny
 * objects reachable. Agent setCamera is explicit and not clamped here.
 */
export function minZoomDistance(sceneRadius: number): number {
  if (!Number.isFinite(sceneRadius) || sceneRadius <= 0) return 0.3;
  return Math.min(2.5, Math.max(0.3, sceneRadius * 0.9));
}

export class Viewport {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(50, 1, 0.05, 500);
  private readonly world = new THREE.Group();
  private readonly overlay = new THREE.Group();
  private readonly nodes = new Map<string, THREE.Group>();
  private readonly raycaster = new THREE.Raycaster();
  private readonly textureCache = new Map<string, CachedTexture>();
  /** Rebuild vs in-place counters: proof that paint/sculpt frames stay cheap (audit 6.2/6.6). */
  readonly stats = { nodeRebuilds: 0, inPlaceGeometryUpdates: 0, textureRefreshes: 0 };
  private selectionBox: THREE.Box3Helper | null = null;
  private target = new THREE.Vector3(0, 0.5, 0);
  private yaw = 0.7;
  private pitch = 0.45;
  private dist = 5;
  private dirty = true;
  private frameTimes: number[] = [];
  private frameMsEma = 0;
  private interacting = false;
  private wheelIdleTimer: number | undefined;
  private lastVersion = -1;
  /** Per-object render fingerprint: rebuildWorld only rebuilds changed nodes . */
  private readonly fingerprints = new Map<string, string>();
  private overlayKey = "";
  private overlayHolder: THREE.Group | null = null;

  constructor(private readonly canvas: HTMLCanvasElement, private readonly hooks: ViewportHooks) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    // filmic tone mapping + sRGB output so colours stop
    // clipping flat, and a PMREM room environment so metallic/roughness
    // materials have something to reflect (orange paint and
    // silver rims rendered muddy without it).
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.shadowMap.autoUpdate = false; // refreshed on scene change, not per orbit frame
    this.scene.background = new THREE.Color(0x10131a);
    this.scene.fog = new THREE.Fog(0x10131a, 30, 90);
    this.scene.environmentIntensity = 0.55;
    this.buildEnvironment();

    const hemi = new THREE.HemisphereLight(0xffffff, 0x3a3f4a, 0.55);
    const sun = new THREE.DirectionalLight(0xffffff, 2.6);
    sun.position.set(4, 8, 5);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1024, 1024);
    sun.shadow.camera.left = -6;
    sun.shadow.camera.right = 6;
    sun.shadow.camera.top = 6;
    sun.shadow.camera.bottom = -6;
    sun.shadow.camera.far = 30;
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.02;
    const fill = new THREE.DirectionalLight(0x9fb4ff, 0.5);
    fill.position.set(-5, 2, -4);
    const grid = new THREE.GridHelper(20, 20, 0x2a3042, 0x1a1f2c);
    // Invisible shadow-catcher floor: contact shadow without a visible plane.
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(40, 40),
      new THREE.ShadowMaterial({ opacity: 0.35 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.001;
    floor.receiveShadow = true;
    this.scene.add(hemi, sun, fill, grid, floor, this.world, this.overlay);

    canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault(); // allow restore instead of a permanently black viewport 
      toast("Graphics context lost; reloading renderer…", "error");
    });
    canvas.addEventListener("webglcontextrestored", () => {
      this.buildEnvironment(); // PMREM target died with the old context
      this.lastVersion = -1;
      this.fingerprints.clear();
      this.overlayKey = "";
      for (const { tex } of this.textureCache.values()) tex.dispose();
      this.textureCache.clear();
      this.refresh();
      toast("Graphics reloaded");
    });
    this.bindPointers();
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement ?? canvas);
    this.resize();
    onChange(() => { this.renderer.shadowMap.needsUpdate = true; this.refresh(); });
    onPose(() => { this.renderer.shadowMap.needsUpdate = true; this.syncTransforms(); });
    onRenderResume(() => { this.dirty = true; });
    const loop = () => {
      // Overlay open (sheet/dialog/guide): keep the canvas static so DOM
      // scrolling cannot blend with WebGL repaints .
      // Dirty is preserved; resume re-renders fresh. Agent screenshots
      // render directly and are unaffected.
      if (this.dirty && !renderPaused()) {
        this.dirty = false;
        // Fog follows camera distance so zoomed-out models never fade away.
        const fog = this.scene.fog as THREE.Fog;
        const dist = this.camera.position.length();
        fog.near = Math.max(24, dist * 2.2);
        fog.far = Math.max(70, dist * 5);
        const renderStart = performance.now();
        this.renderer.render(this.scene, this.camera);
        const renderMs = performance.now() - renderStart;
        this.frameMsEma = this.frameMsEma === 0 ? renderMs : this.frameMsEma * 0.8 + renderMs * 0.2;
        const now = performance.now();
        this.frameTimes.push(now);
        while (this.frameTimes.length > 0 && now - this.frameTimes[0] > 1000) this.frameTimes.shift();
      }
      requestAnimationFrame(loop);
    };
    loop();
  }

  requestRender(): void {
    this.dirty = true;
  }

  /** Smoothed render duration of the last frames (ms). Honest under
   * on-demand rendering, unlike fps which tracks input rate. */
  frameMs(): number {
    return this.frameMsEma;
  }

  /**
   * Adaptive resolution: while the user orbits/zooms/drags, render at a
   * lower pixel ratio (the single biggest GPU lever on phones); restore
   * full sharpness when the gesture ends.
   */
  private setInteracting(active: boolean): void {
    setCanvasInteracting(active);
    if (active === this.interacting) return;
    this.interacting = active;
    const full = Math.min(window.devicePixelRatio || 1, 2);
    this.renderer.setPixelRatio(active ? Math.min(full, 1.25) : full);
    this.resize();
  }

  /** Rendered frames in the last second (0 while idle/paused). No extra loop. */
  fps(): number {
    const now = performance.now();
    while (this.frameTimes.length > 0 && now - this.frameTimes[0] > 1000) this.frameTimes.shift();
    return this.frameTimes.length;
  }

  private sceneRadius(): number {
    const box = new THREE.Box3();
    for (const n of this.nodes.values()) box.expandByObject(n);
    return box.isEmpty() ? 0 : box.getBoundingSphere(new THREE.Sphere()).radius;
  }

  // ------------------------------------------------------------------ agent vision 

  getCameraState(): { position: Vec3; target: Vec3; fov: number } {
    // Read-only: must NOT flag dirty. The HUD polls this every animation frame;
    // when it called updateCamera() the scene re-rendered at full refresh rate
    // even while idle, draining battery and heating the phone.
    const cp = Math.cos(this.pitch);
    return {
      position: [
        this.target.x + this.dist * cp * Math.sin(this.yaw),
        this.target.y + this.dist * Math.sin(this.pitch),
        this.target.z + this.dist * cp * Math.cos(this.yaw),
      ],
      target: [this.target.x, this.target.y, this.target.z],
      fov: this.camera.fov,
    };
  }

  /** True when a world point projects inside the current view (with a small margin). */
  isVisible(p: Vec3, radius = 0): boolean {
    const v = new THREE.Vector3(...p).project(this.camera);
    if (!(v.z < 1 && Math.abs(v.x) < 0.85 && Math.abs(v.y) < 0.85)) return false;
    if (radius <= 0) return true;
    // Centre on screen is not enough: a 1 m sphere added close to the camera
    // fills the whole view. Require it to occupy at most half the half-height.
    const dist = this.camera.position.distanceTo(new THREE.Vector3(...p));
    const halfHeight = dist * Math.tan((this.camera.fov * Math.PI) / 360);
    return radius < halfHeight * 0.5;
  }

  /** Live colour preview on an object's rendered materials, without touching the document. */
  previewMaterialColor(id: string, rgb: [number, number, number]): void {
    const node = this.nodes.get(id);
    if (!node) return;
    const obj = app.doc.objects.get(id);
    node.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        const m = o.material as THREE.MeshStandardMaterial;
        m.map = null;
        m.color.setRGB(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, THREE.SRGBColorSpace);
        // Preview the base as it will actually display next to this slot's
        // emissive (dimmed by the emissive display rule), not at full colour.
        const slot = (o.userData.triIndex as TriIndex | undefined)?.slot ?? 0;
        const matDef = obj?.slots[slot] ? app.doc.materials.get(obj.slots[slot]) : undefined;
        const display = emissiveDisplay(matDef?.emissive, false);
        if (display.baseScale !== 1) m.color.multiplyScalar(display.baseScale);
        m.needsUpdate = true;
      }
    });
    this.dirty = true;
  }

  /** Live metallic/roughness/opacity preview on rendered materials; document untouched. */
  previewMaterialProps(id: string, props: { metallic?: number; roughness?: number; opacity?: number }): void {
    const node = this.nodes.get(id);
    if (!node) return;
    node.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        const m = o.material as THREE.MeshStandardMaterial;
        if (props.metallic !== undefined) m.metalness = props.metallic;
        if (props.roughness !== undefined) m.roughness = props.roughness;
        if (props.opacity !== undefined) {
          m.opacity = props.opacity;
          const transparent = props.opacity < 1;
          if (m.transparent !== transparent) {
            m.transparent = transparent;
            m.needsUpdate = true;
          }
        }
      }
    });
    this.dirty = true;
  }

  /** Live transform preview on the rendered node; document untouched (restore via syncTransforms). */
  previewTransform(id: string, position: Vec3, rotationRad: Vec3, scale: Vec3): void {
    const node = this.nodes.get(id);
    if (!node) return;
    node.position.set(...position);
    node.rotation.set(rotationRad[0], rotationRad[1], rotationRad[2], "XYZ");
    node.scale.set(...scale);
    if (this.overlayHolder && app.selectedObject === id) {
      this.overlayHolder.position.copy(node.position);
      this.overlayHolder.rotation.copy(node.rotation);
      this.overlayHolder.scale.copy(node.scale);
    }
    this.updateSelectionBox(id);
    this.dirty = true;
  }

  /** Moves the user's camera to an explicit position/target (agent facet_set_camera). */
  setCameraState(position: Vec3, target: Vec3): void {
    this.target.set(...target);
    const offset = new THREE.Vector3(...position).sub(this.target);
    this.dist = Math.max(0.1, offset.length());
    this.pitch = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(offset.y / this.dist, -1, 1)), -1.5, 1.5); // same clamp as gestures
    this.yaw = Math.atan2(offset.x, offset.z);
    this.updateCamera();
  }

  /**
   * Renders the scene from virtual cameras into one contact-sheet JPEG without
   * disturbing the user's camera. Tiles are square; labels are drawn per view.
   */
  screenshot(opts: {
    views: { name: string; position: Vec3; target: Vec3; up: Vec3; fov: number }[];
    width: number;
    wireframe?: boolean;
    highlightFaces?: { objectId: string; faces: number[] } | null;
  }): { dataUrl: string; width: number; height: number } {
    if (document.hidden) throw new Error("Facet is in the background; ask the user to bring it to the foreground");
    if (this.renderer.getContext().isContextLost()) throw new Error("Graphics context lost; reopen Facet");
    this.refresh();
    const cols = opts.views.length > 1 ? 2 : 1;
    const rows = Math.ceil(opts.views.length / cols);
    const tile = Math.floor(opts.width / cols);
    const sheet = document.createElement("canvas");
    sheet.width = tile * cols;
    sheet.height = tile * rows;
    const ctx = sheet.getContext("2d");
    if (!ctx) throw new Error("2d canvas unavailable");

    const parent = this.canvas.parentElement ?? this.canvas;
    const prevW = parent.clientWidth > 50 ? parent.clientWidth : 0;
    const prevH = parent.clientHeight > 50 ? parent.clientHeight : 0;
    const prevRatio = this.renderer.getPixelRatio();

    let highlight: THREE.Mesh | null = null;
    const overlayWasVisible = this.overlay.visible;
    this.overlay.visible = false; // clean image: no selection overlay
    const wireframed: THREE.Material[] = [];
    try {
      if (opts.highlightFaces) highlight = this.buildHighlight(opts.highlightFaces.objectId, opts.highlightFaces.faces);
      if (highlight) this.scene.add(highlight);
      if (opts.wireframe) {
        this.world.traverse((o) => {
          if (o instanceof THREE.Mesh) {
            for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
              if ("wireframe" in m && !m.wireframe) { m.wireframe = true; wireframed.push(m); }
            }
          }
        });
      }
      this.renderer.setPixelRatio(1);
      this.renderer.setSize(tile, tile, false);
      opts.views.forEach((view, i) => {
        const cam = new THREE.PerspectiveCamera(view.fov, 1, 0.05, 500);
        cam.position.set(...view.position);
        cam.up.set(...view.up);
        cam.lookAt(...view.target);
        this.renderer.render(this.scene, cam);
        const x = (i % cols) * tile;
        const y = Math.floor(i / cols) * tile;
        ctx.drawImage(this.canvas, x, y, tile, tile);
        ctx.font = "14px sans-serif";
        ctx.fillStyle = "rgba(0,0,0,0.55)";
        ctx.fillRect(x, y, ctx.measureText(view.name).width + 16, 22);
        ctx.fillStyle = "#fff";
        ctx.fillText(view.name, x + 8, y + 16);
      });
    } finally {
      this.overlay.visible = overlayWasVisible;
      for (const m of wireframed) if ("wireframe" in m) m.wireframe = false;
      if (highlight) {
        this.scene.remove(highlight);
        highlight.geometry.dispose();
        (highlight.material as THREE.Material).dispose();
      }
      this.renderer.setPixelRatio(prevRatio);
      if (prevW > 0 && prevH > 0) {
        this.renderer.setSize(prevW, prevH, false);
        this.camera.aspect = prevW / prevH;
        this.camera.updateProjectionMatrix();
      } else this.resize();
      this.dirty = true;
    }
    return { dataUrl: sheet.toDataURL("image/jpeg", 0.82), width: sheet.width, height: sheet.height };
  }

  /** Orange overlay mesh for the given faces, in world space via the object's node transform. */
  private buildHighlight(objectId: string, faces: number[]): THREE.Mesh | null {
    const obj = app.doc.objects.get(objectId);
    const node = this.nodes.get(objectId);
    if (!obj || !node) return null;
    const positions: number[] = [];
    for (const f of faces) {
      const face = obj.mesh.faces[f];
      if (!face) continue;
      for (const tri of triangulatePolygon(face.map((vi) => obj.mesh.positions[vi]))) {
        for (const vi of tri) positions.push(...obj.mesh.positions[face[vi]]);
      }
    }
    if (positions.length === 0) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0xff8a3d, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, toneMapped: false }));
    mesh.position.copy(node.position);
    mesh.rotation.copy(node.rotation);
    mesh.scale.copy(node.scale);
    return mesh;
  }

  private resize(): void {
    const parent = this.canvas.parentElement ?? this.canvas;
    const w = Math.max(1, parent.clientWidth);
    const h = Math.max(1, parent.clientHeight);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.dirty = true;
  }

  private updateCamera(): void {
    const cp = Math.cos(this.pitch);
    this.camera.position.set(
      this.target.x + this.dist * cp * Math.sin(this.yaw),
      this.target.y + this.dist * Math.sin(this.pitch),
      this.target.z + this.dist * cp * Math.cos(this.yaw),
    );
    this.camera.lookAt(this.target);
    this.dirty = true;
  }

  /** Frames the whole scene (or the selected object). Margin >1 leaves breathing room. */
  frame(margin = 1.15): void {
    const box = new THREE.Box3();
    const sel = app.selectedObject ? this.nodes.get(app.selectedObject) : null;
    if (sel) box.expandByObject(sel);
    else for (const n of this.nodes.values()) box.expandByObject(n);
    if (box.isEmpty()) {
      this.target.set(0, 0.5, 0);
      this.dist = 5;
    } else {
      const sphere = box.getBoundingSphere(new THREE.Sphere());
      this.target.copy(sphere.center);
      this.dist = Math.max(1.5, frameDistance(sphere.radius, this.camera.fov, this.camera.aspect, margin));
    }
    this.updateCamera();
  }

  // ------------------------------------------------------------------ scene sync

  private refresh(): void {
    if (app.doc.version === this.lastVersion) {
      this.rebuildOverlay();
      this.dirty = true;
      return;
    }
    this.lastVersion = app.doc.version;
    this.rebuildWorld();
    this.rebuildOverlay();
  }

  /** Cheap update used while scrubbing/playing animation: copies object transforms to their nodes. */
  syncTransforms(): void {
    for (const [id, node] of this.nodes) {
      const obj = app.doc.objects.get(id);
      if (!obj) continue;
      node.position.set(...obj.position);
      node.rotation.set(obj.rotation[0], obj.rotation[1], obj.rotation[2], "XYZ");
      node.scale.set(...obj.scale);
    }
    // Overlay geometry is in object-local space: just move its holder .
    const sel = app.selectedObject ? this.nodes.get(app.selectedObject) : undefined;
    if (this.overlayHolder && sel) {
      this.overlayHolder.position.copy(sel.position);
      this.overlayHolder.rotation.copy(sel.rotation);
      this.overlayHolder.scale.copy(sel.scale);
    }
    this.dirty = true;
  }

  /**
   * Cheap update used while sculpting: rewrites the existing geometry's
   * position/normal attributes in place (same BufferGeometry/material/texture
   * objects) and moves the selection box. Falls back to a full node rebuild
   * when the mesh structure changed (topology/UVs/material assignment).
   */
  refreshObjectGeometry(id: string): void {
    if (this.tryUpdateNodeInPlace(id, true)) {
      this.stats.inPlaceGeometryUpdates++;
      this.updateSelectionBox(id);
      this.dirty = true;
      return;
    }
    this.rebuildNode(id);
    this.rebuildOverlay(true);
  }

  /**
   * Paint-frame update: refreshes only the object's GPU texture(s) in place.
   * Geometry, material and overlay are untouched — painting changes none of
   * them. Reattaches the map if a colour preview cleared it.
   */
  refreshObjectTexture(id: string): void {
    const obj = app.doc.objects.get(id);
    const node = this.nodes.get(id);
    if (!obj || !node) return;
    let refreshed = false;
    for (const child of node.children) {
      if (!(child instanceof THREE.Mesh)) continue;
      const slot = (child.userData.triIndex as TriIndex | undefined)?.slot ?? 0;
      const matDef = obj.slots[slot] ? app.doc.materials.get(obj.slots[slot]) : undefined;
      if (!matDef?.textureId || !child.geometry.getAttribute("uv")) continue;
      const tex = this.textureFor(matDef.textureId);
      if (!tex) continue;
      const material = child.material as THREE.MeshStandardMaterial;
      if (material.map !== tex) {
        material.map = tex;
        // White map multiplier, dimmed by the emissive display rule so a
        // paint stroke cannot resurrect the full-brightness texture over a
        // strong emissive (and the texture floor keeps the pattern visible).
        const display = emissiveDisplay(matDef.emissive, true);
        material.color.setScalar(display.baseScale);
        if (material.toneMapped !== display.toneMapped) material.toneMapped = display.toneMapped;
        material.needsUpdate = true;
      }
      refreshed = true;
    }
    if (refreshed) this.stats.textureRefreshes++;
    this.dirty = true;
  }

  /**
   * Material/slot fingerprint, deliberately WITHOUT the texture version and
   * mesh identity: a paint commit (texture version bump) or sculpt commit
   * (cloned mesh, same structure) must not force a geometry/material rebuild.
   */
  private fingerprint(id: string): string {
    const obj = app.doc.objects.get(id);
    if (!obj) return "";
    const mats = obj.slots.map((slotId) => {
      const m = slotId ? app.doc.materials.get(slotId) : undefined;
      if (!m) return "";
      return [(m.clearcoat ?? 0) > 0 || (m.transmission ?? 0) > 0 ? "physical" : "standard", m.textureId ?? ""].join(":"); // props apply in place; only class/texture rebuild
    });
    return `${obj.slots.join(",")}|${mats.join(";")}`;
  }

  private rebuildWorld(): void {
    for (const [id, node] of this.nodes) {
      if (!app.doc.objects.has(id)) {
        this.disposeNode(node);
        this.world.remove(node);
        this.nodes.delete(id);
        this.fingerprints.delete(id);
      }
    }
    for (const [texId, cached] of this.textureCache) {
      if (!app.doc.textures.has(texId)) {
        cached.tex.dispose();
        this.textureCache.delete(texId);
      }
    }
    for (const id of app.doc.objects.keys()) {
      if (this.nodes.has(id) && this.fingerprints.get(id) === this.fingerprint(id) && this.tryUpdateNodeInPlace(id)) {
        // Same materials and mesh structure: positions/texture pixels were
        // refreshed in place above; only the transform may also have moved.
        const obj = app.doc.objects.get(id)!;
        const node = this.nodes.get(id)!;
        node.position.set(...obj.position);
        node.rotation.set(obj.rotation[0], obj.rotation[1], obj.rotation[2], "XYZ");
        node.scale.set(...obj.scale);
        for (const child of node.children) child.renderOrder = obj.renderOrder ?? 0;
      } else {
        this.rebuildNode(id);
      }
    }
    this.dirty = true;
  }

  /**
   * Rewrites an existing node's geometry attributes and texture pixels in
   * place. Returns false (caller rebuilds) when there is no node, the mesh
   * structure changed, or a child lacks its tri index. Also restores rendered
   * material props from the document, so a colour preview cannot stick.
   */
  /**
   * Applies the emissive display rule to a rendered material whose color was
   * just set to the undimmed base (or white for a texture map). Display only:
   * the document material is read, never written.
   */
  private applyEmissiveDisplay(
    material: THREE.MeshStandardMaterial,
    matDef: { emissive: [number, number, number] } | undefined,
    textured: boolean,
  ): void {
    const display = emissiveDisplay(matDef?.emissive, textured);
    if (material.toneMapped !== display.toneMapped) {
      material.toneMapped = display.toneMapped;
      material.needsUpdate = true; // tone mapping is compiled into the program
    }
    if (display.baseScale !== 1) material.color.multiplyScalar(display.baseScale);
  }

  private applyMaterialProps(child: THREE.Mesh, matDef: { baseColor: [number, number, number, number]; metallic: number; roughness: number; emissive: [number, number, number]; clearcoat?: number; textureId: string | null } | undefined): void {
    const material = child.material as THREE.MeshStandardMaterial;
    material.metalness = matDef?.metallic ?? 0;
    material.roughness = matDef?.roughness ?? 0.6;
    const em = matDef?.emissive ?? [0, 0, 0];
    material.emissive.setRGB(em[0], em[1], em[2], THREE.SRGBColorSpace);
    if (material instanceof THREE.MeshPhysicalMaterial) {
      material.clearcoat = matDef?.clearcoat ?? 0;
      material.transmission = (matDef as { transmission?: number } | undefined)?.transmission ?? 0;
      material.thickness = material.transmission > 0 ? 0.6 : 0;
    }
    const transparent = (matDef?.baseColor[3] ?? 1) < 1;
    if (material.transparent !== transparent) {
      material.transparent = transparent;
      material.needsUpdate = true;
    }
    material.opacity = matDef?.baseColor[3] ?? 1;
    child.castShadow = !transparent; // glass must not cast a solid shadow
    const tex = matDef?.textureId && child.geometry.getAttribute("uv") ? this.textureFor(matDef.textureId) : null;
    if (tex) {
      if (material.map !== tex) {
        material.map = tex;
        material.needsUpdate = true;
      }
      material.color.set(0xffffff);
    } else {
      if (material.map) {
        material.map = null;
        material.needsUpdate = true;
      }
      if (matDef) material.color.setRGB(matDef.baseColor[0], matDef.baseColor[1], matDef.baseColor[2], THREE.SRGBColorSpace);
      else material.color.copy(DEFAULT_COLOR);
    }
    this.applyEmissiveDisplay(material, matDef, Boolean(tex));
  }

  private tryUpdateNodeInPlace(id: string, force = false): boolean {
    const obj = app.doc.objects.get(id);
    const node = this.nodes.get(id);
    if (!obj || !node || node.children.length === 0) return false;
    if (!force && node.userData.meshRef === obj.mesh) {
      // Same mesh object: positions cannot have changed behind our back
      // (live sculpt/paint call the refresh methods explicitly). Only
      // texture pixels may be stale after a paint commit/undo.
      for (const child of node.children as THREE.Mesh[]) {
        const slot = (child.userData.triIndex as TriIndex | undefined)?.slot ?? 0;
        const matDef = obj.slots[slot] ? app.doc.materials.get(obj.slots[slot]) : undefined;
        if (matDef?.textureId && child.geometry.getAttribute("uv")) this.textureFor(matDef.textureId);
        this.applyMaterialProps(child, matDef);
      }
      return true;
    }
    // Same mesh object = same structure (topology/UV edits replace the mesh);
    // only a swapped-in mesh needs the signature check. This keeps sculpt
    // frames from re-hashing every face/UV.
    if (node.userData.meshRef !== obj.mesh && node.userData.structure !== meshStructureSignature(obj.mesh)) return false;
    for (const child of node.children) {
      if (!(child instanceof THREE.Mesh)) return false;
      const index = child.userData.triIndex as TriIndex | undefined;
      const pos = child.geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
      const nor = child.geometry.getAttribute("normal") as THREE.BufferAttribute | undefined;
      if (!index || !pos || !nor || pos.count !== index.corners.length) return false;
      if (Boolean(obj.mesh.uvs) !== Boolean(child.geometry.getAttribute("uv"))) return false;
    }
    const ctx = normalContext(obj.mesh);
    for (const child of node.children as THREE.Mesh[]) {
      const index = child.userData.triIndex as TriIndex;
      const pos = child.geometry.getAttribute("position") as THREE.BufferAttribute;
      const nor = child.geometry.getAttribute("normal") as THREE.BufferAttribute;
      writeTriPositions(obj.mesh, index, pos.array as Float32Array, nor.array as Float32Array, ctx);
      pos.needsUpdate = true;
      nor.needsUpdate = true;
      child.geometry.computeBoundingSphere();
      child.geometry.computeBoundingBox();
      const matDef = obj.slots[index.slot] ? app.doc.materials.get(obj.slots[index.slot]) : undefined;
      this.applyMaterialProps(child, matDef);
    }
    node.userData.meshRef = obj.mesh;
    return true;
  }

  /** Moves the existing selection box to the node's current bounds, if it is showing. */
  private updateSelectionBox(id: string): void {
    if (!this.selectionBox || app.selectedObject !== id) return;
    const node = this.nodes.get(id);
    if (!node) return;
    this.selectionBox.box.setFromObject(node);
    this.selectionBox.updateMatrixWorld(true);
  }

  private disposeNode(node: THREE.Object3D): void {
    node.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.geometry.dispose();
        for (const m of Array.isArray(o.material) ? o.material : [o.material]) m.dispose();
      }
    });
  }

  private textureFor(id: string): THREE.CanvasTexture | null {
    const entry = app.doc.textures.get(id);
    if (!entry) return null;
    const synced = syncCachedTexture(this.textureCache.get(id), entry.doc);
    if (!synced) return null;
    this.textureCache.set(id, synced);
    return synced.tex;
  }

  /** Rebuilds the three.js mesh for one document object. */
  private rebuildNode(id: string): void {
    const obj = app.doc.objects.get(id);
    if (!obj) return;
    let node = this.nodes.get(id);
    if (node) {
      this.disposeNode(node);
      node.clear();
    } else {
      node = new THREE.Group();
      node.userData.objectId = id;
      this.world.add(node);
      this.nodes.set(id, node);
    }
    node.position.set(...obj.position);
    node.rotation.set(obj.rotation[0], obj.rotation[1], obj.rotation[2], "XYZ");
    node.scale.set(...obj.scale);

    this.stats.nodeRebuilds++;
    node.userData.structure = meshStructureSignature(obj.mesh);
    node.userData.meshRef = obj.mesh;
    const ctx = normalContext(obj.mesh);
    for (const index of buildTriIndex(obj.mesh)) {
      const slot = index.slot;
      const pos = new Float32Array(index.corners.length * 3);
      const nor = new Float32Array(index.corners.length * 3);
      writeTriPositions(obj.mesh, index, pos, nor, ctx);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      geo.setAttribute("normal", new THREE.BufferAttribute(nor, 3));
      if (index.uvs) geo.setAttribute("uv", new THREE.BufferAttribute(index.uvs, 2));
      geo.computeBoundingSphere();

      const matDef = obj.slots[slot] ? app.doc.materials.get(obj.slots[slot]) : undefined;
      const MaterialClass = (matDef?.clearcoat ?? 0) > 0 || (matDef?.transmission ?? 0) > 0 ? THREE.MeshPhysicalMaterial : THREE.MeshStandardMaterial;
      const material = new MaterialClass({
        color: matDef ? new THREE.Color().setRGB(matDef.baseColor[0], matDef.baseColor[1], matDef.baseColor[2], THREE.SRGBColorSpace) : DEFAULT_COLOR,
        metalness: matDef?.metallic ?? 0,
        roughness: matDef?.roughness ?? 0.6,
        emissive: matDef ? new THREE.Color().setRGB(matDef.emissive[0], matDef.emissive[1], matDef.emissive[2], THREE.SRGBColorSpace) : new THREE.Color(0),
        transparent: (matDef?.baseColor[3] ?? 1) < 1,
        opacity: matDef?.baseColor[3] ?? 1,
        side: THREE.DoubleSide, // planes/open meshes stay visible and tappable from behind
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
        ...(matDef && ((matDef.clearcoat ?? 0) > 0 || (matDef.transmission ?? 0) > 0)
          ? {
              clearcoat: matDef.clearcoat ?? 0,
              clearcoatRoughness: 0.12,
              transmission: matDef.transmission ?? 0,
              thickness: (matDef.transmission ?? 0) > 0 ? 0.6 : 0,
              ior: 1.45,
            }
          : {}),
      });
      if (matDef?.textureId && index.uvs) {
        const tex = this.textureFor(matDef.textureId);
        if (tex) {
          material.map = tex;
          material.color.set(0xffffff);
        }
      }
      this.applyEmissiveDisplay(material, matDef, Boolean(material.map));
      const mesh = new THREE.Mesh(geo, material);
      mesh.castShadow = (matDef?.baseColor[3] ?? 1) >= 1 && (matDef?.transmission ?? 0) === 0;
      mesh.renderOrder = obj.renderOrder ?? 0;
      mesh.receiveShadow = true;
      mesh.userData.triIndex = index;
      mesh.userData.triFace = Array.from({ length: index.faces.length / 3 }, (_, t) => index.faces[t * 3]);
      node.add(mesh);
    }
    this.fingerprints.set(id, this.fingerprint(id));
    this.dirty = true;
  }

  private rebuildOverlay(force = false): void {
    const key = `${app.selectedObject ?? ""}|${app.mode}|${app.doc.version}|${app.selectKind}|${[...app.selectedFaces].join(",")}|${[...app.selectedEdges].join(",")}|${[...app.multiSelected].join(",")}`;
    if (!force && key === this.overlayKey && this.overlayHolder) {
      const node = app.selectedObject ? this.nodes.get(app.selectedObject) : undefined;
      if (node) {
        this.overlayHolder.position.copy(node.position);
        this.overlayHolder.rotation.copy(node.rotation);
        this.overlayHolder.scale.copy(node.scale);
      }
      this.dirty = true;
      return;
    }
    this.overlayKey = key;
    this.overlayHolder = null;
    this.selectionBox = null;
    for (const child of [...this.overlay.children]) {
      this.overlay.remove(child);
      // Overlay geometry lives inside a holder Group; traverse or the
      // Box3Helper/edge-line GPU buffers leak on every rebuild.
      child.traverse((o) => {
        if (o instanceof THREE.Mesh || o instanceof THREE.LineSegments) {
          o.geometry.dispose();
          (o.material as THREE.Material).dispose();
        }
      });
    }
    const obj = app.selectedObject ? app.doc.objects.get(app.selectedObject) : undefined;
    const node = app.selectedObject ? this.nodes.get(app.selectedObject) : undefined;
    if (!obj || !node) {
      this.dirty = true;
      return;
    }

    const holder = new THREE.Group();
    holder.position.copy(node.position);
    holder.rotation.copy(node.rotation);
    holder.scale.copy(node.scale);

    if (app.mode === "object" || app.mode === "animate" || app.mode === "sculpt" || app.mode === "paint") {
      // Selection box also in sculpt/paint, so it is obvious which object the brush affects.
      const box = new THREE.Box3().setFromObject(node);
      // Box is world-space; keep it unparented from holder transform by countering node
      // transform is overkill — rebuildOverlay runs on version/selection change anyway.
      const helper = new THREE.Box3Helper(box, 0xffa94d);
      this.selectionBox = helper; // sculpt frames move this box in place
      holder.add(helper);
      for (const extraId of app.multiSelected) {
        const extraNode = this.nodes.get(extraId);
        if (extraNode) holder.add(new THREE.Box3Helper(new THREE.Box3().setFromObject(extraNode), 0x4dc3ff));
      }
      holder.position.set(0, 0, 0);
      holder.rotation.set(0, 0, 0);
      holder.scale.set(1, 1, 1);
      this.overlay.add(holder);
    } else if (app.mode === "edit") {
      // Full edge overlay on a dense imported mesh is tens of thousands of
      // line segments rasterised every frame; above the threshold only the
      // selection overlays draw (tap picking still works).
      const triCount = obj.mesh.faces.reduce((n, f) => n + Math.max(0, f.length - 2), 0);
      if (triCount <= 15000) holder.add(edgeLines(obj.mesh));
      if (app.selectedFaces.size > 0) holder.add(selectedFacesMesh(obj.mesh, app.selectedFaces));
      if (app.selectedEdges.size > 0) holder.add(selectedEdgesLines(obj.mesh, app.selectedEdges));
      this.overlay.add(holder);
      this.overlayHolder = holder; // local-space geometry: safe to move with the node
    }
    this.dirty = true;
  }

  // ------------------------------------------------------------------ picking

  pick(clientX: number, clientY: number): Hit | null {
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    this.world.updateMatrixWorld(true);
    const hits = this.raycaster.intersectObjects(this.world.children, true);
    for (const h of hits) {
      if (!(h.object instanceof THREE.Mesh) || h.faceIndex == null) continue;
      const id = h.object.parent?.userData.objectId as string | undefined;
      if (!id) continue;
      const local = h.object.worldToLocal(h.point.clone());
      const normal = h.face?.normal ?? new THREE.Vector3(0, 1, 0);
      return {
        objectId: id,
        face: (h.object.userData.triFace as number[])[h.faceIndex],
        localPoint: [local.x, local.y, local.z],
        localNormal: [normal.x, normal.y, normal.z],
        uv: h.uv ? [h.uv.x, h.uv.y] : null,
        distance: h.distance,
      };
    }
    return null;
  }

  /** Moves `objectId`'s position in the camera plane through the given screen point. */
  screenToPlane(clientX: number, clientY: number, throughWorld: THREE.Vector3): THREE.Vector3 | null {
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    const normal = this.camera.getWorldDirection(new THREE.Vector3()).negate();
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, throughWorld);
    return this.raycaster.ray.intersectPlane(plane, new THREE.Vector3());
  }

  /** World-space size of one CSS pixel at the given local point (used to scale brushes). */
  worldPerPixel(distance: number): number {
    const h = this.canvas.clientHeight || 1;
    return (2 * distance * Math.tan((this.camera.fov * Math.PI) / 360)) / h;
  }

  objectNode(id: string): THREE.Group | undefined {
    return this.nodes.get(id);
  }

  // ------------------------------------------------------------------ gestures

  private envTarget: THREE.WebGLRenderTarget | null = null;

  private buildEnvironment(): void {
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const room = new RoomEnvironment();
    const target = pmrem.fromScene(room, 0.04);
    room.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.geometry.dispose();
        (o.material as THREE.Material).dispose();
      }
    });
    pmrem.dispose();
    this.envTarget?.dispose();
    this.envTarget = target;
    this.scene.environment = target.texture;
  }

  private bindPointers(): void {
    const c = this.canvas;
    c.style.touchAction = "none";
    const pointers = new Map<number, { x: number; y: number }>();
    let drag: Drag | null = null;
    let downAt = { x: 0, y: 0, t: 0 };
    let moved = 0;
    let lastPinch = 0;
    let lastMid = { x: 0, y: 0 };
    let tapHit: Hit | null = null;
    let longPressTimer: ReturnType<typeof setTimeout> | null = null;
    let longPressHintShown = false;
    const clearLongPress = () => {
      if (longPressTimer !== null) clearTimeout(longPressTimer);
      longPressTimer = null;
    };

    c.addEventListener("pointerdown", (e) => {
      this.setInteracting(true);
      c.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 1) {
        downAt = { x: e.clientX, y: e.clientY, t: performance.now() };
        moved = 0;
        tapHit = this.pick(e.clientX, e.clientY);
        const rect = c.getBoundingClientRect();
        const action = decideGesture({
          pointerCount: 1,
          hitSelected: !!tapHit && tapHit.objectId === app.selectedObject,
          mode: app.mode,
          moveTool: app.moveTool,
          edgeDistancePx: Math.min(e.clientX - rect.left, rect.right - e.clientX),
        });
        // Orbit drags never reach the tools, so a model filling the screen
        // (Move on, sculpt, paint) can still be orbited from the edge strip.
        drag = action === "orbit" ? null : this.hooks.pointerDown(e.clientX, e.clientY, tapHit);
        if (drag) {
          // Hold-then-drag = orbit from anywhere on the model. The claimed
          // drag is cancelled, which restores its preview (move node, sculpt
          // positions, paint pixels) without committing anything.
          longPressTimer = setTimeout(() => {
            longPressTimer = null;
            if (!drag || pointers.size !== 1 || moved >= LONG_PRESS_SLOP_PX) return;
            drag.cancel();
            drag = null;
            moved = 99; // suppress the tap on release
            if (!longPressHintShown) {
              longPressHintShown = true;
              toast("Orbit — drag to rotate");
            }
          }, LONG_PRESS_ORBIT_MS);
        }
      } else {
        clearLongPress();
        if (drag) {
          // Second finger = camera gesture. Commit the stroke/move so far
          // instead of silently discarding the user's work.
          drag.end();
          drag = null;
        }
        moved = 99;
        const [a, b] = [...pointers.values()];
        lastPinch = Math.hypot(a.x - b.x, a.y - b.y);
        lastMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      }
    });

    c.addEventListener("pointermove", (e) => {
      const p = pointers.get(e.pointerId);
      if (!p) return;
      const dx = e.clientX - p.x;
      const dy = e.clientY - p.y;
      p.x = e.clientX;
      p.y = e.clientY;
      moved += Math.abs(dx) + Math.abs(dy);
      if (moved >= LONG_PRESS_SLOP_PX) clearLongPress(); // a real drag keeps its tool

      if (pointers.size >= 2) {
        const [a, b] = [...pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        if (lastPinch > 0) this.dist = Math.min(200, Math.max(minZoomDistance(this.sceneRadius()), this.dist * (lastPinch / Math.max(d, 1))));
        const scale = this.worldPerPixel(this.dist);
        const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
        const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1);
        this.target.addScaledVector(right, -(mid.x - lastMid.x) * scale).addScaledVector(up, (mid.y - lastMid.y) * scale);
        lastPinch = d;
        lastMid = mid;
        this.updateCamera();
        return;
      }
      if (drag) {
        drag.move(e.clientX, e.clientY);
      } else {
        this.yaw -= dx * 0.008;
        this.pitch = Math.min(1.5, Math.max(-1.5, this.pitch + dy * 0.008));
        this.updateCamera();
      }
    });

    const finish = (e: PointerEvent, cancelled: boolean) => {
      if (!pointers.delete(e.pointerId)) return;
      if (pointers.size > 0) return;
      this.setInteracting(false);
      clearLongPress();
      if (drag) {
        if (cancelled) drag.cancel();
        else drag.end();
        drag = null;
        return;
      }
      if (!cancelled && isTapGesture(moved, performance.now() - downAt.t)) this.hooks.tap(e.clientX, e.clientY, tapHit); // careful/slow taps count
    };
    c.addEventListener("pointerup", (e) => finish(e, false));
    c.addEventListener("pointercancel", (e) => finish(e, true));
    c.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        this.setInteracting(true);
        window.clearTimeout(this.wheelIdleTimer);
        this.wheelIdleTimer = window.setTimeout(() => this.setInteracting(false), 250);
        this.dist = Math.min(200, Math.max(minZoomDistance(this.sceneRadius()), this.dist * Math.exp(e.deltaY * 0.001)));
        this.updateCamera();
      },
      { passive: false },
    );
    this.updateCamera();
  }
}

function edgeLines(mesh: EditMesh): THREE.LineSegments {
  const seen = new Set<number>();
  const pts: number[] = [];
  for (const face of mesh.faces) {
    for (let i = 0; i < face.length; i++) {
      const a = face[i];
      const b = face[(i + 1) % face.length];
      const key = a < b ? a * 4194304 + b : b * 4194304 + a;
      if (seen.has(key)) continue;
      seen.add(key);
      pts.push(...mesh.positions[a], ...mesh.positions[b]);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
  return new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: 0x59d0ff, transparent: true, opacity: 0.85, depthTest: true, toneMapped: false }));
}

function selectedEdgesLines(mesh: EditMesh, edges: Set<string>): THREE.LineSegments {
  const pts: number[] = [];
  for (const key of edges) {
    const [a, b] = key.split(":").map(Number);
    if (mesh.positions[a] && mesh.positions[b]) pts.push(...mesh.positions[a], ...mesh.positions[b]);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
  const lines = new THREE.LineSegments(
    geo,
    new THREE.LineBasicMaterial({ color: 0xff8a3d, transparent: true, opacity: 0.95, depthTest: false, toneMapped: false }),
  );
  lines.renderOrder = 999;
  return lines;
}

function selectedFacesMesh(mesh: EditMesh, faces: Set<number>): THREE.Mesh {
  const pos: number[] = [];
  const { min, max } = mesh.bounds();
  const lift = Math.max(Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) * 0.0015, 1e-4);
  for (const f of faces) {
    const face = mesh.faces[f];
    if (!face) continue;
    const n = mesh.faceNormal(f);
    const corners = face.map((v) => mesh.positions[v]);
    for (const [i, j, k] of triangulatePolygon(corners)) {
      for (const c of [i, j, k]) pos.push(corners[c][0] + n[0] * lift, corners[c][1] + n[1] * lift, corners[c][2] + n[2] * lift);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  return new THREE.Mesh(
    geo,
    new THREE.MeshBasicMaterial({ color: 0xff8a3d, transparent: true, opacity: 0.6, side: THREE.DoubleSide, depthWrite: false, toneMapped: false }),
  );
}

