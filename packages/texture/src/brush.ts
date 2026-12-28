import type { RGB, RGBA, TextureDoc } from "./canvas";

export interface BrushSettings {
  /** Diameter in pixels. */
  size: number;
  /** 0 = fully soft edge, 1 = hard edge. */
  hardness: number;
  /** Maximum opacity reached within one stroke (0..1). */
  opacity: number;
  /** Distance between dabs as a fraction of the size. */
  spacing: number;
  color: RGB;
  mode: "paint" | "erase";
}

export const defaultBrush: BrushSettings = {
  size: 32,
  hardness: 0.6,
  opacity: 1,
  spacing: 0.15,
  color: [255, 255, 255],
  mode: "paint",
};

export interface StrokePoint {
  u: number;
  v: number;
  pressure?: number;
  /**
   * Lift the pen before this point: stamp here without interpolating a line
   * from the previous point. Set when the finger crosses a UV seam — adjacent
   * faces can sit far apart in UV space, and interpolating between them
   * paints a stray line across unrelated islands. Still one stroke/undo.
   */
  break?: boolean;
  /**
   * Face the finger was on. With clip UVs given to StrokeSession, dabs are
   * clipped to this face's UV polygon (inflated 2 texels into the gutter):
   * packed islands sit ~9 texels apart while a brush radius is ~24, so an
   * unclipped dab near an island border bleeds onto the neighbouring
   * island — paint "through" to the cube's bottom face. Points without a
   * face (raw UV painting via MCP) stay unclipped.
   */
  face?: number;
}

/**
 * Should a paint stroke break (lift the pen) moving from one face to another?
 * Exact seam test, not a distance heuristic: faces sharing an edge whose
 * shared vertices carry identical UVs are one continuous island, so even a
 * fast swipe across them interpolates correctly. A shared edge with
 * different UVs is a seam; no shared edge means the finger jumped. There
 * is deliberately no small-jump exemption: packed islands sit a few texels
 * apart, so a short UV jump between non-adjacent faces would interpolate
 * straight into the neighbouring island. Continuity at corners comes from
 * the per-face bridge and screen-space subdivision in the paint tool.
 */
export function uvSeamBreakNeeded(args: {
  faces: readonly (readonly number[])[];
  uvs: readonly (readonly (readonly [number, number])[])[] | null;
  prevFace: number;
  nextFace: number;
  prevUv: readonly [number, number];
  nextUv: readonly [number, number];
  brushSizePx: number;
  textureWidth: number;
  textureHeight: number;
}): boolean {
  const { faces, uvs, prevFace, nextFace, prevUv, nextUv } = args;
  if (prevFace === nextFace) return false;
  if (!uvs || !faces[prevFace] || !faces[nextFace] || !uvs[prevFace] || !uvs[nextFace]) return true;
  const prevCornerUv = new Map<number, readonly [number, number]>();
  faces[prevFace].forEach((v, c) => prevCornerUv.set(v, uvs[prevFace][c]));
  let shared = 0;
  for (let c = 0; c < faces[nextFace].length; c++) {
    const prev = prevCornerUv.get(faces[nextFace][c]);
    if (!prev) continue;
    shared++;
    const next = uvs[nextFace][c];
    if (!next || Math.abs(prev[0] - next[0]) > 1e-6 || Math.abs(prev[1] - next[1]) > 1e-6) return true; // seam
  }
  return shared < 2;
}

/**
 * Travelling along a cube edge, the raycast alternates faces every pointer
 * event, so each seam break stamps one isolated dab per face and the line
 * comes out dotted. When the finger re-enters a face it painted moments ago
 * in the same stroke, bridging from that face's last UV (a break point
 * there, then interpolate) fills the dots. Only within a few brush
 * diameters — a genuine jump elsewhere must stay a lift.
 */
export function seamBridgeWorthIt(
  lastUvOnFace: readonly [number, number],
  nextUv: readonly [number, number],
  brushSizePx: number,
  textureWidth: number,
  textureHeight: number,
  factor = 4,
): boolean {
  const jumpPx = Math.hypot((nextUv[0] - lastUvOnFace[0]) * textureWidth, (nextUv[1] - lastUvOnFace[1]) * textureHeight);
  return jumpPx <= brushSizePx * factor;
}

/** A rectangular pixel diff that can be swapped in either direction (undo / redo). */
export interface TexturePatch {
  layerId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  before: Uint8ClampedArray;
  after: Uint8ClampedArray;
}

function crop(pixels: Uint8ClampedArray, stride: number, x: number, y: number, w: number, h: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let row = 0; row < h; row++) {
    const src = ((y + row) * stride + x) * 4;
    out.set(pixels.subarray(src, src + w * 4), row * w * 4);
  }
  return out;
}

