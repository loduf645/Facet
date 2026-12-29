import { z } from "zod";
import { commandSchema, commandShapes, type Command, type CommandType } from "./commands";

/**
 * MCP tool catalogue. Mutating tools map 1:1 onto editor commands; the remaining tools
 * (scene inspection, import/export, undo/redo) are handled directly by the Worker.
 */

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
}

/**
 * Optional retry guard on mutating tools (audit 7.4). The key is a transport-level
 * field, not part of the editor command: the Worker strips it before validation
 * (see splitIdempotencyKey), so command/sync schemas never see it and clients that
 * never send it behave exactly as before.
 */
export const IDEMPOTENCY_KEY_FIELD = "idempotencyKey";
/** How long the Worker remembers a key's result. Keep tool descriptions in sync. */
export const IDEMPOTENCY_TTL_MS = 3_600_000;
const IDEMPOTENCY_NOTE =
  " Optional idempotencyKey: after a timeout, retry same key+args within 1h to replay the result without re-applying; same key with different args errors.";
const IDEMPOTENCY_KEY_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: 128,
  description: "Retry guard; see tool description (max 128 chars).",
};

/** Read-schema tools that still change the scene/session or produce a user-visible effect. */
const mutatingReadTools = new Set([
  "facet_import_obj",
  "facet_batch",
  "facet_snapshot",
  "facet_anim_preset",
  "facet_undo",
  "facet_redo",
  "facet_set_camera",
  "facet_select_object",
  "facet_notify",
  "facet_ask",
]);

