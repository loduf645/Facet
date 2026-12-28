import { easeProgress, lerp3 } from "./interp";
import { channels, interpolations, type BezierHandles, type Channel, type Clip, type Interpolation, type Keyframe, type Pose, type Track, type Vec3 } from "./types";

/** Key times closer than this (seconds) are considered the same key. */
export const TIME_EPSILON = 1e-4;

export function roundTime(t: number): number {
  return Math.round(t / TIME_EPSILON) * TIME_EPSILON;
}

export function createClip(id: string, name: string, opts: { duration?: number; fps?: number; loop?: boolean } = {}): Clip {
  return { id, name, duration: opts.duration ?? 2, fps: opts.fps ?? 30, loop: opts.loop ?? true, tracks: [] };
}

export function cloneClip(c: Clip): Clip {
  return {
    ...c,
    tracks: c.tracks.map((t) => ({ ...t, keys: t.keys.map((k) => ({ ...k, value: [...k.value] as Vec3, bezier: k.bezier ? ([...k.bezier] as BezierHandles) : undefined })) })),
  };
}

export function findTrack(clip: Clip, objectId: string, channel: Channel): Track | undefined {
  return clip.tracks.find((t) => t.objectId === objectId && t.channel === channel);
}

/** Inserts or replaces a key at `time` (creating the track if needed). Mutates the clip. */
export function setKey(
  clip: Clip,
  objectId: string,
  channel: Channel,
  time: number,
  value: Vec3,
  interp: Interpolation = "linear",
  bezier?: BezierHandles,
): void {
  let track = findTrack(clip, objectId, channel);
  if (!track) {
    track = { objectId, channel, keys: [] };
    clip.tracks.push(track);
  }
  const t = roundTime(time);
  const key: Keyframe = { time: t, value: [...value], interp, ...(interp === "bezier" ? { bezier: bezier ?? [0.42, 0, 0.58, 1] } : {}) };
  const i = track.keys.findIndex((k) => Math.abs(k.time - t) < TIME_EPSILON / 2);
  if (i >= 0) track.keys[i] = key;
  else {
    track.keys.push(key);
    track.keys.sort((a, b) => a.time - b.time);
  }
}

/** Removes the key at `time`; drops the track when it becomes empty. Returns whether a key was removed. */
export function removeKey(clip: Clip, objectId: string, channel: Channel, time: number): boolean {
  const track = findTrack(clip, objectId, channel);
  if (!track) return false;
  const t = roundTime(time);
  const i = track.keys.findIndex((k) => Math.abs(k.time - t) < TIME_EPSILON / 2);
  if (i < 0) return false;
  track.keys.splice(i, 1);
  if (track.keys.length === 0) clip.tracks.splice(clip.tracks.indexOf(track), 1);
  return true;
}

/** Moves a key to a new time, replacing any key already there. Returns whether the key existed. */
export function moveKey(clip: Clip, objectId: string, channel: Channel, time: number, newTime: number): boolean {
  const track = findTrack(clip, objectId, channel);
  if (!track) return false;
  const t = roundTime(time);
  const key = track.keys.find((k) => Math.abs(k.time - t) < TIME_EPSILON / 2);
  if (!key) return false;
  removeKey(clip, objectId, channel, t);
  setKey(clip, objectId, channel, newTime, key.value, key.interp, key.bezier);
  return true;
}

export function sampleTrack(track: Track, time: number): Vec3 | null {
  const keys = track.keys;
  if (keys.length === 0) return null;
  if (time <= keys[0].time) return [...keys[0].value];
  const last = keys[keys.length - 1];
  if (time >= last.time) return [...last.value];
  // binary search for the segment [lo, lo+1] containing time
  let lo = 0;
  let hi = keys.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid].time <= time) lo = mid;
    else hi = mid;
  }
  const a = keys[lo];
  const b = keys[hi];
  if (a.interp === "step") return [...a.value];
  const u = (time - a.time) / (b.time - a.time);
  return lerp3(a.value, b.value, easeProgress(a, u));
}

/** Wraps (loop) or clamps `time` into [0, duration]. */
export function normalizeTime(clip: Clip, time: number): number {
  if (clip.duration <= 0) return 0;
  if (clip.loop) {
    if (time === clip.duration) return clip.duration; // end pose stays reachable
    const m = time % clip.duration;
    return m < 0 ? m + clip.duration : m;
  }
  return Math.min(Math.max(time, 0), clip.duration);
}

