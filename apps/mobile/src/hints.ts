import type { Mode } from "./state";

/**
 * One-line mode hints for the pill at the top of the viewport.
 *
 * Kept short on purpose: the old long pill ("Move on: drag the object to
 * move it · drag empty space, the screen edge, or hold then drag to
 * orbit · pinch to zoom", 118 chars) overflowed landscape phones and hid
 * behind the guide card. Every variant here fits a landscape pill at
 * 13px; the CSS also ellipsizes as a backstop for very long object names.
 * Orbit-by-edge / hold-then-drag  must stay mentioned.
 */
export function hintText(
  mode: Mode,
  selected: boolean,
  hasObjects: boolean,
  name: string | undefined,
  moveTool: boolean,
  loopCutTool: boolean,
  selectKind: "face" | "edge" = "face",
  multiSelectMode = false,
  placing = false,
): string {
  switch (mode) {
    case "animate":
      return !hasObjects
        ? "Tap ＋ to add a shape first"
        : selected
          ? "Drag the scrubber to preview · move the object, then tap Key"
          : "Tap an object to animate it";
    case "object":
      return placing
        ? `Tap a surface to place "${name ?? "object"}" on it`
        : selected
        ? moveTool
          ? "Drag object to move · empty space, edge, or hold+drag to orbit"
          : "Move off: drag to orbit · pinch to zoom"
        : hasObjects
          ? multiSelectMode
            ? "Select multiple on: tap objects to add or remove"
            : "Tap an object to select · drag empty space to orbit"
          : "Tap ＋ to add a shape";
    case "edit":
      return !hasObjects
        ? "Tap ＋ to add a shape first"
        : selected
          ? loopCutTool
            ? "Tap near an edge to cut a loop"
            : selectKind === "edge"
              ? "Tap edges to select them · Bevel edges in the strip"
              : "Tap faces to select them · drag to orbit"
          : "Tap the model to select it";
    case "sculpt":
      return !hasObjects
        ? "Tap ＋ to add a shape first"
        : selected
          ? `Sculpting "${name}" · drag surface · edge or hold+drag to orbit`
          : "Tap the model to select it";
    case "paint":
      return !hasObjects
        ? "Tap ＋ to add a shape first"
        : selected
          ? `Painting "${name}" · drag surface · edge or hold+drag to orbit`
          : "Tap the model to select it";
  }
}
