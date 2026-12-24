import { describe, expect, it } from "vitest";
import {
  clientMessageSchema,
  commandFromToolCall,
  commandSchema,
  commandShapes,
  isMutatingTool,
  isReadTool,
  readToolSchemas,
  splitIdempotencyKey,
  toolDefinitions,
} from "../src";

describe("commands", () => {
  it("accepts valid commands and rejects bad ones", () => {
    expect(commandSchema.safeParse({ type: "object.add", primitive: "cube", size: 2 }).success).toBe(true);
    expect(commandSchema.safeParse({ type: "object.add", primitive: "pyramid" }).success).toBe(false);
    expect(commandSchema.safeParse({ type: "mesh.inset", id: "o1", faces: [0], amount: 5 }).success).toBe(false);
    expect(commandSchema.safeParse({ type: "mesh.extrude", id: "o1", faces: [], distance: 1 }).success).toBe(false);
    expect(commandSchema.safeParse({ type: "nope" }).success).toBe(false);
  });

  it("covers every shape key in the discriminated union", () => {
    for (const type of Object.keys(commandShapes)) {
      const shape = commandShapes[type as keyof typeof commandShapes];
      expect(shape).toBeTruthy();
    }
    expect(Object.keys(commandShapes).length).toBe(54);
  });
});

