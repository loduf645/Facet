import { decodePixels, encodePixels } from "./codec";

/**
 * Pixel convention: RGBA, 8 bits per channel, straight (non-premultiplied) alpha,
 * row 0 is the TOP of the image. UV convention: (0,0) is bottom-left, v points up,
 * so the pixel row for a UV is `(1 - v) * height`.
 */
export type RGB = [number, number, number];
export type RGBA = [number, number, number, number];
export type BlendMode = "normal" | "multiply" | "screen" | "add" | "overlay";

export interface PaintLayer {
  id: string;
  name: string;
  visible: boolean;
  opacity: number;
  blend: BlendMode;
  pixels: Uint8ClampedArray;
}

export interface TextureDocJSON {
  width: number;
  height: number;
  layers: Array<Omit<PaintLayer, "pixels"> & { pixels: string }>;
}

const blendChannel: Record<BlendMode, (cb: number, cs: number) => number> = {
  normal: (_cb, cs) => cs,
  multiply: (cb, cs) => cb * cs,
  screen: (cb, cs) => cb + cs - cb * cs,
  add: (cb, cs) => Math.min(1, cb + cs),
  overlay: (cb, cs) => (cb <= 0.5 ? 2 * cb * cs : 1 - 2 * (1 - cb) * (1 - cs)),
};

export class TextureDoc {
  readonly width: number;
  readonly height: number;
  layers: PaintLayer[] = [];
  private counter = 1;
  /** Prefix making layer ids globally unique across textures in one scene . */
  idPrefix = "";
  /** Bumps on every pixel/layer mutation; renderers cache flattened textures by it. */
  version = 0;

