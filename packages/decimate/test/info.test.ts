import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { ENGINE_INFO } from "../src";

describe("ENGINE_INFO", () => {
  it("reports the package name and the version from package.json", () => {
    expect(ENGINE_INFO).toEqual({ name: "@facet/decimate", version: pkg.version });
    expect(ENGINE_INFO.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("is immutable", () => {
    expect(Object.isFrozen(ENGINE_INFO)).toBe(true);
    expect(() => {
      (ENGINE_INFO as { version: string }).version = "9.9.9";
    }).toThrow(TypeError);
    expect(ENGINE_INFO.version).toBe(pkg.version);
  });
});