const toolForCommand: Record<CommandType, { name: string; title: string; description: string; destructive?: boolean }> = {
  "object.add": {
    name: "facet_add_object",
    title: "Add primitive",
    description: "Add a primitive (cube, plane, sphere, cylinder, cone, torus, capsule, stairs, crystal), optionally with position/rotation (radians, or rotationDeg)/scale. Torus: radius=ring radius, size=tube diameter, rings=tube segments. Stairs: size=width/depth, height, subdivisions=steps. Returns id.",
  },
  "object.addMesh": {
    name: "facet_create_mesh",
    title: "Create mesh from geometry",
    description:
      "Create an object from raw geometry: a flat positions array (xyz triples) and polygon faces as vertex index lists, counter-clockwise when seen from outside. Returns the new object id.",
  },
  "object.delete": { name: "facet_delete_object", title: "Delete object", description: "Delete an object from the scene.", destructive: true },
  "object.rename": { name: "facet_rename_object", title: "Rename object", description: "Rename an object." },
  "object.setVisible": { name: "facet_set_object_visible", title: "Show/hide object", description: "Hide or show an object. Hidden objects are not rendered, picked, or exported, but stay in the scene." },
  "object.setLocked": { name: "facet_set_object_locked", title: "Lock/unlock object", description: "Lock or unlock an object. Locked objects reject editing commands (transform/mesh/material/delete) until unlocked; rename, hide and unlock still work." },
  "object.duplicate": { name: "facet_duplicate_object", title: "Duplicate object", description: "Duplicate one object (id) or many at once (ids, one undo step), optionally shifted by offset; group=true also copies groups fully inside the duplicated set. Returns { id, ids } (id = first copy) and groupIds when group=true." },
  "object.mirror": { name: "facet_mirror_object", title: "Mirror object", description: "Mirror-copy across a plane on one axis (negative scale; winding flips on export). live=true: copy follows later source edits. apply=true: merge mirrored geometry into the source. Returns new id (source id for apply)." },
  "object.placeOnSurface": { name: "facet_place_on_surface", title: "Place on surface", description: "Snap an object onto a surface point (from facet_pick): origin to point + normal*offset, local +Y (or +Z with align=z) aligned to the normal. Place after smoothing the target so details do not float." },
  "object.boolean": { name: "facet_boolean", title: "Boolean", description: "Boolean (union/subtract/intersect) between two watertight solids. Result replaces id (triangle mesh, id local space); otherId consumed unless keepOther. Materials/UVs carry over. Open/non-manifold rejected — facet_repair_mesh first. One undo.", destructive: true },
  "group.create": { name: "facet_group_create", title: "Create group", description: "Create a named group/collection of objects for organisation and per-group statistics (facet_groups). Groups do not move objects together. Returns the group id." },
  "group.delete": { name: "facet_group_delete", title: "Delete group", description: "Delete a group (objects themselves are untouched).", destructive: true },
  "group.setObjects": { name: "facet_group_set_objects", title: "Set group members", description: "Replace a group's member list, optionally renaming it." },
  "object.array": { name: "facet_array_object", title: "Array object", description: "Create count-1 copies stepped by offset (and optional rotationStep in radians, or rotationStepDeg in degrees) from the original. Returns new ids." },
  "mesh.bevel": { name: "facet_bevel_faces", title: "Bevel faces", description: "Chamfer faces: inset toward centre and recess, softening the face boundary. Amount is a fraction 0.01-0.9. Returns selectFaces (inset faces) and sideFaces (ring quads)." },
  "mesh.bevelEdges": { name: "facet_bevel_edges", title: "Bevel edges", description: "Edge bevel: replace manifold edges (vertex pairs) with a chamfer strip of width (local units); segments>1 rounds it. Stays watertight; boundary/non-manifold edges rejected. Face indices change." },
  "object.transform": {
    name: "facet_transform_object",
    title: "Transform object",
    description: "Set an object's position, rotation (Euler XYZ radians, or rotationDeg in degrees — give only one) and/or scale. Omitted fields are left unchanged.",
  },
  "object.setOrigin": {
    name: "facet_set_origin",
    title: "Set origin",
    description: "Move pivot to bounding-box centre or bottom centre; look and place unchanged. Fails for animated objects.",
  },
  "object.applyTransform": {
    name: "facet_apply_transform",
    title: "Apply transform",
    description: "Bake scale (and by default rotation) into vertices; reset to 1/0. Appearance unchanged; negative scale flips winding. Fails for animated objects.",
  },
  "mesh.extrude": {
    name: "facet_extrude_faces",
    title: "Extrude faces",
    description: "Extrude a region of faces along their average normal. Returns selectFaces (moved faces) and sideFaces (new walls). Face indices refer to the current mesh; use facet_get_mesh to inspect it.",
  },
  "mesh.inset": { name: "facet_inset_faces", title: "Inset faces", description: "Inset each given face toward its centre by a fraction (0-0.95). Returns selectFaces (inner faces) and sideFaces (ring quads)." },
  "mesh.subdivide": {
    name: "facet_subdivide",
    title: "Subdivide",
    description: "Subdivide faces into quads. With smooth=true applies one Catmull-Clark level to the whole mesh (rounds the shape).",
  },
  "mesh.loopCut": {
    name: "facet_loop_cut",
    title: "Loop cut",
    description: "Cut an edge loop through the quad ring containing the edge [a, b]; ratio sets the cut position along a->b.",
  },
  "mesh.deleteFaces": { name: "facet_delete_faces", title: "Delete faces", description: "Delete faces (and any vertices left unused).", destructive: true },
  "mesh.translateVertices": { name: "facet_move_vertices", title: "Move vertices", description: "Translate vertices by a delta (object-local space)." },
  "mesh.flipNormals": { name: "facet_flip_normals", title: "Flip normals", description: "Reverse face winding for the given faces (all faces when omitted)." },
  "mesh.weld": { name: "facet_weld_vertices", title: "Weld vertices", description: "Merge vertices closer than a distance and remove collapsed faces. Returns merged count and before/after vertex/face counts; no change = no undo step." },
  "mesh.repair": {
    name: "facet_repair_mesh",
    title: "Repair mesh",
    description:
      "Fix mesh problems in one undo: flipped normals, zero-area/duplicate faces, small holes (big openings/sheet borders left), loose vertices. Face indices may change. Returns report; run facet_validate after.",
  },
  "mesh.decimate": {
    name: "facet_decimate",
    title: "Decimate mesh",
    description:
      "Reduce triangle count to targetTriangles or ratio (Roblox/mobile limits, LOD). Open borders kept unless protectBoundary=false. UVs cleared (re-run facet_unwrap_uv); materials kept. Face indices change. Returns before/after + reachedTarget.",
  },
  "mesh.deform": {
    name: "facet_deform_mesh",
    title: "Deform mesh",
    description:
      "Bend/twist/taper along a bounding-box axis. Quality follows mesh density — facet_subdivide first for smooth results. Optional mask. Topology/UVs/materials kept.",
  },
  "mesh.proportionalTranslate": {
    name: "facet_proportional_move",
    title: "Proportional move",
    description:
      "Move vertices by delta, pulling neighbours within radius (local units) with falloff (smooth/linear/sharp/constant). Optional mask. Returns moved count.",
  },
  "material.create": { name: "facet_create_material", title: "Create material", description: "Create a PBR material. Returns the material id." },
  "material.update": { name: "facet_update_material", title: "Update material", description: "Change fields of a PBR material." },
  "material.assign": {
    name: "facet_assign_material",
    title: "Assign material",
    description:
      "Assign material to an object or given faces. Textured material + no UVs (primitives are born without): auto-unwrap in same undo; result lists uvAutoUnwrapped.",
  },
  "material.setTexture": {
    name: "facet_set_material_texture",
    title: "Set material texture",
    description:
      "Set a material's base colour map (null clears). Wearers without UVs are auto-unwrapped in same undo (uvAutoUnwrapped), else texture renders white.",
  },
  "uv.pack": {
    name: "facet_pack_uvs",
    title: "Pack UVs",
    description:
      "Re-pack UV islands into 0-1 without overlap (texel density kept, never mirrored). Requires UVs. Returns islands, coverage, scale.",
  },
  "uv.unwrap": {
    name: "facet_unwrap_uv",
    title: "Unwrap UVs",
    description: "Generate UVs for an object: box projection, planar projection, or smart (angle-based islands, packed).",
  },
  "texture.create": { name: "facet_create_texture", title: "Create texture", description: "Create a paintable texture with a base layer. Returns the texture id." },
  "texture.paintStroke": {
    name: "facet_paint_stroke",
    title: "Paint stroke",
    description:
      "Paint along UV points (0-1, v up); dabs interpolate between points. break:true lifts the pen before that point — required when crossing a UV seam, else a stray line paints across the texture. Pass objectId + per-point face to clip dabs to each face UV island (prevents bleed into neighbouring islands).",
  },
  "texture.fill": { name: "facet_fill_texture", title: "Fill texture layer", description: "Fill a texture layer with a solid RGBA colour." },
  "texture.addLayer": { name: "facet_texture_add_layer", title: "Add texture layer", description: "Add a layer on top of a texture's stack. Returns the layer id." },
  "texture.deleteLayer": { name: "facet_texture_delete_layer", title: "Delete texture layer", description: "Delete a texture layer (the last layer cannot be deleted).", destructive: true },
  "texture.moveLayer": { name: "facet_texture_move_layer", title: "Move texture layer", description: "Move a layer in the stack (toIndex 0 = bottom)." },
  "texture.updateLayer": { name: "facet_texture_update_layer", title: "Update texture layer", description: "Rename a layer and/or set visible, opacity (0-1) and blend mode (normal/multiply/screen/add/overlay)." },
  "texture.importImage": { name: "facet_texture_import_image", title: "Import image as texture", description: "Import an image into a texture layer (default new top layer). Give ONE of: png (base64 PNG, preferred for large textures), url (HTTPS PNG, fetched server-side), or pixels (base64 RGBA, size must equal texture). PNG/URL images are scaled to the texture size. Maps via UVs, exports in GLB. One undo." },
  "texture.adjust": {
    name: "facet_adjust_texture",
    title: "Adjust texture layer",
    description:
      "Colour-adjust a texture layer: invert, grayscale, brightness or contrast (amount -1..1, required for brightness/contrast). Alpha is never changed.",
  },
  "sculpt.stroke": {
    name: "facet_sculpt_stroke",
    title: "Sculpt stroke",
    description: "Sculpt brush dabs (local point + normal). Optional mask restricts the stroke result.",
  },
  "anim.createClip": {
    name: "facet_create_clip",
    title: "Create animation clip",
    description: "Create an empty animation clip (duration in seconds, fps, loop). Returns the clip id.",
  },
  "anim.deleteClip": { name: "facet_delete_clip", title: "Delete clip", description: "Delete an animation clip and all its keyframes.", destructive: true },
  "anim.updateClip": { name: "facet_update_clip", title: "Update clip", description: "Change a clip's name, duration, fps or loop flag." },
  "anim.setKey": {
    name: "facet_set_keyframe",
    title: "Set keyframe",
    description:
      "Insert/replace a keyframe (position/rotation Euler XYZ radians/scale) at time seconds. interp = motion toward next key: linear/step/ease/easeIn/easeOut/bezier.",
  },
  "anim.keyObject": {
    name: "facet_key_object",
    title: "Key current pose",
    description: "Insert keyframes at a time from the object's CURRENT transform (all channels unless `channels` is given). Handy after facet_transform_object.",
  },
  "anim.deleteKey": { name: "facet_delete_keyframe", title: "Delete keyframe", description: "Remove the keyframe at the given time on one channel.", destructive: true },
  "anim.moveKey": { name: "facet_move_keyframe", title: "Move keyframe", description: "Move a keyframe to a new time (replaces any key already there)." },
  "anim.setTime": {
    name: "facet_set_time",
    title: "Set playhead",
    description:
      "Apply a clip's pose at a time to object transforms (playhead). Not an undo step; sampled pose stays afterwards.",
  },
  "anim.setKeys": { name: "facet_set_keyframes", title: "Set keyframes (bulk)", description: "Set many keyframes in one undoable command (max 2000)." },
};