describe("tools", () => {
  it("has unique names and object input schemas", () => {
    const names = toolDefinitions.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const tool of toolDefinitions) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.$schema).toBeUndefined();
      expect(tool.description.length).toBeGreaterThan(10);
    }
  });

  it("includes read tools and one tool per command", () => {
    expect(isReadTool("facet_get_scene")).toBe(true);
    expect(isReadTool("facet_add_object")).toBe(false);
    expect(toolDefinitions.length).toBe(Object.keys(commandShapes).length + 26);
  });

  it("converts a tool call into a command", () => {
    const ok = commandFromToolCall("facet_extrude_faces", { id: "o1", faces: [4], distance: 1 });
    expect(ok).toEqual({ ok: true, command: { type: "mesh.extrude", id: "o1", faces: [4], distance: 1 } });
    const bad = commandFromToolCall("facet_extrude_faces", { id: "o1", faces: [4] });
    expect(bad.ok).toBe(false);
    expect(commandFromToolCall("facet_nope", {}).ok).toBe(false);
  });

  it("converts the Beta tool calls and validates their inputs", () => {
    expect(commandFromToolCall("facet_proportional_move", { id: "o1", vertices: [1, 2], delta: [0, 1, 0], radius: 0.5 })).toEqual({
      ok: true,
      command: { type: "mesh.proportionalTranslate", id: "o1", vertices: [1, 2], delta: [0, 1, 0], radius: 0.5 },
    });
    expect(commandFromToolCall("facet_proportional_move", { id: "o1", vertices: [1], delta: [0, 1, 0], radius: 0 }).ok).toBe(false);
    expect(commandFromToolCall("facet_proportional_move", { id: "o1", vertices: [1], delta: [0, 1, 0], radius: 1, falloff: "x" }).ok).toBe(false);
    expect(commandFromToolCall("facet_proportional_move", { id: "o1", vertices: [], delta: [0, 1, 0], radius: 1 }).ok).toBe(false);
  });

  it("validates facet_set_origin and facet_apply_transform", () => {
    expect(commandFromToolCall("facet_set_origin", { id: "o1", origin: "bottom" })).toEqual({ ok: true, command: { type: "object.setOrigin", id: "o1", origin: "bottom" } });
    expect(commandFromToolCall("facet_set_origin", { id: "o1", origin: "top" }).ok).toBe(false);
    expect(commandFromToolCall("facet_set_origin", { id: "o1" }).ok).toBe(false);
    expect(commandFromToolCall("facet_apply_transform", { id: "o1" })).toEqual({ ok: true, command: { type: "object.applyTransform", id: "o1" } });
    expect(commandFromToolCall("facet_apply_transform", { id: "o1", includeRotation: false }).ok).toBe(true);
    expect(commandFromToolCall("facet_apply_transform", { id: "o1", includeRotation: "no" }).ok).toBe(false);
  });

  it("validates facet_deform_mesh and masks", () => {
    expect(commandFromToolCall("facet_deform_mesh", { id: "o1", kind: "twist", axis: "y", amount: 90 })).toEqual({
      ok: true,
      command: { type: "mesh.deform", id: "o1", kind: "twist", axis: "y", amount: 90 },
    });
    expect(commandFromToolCall("facet_deform_mesh", { id: "o1", kind: "wave", axis: "y", amount: 1 }).ok).toBe(false);
    expect(commandFromToolCall("facet_deform_mesh", { id: "o1", kind: "bend", axis: "w", amount: 1 }).ok).toBe(false);
    expect(commandFromToolCall("facet_deform_mesh", { id: "o1", kind: "twist", axis: "y", amount: 721 }).ok).toBe(false);
    expect(commandFromToolCall("facet_deform_mesh", { id: "o1", kind: "twist", axis: "y", amount: Number.NaN }).ok).toBe(false);
    const mask = { kind: "sphere", center: [0, 1, 0], radius: 2, softness: 0.3, soften: 2, invert: true };
    expect(commandFromToolCall("facet_deform_mesh", { id: "o1", kind: "taper", axis: "y", amount: 0.5, mask }).ok).toBe(true);
    expect(commandFromToolCall("facet_deform_mesh", { id: "o1", kind: "taper", axis: "y", amount: 0.5, mask: { ...mask, radius: 0 } }).ok).toBe(false);
    expect(commandFromToolCall("facet_deform_mesh", { id: "o1", kind: "taper", axis: "y", amount: 0.5, mask: { kind: "gradient", axis: "y", from: 0, to: 1, soften: 11 } }).ok).toBe(false);
    expect(commandFromToolCall("facet_deform_mesh", { id: "o1", kind: "taper", axis: "y", amount: 0.5, mask: { kind: "blob" } }).ok).toBe(false);
    expect(commandFromToolCall("facet_proportional_move", { id: "o1", vertices: [1], delta: [0, 1, 0], radius: 1, mask: { kind: "facing", direction: [0, 1, 0] } }).ok).toBe(true);
    expect(commandFromToolCall("facet_sculpt_stroke", { id: "o1", dabs: [{ point: [0, 0, 0], normal: [0, 1, 0] }], brush: { type: "draw", radius: 1, strength: 0.5 }, mask: { kind: "gradient", axis: "x", from: 0, to: 1 } }).ok).toBe(true);
    expect(commandFromToolCall("facet_pack_uvs", { id: "o1" })).toEqual({ ok: true, command: { type: "uv.pack", id: "o1" } });
    expect(commandFromToolCall("facet_pack_uvs", { id: "o1", margin: 0.1, rotate: true }).ok).toBe(true);
    expect(commandFromToolCall("facet_pack_uvs", { id: "o1", margin: 0.9 }).ok).toBe(false);
    expect(commandFromToolCall("facet_pack_uvs", { id: "o1", margin: -0.1 }).ok).toBe(false);
    expect(commandFromToolCall("facet_pack_uvs", { id: "o1", rotate: "yes" }).ok).toBe(false);
    expect(commandFromToolCall("facet_pack_uvs", {}).ok).toBe(false);
    expect(commandFromToolCall("facet_repair_mesh", { id: "o1" })).toEqual({ ok: true, command: { type: "mesh.repair", id: "o1" } });
    expect(commandFromToolCall("facet_repair_mesh", { id: "o1", maxHoleEdges: 0, orient: false }).ok).toBe(true);
    expect(commandFromToolCall("facet_repair_mesh", { id: "o1", maxHoleEdges: -1 }).ok).toBe(false);
    expect(commandFromToolCall("facet_repair_mesh", { id: "o1", maxHoleEdges: 2.5 }).ok).toBe(false);
    expect(commandFromToolCall("facet_repair_mesh", { id: "o1", maxHoleEdges: 5000 }).ok).toBe(false);
    expect(commandFromToolCall("facet_repair_mesh", { id: "o1", orient: "yes" }).ok).toBe(false);
    expect(commandFromToolCall("facet_repair_mesh", {}).ok).toBe(false);
    expect(commandFromToolCall("facet_decimate", { id: "o1", targetTriangles: 500 })).toEqual({
      ok: true,
      command: { type: "mesh.decimate", id: "o1", targetTriangles: 500 },
    });
    expect(commandFromToolCall("facet_decimate", { id: "o1", ratio: 0.5, protectBoundary: false }).ok).toBe(true);
    expect(commandFromToolCall("facet_decimate", { id: "o1", targetTriangles: 0 }).ok).toBe(false);
    expect(commandFromToolCall("facet_decimate", { id: "o1", targetTriangles: 10.5 }).ok).toBe(false);
    expect(commandFromToolCall("facet_decimate", { id: "o1", ratio: 0 }).ok).toBe(false);
    expect(commandFromToolCall("facet_decimate", { id: "o1", ratio: 1.5 }).ok).toBe(false);
    expect(commandFromToolCall("facet_decimate", { targetTriangles: 10 }).ok).toBe(false);
    expect(commandFromToolCall("facet_adjust_texture", { textureId: "t1", op: "brightness", amount: 0.3 })).toEqual({
      ok: true,
      command: { type: "texture.adjust", textureId: "t1", op: "brightness", amount: 0.3 },
    });
    expect(commandFromToolCall("facet_adjust_texture", { textureId: "t1", op: "invert" }).ok).toBe(true);
    expect(commandFromToolCall("facet_adjust_texture", { textureId: "t1", op: "invert", amount: 5 }).ok).toBe(false);
    expect(commandFromToolCall("facet_adjust_texture", { textureId: "t1", op: "sepia" }).ok).toBe(false);
    expect(commandFromToolCall("facet_adjust_texture", { op: "invert" }).ok).toBe(false);
  });

  it("registers the discovery read tools with strict input schemas", () => {
    expect(isReadTool("facet_list_tools")).toBe(true);
    expect(isReadTool("facet_engine_info")).toBe(true);
    const list = readToolSchemas.facet_list_tools;
    expect(list.safeParse({}).success).toBe(true);
    expect(list.safeParse({ group: "mesh", query: "uv", includeSchemas: true }).success).toBe(true);
    expect(list.safeParse({ group: "nope" }).success).toBe(false);
    expect(list.safeParse({ query: "" }).success).toBe(false);
    expect(list.safeParse({ query: "x".repeat(101) }).success).toBe(false);
    expect(list.safeParse({ includeSchemas: "yes" }).success).toBe(false);
    expect(readToolSchemas.facet_engine_info.safeParse({}).success).toBe(true);
  });

  it("rejects unknown parameters instead of silently ignoring typos", () => {
    // "pos" instead of "position" used to return ok:true and change nothing.
    const res = commandFromToolCall("facet_transform_object", { id: "o1", pos: [1, 2, 3] });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("pos");
    expect(commandSchema.safeParse({ type: "object.add", primitive: "cube", radius: 1, colour: "red" }).success).toBe(false);
    expect(readToolSchemas.facet_get_scene.safeParse({ verbose: true }).success).toBe(false);
    expect(readToolSchemas.facet_get_scene.safeParse({}).success).toBe(true);
  });

  it("does not let args override the command type", () => {
    const res = commandFromToolCall("facet_delete_object", { id: "o1", type: "object.add" });
    expect(res).toEqual({ ok: true, command: { type: "object.delete", id: "o1" } });
  });
});

