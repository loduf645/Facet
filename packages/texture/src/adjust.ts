import type { TextureDoc } from "./canvas";
import { makePatch, type TexturePatch } from "./brush";

export const adjustOps = ["invert", "grayscale", "brightness", "contrast"] as const;
export type AdjustOp = (typeof adjustOps)[number];

/** Ops that need an `amount` in [-1, 1]. */
const needsAmount: ReadonlySet<AdjustOp> = new Set<AdjustOp>(["brightness", "contrast"]);

const clamp8 = (n: number): number => (n < 0 ? 0 : n > 255 ? 255 : Math.round(n));

/**
 * Per-pixel colour adjustment of one layer (RGB only; alpha is never touched, and fully
 * transparent pixels are skipped so hidden colour data stays as it was).
 *
 * - `invert`: c -> 255 - c
 * - `grayscale`: Rec.709 luma, integer weights
 * - `brightness`: c + amount * 255
 * - `contrast`: (c - 127.5) * k + 127.5, k = 1 + 3 * amount for amount >= 0, 1 + amount below 0
 *   (amount -1 flattens to mid grey, +1 is 4x)
 *
 * Only +, -, *, / and rounding are used, so the result is identical on every JS engine.
 * Returns an undo patch, or null when no pixel changed. Throws RangeError for an unknown op,
 * a missing/out-of-range `amount` where one is required, or an unknown layer.
 */
export function adjustLayer(doc: TextureDoc, layerId: string, op: AdjustOp, amount?: number): TexturePatch | null {
  if (!adjustOps.includes(op)) throw new RangeError(`unknown adjustment "${String(op)}"`);
  if (needsAmount.has(op)) {
    if (amount === undefined) throw new RangeError(`${op} needs an amount between -1 and 1`);
    if (!Number.isFinite(amount) || amount < -1 || amount > 1) throw new RangeError(`${op} amount must be between -1 and 1`);
  }
  const layer = doc.getLayer(layerId);
  const px = layer.pixels;
  const before = px.slice();
  const a = amount ?? 0;
  const offset = a * 255;
  const k = a >= 0 ? 1 + 3 * a : 1 + a;

  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] === 0) continue;
    const r = px[i];
    const g = px[i + 1];
    const b = px[i + 2];
    switch (op) {
      case "invert":
        px[i] = 255 - r;
        px[i + 1] = 255 - g;
        px[i + 2] = 255 - b;
        break;
      case "grayscale": {
        const y = clamp8((2126 * r + 7152 * g + 722 * b) / 10000);
        px[i] = y;
        px[i + 1] = y;
        px[i + 2] = y;
        break;
      }
      case "brightness":
        px[i] = clamp8(r + offset);
        px[i + 1] = clamp8(g + offset);
        px[i + 2] = clamp8(b + offset);
        break;
      case "contrast":
        px[i] = clamp8((r - 127.5) * k + 127.5);
        px[i + 1] = clamp8((g - 127.5) * k + 127.5);
        px[i + 2] = clamp8((b - 127.5) * k + 127.5);
        break;
    }
  }
  doc.version++;
  return makePatch(layerId, before, px, doc.width, doc.height);
}