export const exportFormats = ["obj", "stl", "glb", "gltf", "facet", "rbxm"] as const;

export const readToolSchemas = {
  facet_get_scene: z.strictObject({}),
  facet_get_mesh: z.strictObject({
    id: z.string().min(1).max(64),
    maxFaces: z.number().int().min(1).max(5000).optional().describe("Cap on faces returned (default 500)"),
  }),
  facet_import_obj: z.strictObject({
    text: z.string().min(1).max(10_000_000).describe("Wavefront OBJ file contents"),
    name: z.string().max(120).optional(),
  }),
  facet_export: z.strictObject({
    format: z.enum(exportFormats),
    objectIds: z.array(z.string()).optional().describe("Limit to these objects (default: all)"),
    clipId: z.string().min(1).max(64).optional().describe("glb/gltf only: include this animation clip"),
    mode: z.enum(["meshpart", "wedges"]).optional().describe("rbxm only: meshpart (default, +OBJ companions) or wedges (visible without upload)"),
    texturePng: z.boolean().optional().describe("rbxm meshpart only: also write -textured.obj + -texture.png per single-texture object for MeshPart TextureID (full paint detail). Off by default: PNGs are uncompressed and can exceed the export size limit"),
    vertexColors: z.boolean().optional().describe("obj only: bake material colours as vertex colours (Roblox 3D Importer reads these, ignores MTL)"),
    scale: z.number().positive().max(10000).optional().describe("obj only: uniform scale for positions (3.5714 = Roblox studs)"),
  }),
  facet_batch: z.strictObject({
    calls: z.array(z.object({
      tool: z.string().min(1).max(64).describe("A command tool name, e.g. facet_add_object"),
      args: z.record(z.string(), z.unknown()).default({}).describe('Tool arguments; "$<index>.id" references an earlier call result id'),
    })).min(1).max(150),
  }),
  facet_snapshot: z.strictObject({
    action: z.enum(["save", "list", "restore", "delete"]),
    name: z.string().min(1).max(64).optional().describe("Required except for list"),
  }),
  facet_validate: z.strictObject({
    preset: z.enum(["roblox", "gltf", "none"]).optional().describe("Extra checks for an export target"),
    objectId: z.string().min(1).max(64).optional().describe("Validate only this object (not with cursor)"),
    cursor: z.string().max(512).nullable().optional().describe("nextCursor from a previous facet_validate page (null/empty = first page); scene must be unchanged since (rev guard)"),
  }),
  facet_list_tools: z.strictObject({
    group: z.enum(["read", "build", "mesh", "anim", "io", "other"]).optional().describe("Only tools of this group (other = not in any group)"),
    query: z.string().min(1).max(100).optional().describe("Case-insensitive text to find in tool names, titles and descriptions"),
    includeSchemas: z.boolean().optional().describe("Include each tool's input JSON schema (larger response)"),
  }),
  facet_engine_info: z.strictObject({}),
  facet_groups: z.strictObject({}),
  facet_measure: z.strictObject({
    objectId: z.string().min(1).max(64).optional(),
    summary: z.boolean().optional().describe("true: totals + scene bounds only, no per-object list"),
    from: z.tuple([z.number(), z.number(), z.number()]).optional(),
    to: z.tuple([z.number(), z.number(), z.number()]).optional(),
  }),
  facet_anim_preset: z.strictObject({
    clipId: z.string().min(1).max(64),
    objectId: z.string().min(1).max(64),
    preset: z.enum(["spin", "bob", "swing", "pulse"]),
    axis: z.enum(["x", "y", "z"]).optional(),
    amount: z.number().optional().describe("spin: turns; bob: metres; swing: radians; pulse: fraction"),
    cycles: z.number().int().min(1).max(100).optional(),
  }),
  facet_preview_animation: z.strictObject({
    clipId: z.string().min(1).max(64),
    frames: z.number().int().min(2).max(4).optional().describe("Frames across the clip (default 4)"),
    width: z.number().int().min(256).max(1024).optional(),
  }),
  facet_get_changes: z.strictObject({
    sinceRev: z.number().int().min(0).describe("Return operations applied after this revision"),
  }),
  facet_get_animation: z.strictObject({
    clipId: z.string().min(1).max(64).optional().describe("Omit to list all clips"),
    time: z.number().min(0).max(36_000).optional().describe("With clipId: also return the sampled pose at this time"),
  }),
  facet_undo: z.strictObject({}),
  facet_redo: z.strictObject({}),
  facet_screenshot: z.strictObject({
    views: z.array(z.enum(["front", "side", "top", "perspective", "current"])).min(1).max(4).optional()
      .describe("Camera views to render as one contact-sheet image (default [perspective]). Ignored when position is given."),
    position: z.tuple([z.number(), z.number(), z.number()]).optional().describe("Explicit camera position (metres); pair with target"),
    target: z.tuple([z.number(), z.number(), z.number()]).optional().describe("Point the camera looks at (default: scene centre, also when position is given without target)"),
    frameObjectId: z.string().min(1).max(64).optional().describe("Frame this object instead of the whole scene"),
    width: z.number().int().min(256).max(1280).optional().describe("Image width in px (default 768)"),
    wireframe: z.boolean().optional(),
    highlightFaces: z.object({ objectId: z.string().min(1).max(64), faces: z.array(z.number().int().min(0)).max(5000) }).optional()
      .describe("Paint these faces orange so you can see which faces an index refers to"),
  }),
  facet_set_camera: z.strictObject({
    view: z.enum(["front", "side", "top", "perspective"]).optional(),
    position: z.tuple([z.number(), z.number(), z.number()]).optional(),
    target: z.tuple([z.number(), z.number(), z.number()]).optional(),
    frameObjectId: z.string().min(1).max(64).optional(),
  }),
  facet_get_camera: z.strictObject({}),
  facet_notify: z.strictObject({
    message: z.string().min(1).max(300).describe("Short message shown as a toast in the user's app"),
    kind: z.enum(["info", "error"]).optional(),
  }),
  facet_ask: z.strictObject({
    title: z.string().min(1).max(120),
    body: z.string().max(500).optional(),
    choices: z.array(z.object({ id: z.string().min(1).max(64), label: z.string().min(1).max(80) })).min(2).max(6),
  }),
  facet_select_object: z.strictObject({ id: z.string().min(1).max(64).nullable().describe("Object id, or null to clear") }),
  facet_get_selection: z.strictObject({}),
  facet_query_faces: z.strictObject({
    objectId: z.string().min(1).max(64).optional(),
    normal: z.tuple([z.number(), z.number(), z.number()]).optional().describe("World-space direction; faces whose normal aligns with it match"),
    minDot: z.number().min(-1).max(1).optional().describe("Alignment threshold (default 0.9)"),
    withinBox: z.object({ min: z.tuple([z.number(), z.number(), z.number()]), max: z.tuple([z.number(), z.number(), z.number()]) }).optional().describe("Face centroid (world) inside this box"),
    minArea: z.number().min(0).optional(),
    materialId: z.string().min(1).max(64).optional(),
    limit: z.number().int().min(1).max(1000).optional(),
  }),
  facet_pick: z.strictObject({
    x: z.number().min(-1).max(1).describe("NDC x in the screenshot (-1 left, 1 right)"),
    y: z.number().min(-1).max(1).describe("NDC y in the screenshot (-1 bottom, 1 top)"),
    view: z.enum(["front", "side", "top", "perspective", "current"]).optional()
      .describe("Which screenshot view the point refers to; must match the screenshot call"),
    position: z.tuple([z.number(), z.number(), z.number()]).optional(),
    target: z.tuple([z.number(), z.number(), z.number()]).optional(),
    frameObjectId: z.string().min(1).max(64).optional(),
  }),
} as const;

