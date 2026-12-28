import { z } from "zod";

/**
 * Editor commands. This is the single source of truth shared by the Android app, the MCP
 * Worker and (through `tools.ts`) AI agents. Commands are plain JSON and are applied
 * deterministically by `@facet/engine`, so every participant that replays the same command
 * log ends up with the same document.
 */

// Coordinates/deltas are metres in a phone 3D editor. Capping magnitude at
// 1e6 keeps grid loops (sculpt/weld) terminating and stops finite inputs
// overflowing to Infinity, which would serialize as null and make the
// saved document unloadable. 1e6 m is far beyond any real scene here.
const coord = z.number().min(-1_000_000).max(1_000_000);
const vec3 = z.tuple([coord, coord, coord]);
const scaleVec3 = vec3.refine((s) => s.every((v) => Math.abs(v) >= 1e-6), "scale components must be non-zero (a zero component collapses the object)");
const rgb = z.tuple([z.number().min(0).max(255), z.number().min(0).max(255), z.number().min(0).max(255)]);
const rgba = z.tuple([z.number().min(0).max(255), z.number().min(0).max(255), z.number().min(0).max(255), z.number().min(0).max(255)]);
const color01 = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)]);
const id = z.string().min(1).max(64);
const index = z.number().int().nonnegative();
const faceList = z.array(index).min(1).max(200_000);
const optionalFaceList = z.array(index).max(200_000).optional();

export const primitiveKinds = ["cube", "plane", "sphere", "cylinder", "cone", "torus", "capsule", "stairs", "crystal"] as const;
export type PrimitiveKind = (typeof primitiveKinds)[number];

export const brushSchema = z.object({
  size: z.number().min(1).max(1024).optional().describe("Brush diameter in pixels"),
  hardness: z.number().min(0).max(1).optional(),
  opacity: z.number().min(0).max(1).optional(),
  spacing: z.number().min(0.01).max(2).optional(),
  color: rgb.optional().describe("RGB 0-255"),
  mode: z.enum(["paint", "erase"]).optional(),
});

export const sculptBrushSchema = z.object({
  type: z.enum(["draw", "smooth", "inflate", "flatten", "pinch"]),
  radius: z.number().min(1e-6).max(1000),
  strength: z.number().min(0).max(1),
  invert: z.boolean().optional(),
});

const maskCommon = {
  invert: z.boolean().optional().describe("Flip the mask"),
  soften: z.number().int().min(0).max(10).optional().describe("Blur passes over the mesh graph, 0-10 (default 0)"),
};
/** Procedural mask (object-local space): limits an edit per vertex; weight 1 edits fully, 0 leaves the vertex alone. Not stored in the file. */
export const maskSchema = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("gradient"),
      axis: z.enum(["x", "y", "z"]),
      from: coord.describe("Coordinate where the weight is 0"),
      to: coord.describe("Coordinate where the weight is 1 (smooth in between; may be below from to reverse)"),
      ...maskCommon,
    }),
    z.object({
      kind: z.literal("sphere"),
      center: vec3,
      radius: z.number().positive().max(100_000),
      softness: z.number().min(0).max(1).optional().describe("Fraction of the radius used for the soft edge (default 0.5; 0 = hard)"),
      ...maskCommon,
    }),
    z.object({
      kind: z.literal("facing"),
      direction: vec3.describe("Vertices whose normal points this way are edited (need not be unit length)"),
      threshold: z.number().min(-1).max(1).optional().describe("Normal . direction at or above which the weight is 1 (default 0.5)"),
      softness: z.number().min(0).max(2).optional().describe("Width of the fade below the threshold (default 0.25)"),
      ...maskCommon,
    }),
  ])
  .describe("Optional mask limiting where the edit applies");
export type MaskInput = z.infer<typeof maskSchema>;

const objectAddShape = {
  primitive: z.enum(primitiveKinds),
  name: z.string().max(120).optional(),
  size: z.number().positive().max(10_000).optional().describe("Edge length (cube, plane)"),
  radius: z.number().positive().max(10_000).optional().describe("Radius (sphere, cylinder)"),
  height: z.number().positive().max(10_000).optional().describe("Height (cylinder)"),
  segments: z.number().int().min(3).max(128).optional(),
  rings: z.number().int().min(2).max(128).optional().describe("Latitude rings (sphere)"),
  subdivisions: z.number().int().min(1).max(128).optional().describe("Quads per side (plane)"),
  position: vec3.optional(),
  rotation: vec3.optional().describe("Initial Euler XYZ rotation in radians"),
  scale: scaleVec3.optional().describe("Initial scale per axis (non-zero; negative mirrors)"),
};