/**
 * Evaluates every track at `time` (after loop/clamp). Rotation is interpolated per Euler
 * component, so multi-turn spins (0 -> 6.28 rad) work; there is no shortest-path surprise.
 */
export function sampleClip(clip: Clip, time: number): Map<string, Pose> {
  const t = normalizeTime(clip, time);
  const out = new Map<string, Pose>();
  for (const track of clip.tracks) {
    const v = sampleTrack(track, t);
    if (!v) continue;
    const pose = out.get(track.objectId) ?? {};
    pose[track.channel] = v;
    out.set(track.objectId, pose);
  }
  return out;
}

/** Problems with a clip (used when loading files and on remote input). Empty array = valid. */
export function validateClip(clip: Clip): string[] {
  const problems: string[] = [];
  if (!(clip.duration > 0)) problems.push("duration must be > 0");
  if (!(clip.fps >= 1 && clip.fps <= 240)) problems.push("fps must be in 1..240");
  const seen = new Set<string>();
  for (const track of clip.tracks) {
    if (!channels.includes(track.channel)) problems.push(`unknown channel "${track.channel}"`);
    const id = `${track.objectId}/${track.channel}`;
    if (seen.has(id)) problems.push(`duplicate track ${id}`);
    seen.add(id);
    track.keys.forEach((k, i) => {
      if (!Number.isFinite(k.time) || k.time < 0) problems.push(`${id}: bad time at key ${i}`);
      if (i > 0 && !(k.time > track.keys[i - 1].time)) problems.push(`${id}: keys not strictly increasing at ${i}`);
      if (k.value.length !== 3 || k.value.some((n) => !Number.isFinite(n))) problems.push(`${id}: bad value at key ${i}`);
      if (!interpolations.includes(k.interp)) problems.push(`${id}: unknown interpolation at key ${i}`);
    });
  }
  return problems;
}

/** Latest key time across all tracks (0 when empty). */
export function lastKeyTime(clip: Clip): number {
  let max = 0;
  for (const t of clip.tracks) for (const k of t.keys) max = Math.max(max, k.time);
  return max;
}

/** Euler XYZ (radians, three.js 'XYZ' order) -> quaternion [x, y, z, w]. */
export function eulerToQuaternion(e: Vec3): [number, number, number, number] {
  const c1 = Math.cos(e[0] / 2);
  const c2 = Math.cos(e[1] / 2);
  const c3 = Math.cos(e[2] / 2);
  const s1 = Math.sin(e[0] / 2);
  const s2 = Math.sin(e[1] / 2);
  const s3 = Math.sin(e[2] / 2);
  return [s1 * c2 * c3 + c1 * s2 * s3, c1 * s2 * c3 - s1 * c2 * s3, c1 * c2 * s3 + s1 * s2 * c3, c1 * c2 * c3 - s1 * s2 * s3];
}

export interface BakedChannel {
  objectId: string;
  channel: Channel;
  times: number[];
  /** 3 floats per time; 4 (quaternion xyzw) for rotation. */
  values: number[];
}

/**
 * Samples every track once per frame (and at the last key) so exporters that only support
 * linear interpolation reproduce easing and per-Euler-component rotation faithfully.
 * Playback range is [0, min(duration, last key)] for non-looping use; we bake [0, duration].
 */
export function bakeClip(clip: Clip): BakedChannel[] {
  const out: BakedChannel[] = [];
  const frames = Math.max(1, Math.round(clip.duration * clip.fps));
  for (const track of clip.tracks) {
    if (track.keys.length === 0) continue;
    const times: number[] = [];
    const values: number[] = [];
    let prev: [number, number, number, number] | null = null;
    for (let f = 0; f <= frames; f++) {
      const t = Math.min(f / clip.fps, clip.duration);
      const v = sampleTrack(track, t)!;
      times.push(t);
      if (track.channel === "rotation") {
        let q = eulerToQuaternion(v);
        if (prev && prev[0] * q[0] + prev[1] * q[1] + prev[2] * q[2] + prev[3] * q[3] < 0) q = [-q[0], -q[1], -q[2], -q[3]];
        prev = q;
        values.push(...q);
      } else values.push(...v);
    }
    out.push({ objectId: track.objectId, channel: track.channel, times, values });
  }
  return out;
}
