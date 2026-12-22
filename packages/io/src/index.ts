export * from "./types";
export * from "./bytes";
export * from "./png";
export * from "./obj";
export * from "./stl";
export * from "./gltf";
export * from "./rbxm";

import type { ExportAnimation, ExportFile, ExportObject } from "./types";
import { exportGlb, exportGltf } from "./gltf";
import { exportObj, type ObjExportOptions } from "./obj";
import { exportRbxm, type RbxmExportOptions } from "./rbxm";
import { exportStl } from "./stl";

export type ExportFormat = "obj" | "stl" | "glb" | "gltf" | "rbxm";

/** One entry point for every export format; returns one or more files. */
export function exportScene(
  format: ExportFormat,
  objects: ExportObject[],
  opts: { baseName?: string; rbxm?: RbxmExportOptions; obj?: ObjExportOptions; animations?: ExportAnimation[] } = {},
): ExportFile[] {
  switch (format) {
    case "obj":
      return exportObj(objects, { baseName: opts.baseName, ...opts.obj });
    case "stl":
      return [exportStl(objects, opts)];
    case "glb":
      return [exportGlb(objects, opts)];
    case "gltf":
      return [exportGltf(objects, opts)];
    case "rbxm":
      return exportRbxm(objects, { baseName: opts.baseName, ...opts.rbxm });
  }
}
export * from "./engine-info";