export type ReadToolName = keyof typeof readToolSchemas;

const readToolMeta: Record<ReadToolName, { title: string; description: string; readOnly: boolean; destructive?: boolean }> = {
  facet_get_scene: {
    title: "Get scene",
    description: "List objects (id, name, counts, bounds, transform, material) and materials/textures in the current Facet scene.",
    readOnly: true,
  },
  facet_get_mesh: {
    title: "Get mesh",
    description: "Return an object's vertex positions and faces (truncated to maxFaces) so face indices can be targeted by other tools.",
    readOnly: true,
  },
  facet_import_obj: { title: "Import OBJ", description: "Create an object from Wavefront OBJ text. Returns the new object id.", readOnly: false },
  facet_export: {
    title: "Export",
    description: "Export the scene. Text formats return text; binary formats (glb, stl) return base64. Large results may be truncated by the client.",
    readOnly: true,
  },
  facet_get_animation: {
    title: "Get animation",
    description: "List animation clips, or return one clip's keyframes (and optionally its sampled pose at a time).",
    readOnly: true,
  },
  facet_batch: {
    title: "Batch commands",
    description: "Run command tools atomically: ONE undo/revision, \"$0.id\" references earlier results, failure rolls back all and reports the index. Prefer for multi-part builds. Rate limit counts per command (150/min) — split larger builds.",
    readOnly: false,
  },
  facet_snapshot: {
    title: "Scene snapshots",
    description:
      "Save/list/restore/delete scene snapshots (max 20, 50 MB total). Restore replaces scene, clears undo, first saves \"auto-pre-restore\" — restore aborts if that backup fails. Save before risky edits.",
    readOnly: false,
    destructive: true,
  },
  facet_validate: {
    title: "Validate scene",
    description: "Check meshes for degenerate faces, open/non-manifold edges, inconsistent winding, bad indices and scale problems; preset adds Roblox/glTF export warnings. Large scenes validate in pages (~15k faces each): keep calling with the returned nextCursor until it is null. Run before exporting.",
    readOnly: true,
  },
  facet_groups: {
    title: "Groups",
    description: "List groups with member ids and per-group statistics (object count, triangles, world bounds).",
    readOnly: true,
  },
  facet_list_tools: {
    title: "List tools",
    description:
      "List session tools (name/title/group/summary), filter by group or search text. includeSchemas adds input schemas.",
    readOnly: true,
  },
  facet_engine_info: {
    title: "Engine info",
    description: "Engine/file-format/server versions — check what this Facet build supports.",
    readOnly: true,
  },
  facet_measure: {
    title: "Measure scene",
    description: "World bounds/size (metres + Roblox studs), per-object volume/area, from/to distance. summary=true: totals only.",
    readOnly: true,
  },
  facet_anim_preset: {
    title: "Animation preset",
    description: "Apply a loopable preset (spin/bob/swing/pulse) to an object in a clip, based on its current transform. One undoable command.",
    readOnly: false,
  },
  facet_preview_animation: {
    title: "Preview animation",
    description: "Render frames across a clip as images so you can check the motion. App must be foreground; moves the playhead and leaves the pose at t=0 (not read-only, not an undo step).",
    readOnly: false,
  },
  facet_get_changes: {
    title: "Get changes",
    description: "List operations applied after sinceRev (rev, origin app/agent, op kind) plus current rev, so you can see what the user changed between your turns.",
    readOnly: true,
  },
  facet_undo: { title: "Undo", description: "Undo the last change in the shared session.", readOnly: false, destructive: true },
  facet_redo: { title: "Redo", description: "Redo the last undone change.", readOnly: false },
  facet_screenshot: {
    title: "Screenshot scene",
    description: "Render scene JPEG (contact sheet for multiple views); app must be foreground. highlightFaces marks face indices. Views (Y up, world axes): front = camera +Z looking -Z; side = +X looking -X; top = +Y looking down (-Z up in frame); perspective = (+X,+Y,+Z). A model facing +X shows its side in front view.",
    readOnly: true,
  },
  facet_set_camera: { title: "Set camera", description: "Move the user's viewport camera (preset view, explicit position/target, or frame an object).", readOnly: false },
  facet_get_camera: { title: "Get camera", description: "Return the user's current viewport camera position, target and fov.", readOnly: true },
  facet_notify: { title: "Notify user", description: "Show a short toast message in the user's Facet app. App must be connected.", readOnly: true },
  facet_ask: { title: "Ask user", description: "Ask the user a multiple-choice question in the app and wait for their answer (up to 2 minutes). Returns the chosen id, or null if dismissed.", readOnly: true },
  facet_select_object: { title: "Select object", description: "Select an object in the user's app (or clear with null) to highlight what you are discussing.", readOnly: false },
  facet_get_selection: { title: "Get selection", description: "Return the object and faces currently selected in the user's app.", readOnly: true },
  facet_query_faces: {
    title: "Query faces",
    description: "Find face indices by normal direction, bounding box, area or material.",
    readOnly: true,
  },
  facet_pick: {
    title: "Pick face at point",
    description: "Raycast a point (NDC) from a screenshot view to the object, face index, world point and normal under it. Camera params must match the screenshot.",
    readOnly: true,
  },
};

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const out = z.toJSONSchema(schema) as Record<string, unknown>;
  delete out.$schema;
  return out;
}

