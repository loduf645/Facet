import type { Vec3 } from "@facet/core";

/**
 * Pure animation preset helpers. Each preset expands into loopable
 * keyframes relative to a base transform: the first and last key share a
 * value (so a looping clip has no jump), except spin whose rotation ends
 * at base + 2π·cycles (visually identical, numerically continuous).
 */

export type AnimPreset = "spin" | "bob" | "swing" | "pulse";

export interface PresetKeyframe {
  channel: "position" | "rotation" | "scale";
  time: number;
  value: Vec3;
  interp: "linear" | "ease";
}

export interface PresetOptions {
  duration: number;
  base: { position: Vec3; rotation: Vec3; scale: Vec3 };
  axis?: "x" | "y" | "z";
  amount?: number;
  cycles?: number;
}

const AXIS_INDEX = { x: 0, y: 1, z: 2 } as const;
const SAMPLES_PER_CYCLE = 8;

export function presetKeyframes(preset: AnimPreset, opts: PresetOptions): PresetKeyframe[] {
  const duration = Math.max(opts.duration, 0.01);
  const cycles = Math.max(1, Math.round(opts.cycles ?? 1));
  const { base } = opts;

  if (preset === "spin") {
    const axis = AXIS_INDEX[opts.axis ?? "y"];
    const turns = Math.max(1, Math.round(opts.amount ?? cycles));
    const start = [...base.rotation] as Vec3;
    const end = [...base.rotation] as Vec3;
    end[axis] += Math.PI * 2 * turns;
    return [
      { channel: "rotation", time: 0, value: start, interp: "linear" },
      { channel: "rotation", time: duration, value: end, interp: "linear" },
    ];
  }

  const channel = preset === "bob" ? "position" : preset === "swing" ? "rotation" : "scale";
  const axis = AXIS_INDEX[opts.axis ?? (preset === "swing" ? "z" : "y")];
  const rawAmount = opts.amount ?? (preset === "bob" ? 0.1 : preset === "swing" ? 0.4 : 0.15);
  const amount = preset === "pulse" ? Math.min(Math.abs(rawAmount), 0.9) : preset === "swing" ? Math.max(-Math.PI, Math.min(Math.PI, rawAmount)) : Math.max(-100, Math.min(100, rawAmount));
  const baseValue = base[channel];
  const steps = SAMPLES_PER_CYCLE * cycles;
  const keys: PresetKeyframe[] = [];
  for (let i = 0; i <= steps; i++) {
    const phase = (i / steps) * Math.PI * 2 * cycles;
    const offset = Math.sin(phase) * amount;
    const value = [...baseValue] as Vec3;
    if (preset === "pulse") {
      for (let a = 0; a < 3; a++) value[a] = baseValue[a] * (1 + offset);
    } else {
      value[axis] = baseValue[axis] + offset;
    }
    keys.push({ channel, time: (i / steps) * duration, value, interp: "ease" });
  }
  return keys;
}
