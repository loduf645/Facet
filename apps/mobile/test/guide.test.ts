import { describe, expect, it } from "vitest";
import { guideAutoDone, guideAutoEnabled, type GuideAutoState } from "../src/guide";

const state = (over: Partial<GuideAutoState> = {}): GuideAutoState => ({
  objectCount: 0,
  hasSelection: false,
  materialSignature: "|default",
  ...over,
});

describe("guide auto-advance", () => {
  it("added: only on an empty scene, completes when an object appears", () => {
    expect(guideAutoEnabled("added", state())).toBe(true);
    expect(guideAutoDone("added", state(), state({ objectCount: 1 }), 0)).toBe(true);
    expect(guideAutoDone("added", state(), state(), 99999)).toBe(false);
  });

  it("added: restart on a scene that already has objects never auto-advances", () => {
    const start = state({ objectCount: 2 });
    expect(guideAutoEnabled("added", start)).toBe(false);
    expect(guideAutoDone("added", start, state({ objectCount: 3 }), 99999)).toBe(false);
  });

  it("selected: pre-existing selection does not skip the step", () => {
    const start = state({ objectCount: 1, hasSelection: true });
    expect(guideAutoEnabled("selected", start)).toBe(false);
    expect(guideAutoDone("selected", start, start, 99999)).toBe(false);
  });

  it("selected: new selection completes only after the dwell", () => {
    const start = state({ objectCount: 1 });
    const current = state({ objectCount: 1, hasSelection: true });
    expect(guideAutoDone("selected", start, current, 1000)).toBe(false);
    expect(guideAutoDone("selected", start, current, 3000)).toBe(true);
  });

  it("material: change on the same object completes, selection switch does not", () => {
    const start = state({ objectCount: 2, hasSelection: true, materialSignature: "obj1|mat:1:0:0" });
    expect(guideAutoDone("material", start, state({ hasSelection: true, materialSignature: "obj1|mat:0:1:0" }), 0)).toBe(true);
    expect(guideAutoDone("material", start, state({ hasSelection: true, materialSignature: "obj2|mat:0:1:0" }), 0)).toBe(false);
    expect(guideAutoDone("material", start, start, 99999)).toBe(false);
  });

  it("material: entered with no selection never completes from selecting alone", () => {
    const start = state({ objectCount: 1 });
    const current = state({ objectCount: 1, hasSelection: true, materialSignature: "obj1|mat:1:0:0" });
    expect(guideAutoDone("material", start, current, 99999)).toBe(false);
  });

  it("camera: completes after the dwell", () => {
    expect(guideAutoDone("camera", state(), state(), 1000)).toBe(false);
    expect(guideAutoDone("camera", state(), state(), 2000)).toBe(true);
  });
});