/** Adds the optional idempotencyKey property to a mutating tool's advertised schema. */
function withIdempotencyKey(schema: Record<string, unknown>): Record<string, unknown> {
  const properties = { ...((schema.properties as Record<string, unknown> | undefined) ?? {}), [IDEMPOTENCY_KEY_FIELD]: IDEMPOTENCY_KEY_SCHEMA };
  return { ...schema, properties };
}

/**
 * Degree alternatives for rotation inputs, MCP layer only: the editor
 * command (and therefore sync/replay) stays canonical Euler XYZ radians.
 * Agents think in degrees and kept sending 90 meaning 90 radians; giving
 * both forms is an error rather than a silent pick.
 */
const DEGREE_FIELDS: Record<string, { deg: string; rad: string }> = {
  facet_add_object: { deg: "rotationDeg", rad: "rotation" },
  facet_create_mesh: { deg: "rotationDeg", rad: "rotation" },
  facet_transform_object: { deg: "rotationDeg", rad: "rotation" },
  facet_array_object: { deg: "rotationStepDeg", rad: "rotationStep" },
};

function withDegreeField(name: string, schema: Record<string, unknown>): Record<string, unknown> {
  const field = DEGREE_FIELDS[name];
  if (!field) return schema;
  const properties = {
    ...((schema.properties as Record<string, unknown> | undefined) ?? {}),
    [field.deg]: {
      type: "array",
      items: { type: "number" },
      minItems: 3,
      maxItems: 3,
      description: `Euler XYZ in degrees; alternative to ${field.rad} (radians) — give only one`,
    },
  };
  return { ...schema, properties };
}

