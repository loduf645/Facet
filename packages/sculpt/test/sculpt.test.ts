import { describe, expect, it } from "vitest";
import { createPlane, createUVSphere, type Vec3 } from "@facet/core";
import { SculptSession, falloff } from "../src";

const up: Vec3 = [0, 1, 0];

describe("sculpt brushes", () => {
  it("falloff is 1 at the centre and 0 at the radius", () => {
    expect(falloff(0, 1)).toBe(1);
    expect(falloff(1, 1)).toBe(0);
    expect(falloff(0.5, 1)).toBeGreaterThan(0);
    expect(falloff(0.5, 1)).toBeLessThan(1);
  });

  it("draw lifts vertices inside the radius only, along the surface normal", () => {
    const plane = createPlane(4, 8);
    const session = new SculptSession(plane);
    const before = plane.positions.map((p) => [...p]);
    const touched = session.applyDab({ point: [0, 0, 0], normal: up }, { type: "draw", radius: 1, strength: 1 });
    expect(touched).toBeGreaterThan(0);
    plane.positions.forEach((p, i) => {
      const d = Math.hypot(before[i][0], before[i][2]);
      if (d >= 1) expect(p[1]).toBe(0);
      else expect(p[1]).toBeGreaterThanOrEqual(0);
      expect(p[0]).toBe(before[i][0]);
    });
    const centre = plane.positions.findIndex((_, i) => before[i][0] === 0 && before[i][2] === 0);
    expect(plane.positions[centre][1]).toBeGreaterThan(0);
  });

  it("invert carves in the opposite direction", () => {
    const plane = createPlane(4, 8);
    new SculptSession(plane).applyDab({ point: [0, 0, 0], normal: up }, { type: "draw", radius: 1, strength: 1, invert: true });
    expect(Math.min(...plane.positions.map((p) => p[1]))).toBeLessThan(0);
  });

  it("smooth reduces roughness", () => {
    const plane = createPlane(4, 8);
    plane.positions.forEach((p, i) => {
      p[1] = i % 2 === 0 ? 0.2 : -0.2;
    });
    const roughness = () => Math.max(...plane.positions.map((p) => Math.abs(p[1])));
    const before = roughness();
    const session = new SculptSession(plane);
    for (let i = 0; i < 5; i++) session.applyDab({ point: [0, 0, 0], normal: up }, { type: "smooth", radius: 3, strength: 1 });
    expect(roughness()).toBeLessThan(before);
  });

  it("flatten pulls vertices onto a plane", () => {
    const plane = createPlane(4, 8);
    plane.positions.forEach((p, i) => {
      p[1] = (i % 3) * 0.1;
    });
    const spread = () => Math.max(...plane.positions.map((p) => p[1])) - Math.min(...plane.positions.map((p) => p[1]));
    const before = spread();
    new SculptSession(plane).applyDab({ point: [0, 0, 0], normal: up }, { type: "flatten", radius: 10, strength: 1 });
    expect(spread()).toBeLessThan(before);
  });

  it("inflate grows a sphere", () => {
    const sphere = createUVSphere(0.5, 12, 8);
    const before = sphere.signedVolume();
    new SculptSession(sphere).applyDab({ point: [0, 0.5, 0], normal: up }, { type: "inflate", radius: 2, strength: 1 });
    expect(sphere.signedVolume()).toBeGreaterThan(before);
  });

  it("grab drags vertices with falloff and leaves distant ones alone", () => {
    const plane = createPlane(4, 8);
    const session = new SculptSession(plane);
    const far = plane.positions.findIndex((p) => p[0] === 2 && p[2] === 2);
    const origin = [...plane.positions[far]];
    const n = session.beginGrab({ point: [0, 0, 0], normal: up }, { type: "grab", radius: 1, strength: 1 });
    expect(n).toBeGreaterThan(0);
    session.moveGrab([0, 1, 0]);
    session.endGrab();
    expect(Math.max(...plane.positions.map((p) => p[1]))).toBeCloseTo(1);
    expect(plane.positions[far]).toEqual(origin);
  });
});

describe("spatial grid region search", () => {
  it("finds the same vertices after dabs move them across cells", () => {
    const sphere = createUVSphere(1, 32, 24);
    const session = new SculptSession(sphere);
    // Repeated strong dabs at one spot pull vertices far from their start cells.
    for (let i = 0; i < 30; i++) {
      const touched = session.applyDab({ point: [0, 1, 0], normal: [0, 1, 0] }, { type: "draw", radius: 0.35, strength: 1 });
      expect(touched).toBeGreaterThan(0);
    }
    const peak = Math.max(...sphere.positions.map((p) => p[1]));
    expect(peak).toBeGreaterThan(1.25);
    // A dab where the peak now is must still find vertices (grid followed them).
    const touched = session.applyDab({ point: [0, peak, 0], normal: [0, 1, 0] }, { type: "smooth", radius: 0.3, strength: 0.5 });
    expect(touched).toBeGreaterThan(0);
    // And a dab in empty space touches nothing.
    expect(session.applyDab({ point: [10, 10, 10], normal: [0, 1, 0] }, { type: "draw", radius: 0.3, strength: 1 })).toBe(0);
  });
});
