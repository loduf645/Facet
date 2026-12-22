export type Vec3 = [number, number, number];

export const channels = ["position", "rotation", "scale"] as const;
export type Channel = (typeof channels)[number];

/** How the value moves from this key to the next one. */
export const interpolations = ["linear", "step", "ease", "easeIn", "easeOut", "bezier"] as const;
export type Interpolation = (typeof interpolations)[number];

/** CSS-style cubic-bezier control points (x1, y1, x2, y2); x values must be within 0-1. */
export type BezierHandles = [number, number, number, number];

export interface Keyframe {
  /** Seconds from clip start. */
  time: number;
  value: Vec3;
  interp: Interpolation;
  /** Only used when `interp` is "bezier". */
  bezier?: BezierHandles;
}

export interface Track {
  objectId: string;
  channel: Channel;
  /** Sorted by time, strictly increasing. */
  keys: Keyframe[];
}

export interface Clip {
  id: string;
  name: string;
  /** Seconds; keys beyond this are kept but not played. */
  duration: number;
  fps: number;
  loop: boolean;
  tracks: Track[];
}

/** Pose produced by sampling; only channels that have a track appear. */
export interface Pose {
  position?: Vec3;
  rotation?: Vec3;
  scale?: Vec3;
}
