/**
 * Inline stroke icons (24×24, currentColor). One consistent set for the
 * whole UI — no emoji, no icon font, no network fetch.
 */

export type IconName =
  | "object" | "edit" | "sculpt" | "paint" | "animate"
  | "move" | "transform" | "material" | "unwrap" | "smooth"
  | "duplicate" | "trash" | "frame" | "rename" | "more"
  | "menu" | "undo" | "redo" | "plus" | "close"
  | "sparkle" | "check" | "warning" | "retry" | "copy"
  | "eye" | "eye-off" | "lock" | "unlock" | "import" | "export" | "save" | "folder"
  | "play" | "pause" | "skip-start" | "skip-end" | "key"
  | "gear" | "erase" | "fill" | "draw" | "inflate"
  | "flatten" | "pinch" | "invert" | "extrude" | "inset"
  | "subdivide" | "loopcut" | "flip" | "select-all" | "clear"
  | "boolean" | "group" | "select-multi" | "origin" | "origin-bottom"
  | "pack" | "repair" | "decimate" | "deform"
  | "mirror" | "array" | "place" | "weld" | "bevel";

const PATHS: Record<IconName, string> = {
  // Modes
  object: '<path d="M12 3 20 7.5v9L12 21l-8-4.5v-9Z"/><path d="M12 12 20 7.5M12 12 4 7.5M12 12v9"/>',
  edit: '<path d="M5 19 6.5 8 15 4l4 5.5L13 18Z"/><circle cx="6.5" cy="8" r="1.6"/><circle cx="15" cy="4" r="1.6"/><circle cx="19" cy="9.5" r="1.6"/><circle cx="13" cy="18" r="1.6"/><circle cx="5" cy="19" r="1.6"/>',
  sculpt: '<path d="M3 19c3-1 4.5-8 9-8s6 7 9 8"/><path d="M3 19h18"/><path d="M12 5v3M9.5 6.5 11 8.5M14.5 6.5 13 8.5"/>',
  paint: '<path d="M15.5 3.5 20.5 8.5 12 17l-4.5.5L8 13Z"/><path d="M13.5 5.5l5 5"/><path d="M4 21c2.5 0 4-1 4-3l-4.5.5C3 20 3.2 21 4 21Z"/>',
  animate: '<path d="M12 4 19 12 12 20 5 12Z"/><circle cx="12" cy="12" r="1.6"/>',
  // Object actions
  move: '<path d="M12 3v18M3 12h18"/><path d="m9 6 3-3 3 3M9 18l3 3 3-3M6 9 3 12l3 3M18 9l3 3-3 3"/>',
  transform: '<rect x="4" y="4" width="13" height="13" rx="1"/><path d="M17 8h3v12H8v-3"/><circle cx="4" cy="4" r="1.4"/><circle cx="17" cy="17" r="1.4"/>',
  material: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 1 0 17Z" fill="currentColor" stroke="none"/>',
  unwrap: '<path d="M4 8 12 4l8 4v8l-8 4-8-4Z"/><path d="M4 8l8 4 8-4M12 12v8" stroke-dasharray="2.5 2.5"/>',
  smooth: '<path d="M3 15c3-6 6-6 9 0s6 6 9 0"/><path d="M3 20c3-4 6-4 9 0s6 4 9 0" opacity=".55"/>',
  duplicate: '<rect x="8" y="8" width="12" height="12" rx="1.5"/><path d="M16 8V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v9.5A1.5 1.5 0 0 0 5 16h3"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/><path d="M10 11v5M14 11v5"/>',
  frame: '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/><circle cx="12" cy="12" r="2.4"/>',
  rename: '<path d="M4 20h4L19.5 8.5a2.1 2.1 0 0 0-3-3L5 17Z"/><path d="m14.5 7.5 3 3"/>',
  more: '<circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
  // Chrome
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  undo: '<path d="M8 5 4 9l4 4"/><path d="M4 9h9a6 6 0 0 1 0 12h-3"/>',
  redo: '<path d="m16 5 4 4-4 4"/><path d="M20 9h-9a6 6 0 0 0 0 12h3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  sparkle: '<path d="M12 3l1.8 5.7L19.5 10l-5.7 1.8L12 17.5l-1.8-5.7L4.5 10l5.7-1.3Z"/><path d="M19 16.5l.8 2.2 2.2.8-2.2.8L19 22.5l-.8-2.2-2.2-.8 2.2-.8Z"/>',
  check: '<path d="m4.5 12.5 5 5 10-11"/>',
  warning: '<path d="M12 4 21 20H3Z"/><path d="M12 10v4.5"/><circle cx="12" cy="17.2" r="0.6" fill="currentColor"/>',
  retry: '<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 3v4.5h-4.5"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="1.5"/><path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V6"/>',
  eye: '<path d="M2.5 12S6 5 12 5s9.5 7 9.5 7-3.5 7-9.5 7S2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/>',
  "eye-off": '<path d="M4 4l16 16"/><path d="M10.6 6.2A9.8 9.8 0 0 1 12 6c6 0 9.5 6 9.5 6a17 17 0 0 1-2.7 3.2M6.6 8A16.6 16.6 0 0 0 2.5 12S6 18 12 18c1.2 0 2.3-.2 3.3-.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="1.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/><circle cx="12" cy="15.5" r="1.4"/>',
  unlock: '<rect x="5" y="11" width="14" height="9" rx="1.5"/><path d="M8 11V8a4 4 0 0 1 7.8-1.3"/><circle cx="12" cy="15.5" r="1.4"/>',
  import: '<path d="M12 4v11M7.5 11 12 15.5 16.5 11"/><path d="M4 19.5h16"/>',
  export: '<path d="M12 15V4M7.5 8.5 12 4l4.5 4.5"/><path d="M4 19.5h16"/>',
  save: '<path d="M5 4h11l4 4v12H5Z"/><path d="M8 4v5h8V4M8 20v-6h8v6"/>',
  folder: '<path d="M3 6a1.5 1.5 0 0 1 1.5-1.5h5L12 7h7.5A1.5 1.5 0 0 1 21 8.5V18a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18Z"/>',
  // Animation
  play: '<path d="M7 4.5v15l13-7.5Z"/>',
  pause: '<path d="M7 5v14M17 5v14"/>',
  "skip-start": '<path d="M6 5v14"/><path d="M19 5.5v13L9 12Z"/>',
  "skip-end": '<path d="M18 5v14"/><path d="M5 5.5v13L15 12Z"/>',
  key: '<path d="M12 5 19 12 12 19 5 12Z"/><path d="M12 9v6M9 12h6"/>',
  gear: '<circle cx="12" cy="12" r="3.2"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/>',
  // Brushes / paint tools
  erase: '<path d="m7 20-3.5-3.5L14 6l4 4-6.5 10Z"/><path d="M10.5 20H21M8 13l4 4"/>',
  fill: '<path d="m5 11 7-7 7 7-7 7Z"/><path d="M5 11l-1.5 6.5L10 16"/><path d="M19 15c1 1.4 1 3-.6 3.6C17 19 16 17.6 17 16Z"/>',
  draw: '<path d="M4 20c4-1 3-5 6-8s6-2 8-6"/><circle cx="18" cy="6" r="2"/>',
  inflate: '<circle cx="12" cy="13" r="6.5"/><path d="M12 3v3M8.5 4.5 10 7M15.5 4.5 14 7"/>',
  flatten: '<path d="M4 18h16"/><path d="M7 18c0-4 2-6 5-6s5 2 5 6"/><path d="M12 4v4M9.5 6 12 8.5 14.5 6"/>',
  pinch: '<path d="M9 4 12 11 15 4"/><path d="M9 20l3-7 3 7"/><circle cx="12" cy="12" r="1.4"/>',
  invert: '<path d="M7 4v13M4 14l3 3 3-3"/><path d="M17 20V7M14 10l3-3 3 3"/>',
  // Mesh ops
  extrude: '<path d="M7 14 4 17v3h13v-3l-3-3"/><path d="M7 14V7l5-3 5 3v7"/><path d="M12 4v6M9.5 7.5 12 10l2.5-2.5" opacity=".7"/>',
  inset: '<rect x="4" y="4" width="16" height="16" rx="1"/><rect x="8.5" y="8.5" width="7" height="7" rx="0.5"/>',
  subdivide: '<rect x="4" y="4" width="16" height="16" rx="1"/><path d="M12 4v16M4 12h16"/>',
  loopcut: '<rect x="4" y="4" width="16" height="16" rx="1"/><path d="M4 12h16" stroke-dasharray="3 2.5"/><circle cx="12" cy="12" r="1.6"/>',
  flip: '<path d="M12 3v18" stroke-dasharray="3 2.5"/><path d="M9 7 4 12l5 5Z"/><path d="m15 7 5 5-5 5Z"/>',
  "select-all": '<rect x="4" y="4" width="16" height="16" rx="1" stroke-dasharray="3.5 2.5"/><path d="m8.5 12.5 2.5 2.5 4.5-5.5"/>',
  clear: '<circle cx="12" cy="12" r="8.5"/><path d="m6.5 6.5 11 11"/>',
  // More-tools menu (each tool gets its own mark; no shared placeholders)
  boolean: '<circle cx="9" cy="12" r="6"/><circle cx="15" cy="12" r="6"/>',
  group: '<rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="8" rx="1.5"/><rect x="8" y="13" width="8" height="8" rx="1.5"/>',
  "select-multi": '<rect x="3" y="4.5" width="5.5" height="5.5" rx="1"/><path d="m4.3 7.2 1.4 1.4 2.3-2.6"/><path d="M12 7.2h9"/><rect x="3" y="14" width="5.5" height="5.5" rx="1"/><path d="M12 16.8h9"/>',
  origin: '<circle cx="12" cy="12" r="3.2"/><path d="M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4"/>',
  "origin-bottom": '<path d="M3 20.5h18"/><circle cx="12" cy="16.5" r="2.6"/><path d="M12 3v7.5M8.5 7 12 10.5 15.5 7"/>',
  pack: '<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/>',
  repair: '<path d="M14.7 6.3a4.6 4.6 0 0 0-6.1 6.1L3 18l3 3 5.6-5.6a4.6 4.6 0 0 0 6.1-6.1L14 13l-3-3 3.7-3.7Z"/>',
  decimate: '<path d="M12 3.5 20.5 20h-17Z"/><path d="M12 3.5V20M3.5 20 12 11.5 20.5 20"/>',
  deform: '<path d="M4 4.5c5.3 2.7 10.7 2.7 16 0v15c-5.3-2.7-10.7-2.7-16 0Z"/><path d="M4 12c5.3 2.7 10.7 2.7 16 0M12 5.8v12.4"/>',
  mirror: '<path d="M12 3v18" stroke-dasharray="3 2.5"/><path d="M9.5 6 4 12l5.5 6Z"/><path d="m14.5 6 5.5 6-5.5 6Z"/>',
  array: '<rect x="3" y="9" width="5" height="5" rx="1"/><rect x="10" y="9" width="5" height="5" rx="1"/><rect x="17" y="9" width="5" height="5" rx="1" opacity=".45"/><path d="M5.5 5.5h13M16 3l2.5 2.5L16 8"/>',
  place: '<path d="M12 2.8 16.5 9h-9Z"/><path d="M12 9v3.5M9.8 10.8 12 13l2.2-2.2"/><path d="M3 17c3-2.2 6-2.2 9 0s6 2.2 9 0"/><path d="M3 21c3-2.2 6-2.2 9 0s6 2.2 9 0" opacity=".5"/>',
  weld: '<circle cx="8.5" cy="14.5" r="5"/><circle cx="15.5" cy="14.5" r="5"/><path d="M12 2.5v3M8.8 4l1.4 2.6M15.2 4l-1.4 2.6"/>',
  bevel: '<path d="M5 4h9l6 6v10H5Z"/><path d="M14 4v6h6"/>',
};

const SVG_NS = "http://www.w3.org/2000/svg";

export function icon(name: IconName, size = 22): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = PATHS[name];
  return svg;
}