const objectAddMeshShape = {
  name: z.string().max(120).optional(),
  positions: z.array(coord).min(9).max(600_000).describe("Flat xyz triples"),
  faces: z.array(z.array(index).min(3).max(64)).min(1).max(200_000).describe("Vertex index lists, counter-clockwise from outside"),
  position: vec3.optional(),
  rotation: vec3.optional().describe("Initial Euler XYZ rotation in radians"),
  scale: scaleVec3.optional().describe("Initial scale per axis (non-zero; negative mirrors)"),
};

const objectTransformShape = {
  id,
  position: vec3.optional(),
  rotation: vec3.optional().describe("Euler XYZ in radians"),
  scale: scaleVec3.optional(),
  renderOrder: z.number().int().min(-100).max(100).optional().describe("Draw-order layer; higher renders later"),
};

const unwrapShape = {
  id,
  method: z.enum(["box", "planar", "smart"]),
  axis: z.enum(["x", "y", "z"]).optional().describe("Planar only"),
  margin: z.number().min(0).max(0.5).optional(),
  angleLimitDeg: z.number().min(1).max(180).optional().describe("Smart only"),
};

const uvPackShape = {
  id,
  margin: z.number().min(0).max(0.5).optional().describe("Gap between islands as a fraction of the largest island (default 0.03)"),
  rotate: z.boolean().optional().describe("Allow 90 degree turns of tall islands for a tighter pack (default false)"),
};

const materialFields = {
  name: z.string().max(120).optional(),
  baseColor: color01.optional().describe("RGBA 0-1"),
  metallic: z.number().min(0).max(1).optional(),
  roughness: z.number().min(0).max(1).optional(),
  emissive: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)]).optional(),
  clearcoat: z.number().min(0).max(1).optional().describe("Clearcoat layer 0-1 (car paint)"),
  transmission: z.number().min(0).max(1).optional().describe("Glass transmission 0-1"),
};

const animChannel = z.enum(["position", "rotation", "scale"]);
const animInterp = z.enum(["linear", "step", "ease", "easeIn", "easeOut", "bezier"]);
const animTime = z.number().min(0).max(36_000).describe("Seconds from clip start");
const bezierHandles = z
  .tuple([z.number().min(0).max(1), z.number().min(-2).max(3), z.number().min(0).max(1), z.number().min(-2).max(3)])
  .describe("CSS cubic-bezier (x1, y1, x2, y2); used with interp=bezier");