/**
 * Builds a patch covering only the pixels that differ, or null when nothing changed.
 * `bounds` (inclusive) limits the scan to a known dirty rectangle — a small
 * brush dab on a 512x512 layer must not scan all 262k pixels to build its patch.
 */
export function makePatch(
  layerId: string,
  before: Uint8ClampedArray,
  after: Uint8ClampedArray,
  width: number,
  height: number,
  bounds?: { minX: number; minY: number; maxX: number; maxY: number },
): TexturePatch | null {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  const x0 = Math.max(0, bounds?.minX ?? 0);
  const y0 = Math.max(0, bounds?.minY ?? 0);
  const x1 = Math.min(width - 1, bounds?.maxX ?? width - 1);
  const y1 = Math.min(height - 1, bounds?.maxY ?? height - 1);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = (y * width + x) * 4;
      if (before[i] !== after[i] || before[i + 1] !== after[i + 1] || before[i + 2] !== after[i + 2] || before[i + 3] !== after[i + 3]) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  const w = maxX - minX + 1;
  const h = maxY - minY + 1;
  return {
    layerId,
    x: minX,
    y: minY,
    width: w,
    height: h,
    before: crop(before, width, minX, minY, w, h),
    after: crop(after, width, minX, minY, w, h),
  };
}

export function applyPatch(doc: TextureDoc, patch: TexturePatch, direction: "undo" | "redo"): void {
  const layer = doc.getLayer(patch.layerId);
  const data = direction === "undo" ? patch.before : patch.after;
  for (let row = 0; row < patch.height; row++) {
    const dst = ((patch.y + row) * doc.width + patch.x) * 4;
    layer.pixels.set(data.subarray(row * patch.width * 4, (row + 1) * patch.width * 4), dst);
  }
  doc.version++;
}

/** Fills a whole layer and returns an undo patch. */
export function fillLayer(doc: TextureDoc, layerId: string, color: RGBA): TexturePatch | null {
  const layer = doc.getLayer(layerId);
  const before = layer.pixels.slice();
  for (let i = 0; i < layer.pixels.length; i += 4) {
    layer.pixels[i] = color[0];
    layer.pixels[i + 1] = color[1];
    layer.pixels[i + 2] = color[2];
    layer.pixels[i + 3] = color[3];
  }
  doc.version++;
  return makePatch(layerId, before, layer.pixels, doc.width, doc.height);
}

/**
 * One brush stroke. Dabs are spaced along the path and combined with a per-stroke coverage
 * mask, so overlapping dabs never exceed the brush opacity (like a real stroke, not a spray).
 * Pixels are written to the layer live; `finish()` returns the undo patch.
 */
export class StrokeSession {
  private readonly doc: TextureDoc;
  private readonly layerId: string;
  private readonly brush: BrushSettings;
  private readonly original: Uint8ClampedArray;
  private readonly mask: Float32Array;
  private last: { x: number; y: number } | null = null;
  private lastFace: number | undefined;
  private readonly clipUvs: readonly (readonly (readonly [number, number])[])[] | null;
  private readonly clipCache = new Map<number, ClipPoly>();
  /** UV-space grid of face indices so a stamp can clip to every face its
   * circle touches — clipping to just the last/current face shreds paint
   * on small-faced meshes (sphere), where the brush spans many faces. */
  private readonly faceGrid: Map<number, number[]> | null;
  /** Quantized UV vertex -> faces sharing it (island connectivity). */
  private readonly vertexFaces: Map<string, number[]> | null;
  private static readonly GRID = 32;
  private carry = 0;
  /** Inclusive dirty rectangle of stamped pixels; null until the first stamp lands. */
  private dirty: { minX: number; minY: number; maxX: number; maxY: number } | null = null;

  constructor(
    doc: TextureDoc,
    layerId: string,
    brush: BrushSettings,
    clipUvs?: readonly (readonly (readonly [number, number])[])[] | null,
  ) {
    this.doc = doc;
    this.layerId = layerId;
    this.brush = { ...brush };
    this.clipUvs = clipUvs ?? null;
    this.original = doc.getLayer(layerId).pixels.slice();
    this.mask = new Float32Array(doc.width * doc.height);
    if (clipUvs) {
      this.faceGrid = new Map();
      const G = StrokeSession.GRID;
      clipUvs.forEach((uvs, face) => {
        if (!uvs?.length) return;
        const us = uvs.map((q) => q[0]);
        const vs = uvs.map((q) => q[1]);
        const x0 = Math.max(0, Math.floor(Math.min(...us) * G));
        const x1 = Math.min(G - 1, Math.floor(Math.max(...us) * G));
        const y0 = Math.max(0, Math.floor(Math.min(...vs) * G));
        const y1 = Math.min(G - 1, Math.floor(Math.max(...vs) * G));
        for (let gy = y0; gy <= y1; gy++) for (let gx = x0; gx <= x1; gx++) {
          const key = gy * G + gx;
          const cell = this.faceGrid!.get(key);
          if (cell) cell.push(face); else this.faceGrid!.set(key, [face]);
        }
      });
      this.vertexFaces = new Map();
      clipUvs.forEach((uvs, face) => {
        for (const [u, v] of uvs ?? []) {
          const key = `${Math.round(u * 10000)},${Math.round(v * 10000)}`;
          const list = this.vertexFaces!.get(key);
          if (list) { if (!list.includes(face)) list.push(face); }
          else this.vertexFaces!.set(key, [face]);
        }
      });
    } else { this.faceGrid = null; this.vertexFaces = null; }
  }

