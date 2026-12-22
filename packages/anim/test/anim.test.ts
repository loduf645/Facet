import { describe, expect, it } from "vitest";
import { bakeClip, eulerToQuaternion, createClip, cubicBezier, findTrack, lastKeyTime, moveKey, normalizeTime, removeKey, sampleClip, sampleTrack, setKey, validateClip, cloneClip } from "../src";

describe("keys", () => {
  it("keeps keys sorted and replaces a key at the same time", () => {
    const c = createClip("c1", "A");
    setKey(c, "o1", "position", 1, [1, 0, 0]);
    setKey(c, "o1", "position", 0, [0, 0, 0]);
    setKey(c, "o1", "position", 1, [5, 0, 0]);
    const keys = findTrack(c, "o1", "position")!.keys;
    expect(keys.map((k) => k.time)).toEqual([0, 1]);
    expect(keys[1].value).toEqual([5, 0, 0]);
  });
  it("removes the track when its last key goes", () => {
    const c = createClip("c1", "A");
    setKey(c, "o1", "scale", 0.5, [1, 1, 1]);
    expect(removeKey(c, "o1", "scale", 0.5)).toBe(true);
    expect(c.tracks).toHaveLength(0);
    expect(removeKey(c, "o1", "scale", 0.5)).toBe(false);
  });
  it("moves keys and overwrites the destination", () => {
    const c = createClip("c1", "A");
    setKey(c, "o1", "position", 0, [0, 0, 0]);
    setKey(c, "o1", "position", 1, [1, 0, 0]);
    expect(moveKey(c, "o1", "position", 0, 1)).toBe(true);
    const keys = findTrack(c, "o1", "position")!.keys;
    expect(keys).toHaveLength(1);
    expect(keys[0].value).toEqual([0, 0, 0]);
    expect(moveKey(c, "o1", "position", 9, 2)).toBe(false);
  });
});

describe("sampling", () => {
  const track = () => {
    const c = createClip("c", "A");
    setKey(c, "o", "position", 0, [0, 0, 0]);
    setKey(c, "o", "position", 2, [4, 0, 0]);
    return c;
  };
  it("interpolates linearly, clamps outside the range", () => {
    const t = findTrack(track(), "o", "position")!;
    expect(sampleTrack(t, 1)).toEqual([2, 0, 0]);
    expect(sampleTrack(t, -5)).toEqual([0, 0, 0]);
    expect(sampleTrack(t, 9)).toEqual([4, 0, 0]);
  });
  it("step holds the previous value", () => {
    const c = createClip("c", "A");
    setKey(c, "o", "position", 0, [0, 0, 0], "step");
    setKey(c, "o", "position", 2, [4, 0, 0]);
    expect(sampleTrack(findTrack(c, "o", "position")!, 1.99)).toEqual([0, 0, 0]);
    expect(sampleTrack(findTrack(c, "o", "position")!, 2)).toEqual([4, 0, 0]);
  });
  it("easing is symmetric at the midpoint and slower at the ends", () => {
    expect(cubicBezier([0.42, 0, 0.58, 1], 0.5)).toBeCloseTo(0.5, 4);
    expect(cubicBezier([0.42, 0, 0.58, 1], 0.1)).toBeLessThan(0.1);
    expect(cubicBezier([0, 0, 1, 1], 0.3)).toBeCloseTo(0.3, 4);
  });
  it("rotation spins multiple turns (no shortest-path wrapping)", () => {
    const c = createClip("c", "A");
    setKey(c, "o", "rotation", 0, [0, 0, 0]);
    setKey(c, "o", "rotation", 1, [0, Math.PI * 4, 0]);
    expect(sampleClip(c, 0.5).get("o")!.rotation![1]).toBeCloseTo(Math.PI * 2, 6);
  });
  it("only reports channels that are animated", () => {
    const pose = sampleClip(track(), 1).get("o")!;
    expect(pose.position).toBeDefined();
    expect(pose.rotation).toBeUndefined();
  });
});

describe("time", () => {
  it("loops or clamps", () => {
    const c = createClip("c", "A", { duration: 2, loop: true });
    expect(normalizeTime(c, 2.5)).toBeCloseTo(0.5);
    expect(normalizeTime(c, -0.5)).toBeCloseTo(1.5);
    c.loop = false;
    expect(normalizeTime(c, 5)).toBe(2);
    expect(normalizeTime(c, -1)).toBe(0);
  });
});

describe("validation", () => {
  it("accepts good clips and rejects broken ones", () => {
    const c = createClip("c", "A");
    setKey(c, "o", "position", 0, [0, 0, 0]);
    expect(validateClip(c)).toEqual([]);
    const bad = cloneClip(c);
    bad.tracks[0].keys.push({ time: 0, value: [0, 0, NaN], interp: "linear" });
    expect(validateClip(bad).length).toBeGreaterThan(0);
    expect(validateClip({ ...c, duration: 0 })).toContain("duration must be > 0");
    expect(lastKeyTime(c)).toBe(0);
  });
});

describe("export baking", () => {
  it("bakes one sample per frame with unit quaternions", () => {
    const c = createClip("c", "A", { duration: 1, fps: 10 });
    setKey(c, "o", "rotation", 0, [0, 0, 0]);
    setKey(c, "o", "rotation", 1, [0, Math.PI * 2, 0]);
    setKey(c, "o", "position", 0, [0, 0, 0]);
    const baked = bakeClip(c);
    const rot = baked.find((b) => b.channel === "rotation")!;
    expect(rot.times).toHaveLength(11);
    expect(rot.values).toHaveLength(44);
    for (let i = 0; i < 11; i++) {
      const q = rot.values.slice(i * 4, i * 4 + 4);
      expect(Math.hypot(...q)).toBeCloseTo(1, 6);
    }
    expect(baked.find((b) => b.channel === "position")!.values).toHaveLength(33);
  });
  it("matches three.js XYZ euler convention", () => {
    // 90deg about X then nothing else
    const q = eulerToQuaternion([Math.PI / 2, 0, 0]);
    expect(q[0]).toBeCloseTo(Math.SQRT1_2, 6);
    expect(q[3]).toBeCloseTo(Math.SQRT1_2, 6);
  });
});
