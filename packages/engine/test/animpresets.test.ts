import { describe, expect, it } from "vitest";
import { presetKeyframes } from "../src/animpresets";

const base = { position: [1, 2, 3] as [number, number, number], rotation: [0, 0.5, 0] as [number, number, number], scale: [2, 2, 2] as [number, number, number] };

describe("presetKeyframes", () => {
  it("spin: two keys, ends at base + 2π on Y by default", () => {
    const keys = presetKeyframes("spin", { duration: 2, base });
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatchObject({ channel: "rotation", time: 0, interp: "linear" });
    expect(keys[1].time).toBe(2);
    expect(keys[1].value[1]).toBeCloseTo(0.5 + Math.PI * 2);
    expect(keys[1].value[0]).toBe(0);
  });

  it("spin honours axis, amount (turns) and cycles default", () => {
    const keys = presetKeyframes("spin", { duration: 1, base, axis: "x", amount: 3 });
    expect(keys[1].value[0]).toBeCloseTo(Math.PI * 6);
    const cycled = presetKeyframes("spin", { duration: 1, base, cycles: 2 });
    expect(cycled[1].value[1]).toBeCloseTo(0.5 + Math.PI * 4);
  });

  it("bob: 8 samples/cycle + closing key, loopable, sine on Y", () => {
    const keys = presetKeyframes("bob", { duration: 1, base, amount: 0.2 });
    expect(keys).toHaveLength(9);
    expect(keys[0].channel).toBe("position");
    expect(keys[0].value).toEqual(base.position);
    expect(keys.at(-1)!.value[1]).toBeCloseTo(base.position[1]);
    expect(keys.at(-1)!.time).toBe(1);
    expect(Math.max(...keys.map((k) => k.value[1]))).toBeCloseTo(2.2);
    expect(keys.every((k) => k.value[0] === 1 && k.value[2] === 3)).toBe(true);
  });

  it("swing: rotation sine on Z, loopable, cycles scale the count", () => {
    const keys = presetKeyframes("swing", { duration: 2, base, amount: 0.5, cycles: 2 });
    expect(keys).toHaveLength(17);
    expect(keys[0].channel).toBe("rotation");
    expect(keys[0].value).toEqual(base.rotation);
    expect(keys.at(-1)!.value[2]).toBeCloseTo(0);
    expect(Math.max(...keys.map((k) => k.value[2]))).toBeCloseTo(0.5);
    expect(Math.min(...keys.map((k) => k.value[2]))).toBeCloseTo(-0.5);
  });

  it("pulse: uniform scale sine around base, loopable", () => {
    const keys = presetKeyframes("pulse", { duration: 1, base, amount: 0.25 });
    expect(keys).toHaveLength(9);
    expect(keys[0].channel).toBe("scale");
    expect(keys[0].value).toEqual([2, 2, 2]);
    expect(Math.max(...keys.map((k) => k.value[0]))).toBeCloseTo(2.5);
    expect(keys.every((k) => k.value[0] === k.value[1] && k.value[1] === k.value[2])).toBe(true);
    expect(keys.at(-1)!.value[0]).toBeCloseTo(2);
  });

  it("times are monotonic within duration", () => {
    for (const preset of ["spin", "bob", "swing", "pulse"] as const) {
      const keys = presetKeyframes(preset, { duration: 3, base });
      for (let i = 1; i < keys.length; i++) expect(keys[i].time).toBeGreaterThan(keys[i - 1].time);
      expect(keys.at(-1)!.time).toBe(3);
    }
  });
});
