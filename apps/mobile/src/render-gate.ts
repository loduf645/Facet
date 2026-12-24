/**
 * Central render-pause gate .
 *
 * Sheet scrolling still ghosted after layer isolation : the
 * WebGL canvas repainting behind a translucent backdrop is the remaining
 * suspect. While a sheet or dialog is open the viewport loop skips
 * rendering, so the canvas is a static layer and nothing blends with
 * scrolling DOM text. Dirty state is kept, so the first frame after the
 * overlay closes is fresh.
 *
 * The onboarding guide must never hold this pause: it is non-modal and
 * needs a live viewport. When it did, the canvas went blank (drawing
 * buffer cleared by resize/rotation, repaint withheld) until the user
 * moved the camera. An active canvas interaction (pointer down / wheel)
 * also overrides the pause.
 */
const holders = new Set<string>();
let interacting = false;
const resumeListeners = new Set<() => void>();

export function setOverlayOpen(id: string, open: boolean): void {
  const was = renderPaused();
  if (open) holders.add(id);
  else holders.delete(id);
  if (was && !renderPaused()) for (const fn of resumeListeners) fn();
}

export function setCanvasInteracting(active: boolean): void {
  const was = renderPaused();
  interacting = active;
  if (was && !renderPaused()) for (const fn of resumeListeners) fn();
}

export function renderPaused(): boolean {
  return holders.size > 0 && !interacting;
}

/** Called when the gate opens again; viewport marks itself dirty. */
export function onRenderResume(fn: () => void): void {
  resumeListeners.add(fn);
}