export const commandShapes = {
  "object.add": objectAddShape,
  "object.addMesh": objectAddMeshShape,
  "object.delete": { id },
  "object.rename": { id, name: z.string().min(1).max(120) },
  "object.setVisible": { id, visible: z.boolean().describe("false hides the object in the viewport, picking and export; it stays in the scene") },
  "object.setLocked": { id, locked: z.boolean().describe("true locks the object against editing commands until unlocked; rename/hide/unlock still work") },
  "object.duplicate": {
    id: id.optional().describe("Single object to duplicate (give exactly one of id / ids)"),
    ids: z.array(id).min(1).max(500).optional().describe("Many objects duplicated in one undo step (e.g. a whole car: body + wheels)"),
    offset: vec3.optional().describe("Shift the copies by this much (default [0,0,0] = same place)"),
    group: z.boolean().optional().describe("true: also copy groups whose members are all duplicated (partial groups are not copied)"),
  },
  "object.mirror": {
    id,
    axis: z.enum(["x", "y", "z"]),
    plane: coord.optional().describe("Mirror plane coordinate on axis (default 0)"),
    live: z.boolean().optional().describe("true: the mirrored copy stays linked and follows every later edit of the source until deleted"),
    apply: z.boolean().optional().describe("true: merge the mirrored geometry into the source object itself (one object, no copy)"),
  },
  "object.placeOnSurface": {
    id,
    point: vec3.describe("World-space point on the target surface (e.g. from facet_pick)"),
    normal: vec3.describe("World-space surface normal at that point (need not be unit length)"),
    offset: z.number().min(-10_000).max(10_000).optional().describe("Distance along the normal from the point (default 0)"),
    align: z.enum(["y", "z", "none"]).optional().describe("Local axis aligned to the normal (default y = object up; none keeps rotation)"),
  },
  "object.boolean": {
    id,
    otherId: id.describe("Second solid; consumed (deleted) unless keepOther"),
    op: z.enum(["union", "subtract", "intersect"]).describe("subtract = id minus otherId; result replaces id"),
    keepOther: z.boolean().optional().describe("true keeps otherId in the scene (default false: it is consumed)"),
  },
  "group.create": {
    name: z.string().min(1).max(120),
    objectIds: z.array(id).min(1).max(500).describe("Member object ids (existing objects; duplicates ignored)"),
  },
  "group.delete": { id },
  "group.setObjects": {
    id,
    objectIds: z.array(id).max(500).describe("Replacement member list (empty allowed)"),
    name: z.string().min(1).max(120).optional().describe("Also rename the group"),
  },
  "object.array": {
    id,
    count: z.number().int().min(2).max(200),
    offset: vec3.describe("Step between copies in metres"),
    rotationStep: vec3.optional().describe("Euler radians added per copy"),
  },
  "mesh.bevel": { id, faces: faceList, amount: z.number().min(0.01).max(0.9).describe("Fraction toward face centre"), includeSelectFaces: z.boolean().optional().describe("false returns counts instead of selectFaces/sideFaces lists") },
  "mesh.bevelEdges": {
    id,
    edges: z.array(z.tuple([index, index])).min(1).max(20_000).describe("Vertex index pairs of manifold edges to bevel"),
    width: z.number().min(1e-6).max(10_000).describe("Bevel width in object-local units (clamped to 45% of the shortest incident edge)"),
    segments: z.number().int().min(1).max(8).optional().describe("Strip segments: 1 = flat chamfer, more = rounded profile (default 1)"),
  },
  "object.transform": objectTransformShape,
  "object.setOrigin": {
    id,
    origin: z.enum(["center", "bottom"]).describe("center: bounding-box centre; bottom: centre of the bounding box's lowest face (Y). The object keeps its look and place; only the pivot moves"),
  },
  "object.applyTransform": {
    id,
    includeRotation: z.boolean().optional().describe("Also bake rotation into the vertices (default true). false bakes scale only"),
  },
  "mesh.extrude": { id, faces: faceList, distance: z.number().min(-10_000).max(10_000), includeSelectFaces: z.boolean().optional().describe("false returns counts instead of selectFaces/sideFaces lists (saves response size)") },
  "mesh.inset": { id, faces: faceList, amount: z.number().min(0).max(0.95).describe("Fraction toward the face centre"), includeSelectFaces: z.boolean().optional().describe("false returns counts instead of selectFaces/sideFaces lists (saves response size)") },
  "mesh.subdivide": { id, faces: optionalFaceList, smooth: z.boolean().optional().describe("Catmull-Clark over the whole mesh"), includeSelectFaces: z.boolean().optional().describe("false returns counts instead of selectFaces/sideFaces lists (saves response size)") },
  "mesh.loopCut": { id, edge: z.tuple([index, index]), ratio: z.number().min(0.01).max(0.99).optional(), includeSelectFaces: z.boolean().optional().describe("false returns counts instead of selectFaces/sideFaces lists (saves response size)") },
  "mesh.deleteFaces": { id, faces: faceList },
  "mesh.translateVertices": { id, vertices: z.array(index).min(1).max(600_000), delta: vec3 },
  "mesh.flipNormals": { id, faces: optionalFaceList },
  "mesh.weld": { id, distance: z.number().min(1e-6).max(100) },
  "mesh.repair": {
    id,
    removeDegenerate: z.boolean().optional().describe("Drop zero-area / collapsed faces (default true)"),
    removeDuplicates: z.boolean().optional().describe("Drop duplicate faces (default true)"),
    orient: z.boolean().optional().describe("Make winding consistent and closed pieces point outward (default true)"),
    maxHoleEdges: z.number().int().min(0).max(1024).optional().describe("Fill holes with at most this many border edges; 0 disables (default 8)"),
    removeLooseVertices: z.boolean().optional().describe("Remove unused vertices (default true)"),
  },
  "mesh.decimate": {
    id,
    targetTriangles: z.number().int().min(1).max(2_000_000).optional().describe("Triangle budget (quads count as 2, n-gons as n-2). Give exactly one of targetTriangles / ratio"),
    ratio: z.number().min(0.01).max(1).optional().describe("Fraction of the current triangle count to keep, 0.01-1"),
    protectBoundary: z.boolean().optional().describe("Keep open borders in place (default true)"),
  },
  "mesh.proportionalTranslate": {
    id,
    vertices: z.array(index).min(1).max(600_000),
    delta: vec3,
    radius: z.number().min(1e-6).max(10_000).describe("Influence radius in object-local units; vertices farther than this from every selected vertex do not move"),
    falloff: z.enum(["smooth", "linear", "sharp", "constant"]).optional().describe("Weight curve (default smooth)"),
    mask: maskSchema.optional(),
  },
  "mesh.deform": {
    id,
    kind: z.enum(["twist", "bend", "taper"]),
    axis: z.enum(["x", "y", "z"]).describe("Axis the deformation runs along (the mesh's length direction)"),
    amount: z.number().min(-720).max(720).describe("twist: total degrees (-720..720); bend: total degrees (-360..360), positive curves toward +direction; taper: size change from start to end of the axis (-0.95..10)"),
    direction: z.enum(["x", "y", "z"]).optional().describe("bend only: axis to curve toward (default: next axis x->y->z->x; must differ from axis)"),
    mask: maskSchema.optional(),
  },
  "material.create": { ...materialFields, name: z.string().min(1).max(120) },
  "material.update": { id, ...materialFields },
  "material.assign": { objectId: id, materialId: id, faces: optionalFaceList },
  "material.setTexture": { materialId: id, textureId: id.nullable() },
  "uv.unwrap": unwrapShape,
  "uv.pack": uvPackShape,
  "texture.create": {
    name: z.string().max(120).optional(),
    width: z.number().int().min(1).max(4096),
    height: z.number().int().min(1).max(4096),
    fill: rgba.optional().describe("Base layer colour RGBA 0-255"),
    checker: z.boolean().optional().describe("Fill the base layer with a UV checker pattern"),
  },
  "texture.paintStroke": {
    textureId: id,
    layerId: id.optional(),
    objectId: id.optional().describe("Object being painted; with per-point face, dabs clip to that face's UV island so paint cannot bleed into neighbouring islands"),
    points: z
      .array(
        z.object({
          u: z.number().min(-1).max(2),
          v: z.number().min(-1).max(2),
          pressure: z.number().min(0).max(1).optional(),
          break: z.boolean().optional().describe("true lifts the pen before this point (no interpolated line from the previous point); use when crossing a UV seam"),
          face: z.number().int().min(0).optional().describe("Face index on objectId this point was picked on; enables island clipping"),
        }),
      )
      .min(1)
      .max(5000),
    brush: brushSchema.optional(),
  },
  "texture.fill": { textureId: id, layerId: id.optional(), color: rgba },
  "texture.adjust": {
    textureId: id,
    layerId: id.optional().describe("Default: the top layer"),
    op: z.enum(["invert", "grayscale", "brightness", "contrast"]),
    amount: z.number().min(-1).max(1).optional().describe("-1..1; required for brightness and contrast, ignored otherwise"),
  },
  "texture.addLayer": {
    textureId: id,
    name: z.string().max(120).optional(),
    fill: rgba.optional().describe("Layer fill RGBA 0-255 (default transparent)"),
  },
  "texture.deleteLayer": { textureId: id, layerId: id },
  "texture.moveLayer": {
    textureId: id,
    layerId: id,
    toIndex: z.number().int().min(0).max(1000).describe("New position in the stack (0 = bottom)"),
  },
  "texture.updateLayer": {
    textureId: id,
    layerId: id,
    name: z.string().min(1).max(120).optional(),
    visible: z.boolean().optional(),
    opacity: z.number().min(0).max(1).optional(),
    blend: z.enum(["normal", "multiply", "screen", "add", "overlay"]).optional(),
  },
  "texture.importImage": {
    textureId: id,
    layerId: id.optional().describe("Target layer (default: a new layer on top)"),
    name: z.string().max(120).optional().describe("Name for the new layer"),
    width: z.number().int().min(1).max(4096).optional().describe("With pixels: must equal the texture width. With png/url: ignored (image is scaled to the texture)"),
    height: z.number().int().min(1).max(4096).optional().describe("With pixels: must equal the texture height"),
    pixels: z.string().min(4).max(12_000_000).optional().describe("Base64 RGBA bytes, row 0 = top of image, straight alpha"),
    png: z.string().min(4).max(12_000_000).optional().describe("Base64 PNG file (preferred for large textures; decoded and scaled to the texture size by the MCP server)"),
    url: z.string().url().max(2048).optional().describe("HTTPS URL of a PNG (fetched by the MCP server, max 8 MB, scaled to the texture size)"),
  },
  "sculpt.stroke": {
    id,
    dabs: z.array(z.object({ point: vec3, normal: vec3 })).min(1).max(300, "sculpt.stroke accepts at most 300 dabs per command; split the stroke into multiple commands").describe("Object-local space (max 300 dabs per command)"),
    brush: sculptBrushSchema,
    mask: maskSchema.optional(),
    symmetry: z.enum(["x"]).optional().describe("Mirror each dab across the local X=0 plane (dabs on the plane are not doubled)"),
  },
  "anim.createClip": {
    name: z.string().min(1).max(120).optional(),
    duration: z.number().positive().max(3600).optional().describe("Seconds (default 2)"),
    fps: z.number().int().min(1).max(240).optional().describe("Frame rate (default 30)"),
    loop: z.boolean().optional(),
  },
  "anim.deleteClip": { id },
  "anim.updateClip": {
    id,
    name: z.string().min(1).max(120).optional(),
    duration: z.number().positive().max(3600).optional(),
    fps: z.number().int().min(1).max(240).optional(),
    loop: z.boolean().optional(),
  },
  "anim.setKey": {
    clipId: id,
    objectId: id,
    channel: animChannel,
    time: animTime,
    value: vec3,
    interp: animInterp.optional().describe("How the value moves to the NEXT key (default linear)"),
    bezier: bezierHandles.optional(),
  },
  "anim.keyObject": {
    clipId: id,
    objectId: id,
    time: animTime,
    channels: z.array(animChannel).min(1).max(3).optional().describe("Default: all three"),
    interp: animInterp.optional(),
  },
  "anim.deleteKey": { clipId: id, objectId: id, channel: animChannel, time: animTime },
  "anim.moveKey": { clipId: id, objectId: id, channel: animChannel, time: animTime, newTime: animTime },
  "anim.setTime": { clipId: id, time: animTime },
  "anim.setKeys": {
    clipId: id,
    keys: z.array(z.object({ objectId: id, channel: animChannel, time: animTime, value: vec3, interp: animInterp.optional() })).min(1).max(2000),
  },
} as const;