  addPoint(p: StrokePoint): void {
    this.doc.version++; // live preview pixels changed
    const x = p.u * this.doc.width;
    const y = (1 - p.v) * this.doc.height;
    const pressure = Math.min(1, Math.max(0, p.pressure ?? 1));
    const step = Math.max(1, this.brush.size * this.brush.spacing);
    if (!this.last || p.break) {
      this.stamp(x, y, pressure, this.clipAround(x, y, [p.face]));
      this.last = { x, y };
      this.lastFace = p.face;
      this.carry = 0;
      return;
    }
    // Interpolated dabs may sit on either side of a shared edge: clip to
    // the union of both faces so coverage along the edge stays whole.
    const dx = x - this.last.x;
    const dy = y - this.last.y;
    const dist = Math.hypot(dx, dy);
    if (dist > 0) {
      let d = step - this.carry;
      while (d <= dist) {
        const sx = this.last.x + (dx * d) / dist;
        const sy = this.last.y + (dy * d) / dist;
        this.stamp(sx, sy, pressure, this.clipAround(sx, sy, [this.lastFace, p.face]));
        d += step;
      }
      this.carry = dist - (d - step);
    }
    this.last = { x, y };
    this.lastFace = p.face;
  }

  /** Clip polygons for every face the brush circle at (x,y) can touch. */
  private clipAround(x: number, y: number, seed: (number | undefined)[]): ClipPoly[] | null {
    if (!this.clipUvs) return null;
    const seeds = seed.filter((f): f is number => f !== undefined);
    if (!seeds.length) return null; // raw UV painting stays unclipped
    const faces = new Set<number>(seeds);
    if (this.faceGrid && this.vertexFaces) {
      const G = StrokeSession.GRID;
      const r = Math.max(0.5, this.brush.size / 2) + 2;
      const x0 = Math.max(0, Math.floor(((x - r) / this.doc.width) * G));
      const x1 = Math.min(G - 1, Math.floor(((x + r) / this.doc.width) * G));
      const y0 = Math.max(0, Math.floor((1 - (y + r) / this.doc.height) * G));
      const y1 = Math.min(G - 1, Math.floor((1 - (y - r) / this.doc.height) * G));
      const candidates = new Set<number>();
      for (let gy = y0; gy <= y1; gy++) for (let gx = x0; gx <= x1; gx++) {
        for (const f of this.faceGrid.get(gy * G + gx) ?? []) candidates.add(f);
      }
      // Grow only through faces sharing a UV vertex with a reached face:
      // the brush may span many small faces of one island (sphere) but
      // must never bleed across a gutter into a neighbouring island.
      const queue = [...seeds];
      while (queue.length) {
        const face = queue.pop()!;
        for (const [u, v] of this.clipUvs[face] ?? []) {
          const key = `${Math.round(u * 10000)},${Math.round(v * 10000)}`;
          for (const next of this.vertexFaces.get(key) ?? []) {
            if (candidates.has(next) && !faces.has(next)) {
              faces.add(next);
              queue.push(next);
            }
          }
        }
      }
    }
    return this.clipPolys([...faces]);
  }

  /** Pixel-space UV polygons for the given faces, or null when unclipped. */
  private clipPolys(faces: (number | undefined)[]): ClipPoly[] | null {
    if (!this.clipUvs) return null;
    const polys: ClipPoly[] = [];
    for (const face of faces) {
      if (face === undefined) continue;
      let poly = this.clipCache.get(face);
      if (!poly) {
        const uvs = this.clipUvs[face];
        if (!uvs || uvs.length === 0) continue;
        poly = makeClipPoly(uvs.map(([u, v]) => [u * this.doc.width, (1 - v) * this.doc.height] as [number, number]));
        this.clipCache.set(face, poly);
      }
      polys.push(poly);
    }
    return polys.length ? polys : null;
  }

  finish(): TexturePatch | null {
    if (!this.dirty) return null;
    return makePatch(this.layerId, this.original, this.doc.getLayer(this.layerId).pixels, this.doc.width, this.doc.height, this.dirty);
  }

