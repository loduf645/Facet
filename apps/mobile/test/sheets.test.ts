import { describe, expect, it } from "vitest";
import { shouldOpenSheet } from "../src/sheets";

describe("shouldOpenSheet (no duplicated Menu sheet)", () => {
  it("blocks a second sheet with the same title", () => {
    expect(shouldOpenSheet(["Menu"], "Menu")).toBe(false);
    expect(shouldOpenSheet(["Menu", "Export…"], "Menu")).toBe(false);
  });
  it("still allows stacking a different sheet", () => {
    expect(shouldOpenSheet(["Menu"], "Export…")).toBe(true);
    expect(shouldOpenSheet([], "Menu")).toBe(true);
  });
});
