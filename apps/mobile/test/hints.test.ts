import { describe, expect, it } from "vitest";
import { hintText } from "../src/hints";
import type { Mode } from "../src/state";

// Beta-24 review: the hint pill overflowed landscape phones (118-char
// Move-on hint) and hid behind the guide card. Hints are now short enough
// for one landscape pill line; CSS ellipsizes + hides during the guide.
const MODES: Mode[] = ["object", "edit", "sculpt", "paint", "animate"];

describe("hintText fits the pill", () => {
  it("every variant is one short line", () => {
    for (const mode of MODES)
      for (const selected of [true, false])
        for (const hasObjects of [true, false])
          for (const moveTool of [true, false])
            for (const loopCutTool of [true, false]) {
              const text = hintText(mode, selected, hasObjects, "Cube", moveTool, loopCutTool);
              expect(text.length, `${mode} sel=${selected} any=${hasObjects}`).toBeLessThanOrEqual(72);
              expect(text).not.toContain("\n");
            }
  });

  it("orbit-by-edge / hold-then-drag stays mentioned where it applies", () => {
    expect(hintText("object", true, true, "Cube", true, false)).toContain("edge");
    expect(hintText("object", true, true, "Cube", true, false)).toContain("hold+drag");
    expect(hintText("sculpt", true, true, "Cube", true, false)).toContain("hold+drag to orbit");
    expect(hintText("paint", true, true, "Cube", true, false)).toContain("edge or hold+drag to orbit");
  });

  it("names the sculpt/paint target and keeps empty-state guidance", () => {
    expect(hintText("sculpt", true, true, "Buku", true, false)).toContain('Sculpting "Buku"')
    expect(hintText("paint", true, true, "PanelInset", true, false)).toContain('Painting "PanelInset" ·');
    expect(hintText("paint", false, false, undefined, true, false)).toContain("Add a shape below");
    expect(hintText("object", false, false, undefined, true, false)).toContain("add a shape");
  });
});
