import { describe, expect, it } from "vitest";
import type { Clip } from "@facet/anim";
import { clipKeysExported } from "../src/anim";

const clip = {
  id: "c1",
  name: "Walk",
  duration: 2,
  fps: 24,
  tracks: [{ objectId: "a", channel: "position", keys: [{ time: 0, value: [0, 0, 0] }] }],
} as unknown as Clip;

describe("export animation toggle decision", () => {
  it("shows only when a keyed object is actually exported", () => {
    expect(clipKeysExported(clip, [{ id: "a", faceCount: 6 }])).toBe(true);
    expect(clipKeysExported(clip, [{ id: "b", faceCount: 6 }])).toBe(false); // selected-only other object
    expect(clipKeysExported(clip, [{ id: "a", faceCount: 0 }])).toBe(false); // empty mesh
    expect(clipKeysExported(clip, [{ id: "a", faceCount: 6, locked: true }])).toBe(false);
    expect(clipKeysExported(null, [{ id: "a", faceCount: 6 }])).toBe(false);
  });

  it("counts a live mirror copy of a keyed source, unless the source is locked", () => {
    const copy = [{ id: "m", faceCount: 6, mirrorSourceId: "a" }];
    expect(clipKeysExported(clip, copy)).toBe(true);
    expect(clipKeysExported(clip, copy, new Set(["a"]))).toBe(false);
  });
});
