import { describe, expect, it } from "vitest";
import {
  createSliderGesture,
  decideGesture,
  isTapGesture,
  EDGE_ORBIT_PX,
  LONG_PRESS_ORBIT_MS,
  type GestureInput,
} from "../src/viewport";

// gesture arbitration and slider
// preview/commit (Muse-11). The decision table is pure; the feel on a real
// phone (hold timing, edge strip vs Android back gesture) still needs a device check.

const base: GestureInput = {
  pointerCount: 1,
  hitSelected: true,
  mode: "object",
  moveTool: true,
  edgeDistancePx: 200,
};

describe("decideGesture (orbit stays reachable)", () => {
  it.each([
    // The bug: model fills the screen, Move on — every drag used to move it.
    ["selected + Move on, centre", {}, "move"],
    ["selected + Move on, edge strip", { edgeDistancePx: EDGE_ORBIT_PX }, "orbit"],
    ["selected + Move on, just inside edge strip", { edgeDistancePx: EDGE_ORBIT_PX + 1 }, "move"],
    ["selected + Move on, hold then drag", { longPress: true }, "orbit"],
    ["selected + Move off", { moveTool: false }, "orbit"],
    ["empty space, Move on", { hitSelected: false }, "orbit"],
    ["another object, Move on", { hitSelected: false, mode: "sculpt" as const }, "orbit"],
    ["animate + Move on", { mode: "animate" as const }, "move"],
    ["animate + Move off", { mode: "animate" as const, moveTool: false }, "orbit"],
    ["sculpt on selected", { mode: "sculpt" as const }, "sculpt"],
    ["sculpt edge strip orbits instead of stroking", { mode: "sculpt" as const, edgeDistancePx: 4 }, "orbit"],
    ["sculpt hold then drag orbits", { mode: "sculpt" as const, longPress: true }, "orbit"],
    ["paint on selected", { mode: "paint" as const }, "paint"],
    ["paint edge strip orbits instead of stroking", { mode: "paint" as const, edgeDistancePx: 0 }, "orbit"],
    ["paint hold then drag orbits", { mode: "paint" as const, longPress: true }, "orbit"],
    ["edit drag orbits (tap selects faces)", { mode: "edit" as const }, "orbit"],
    ["two fingers are the camera, even mid-stroke", { pointerCount: 2, mode: "paint" as const }, "camera"],
    ["three fingers are the camera", { pointerCount: 3 }, "camera"],
    ["gizmo hit wins over the edge strip (reserved, no gizmo yet)", { hitGizmo: true, edgeDistancePx: 0 }, "move"],
    ["hold wins over gizmo", { hitGizmo: true, longPress: true }, "orbit"],
  ] as [string, Partial<GestureInput>, string][])("%s -> %s", (_name, patch, expected) => {
    expect(decideGesture({ ...base, ...patch })).toBe(expected);
  });

  it("hold threshold is long enough not to steal a careful tap, short enough to discover", () => {
    expect(LONG_PRESS_ORBIT_MS).toBeGreaterThanOrEqual(400);
    expect(LONG_PRESS_ORBIT_MS).toBeLessThanOrEqual(600);
  });
});

describe("isTapGesture", () => {
  it("careful/slow taps count, drags and holds do not", () => {
    expect(isTapGesture(0, 80)).toBe(true);
    expect(isTapGesture(13, 599)).toBe(true);
    expect(isTapGesture(14, 100)).toBe(false); // moved too far: it was a drag/orbit
    expect(isTapGesture(2, 600)).toBe(false); // held: long-press orbit territory
    expect(isTapGesture(99, 450)).toBe(false); // suppressed after hold-to-orbit
  });
});

describe("createSliderGesture (preview while sliding, one commit per gesture)", () => {
  it("many previews, exactly one commit on release", () => {
    const previews: number[] = [];
    const commits: number[] = [];
    const g = createSliderGesture(0.2, (v) => previews.push(v), (v) => commits.push(v));
    for (let i = 1; i <= 20; i++) g.input(0.2 + i * 0.01);
    expect(previews).toHaveLength(20);
    expect(commits).toHaveLength(0); // no command/undo churn while sliding
    g.change(0.4);
    expect(commits).toEqual([0.4]); // 1 command = 1 undo step per gesture
    g.change(0.4); // duplicate change event must not commit again
    expect(commits).toEqual([0.4]);
  });

  it("dragging back to the start value commits nothing (no no-op undo)", () => {
    const commits: number[] = [];
    const g = createSliderGesture(1, () => {}, (v) => commits.push(v));
    g.input(2.5);
    g.input(1);
    g.change(1);
    expect(commits).toHaveLength(0);
  });

  it("a second gesture commits again from the new value (keyboard steps too)", () => {
    const commits: number[] = [];
    const g = createSliderGesture(0, () => {}, (v) => commits.push(v));
    g.input(0.01);
    g.change(0.01); // arrow key: input+change per step
    g.input(0.02);
    g.change(0.02);
    g.input(0.5);
    g.change(0.5); // next drag gesture
    expect(commits).toEqual([0.01, 0.02, 0.5]);
  });
});
