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
  " Optional idempotencyKey (string, max 128 chars): if a call times out, retry with the same key and the same arguments within 1 hour to get the original result without applying the change twice; reusing the key with different arguments is an error.";
const IDEMPOTENCY_KEY_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: 128,
  description: "Retry guard: same key + same arguments returns the original result without re-applying (remembered 1 hour per session).",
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
    description: "Add a primitive mesh (cube, plane, sphere, cylinder, cone, torus, capsule, stairs, crystal) to the scene, optionally with initial position/rotation (Euler XYZ radians)/scale in the same call. Torus: radius=ring radius, size=tube diameter, rings=tube segments. Stairs: size=width/depth, height, subdivisions=steps. Returns the new object id.",
  },
  "object.addMesh": {
    name: "facet_create_mesh",
    title: "Create mesh from geometry",
    description:
      "Create an object from raw geometry: a flat positions array (xyz triples) and polygon faces as vertex index lists, counter-clockwise when seen from outside. Returns the new object id.",
  },
  "object.delete": { name: "facet_delete_object", title: "Delete object", description: "Delete an object from the scene.", destructive: true },
  "object.rename": { name: "facet_rename_object", title: "Rename object", description: "Rename an object." },
  "object.duplicate": { name: "facet_duplicate_object", title: "Duplicate object", description: "Duplicate an object. Returns the new object id." },
  "object.mirror": { name: "facet_mirror_object", title: "Mirror object", description: "Duplicate an object mirrored across a plane on one axis (negative scale; winding flips on export). live=true keeps the copy linked so it follows every later edit of the source; apply=true merges the mirrored geometry into the source itself. Returns the new id (or the source id for apply)." },
  "object.placeOnSurface": { name: "facet_place_on_surface", title: "Place on surface", description: "Snap an object onto a surface point (from facet_pick): origin moves to point + normal*offset and the local +Y axis (or +Z with align=z) aligns to the normal. Use after smoothing the target so details sit on the final surface instead of floating." },
  "object.boolean": { name: "facet_boolean", title: "Boolean", description: "Destructive solid boolean between two closed (watertight) objects: union, subtract (id minus otherId) or intersect. Result replaces id as a triangle mesh in id's local space; otherId is consumed unless keepOther. Materials/UVs carry over (otherId slots appended). Open/non-manifold meshes are rejected - facet_repair_mesh first. One undo step.", destructive: true },
  "group.create": { name: "facet_group_create", title: "Create group", description: "Create a named group/collection of objects for organisation and per-group statistics (facet_groups). Groups do not move objects together. Returns the group id." },
  "group.delete": { name: "facet_group_delete", title: "Delete group", description: "Delete a group (objects themselves are untouched).", destructive: true },
  "group.setObjects": { name: "facet_group_set_objects", title: "Set group members", description: "Replace a group's member list, optionally renaming it." },
  "object.array": { name: "facet_array_object", title: "Array object", description: "Create count-1 copies stepped by offset (and optional rotationStep) from the original. Returns new ids." },
  "mesh.bevel": { name: "facet_bevel_faces", title: "Bevel faces", description: "Chamfer faces: inset toward centre and recess, softening the face boundary. Amount is a fraction 0.01-0.9." },
  "mesh.bevelEdges": { name: "facet_bevel_edges", title: "Bevel edges", description: "True edge bevel: replace manifold edges (vertex index pairs) with a chamfer strip of the given width in object-local units; segments>1 rounds the profile. Adjacent faces shrink and vertex holes are filled, staying watertight. Boundary/non-manifold edges are rejected. Face indices change." },
  "object.transform": {
    name: "facet_transform_object",
    title: "Transform object",
    description: "Set an object's position, rotation (Euler XYZ radians) and/or scale. Omitted fields are left unchanged.",
  },
  "object.setOrigin": {
    name: "facet_set_origin",
    title: "Set origin",
    description: "Move an object's pivot to its bounding-box centre or bottom centre without changing how it looks or where it is (vertices shift, position compensates). Useful after importing a model with a far-away origin. Fails for animated objects.",
  },
  "object.applyTransform": {
    name: "facet_apply_transform",
    title: "Apply transform",
    description: "Bake the object's scale (and by default rotation) into its vertices and reset scale to 1 (rotation to 0). Appearance and position stay the same. Mirrored (negative) scale is handled by flipping winding. Fails for animated objects.",
  },
  "mesh.extrude": {
    name: "facet_extrude_faces",
    title: "Extrude faces",
    description: "Extrude a region of faces along their average normal. Face indices refer to the current mesh; use facet_get_mesh to inspect it.",
  },
  "mesh.inset": { name: "facet_inset_faces", title: "Inset faces", description: "Inset each given face toward its centre by a fraction (0-0.95)." },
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
  "mesh.weld": { name: "facet_weld_vertices", title: "Weld vertices", description: "Merge vertices closer than a distance and remove collapsed faces." },
  "mesh.repair": {
    name: "facet_repair_mesh",
    title: "Repair mesh",
    description:
      "Fix common mesh problems in one undoable step: flipped/inconsistent normals (closed pieces end up pointing outward), zero-area and duplicate faces, small holes (capped with one polygon; big openings and sheet borders are left alone), loose vertices. Face indices may change. Returns a report (counts, openEdges, nonManifoldEdges, closed). Run facet_validate afterwards.",
  },
  "mesh.decimate": {
    name: "facet_decimate",
    title: "Decimate mesh",
    description:
      "Reduce an object's triangle count to a budget (targetTriangles) or fraction (ratio), e.g. to fit Roblox/mobile mesh limits or make a LOD. Keeps flat areas flat and sharp corners; open borders stay in place unless protectBoundary=false. UVs are cleared (re-run facet_unwrap_uv); material assignment is kept. Face indices change. Returns before/after counts and reachedTarget (false when the budget is below what the method can reach).",
  },
  "mesh.deform": {
    name: "facet_deform_mesh",
    title: "Deform mesh",
    description:
      "Bend, twist or taper a whole object along an axis of its bounding box (e.g. bend a tower, twist a column, taper a horn). Quality follows mesh density along the axis, so facet_subdivide first for smooth results. Optional mask limits where it applies. Topology, UVs and materials are kept.",
  },
  "mesh.proportionalTranslate": {
    name: "facet_proportional_move",
    title: "Proportional move",
    description:
      "Move vertices by a delta and pull nearby vertices along with a falloff (smooth, linear, sharp or constant) within radius (object-local units) of the selection. Good for soft bumps and organic shaping. Optional mask limits where it applies. Returns how many vertices moved (and mask coverage).",
  },
  "material.create": { name: "facet_create_material", title: "Create material", description: "Create a PBR material. Returns the material id." },
  "material.update": { name: "facet_update_material", title: "Update material", description: "Change fields of a PBR material." },
  "material.assign": {
    name: "facet_assign_material",
    title: "Assign material",
    description: "Assign a material to an object, or only to the given faces.",
  },
  "material.setTexture": {
    name: "facet_set_material_texture",
    title: "Set material texture",
    description: "Use a texture as a material's base colour map (null clears it).",
  },
  "uv.pack": {
    name: "facet_pack_uvs",
    title: "Pack UVs",
    description:
      "Re-pack an object's existing UV islands into the 0-1 square without overlap (equal texel density kept, shapes not distorted, never mirrored). Use after facet_unwrap_uv, or after hand edits that left islands overlapping. Requires UVs. Returns islands, coverage (0-1 share of the texture used) and scale.",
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
    description: "Paint a brush stroke along a path of UV points (u,v in 0-1, v up) onto a texture layer.",
  },
  "texture.fill": { name: "facet_fill_texture", title: "Fill texture layer", description: "Fill a texture layer with a solid RGBA colour." },
  "texture.addLayer": { name: "facet_texture_add_layer", title: "Add texture layer", description: "Add a layer on top of a texture's stack. Returns the layer id." },
  "texture.deleteLayer": { name: "facet_texture_delete_layer", title: "Delete texture layer", description: "Delete a texture layer (the last layer cannot be deleted).", destructive: true },
  "texture.moveLayer": { name: "facet_texture_move_layer", title: "Move texture layer", description: "Move a layer in the stack (toIndex 0 = bottom)." },
  "texture.updateLayer": { name: "facet_texture_update_layer", title: "Update texture layer", description: "Rename a layer and/or set visible, opacity (0-1) and blend mode (normal/multiply/screen/add/overlay)." },
  "texture.importImage": { name: "facet_texture_import_image", title: "Import image as texture", description: "Write base64 RGBA pixels (row 0 = top, dimensions must equal the texture size) into a layer, by default a new layer on top. The image then maps through the object's UVs and exports in GLB. One undo step." },
  "texture.adjust": {
    name: "facet_adjust_texture",
    title: "Adjust texture layer",
    description:
      "Colour-adjust a texture layer: invert, grayscale, brightness or contrast (amount -1..1, required for brightness/contrast). Alpha is never changed.",
  },
  "sculpt.stroke": {
    name: "facet_sculpt_stroke",
    title: "Sculpt stroke",
    description: "Apply sculpt brush dabs (object-local point + surface normal) to an object. Optional mask restricts the final result to part of the mesh (blends the end result of the whole stroke).",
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
      "Insert or replace a keyframe for one channel (position, rotation as Euler XYZ radians, or scale) of an object at a time in seconds. interp describes the motion toward the next key: linear, step, ease, easeIn, easeOut or bezier (with `bezier` handles).",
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
      "Evaluate a clip at a time and apply the result to the animated objects' transforms (like moving the timeline playhead). Not an undo step. Note: object transforms keep the sampled pose afterwards.",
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
    objectId: z.string().min(1).max(64).optional(),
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
    description: "Run many command tools atomically as ONE undo step and one revision. Reference earlier results with \"$0.id\". On failure everything rolls back and the failing index is reported. Prefer this for multi-part builds. Counts toward the rate limit once per command in the batch (150/minute per session), so keep batches at or under 150 commands and split larger builds.",
    readOnly: false,
  },
  facet_snapshot: {
    title: "Scene snapshots",
    description: "Save/list/restore/delete named snapshots of the whole scene in the session. Restore replaces the scene (clients reload) and clears undo history. Save before risky edits.",
    readOnly: false,
    destructive: true,
  },
  facet_validate: {
    title: "Validate scene",
    description: "Check meshes for degenerate faces, open/non-manifold edges, inconsistent winding, bad indices and scale problems; preset adds Roblox/glTF export warnings. Run before exporting.",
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
      "List the tools this session offers (name, title, group, one-line summary, read-only flag), optionally filtered by group or a search text, so you can discover what exists (e.g. repair, decimate, pack UVs) without reading every schema. includeSchemas adds input schemas.",
    readOnly: true,
  },
  facet_engine_info: {
    title: "Engine info",
    description: "Versions of the Facet engines (core, texture, sculpt, anim, io, decimate, repair, protocol, engine), the project file format version and the server version. Use it to check what a connected Facet build supports.",
    readOnly: true,
  },
  facet_measure: {
    title: "Measure scene",
    description: "World bounds and size (metres and Roblox studs), per-object volume and surface area, and distance between two points when from/to are given. summary=true returns totals only (objectCount, totalFaces, totalTriangles) without the per-object list.",
    readOnly: true,
  },
  facet_anim_preset: {
    title: "Animation preset",
    description: "Apply a loopable preset (spin/bob/swing/pulse) to an object in a clip, based on its current transform. One undoable command.",
    readOnly: false,
  },
  facet_preview_animation: {
    title: "Preview animation",
    description: "Render frames across a clip as images so you can check the motion. App must be foreground; leaves playhead at 0.",
    readOnly: true,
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
    description: "Render the scene from the app and return a JPEG image (contact sheet for multiple views). Requires the Facet app open in the foreground. Use highlightFaces to see which faces indices refer to. View convention (Y up): front = camera on +Z looking toward -Z (sees the XY plane, +X to the right); side = camera on +X looking toward -X; top = camera on +Y looking down (-Z up in frame); perspective = from (+X,+Y,+Z). These are world axes, not the model's own front: a model built facing +X shows its side in the front view.",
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
    description: "Find face indices by criteria (world normal direction, bounding box, area, material) instead of guessing from a screenshot.",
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

export const toolDefinitions: ToolDefinition[] = [
  ...(Object.keys(commandShapes) as CommandType[]).map((type) => {
    const meta = toolForCommand[type];
    return {
      name: meta.name,
      title: meta.title,
      description: meta.description + IDEMPOTENCY_NOTE,
      inputSchema: withIdempotencyKey(jsonSchema(z.strictObject(commandShapes[type]))),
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
  const parsed = commandSchema.safeParse({ ...(typeof args === "object" && args ? args : {}), type });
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
