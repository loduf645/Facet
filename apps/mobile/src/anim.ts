import type { Clip } from "@facet/anim";
import { app, emit, emitPose, run, selectedObject } from "./state";
import { hapticTick } from "./haptics";

/** The clip being edited; falls back to the first clip so the timeline never points at nothing. */
export function activeClip(): Clip | null {
  const clips = app.doc.clips;
  const picked = app.anim.clipId ? clips.get(app.anim.clipId) : undefined;
  if (picked) return picked;
  const first = clips.values().next().value as Clip | undefined;
  app.anim.clipId = first?.id ?? null;
  return first ?? null;
}

/**
 * Whether the export sheet should offer the animation toggle: the clip must
 * key at least one object that will actually be exported (visible, non-empty,
 * unlocked), directly or through a live mirror copy of a keyed source.
 */
export function clipKeysExported(
  clip: Clip | null,
  objects: { id: string; faceCount: number; locked?: boolean; mirrorSourceId?: string }[],
  lockedIds: ReadonlySet<string> = new Set(),
): boolean {
  if (!clip) return false;
  const keyed = new Set(clip.tracks.filter((t) => t.keys.length > 0).map((t) => t.objectId));
  return objects.some(
    (o) =>
      o.faceCount > 0 &&
      ((keyed.has(o.id) && !o.locked) ||
        (o.mirrorSourceId !== undefined && keyed.has(o.mirrorSourceId) && !lockedIds.has(o.mirrorSourceId))),
  );
}

export function createClip(): void {
  const res = run({ type: "anim.createClip" });
  if (res.ok) {
    app.anim.clipId = (res.result as { id: string }).id;
    app.anim.time = 0;
    emit();
  }
}

/** Moves the playhead locally (cheap). Call `commitTime` when the gesture ends. */
export function seek(time: number): void {
  const clip = activeClip();
  if (!clip) return;
  app.anim.time = Math.min(Math.max(time, 0), clip.duration);
  app.doc.previewPose(clip.id, app.anim.time);
  // Local preview pose is transient: autosave/save must not capture it
  // as base transforms (same class closed on the Worker in audit r2).
  app.transientPose = app.anim.time !== 0;
  emitPose();
}

/** Records the playhead as a real command so the shared session (AI agents) sees the same pose. */
export function commitTime(): void {
  const clip = activeClip();
  if (!clip) return;
  run({ type: "anim.setTime", clipId: clip.id, time: app.anim.time });
}

let raf = 0;
let last = 0;

export function play(): void {
  const clip = activeClip();
  if (!clip || app.anim.playing) return;
  if (!clip.loop && app.anim.time >= clip.duration) app.anim.time = 0;
  app.anim.playing = true;
  last = performance.now();
  const tick = (now: number) => {
    const c = activeClip();
    if (!app.anim.playing || !c) return;
    let t = app.anim.time + (now - last) / 1000;
    last = now;
    if (t >= c.duration) {
      if (c.loop) t %= c.duration;
      else {
        seek(c.duration);
        pause();
        return;
      }
    }
    seek(t);
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  emit();
}

export function pause(): void {
  if (!app.anim.playing) return;
  app.anim.playing = false;
  cancelAnimationFrame(raf);
  commitTime();
  emit();
}

/** Keys the selected object's current transform at the playhead, creating a clip if needed. */
export function keySelected(channels?: ("position" | "rotation" | "scale")[]): void {
  const obj = selectedObject();
  if (!obj) return;
  let clip = activeClip();
  if (!clip) {
    createClip();
    clip = activeClip();
    if (!clip) return;
  }
  if (run({ type: "anim.keyObject", clipId: clip.id, objectId: obj.id, time: app.anim.time, channels }).ok) hapticTick();
}

/** Distinct key times of the selected object in the active clip (for the timeline row). */
export function selectedKeyTimes(): number[] {
  const obj = selectedObject();
  const clip = activeClip();
  if (!obj || !clip) return [];
  const times = new Set<number>();
  for (const t of clip.tracks) if (t.objectId === obj.id) for (const k of t.keys) times.add(k.time);
  return [...times].sort((a, b) => a - b);
}

export function deleteKeyAtPlayhead(): void {
  const obj = selectedObject();
  const clip = activeClip();
  if (!obj || !clip) return;
  for (const t of clip.tracks) {
    if (t.objectId !== obj.id) continue;
    if (t.keys.some((k) => Math.abs(k.time - app.anim.time) < 0.5 / clip.fps)) {
      const key = t.keys.find((k) => Math.abs(k.time - app.anim.time) < 0.5 / clip.fps)!;
      run({ type: "anim.deleteKey", clipId: clip.id, objectId: obj.id, channel: t.channel, time: key.time });
    }
  }
}
