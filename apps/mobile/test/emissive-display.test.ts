import { describe, expect, it } from "vitest";
import { EMISSIVE_TEXTURE_BASE_FLOOR, emissiveDisplay } from "../src/viewport";

// Viewport-only emissive display rule: global tone mapping stays ACES 1.15,
// material data and exports are untouched. A material with emissive opts out
// of tone mapping and its base colour dims with emissive strength.
describe("emissiveDisplay", () => {
  it("no emissive: tone mapping stays on, base untouched", () => {
    expect(emissiveDisplay([0, 0, 0], false)).toEqual({ strength: 0, toneMapped: true, baseScale: 1 });
    expect(emissiveDisplay(undefined, true)).toEqual({ strength: 0, toneMapped: true, baseScale: 1 });
  });

  it("weak emissive: toneMapped off, base almost unchanged", () => {
    const d = emissiveDisplay([0.08, 0.02, 0], false);
    expect(d.toneMapped).toBe(false);
    expect(d.strength).toBeCloseTo(0.08);
    expect(d.baseScale).toBeCloseTo(0.92);
  });

  it("strength is the strongest channel; base dims in proportion", () => {
    expect(emissiveDisplay([0.5, 0.1, 0.2], false).baseScale).toBeCloseTo(0.5);
    expect(emissiveDisplay([0.2, 0.2, 0.2], false).baseScale).toBeCloseTo(0.8);
    expect(emissiveDisplay([0.1, 0.9, 0.3], false).baseScale).toBeCloseTo(0.1);
  });

  it("full emissive: base goes black so the glow colour is not washed out", () => {
    expect(emissiveDisplay([1, 0.12, 0], false)).toEqual({ strength: 1, toneMapped: false, baseScale: 0 });
    expect(emissiveDisplay([1, 1, 1], false).baseScale).toBe(0);
  });

  it("textured emissive keeps a base floor so the texture does not vanish", () => {
    // material.color multiplies the map: black base would erase the pattern.
    expect(emissiveDisplay([1, 0.12, 0], true).baseScale).toBe(EMISSIVE_TEXTURE_BASE_FLOOR);
    expect(emissiveDisplay([0.9, 0, 0], true).baseScale).toBe(EMISSIVE_TEXTURE_BASE_FLOOR);
    // Below the floor crossover the proportional rule still applies.
    expect(emissiveDisplay([0.5, 0, 0], true).baseScale).toBeCloseTo(0.5);
    expect(emissiveDisplay([0.08, 0, 0], true).baseScale).toBeCloseTo(0.92);
  });

  it("out-of-range emissive from imported data is clamped", () => {
    expect(emissiveDisplay([2, 0, 0], false)).toEqual({ strength: 1, toneMapped: false, baseScale: 0 });
    expect(emissiveDisplay([-1, 0, 0], false).toneMapped).toBe(true);
  });
});