  constructor(width: number, height: number) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > 8192 * 8192) {
      throw new RangeError("invalid texture size");
    }
    this.width = width;
    this.height = height;
  }

  addLayer(name = `Layer ${this.counter}`, fill: RGBA = [0, 0, 0, 0]): PaintLayer {
    const pixels = new Uint8ClampedArray(this.width * this.height * 4);
    if (fill[3] !== 0 || fill[0] !== 0 || fill[1] !== 0 || fill[2] !== 0) {
      for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = fill[0];
        pixels[i + 1] = fill[1];
        pixels[i + 2] = fill[2];
        pixels[i + 3] = fill[3];
      }
    }
    const layer: PaintLayer = { id: `${this.idPrefix}l${this.counter++}`, name, visible: true, opacity: 1, blend: "normal", pixels };
    this.layers.push(layer);
    this.version++;
    return layer;
  }

  getLayer(id: string): PaintLayer {
    const layer = this.layers.find((l) => l.id === id);
    if (!layer) throw new RangeError(`unknown layer ${id}`);
    return layer;
  }

  removeLayer(id: string): void {
    this.layers = this.layers.filter((l) => l.id !== id);
    this.version++;
  }

  moveLayer(id: string, toIndex: number): void {
    const from = this.layers.findIndex((l) => l.id === id);
    if (from < 0) throw new RangeError(`unknown layer ${id}`);
    const [layer] = this.layers.splice(from, 1);
    this.layers.splice(Math.max(0, Math.min(this.layers.length, toIndex)), 0, layer);
    this.version++;
  }

  /** Composites visible layers bottom-to-top (W3C compositing, straight alpha). */
  flatten(): Uint8ClampedArray {
    return this.flattenInto(new Uint8ClampedArray(this.width * this.height * 4));
  }

  /**
   * flatten() into a caller-owned buffer (the viewport reuses one ImageData
   * per texture instead of allocating ~1 MB per paint frame). A single
   * fully-opaque normal layer — the common paint setup — is a plain copy:
   * compositing it over transparency is the identity.
   */
  flattenInto(out: Uint8ClampedArray): Uint8ClampedArray {
    const visible = this.layers.filter((l) => l.visible && l.opacity > 0);
    if (visible.length === 1 && visible[0].opacity === 1 && visible[0].blend === "normal") {
      const src = visible[0].pixels;
      let opaque = true;
      for (let i = 3; i < src.length; i += 4) {
        if (src[i] !== 255) {
          opaque = false;
          break;
        }
      }
      if (opaque) {
        out.set(src);
        return out;
      }
    }
    out.fill(0);
    const count = this.width * this.height;
    for (const layer of this.layers) {
      if (!layer.visible || layer.opacity <= 0) continue;
      const blend = blendChannel[layer.blend];
      const src = layer.pixels;
      for (let p = 0; p < count; p++) {
        const i = p * 4;
        const as = (src[i + 3] / 255) * layer.opacity;
        if (as <= 0) continue;
        const ab = out[i + 3] / 255;
        const ar = as + ab * (1 - as);
        for (let c = 0; c < 3; c++) {
          const cs = src[i + c] / 255;
          const cb = out[i + c] / 255;
          const mixed = (1 - as) * ab * cb + as * ((1 - ab) * cs + ab * blend(cb, cs));
          out[i + c] = Math.round((mixed / ar) * 255);
        }
        out[i + 3] = Math.round(ar * 255);
      }
    }
    return out;
  }

  toJSON(): TextureDocJSON {
    return {
      width: this.width,
      height: this.height,
      // Lossless RLE codec with a prefix legacy base64 can never contain;
      // incompressible layers keep the legacy raw-base64 form (see codec.ts).
      layers: this.layers.map((l) => ({ ...l, pixels: encodePixels(l.pixels, this.width, this.height) })),
    };
  }

  static fromJSON(data: TextureDocJSON): TextureDoc {
    // Validate layer metadata, not just pixels : an unknown
    // blend mode crashed flatten() (or, via prototype names like
    // "toString", silently produced NaN pixels), NaN opacity corrupted the
    // composite, and duplicate ids made layer commands hit the wrong layer.
    // Files written by this app always carry valid metadata (addLayer), so
    // rejecting corrupt metadata cannot break a legitimate save; only the
    // display name is sanitised instead of rejected.
    if (!data || typeof data !== "object" || !Array.isArray(data.layers)) {
      throw new RangeError("invalid texture layers");
    }
    const doc = new TextureDoc(data.width, data.height);
    const seen = new Set<string>();
    for (let i = 0; i < data.layers.length; i++) {
      const l = data.layers[i];
      if (!l || typeof l !== "object") throw new RangeError(`layer ${i} is invalid`);
      if (typeof l.id !== "string" || l.id.length === 0 || seen.has(l.id)) {
        throw new RangeError(`invalid or duplicate layer id "${String(l.id)}"`);
      }
      seen.add(l.id);
      if (typeof l.visible !== "boolean") throw new RangeError(`layer ${l.id} visible must be boolean`);
      if (typeof l.opacity !== "number" || !Number.isFinite(l.opacity) || l.opacity < 0 || l.opacity > 1) {
        throw new RangeError(`layer ${l.id} opacity out of range`);
      }
      if (typeof l.blend !== "string" || !Object.prototype.hasOwnProperty.call(blendChannel, l.blend)) {
        throw new RangeError(`layer ${l.id} has unknown blend mode`);
      }
      let pixels: Uint8ClampedArray;
      try {
        pixels = decodePixels(l.pixels, data.width, data.height);
      } catch (e) {
        throw new RangeError(`layer ${l.id} has wrong pixel data size`, { cause: e });
      }
      const name = typeof l.name === "string" ? l.name : `Layer ${i + 1}`;
      doc.layers.push({ id: l.id, name, visible: l.visible, opacity: l.opacity, blend: l.blend, pixels });
    }
    doc.counter =
      doc.layers.reduce((max, l) => {
        const m = /l(\d+)$/.exec(l.id);
        return m ? Math.max(max, Number(m[1])) : max;
      }, 0) + 1;
    return doc;
  }
}

/** Fills a layer with a two-colour checker pattern (useful to inspect UV distortion). */
export function fillChecker(doc: TextureDoc, layerId: string, cells = 8, a: RGB = [235, 235, 235], b: RGB = [90, 90, 90]): void {
  const layer = doc.getLayer(layerId);
  for (let y = 0; y < doc.height; y++) {
    for (let x = 0; x < doc.width; x++) {
      const cx = Math.floor((x / doc.width) * cells);
      const cy = Math.floor((y / doc.height) * cells);
      const c = (cx + cy) % 2 === 0 ? a : b;
      const i = (y * doc.width + x) * 4;
      layer.pixels[i] = c[0];
      layer.pixels[i + 1] = c[1];
      layer.pixels[i + 2] = c[2];
      layer.pixels[i + 3] = 255;
    }
  }
  doc.version++;
}