describe("sync messages", () => {
  it("validates client messages", () => {
    expect(clientMessageSchema.safeParse({ t: "hello", v: 1, token: "x".repeat(32) }).success).toBe(true);
    expect(clientMessageSchema.safeParse({ t: "hello", v: 1, token: "short" }).success).toBe(false);
    expect(
      clientMessageSchema.safeParse({ t: "op", op: { kind: "cmd", cmd: { type: "object.delete", id: "o1" } } }).success,
    ).toBe(true);
    expect(clientMessageSchema.safeParse({ t: "op", op: { kind: "undo" } }).success).toBe(true);
    expect(clientMessageSchema.safeParse({ t: "op", id: "abc", op: { kind: "redo" } }).success).toBe(true);
    expect(clientMessageSchema.safeParse({ t: "load", doc: "{}" }).success).toBe(false);
    expect(clientMessageSchema.safeParse({ t: "ping" }).success).toBe(true);
  });
});

describe("idempotencyKey (audit 7.4)", () => {
  it("is advertised only on mutating tools", () => {
    for (const tool of toolDefinitions) {
      const props = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
      expect("idempotencyKey" in props, tool.name).toBe(isMutatingTool(tool.name));
      if (isMutatingTool(tool.name)) expect(tool.description).toContain("idempotencyKey");
    }
    expect(isMutatingTool("facet_add_object")).toBe(true);
    expect(isMutatingTool("facet_batch")).toBe(true);
    expect(isMutatingTool("facet_import_obj")).toBe(true);
    expect(isMutatingTool("facet_undo")).toBe(true);
    expect(isMutatingTool("facet_get_scene")).toBe(false);
    expect(isMutatingTool("facet_screenshot")).toBe(false);
    expect(isMutatingTool("facet_export")).toBe(false);
  });

  it("splits the key out so strict schemas see the old argument shape", () => {
    expect(splitIdempotencyKey("facet_add_object", { primitive: "cube", idempotencyKey: "k1" }))
      .toEqual({ ok: true, key: "k1", args: { primitive: "cube" } });
    expect(splitIdempotencyKey("facet_add_object", { primitive: "cube" }))
      .toEqual({ ok: true, key: null, args: { primitive: "cube" } });
    expect(splitIdempotencyKey("facet_batch", { calls: [], idempotencyKey: "b1" }))
      .toEqual({ ok: true, key: "b1", args: { calls: [] } });
    // Old clients that never send the field are untouched, including non-object args.
    expect(splitIdempotencyKey("facet_add_object", undefined)).toEqual({ ok: true, key: null, args: undefined });
  });

  it("rejects a key on read-only tools and malformed keys instead of ignoring them", () => {
    expect(splitIdempotencyKey("facet_get_scene", { idempotencyKey: "k" }).ok).toBe(false);
    for (const bad of ["", "x".repeat(129), 42, null]) {
      expect(splitIdempotencyKey("facet_add_object", { primitive: "cube", idempotencyKey: bad }).ok).toBe(false);
    }
    expect(splitIdempotencyKey("facet_add_object", { primitive: "cube", idempotencyKey: "x".repeat(128) }).ok).toBe(true);
  });

  it("does not leak into commands: a key inside a batch call still fails strict validation", () => {
    expect(commandFromToolCall("facet_add_object", { primitive: "cube", idempotencyKey: "k" }).ok).toBe(false);
    expect(commandSchema.safeParse({ type: "object.add", primitive: "cube", idempotencyKey: "k" }).success).toBe(false);
  });
  it("rotationDeg converts to radians at the MCP layer; both forms is an error", () => {
    const deg = commandFromToolCall("facet_transform_object", { id: "o1", rotationDeg: [90, 0, -180] });
    expect(deg.ok).toBe(true);
    if (deg.ok && deg.command.type === "object.transform") {
      expect(deg.command.rotation![0]).toBeCloseTo(Math.PI / 2);
      expect(deg.command.rotation![2]).toBeCloseTo(-Math.PI);
    } else throw new Error("expected transform command");
    const step = commandFromToolCall("facet_array_object", { id: "o1", count: 3, offset: [1, 0, 0], rotationStepDeg: [0, 45, 0] });
    expect(step.ok).toBe(true);
    if (step.ok && step.command.type === "object.array") expect(step.command.rotationStep![1]).toBeCloseTo(Math.PI / 4);
    expect(commandFromToolCall("facet_transform_object", { id: "o1", rotation: [0, 0, 0], rotationDeg: [0, 0, 0] }).ok).toBe(false);
    expect(commandFromToolCall("facet_transform_object", { id: "o1", rotationDeg: [90, 0] }).ok).toBe(false);
    expect(commandFromToolCall("facet_add_object", { primitive: "cube", rotationDeg: [0, 90, 0] }).ok).toBe(true);
    // The advertised schema carries the degree field; the command schema does not.
    const tool = toolDefinitions.find((t) => t.name === "facet_transform_object")!;
    expect((tool.inputSchema.properties as Record<string, unknown>).rotationDeg).toBeTruthy();
    expect(commandSchema.safeParse({ type: "object.transform", id: "o1", rotationDeg: [0, 0, 0] }).success).toBe(false);
  });
});
