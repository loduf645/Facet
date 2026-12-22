import type { BezierHandles, Interpolation, Keyframe, Vec3 } from "./types";

export const EASE: Record<"ease" | "easeIn" | "easeOut", BezierHandles> = {
  ease: [0.42, 0, 0.58, 1],
  easeIn: [0.42, 0, 1, 1],
  easeOut: [0, 0, 0.58, 1],
};

/** Solves a CSS-style cubic-bezier easing curve: input progress x (0-1) -> eased y. */
export function cubicBezier(h: BezierHandles, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const [x1, y1, x2, y2] = h;
  const bx = (t: number) => 3 * (1 - t) * (1 - t) * t * x1 + 3 * (1 - t) * t * t * x2 + t * t * t;
  const by = (t: number) => 3 * (1 - t) * (1 - t) * t * y1 + 3 * (1 - t) * t * t * y2 + t * t * t;
  // x(t) is monotonic for x1,x2 in [0,1]; bisection is slow-ish but unconditionally stable.
  let lo = 0;
  let hi = 1;
  let t = x;
  for (let i = 0; i < 40; i++) {
    t = (lo + hi) / 2;
    const v = bx(t);
    if (Math.abs(v - x) < 1e-7) break;
    if (v < x) lo = t;
    else hi = t;
  }
  return by(t);
}

/** Maps linear progress u (0-1) through the key's interpolation mode. */
export function easeProgress(key: Pick<Keyframe, "interp" | "bezier">, u: number): number {
  const mode: Interpolation = key.interp;
  switch (mode) {
    case "step":
      return 0;
    case "linear":
      return u;
    case "bezier":
      return cubicBezier(key.bezier ?? EASE.ease, u);
    default:
      return cubicBezier(EASE[mode], u);
  }
}

export function lerp3(a: Vec3, b: Vec3, k: number): Vec3 {
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}