  /**
   * Restores the pre-stroke pixels in the dirty rectangle only, without
   * building (and scanning for) a patch. The paint tool uses this on
   * cancel/commit-replay, where the patch would be thrown away; the old
   * finish()+applyPatch("undo") path scanned the whole layer for nothing.
   */
  revert(): void {
    if (!this.dirty) return;
    const layer = this.doc.getLayer(this.layerId);
    const { minX, minY, maxX, maxY } = this.dirty;
    const rowBytes = (maxX - minX + 1) * 4;
    for (let y = minY; y <= maxY; y++) {
      const start = (y * this.doc.width + minX) * 4;
      layer.pixels.set(this.original.subarray(start, start + rowBytes), start);
    }
    this.doc.version++;
  }

  private stamp(cx: number, cy: number, pressure: number, clip: ClipPoly[] | null = null): void {
    const { width, height } = this.doc;
    const layer = this.doc.getLayer(this.layerId);
    const r = Math.max(0.5, this.brush.size / 2);
    const hardness = Math.min(1, Math.max(0, this.brush.hardness));
    const x0 = Math.max(0, Math.floor(cx - r));
    const x1 = Math.min(width - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r));
    const y1 = Math.min(height - 1, Math.ceil(cy + r));
    if (x0 <= x1 && y0 <= y1) {
      if (!this.dirty) this.dirty = { minX: x0, minY: y0, maxX: x1, maxY: y1 };
      else {
        if (x0 < this.dirty.minX) this.dirty.minX = x0;
        if (y0 < this.dirty.minY) this.dirty.minY = y0;
        if (x1 > this.dirty.maxX) this.dirty.maxX = x1;
        if (y1 > this.dirty.maxY) this.dirty.maxY = y1;
      }
    }

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / r;
        if (d >= 1) continue;
        if (clip && !insideClip(x + 0.5, y + 0.5, clip)) continue;
        let coverage = 1;
        if (hardness < 1 && d > hardness) {
          const t = (d - hardness) / (1 - hardness);
          coverage = 1 - t * t * (3 - 2 * t);
        }
        coverage *= pressure;
        const p = y * width + x;
        if (coverage <= this.mask[p]) continue;
        this.mask[p] = coverage;

        const a = coverage * this.brush.opacity;
        const i = p * 4;
        const oa = this.original[i + 3] / 255;
        if (this.brush.mode === "erase") {
          layer.pixels[i] = this.original[i];
          layer.pixels[i + 1] = this.original[i + 1];
          layer.pixels[i + 2] = this.original[i + 2];
          layer.pixels[i + 3] = Math.round(this.original[i + 3] * (1 - a));
        } else {
          const outA = a + oa * (1 - a);
          for (let c = 0; c < 3; c++) {
            const mixed = (this.brush.color[c] * a + this.original[i + c] * oa * (1 - a)) / (outA || 1);
            layer.pixels[i + c] = Math.round(mixed);
          }
          layer.pixels[i + 3] = Math.round(outA * 255);
        }
      }
    }
  }
}

interface ClipPoly {
  pts: [number, number][];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function makeClipPoly(pts: [number, number][]): ClipPoly {
  return {
    pts,
    minX: Math.min(...pts.map((q) => q[0])),
    maxX: Math.max(...pts.map((q) => q[0])),
    minY: Math.min(...pts.map((q) => q[1])),
    maxY: Math.max(...pts.map((q) => q[1])),
  };
}

/**
 * Inside any clip polygon, or within 2 texels of its border (paint may
 * spill slightly into the gutter — that hides mip seams — but the gutter
 * is wider than 2 texels, so it never reaches the next island).
 * Degenerate polygons (bevel corner fills) work via the distance test.
 * Bbox reject + ray-cast-first keep the per-pixel cost low: the
 * edge-distance test only runs for pixels outside the polygon.
 */
function insideClip(x: number, y: number, polys: ClipPoly[]): boolean {
  for (const poly of polys) {
    if (x < poly.minX - 2 || x > poly.maxX + 2 || y < poly.minY - 2 || y > poly.maxY + 2) continue;
    const pts = poly.pts;
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i];
      const [xj, yj] = pts[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    if (inside) return true;
    // Outside: within 2 texels of any border segment still counts.
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i];
      const [xj, yj] = pts[j];
      const dx = xi - xj;
      const dy = yi - yj;
      const len2 = dx * dx + dy * dy;
      const t = len2 === 0 ? 0 : Math.min(1, Math.max(0, ((x - xj) * dx + (y - yj) * dy) / len2));
      if (Math.hypot(x - (xj + dx * t), y - (yj + dy * t)) <= 2) return true;
    }
  }
  return false;
}