export const toolDefinitions: ToolDefinition[] = [
  ...(Object.keys(commandShapes) as CommandType[]).map((type) => {
    const meta = toolForCommand[type];
    return {
      name: meta.name,
      title: meta.title,
      description: meta.description + IDEMPOTENCY_NOTE,
      inputSchema: withIdempotencyKey(withDegreeField(meta.name, jsonSchema(z.strictObject(commandShapes[type])))),
      annotations: { readOnlyHint: false, destructiveHint: meta.destructive ?? false },
    } satisfies ToolDefinition;
  }),
  ...(Object.keys(readToolSchemas) as ReadToolName[]).map((name) => {
    const meta = readToolMeta[name];
    const mutating = mutatingReadTools.has(name);
    return {
      name,
      title: meta.title,
      description: meta.description + (mutating ? IDEMPOTENCY_NOTE : ""),
      inputSchema: mutating ? withIdempotencyKey(jsonSchema(readToolSchemas[name])) : jsonSchema(readToolSchemas[name]),
      annotations: { readOnlyHint: meta.readOnly, destructiveHint: meta.destructive ?? false },
    } satisfies ToolDefinition;
  }),
];

const typeByTool = new Map<string, CommandType>(
  (Object.keys(toolForCommand) as CommandType[]).map((type) => [toolForCommand[type].name, type]),
);

