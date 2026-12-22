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
  private carry = 0;
  /** Inclusive dirty rectangle of stamped pixels; null until the first stamp lands. */
  private dirty: { minX: number; minY: number; maxX: number; maxY: number } | null = null;

  constructor(doc: TextureDoc, layerId: string, brush: BrushSettings) {
    this.doc = doc;
    this.layerId = layerId;
    this.brush = { ...brush };
    this.original = doc.getLayer(layerId).pixels.slice();
    this.mask = new Float32Array(doc.width * doc.height);
  }

  addPoint(p: StrokePoint): void {
    this.doc.version++; // live preview pixels changed
    const x = p.u * this.doc.width;
    const y = (1 - p.v) * this.doc.height;
    const pressure = Math.min(1, Math.max(0, p.pressure ?? 1));
    const step = Math.max(1, this.brush.size * this.brush.spacing);
    if (!this.last) {
      this.stamp(x, y, pressure);
      this.last = { x, y };
      this.carry = 0;
      return;
    }
    const dx = x - this.last.x;
    const dy = y - this.last.y;
    const dist = Math.hypot(dx, dy);
    if (dist > 0) {
      let d = step - this.carry;
      while (d <= dist) {
        this.stamp(this.last.x + (dx * d) / dist, this.last.y + (dy * d) / dist, pressure);
        d += step;
      }
      this.carry = dist - (d - step);
    }
    this.last = { x, y };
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

  private stamp(cx: number, cy: number, pressure: number): void {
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
