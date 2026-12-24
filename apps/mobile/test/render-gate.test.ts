import { describe, expect, it } from "vitest";
import { onRenderResume, renderPaused, setCanvasInteracting, setOverlayOpen } from "../src/render-gate";
import { minZoomDistance } from "../src/viewport";

describe("render pause gate ", () => {
  it("pauses while any overlay is open, resumes when the last closes", () => {
    let resumes = 0;
    onRenderResume(() => resumes++);
    expect(renderPaused()).toBe(false);
    setOverlayOpen("sheet:Menu:1", true);
    setOverlayOpen("dialog:Delete:1", true);
    expect(renderPaused()).toBe(true);
    setOverlayOpen("sheet:Menu:1", false);
    expect(renderPaused()).toBe(true);
    setOverlayOpen("dialog:Delete:1", false);
    expect(renderPaused()).toBe(false);
    expect(resumes).toBe(1);
  });

  it("canvas interaction overrides the pause", () => {
    setOverlayOpen("sheet:Material:1", true);
    expect(renderPaused()).toBe(true);
    setCanvasInteracting(true);
    expect(renderPaused()).toBe(false);
    setCanvasInteracting(false);
    expect(renderPaused()).toBe(true);
    setOverlayOpen("sheet:Material:1", false);
    expect(renderPaused()).toBe(false);
  });

  it("nothing pauses rendering by default (guide holds no pause)", () => {
    expect(renderPaused()).toBe(false);
  });
});

describe("minZoomDistance ", () => {
  it("stops just outside a typical model, caps large scenes, floors tiny ones", () => {
    expect(minZoomDistance(0.75)).toBeCloseTo(0.675);
    expect(minZoomDistance(10)).toBe(2.5);
    expect(minZoomDistance(0.1)).toBe(0.3);
    expect(minZoomDistance(0)).toBe(0.3);
    expect(minZoomDistance(Number.NaN)).toBe(0.3);
  });
});