export function isReadTool(name: string): name is ReadToolName {
  return name in readToolSchemas;
}

export type ToolParseResult = { ok: true; command: Command } | { ok: false; error: string };

/** Turns an MCP `tools/call` for a mutating tool into a validated editor command. */
export function commandFromToolCall(name: string, args: unknown): ToolParseResult {
  const type = typeByTool.get(name);
  if (!type) return { ok: false, error: `Unknown tool: ${name}` };
  const record: Record<string, unknown> = { ...(typeof args === "object" && args ? (args as Record<string, unknown>) : {}) };
  const degreeField = DEGREE_FIELDS[name];
  if (degreeField && degreeField.deg in record) {
    if (degreeField.rad in record) {
      return { ok: false, error: `Give only one of ${degreeField.rad} (radians) and ${degreeField.deg} (degrees)` };
    }
    const deg = record[degreeField.deg];
    if (!Array.isArray(deg) || deg.length !== 3 || !deg.every((v) => typeof v === "number" && Number.isFinite(v))) {
      return { ok: false, error: `${degreeField.deg} must be [x, y, z] degrees (finite numbers)` };
    }
    record[degreeField.rad] = deg.map((v) => (v * Math.PI) / 180);
    delete record[degreeField.deg];
  }
  const parsed = commandSchema.safeParse({ ...record, type });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ") };
  }
  return { ok: true, command: parsed.data };
}

