import { describe, expect, it } from "vitest";
import { shouldRebuild, signature } from "../src/render-sig";

describe("render signatures (no identical DOM rebuilds)", () => {
  it("skips rebuild when the displayed state is unchanged", () => {
    const a = signature(["paint", 48, 0.7]);
    expect(shouldRebuild(a, signature(["paint", 48, 0.7]))).toBe(false);
  });
  it("rebuilds on first render and on any displayed change", () => {
    expect(shouldRebuild(null, signature(["paint"]))).toBe(true);
    expect(shouldRebuild(signature(["paint", 48]), signature(["paint", 49]))).toBe(true);
    expect(shouldRebuild(signature(["menu"]), signature(["more"]))).toBe(true);
  });
});
