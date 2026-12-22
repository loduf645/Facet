import pkg from "../package.json" with { type: "json" };

/** Identity of this package. The version is read from package.json so it cannot drift. */
export const ENGINE_INFO: Readonly<{ name: string; version: string }> = Object.freeze({
  name: pkg.name,
  version: pkg.version,
});