/** True for tools that accept an idempotencyKey: every command tool plus the effectful read-schema tools. */
export function isMutatingTool(name: string): boolean {
  return typeByTool.has(name) || mutatingReadTools.has(name);
}

export type IdempotencySplit =
  | { ok: true; key: string | null; args: unknown }
  | { ok: false; error: string };

/**
 * Extracts the optional top-level idempotencyKey from a tools/call's arguments.
 * The returned args no longer contain the field, so strict command/read schemas
 * validate them unchanged. A key on a read-only tool, or a malformed key, is an
 * error rather than silently ignored (same typo discipline as strict schemas).
 * Keys inside facet_batch calls are NOT extracted: the batch-level key covers the
 * whole batch, and an inner key fails strict validation with a clear message.
 */
export function splitIdempotencyKey(name: string, args: unknown): IdempotencySplit {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return { ok: true, key: null, args };
  const record = args as Record<string, unknown>;
  if (!(IDEMPOTENCY_KEY_FIELD in record)) return { ok: true, key: null, args };
  if (!isMutatingTool(name)) {
    return { ok: false, error: `${IDEMPOTENCY_KEY_FIELD} is only supported on mutating tools, not ${name}` };
  }
  const key = record[IDEMPOTENCY_KEY_FIELD];
  if (typeof key !== "string" || key.length === 0 || key.length > 128) {
    return { ok: false, error: `${IDEMPOTENCY_KEY_FIELD} must be a string of 1-128 characters` };
  }
  const { [IDEMPOTENCY_KEY_FIELD]: _dropped, ...rest } = record;
  return { ok: true, key, args: rest };
}
