/**
 * Light haptic tick for committed actions : delete, keyframe.
 * Deliberately tiny (10 ms) and sparse — never on drags or previews.
 * Honours prefers-reduced-motion as the closest available signal that
 * the user does not want extra sensory feedback.
 */
export function hapticTick(): void {
  try {
    if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
    if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    navigator.vibrate(10);
  } catch {
    // Vibration is best-effort feedback; never break the action.
  }
}