export type CommandType = keyof typeof commandShapes;

// strictObject: an unknown parameter (agent typo like "pos" for "position")
// is an error naming the key, never a silent { ok: true } no-op.
const withType = <T extends CommandType>(type: T) =>
  z.strictObject({ type: z.literal(type), ...commandShapes[type] });

// texture.importImage: exactly one source; pixels needs explicit dimensions.
const importImageSchema = z.strictObject({ type: z.literal("texture.importImage"), ...commandShapes["texture.importImage"] })
  .superRefine((cmd, ctx) => {
    const sources = [cmd.pixels, cmd.png, cmd.url].filter((v) => v !== undefined).length;
    if (sources !== 1) ctx.addIssue({ code: "custom", message: "give exactly one of pixels, png, url" });
    if (cmd.pixels && (cmd.width === undefined || cmd.height === undefined)) {
      ctx.addIssue({ code: "custom", message: "width and height are required with pixels" });
    }
  });

export const commandSchema = z.discriminatedUnion("type", [
  withType("object.add"),
  withType("object.addMesh"),
  withType("object.delete"),
  withType("object.rename"),
  withType("object.setVisible"),
  withType("object.setLocked"),
  withType("object.duplicate"),
  withType("object.mirror"),
  withType("object.placeOnSurface"),
  withType("object.boolean"),
  withType("group.create"),
  withType("group.delete"),
  withType("group.setObjects"),
  withType("object.array"),
  withType("mesh.bevel"),
  withType("mesh.bevelEdges"),
  withType("object.transform"),
  withType("object.setOrigin"),
  withType("object.applyTransform"),
  withType("mesh.extrude"),
  withType("mesh.inset"),
  withType("mesh.subdivide"),
  withType("mesh.loopCut"),
  withType("mesh.deleteFaces"),
  withType("mesh.translateVertices"),
  withType("mesh.flipNormals"),
  withType("mesh.weld"),
  withType("mesh.repair"),
  withType("mesh.decimate"),
  withType("mesh.proportionalTranslate"),
  withType("mesh.deform"),
  withType("material.create"),
  withType("material.update"),
  withType("material.assign"),
  withType("material.setTexture"),
  withType("uv.unwrap"),
  withType("uv.pack"),
  withType("texture.create"),
  withType("texture.paintStroke"),
  withType("texture.fill"),
  withType("texture.adjust"),
  withType("texture.addLayer"),
  withType("texture.deleteLayer"),
  withType("texture.moveLayer"),
  withType("texture.updateLayer"),
  importImageSchema,
  withType("sculpt.stroke"),
  withType("anim.createClip"),
  withType("anim.deleteClip"),
  withType("anim.updateClip"),
  withType("anim.setKey"),
  withType("anim.keyObject"),
  withType("anim.deleteKey"),
  withType("anim.moveKey"),
  withType("anim.setTime"),
  withType("anim.setKeys"),
]);

export type Command = z.infer<typeof commandSchema>;
export type CommandOf<T extends CommandType> = Extract<Command, { type: T }>;
export type BrushInput = z.infer<typeof brushSchema>;
export type SculptBrushInput = z.infer<typeof sculptBrushSchema>;
