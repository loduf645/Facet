import { describe, expect, it } from "vitest";
import { FacetDocument } from "@facet/engine";
import { toolDefinitions } from "@facet/protocol";
import { assertPublicHttpsUrl, IdempotencyCache, RateWindow, handleRpc, SERVER_INFO, TOOL_GROUPS, toolCallWeight, validatePage, type McpHost } from "../src/mcp";
import { isAllowedSessionOrigin } from "../src/origin";

function hostWith(view: McpHost["view"], idempotency = new IdempotencyCache(3_600_000)): McpHost {
  const doc = new FacetDocument();
  doc.execute({ type: "object.add", primitive: "cube", name: "Cube" } as never);
  return {
    doc: () => doc,
    apply: async (op) => {
      if (op.kind === "batch") {
        const r = doc.executeBatch(op.cmds);
        return r.ok ? { ok: true, result: { results: r.results } } : { ok: false, error: `batch call ${r.index} failed: ${r.error}` };
      }
      if (op.kind === "cmd") {
        const r = doc.execute(op.cmd);
        return r.ok ? { ok: true, result: r.result } : { ok: false, error: r.error };
      }
      return { ok: true };
    },
    documentReplaced: async () => ({ persisted: true, rev: 1 }),
    applyTransient: async () => ({ ok: true as const }),
    view,
    snapshot: async (action, name) => ({ ok: true, action, name }),
    rev: () => 3,
    changes: (sinceRev) => ({ rev: 3, changes: [{ rev: 3, origin: "app", kind: "object.add", at: 0 }].filter((c) => c.rev > sinceRev), truncated: false }),
    idempotency,
  };
}

const call = (name: string, args: unknown, host: McpHost) =>
  handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, host);

describe("agent vision tools", () => {
  it("screenshot resolves preset cameras and returns an image block", async () => {
    const seen: Record<string, unknown>[] = [];
    const host = hostWith(async (action, params) => {
      seen.push({ action, ...params });
      return { dataUrl: "data:image/jpeg;base64,QUJD", width: 768, height: 384 };
    });
    const res = await call("facet_screenshot", { views: ["front", "top"] }, host);
    const result = res?.result as { content: { type: string; data?: string; mimeType?: string }[] };
    expect(result.content[0]).toEqual({ type: "image", data: "QUJD", mimeType: "image/jpeg" });
    const views = seen[0].views as { name: string; position: number[]; up: number[] }[];
    expect(views.map((v) => v.name)).toEqual(["front", "top"]);
    expect(views[0].position[2]).toBeGreaterThan(0); // front camera on +Z
    expect(views[1].position[1]).toBeGreaterThan(0); // top camera on +Y
    expect(views[1].up).toEqual([0, 0, -1]);
  });

  it("screenshot surfaces app-offline errors as tool errors", async () => {
    const host = hostWith(async () => {
      throw new Error("Facet app is not connected");
    });
    const res = await call("facet_screenshot", {}, host);
    const result = res?.result as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not connected");
  });

  it("query_faces finds the cube top face by world normal", async () => {
    const host = hostWith(async () => ({}));
    const res = await call("facet_query_faces", { normal: [0, 1, 0] }, host);
    const result = res?.result as { content: { text: string }[] };
    const { faces } = JSON.parse(result.content[0].text) as { faces: { normal: number[] }[] };
    expect(faces.length).toBe(1);
    expect(faces[0].normal[1]).toBeCloseTo(1);
  });

  it("pick at NDC centre of the front view hits the cube front face", async () => {
    const host = hostWith(async () => ({}));
    const res = await call("facet_pick", { x: 0, y: 0, view: "front" }, host);
    const result = res?.result as { content: { text: string }[] };
    const hit = JSON.parse(result.content[0].text) as { normal: number[]; distance: number };
    expect(hit.normal[2]).toBeCloseTo(1);
    expect(hit.distance).toBeGreaterThan(0);
  });
});

describe("batch B tools", () => {
  it("facet_batch resolves $ref and rolls back on failure", async () => {
    const host = hostWith(async () => ({}));
    const res = await call("facet_batch", { calls: [
      { tool: "facet_create_material", args: { name: "Blue", baseColor: [0, 0, 1, 1] } },
      { tool: "facet_assign_material", args: { objectId: "o1", materialId: "$0.id" } },
    ] }, host);
    const result = res?.result as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBeUndefined();
    const bad = await call("facet_batch", { calls: [
      { tool: "facet_add_object", args: { primitive: "sphere", name: "Ball" } },
      { tool: "facet_rename_object", args: { id: "nope", name: "X" } },
    ] }, host);
    const badResult = bad?.result as { isError?: boolean; content: { text: string }[] };
    expect(badResult.isError).toBe(true);
    expect(host.doc().objects.size).toBe(1); // sphere rolled back
  });

  it("facet_export rbxm wedges returns base64 rbxm; meshpart includes README", async () => {
    const host = hostWith(async () => ({}));
    for (const mode of ["wedges", "meshpart"]) {
      const res = await call("facet_export", { format: "rbxm", mode }, host);
      const result = res?.result as { content: { text: string }[] };
      const { files } = JSON.parse(result.content[0].text) as { files: { name: string; encoding: string }[] };
      expect(files.some((f) => f.name.endsWith(".rbxm") && f.encoding === "base64")).toBe(true);
      if (mode === "meshpart") expect(files.some((f) => f.name === "README-roblox.txt")).toBe(true);
    }
  });

  it("facet_export texturePng is opt-in: off by default, forwarded when set", async () => {
    const host = hostWith(async () => ({}));
    const doc = host.doc();
    doc.execute({ type: "texture.create", width: 8, height: 8, checker: true } as never);
    doc.execute({ type: "material.create", name: "Skin" } as never);
    doc.execute({ type: "material.setTexture", materialId: "m1", textureId: "t1" } as never);
    doc.execute({ type: "material.assign", objectId: "o1", materialId: "m1" } as never);
    const names = async (args: unknown) => {
      const res = await call("facet_export", args, host);
      const result = res?.result as { content: { text: string }[] };
      return (JSON.parse(result.content[0].text) as { files: { name: string }[] }).files.map((f) => f.name);
    };
    expect((await names({ format: "rbxm", mode: "meshpart" })).some((n) => n.endsWith("-texture.png"))).toBe(false);
    expect((await names({ format: "rbxm", mode: "meshpart", texturePng: true })).some((n) => n.endsWith("-texture.png"))).toBe(true);
  });

  it("facet_get_changes and facet_snapshot pass through to host", async () => {
    const host = hostWith(async () => ({}));
    const res = await call("facet_get_changes", { sinceRev: 2 }, host);
    const result = res?.result as { content: { text: string }[] };
    expect(JSON.parse(result.content[0].text).changes.length).toBe(1);
    const snap = await call("facet_snapshot", { action: "save", name: "before" }, host);
    expect((snap?.result as { isError?: boolean }).isError).toBeUndefined();
  });
});

describe("Beta command tools", () => {
  it("facet_proportional_move moves a neighbourhood and reports the count; bad input is a tool error", async () => {
    const host = hostWith(async () => ({}));
    const ok = await call("facet_proportional_move", { id: "o1", vertices: [0], delta: [0, 1, 0], radius: 5, falloff: "linear" }, host);
    const okResult = ok?.result as { isError?: boolean; content: { text: string }[] };
    expect(okResult.isError).toBeUndefined();
    expect(JSON.parse(okResult.content[0].text)).toMatchObject({ moved: expect.any(Number) });
    const bad = await call("facet_proportional_move", { id: "o1", vertices: [0], delta: [0, 1, 0], radius: -1 }, host);
    expect((bad?.result as { isError?: boolean }).isError).toBe(true);
  });

  it("facet_adjust_texture applies an adjustment; a missing amount is a tool error", async () => {
    const host = hostWith(async () => ({}));
    const made = await call("facet_create_texture", { width: 4, height: 4, fill: [10, 20, 30, 255] }, host);
    const { id } = JSON.parse((made?.result as { content: { text: string }[] }).content[0].text) as { id: string };
    const ok = await call("facet_adjust_texture", { textureId: id, op: "invert" }, host);
    expect((ok?.result as { isError?: boolean }).isError).toBeUndefined();
    const bad = await call("facet_adjust_texture", { textureId: id, op: "brightness" }, host);
    expect((bad?.result as { isError?: boolean }).isError).toBe(true);
  });

  it("facet_decimate reduces triangles and reports counts; both/neither of target and ratio is a tool error", async () => {
    const host = hostWith(async () => ({}));
    await call("facet_subdivide", { id: "o1", smooth: true }, host);
    await call("facet_subdivide", { id: "o1", smooth: true }, host);
    const ok = await call("facet_decimate", { id: "o1", ratio: 0.5 }, host);
    const okResult = ok?.result as { isError?: boolean; content: { text: string }[] };
    expect(okResult.isError).toBeUndefined();
    const info = JSON.parse(okResult.content[0].text) as { before: { triangles: number }; after: { triangles: number } };
    expect(info.after.triangles).toBeLessThan(info.before.triangles);
    for (const args of [{ id: "o1" }, { id: "o1", ratio: 0.5, targetTriangles: 10 }]) {
      const bad = await call("facet_decimate", args, host);
      expect((bad?.result as { isError?: boolean }).isError).toBe(true);
    }
  });

  it("facet_repair_mesh fills a hole and reports it; bad input is a tool error", async () => {
    const host = hostWith(async () => ({}));
    await call("facet_delete_faces", { id: "o1", faces: [4] }, host);
    const ok = await call("facet_repair_mesh", { id: "o1" }, host);
    const okResult = ok?.result as { isError?: boolean; content: { text: string }[] };
    expect(okResult.isError).toBeUndefined();
    expect(JSON.parse(okResult.content[0].text)).toMatchObject({ filledHoles: 1, closed: true });
    const bad = await call("facet_repair_mesh", { id: "o1", maxHoleEdges: -3 }, host);
    expect((bad?.result as { isError?: boolean }).isError).toBe(true);
  });

  it("facet_deform_mesh deforms with and without a mask; bad input is a tool error", async () => {
    const host = hostWith(async () => ({}));
    await call("facet_subdivide", { id: "o1", smooth: true }, host);
    const ok = await call("facet_deform_mesh", { id: "o1", kind: "twist", axis: "y", amount: 90 }, host);
    expect((ok?.result as { isError?: boolean }).isError).toBeUndefined();
    const masked = await call("facet_deform_mesh", { id: "o1", kind: "taper", axis: "y", amount: 0.5, mask: { kind: "gradient", axis: "y", from: -1, to: 1 } }, host);
    const mResult = masked?.result as { isError?: boolean; content: { text: string }[] };
    expect(mResult.isError).toBeUndefined();
    expect(JSON.parse(mResult.content[0].text)).toMatchObject({ mask: { full: expect.any(Number), partial: expect.any(Number), none: expect.any(Number) } });
    for (const args of [
      { id: "o1", kind: "twist", axis: "y", amount: 9999 },
      { id: "o1", kind: "bend", axis: "y", amount: 10, direction: "y" },
      { id: "o1", kind: "twist", axis: "y", amount: 10, mask: { kind: "sphere", center: [0, 0, 0], radius: -1 } },
    ]) {
      const bad = await call("facet_deform_mesh", args, host);
      expect((bad?.result as { isError?: boolean }).isError).toBe(true);
    }
  });

  it("facet_set_origin and facet_apply_transform work through MCP; bad input is a tool error", async () => {
    const host = hostWith(async () => ({}));
    await call("facet_transform_object", { id: "o1", scale: [2, 2, 2], rotation: [0, 1, 0] }, host);
    const applied = await call("facet_apply_transform", { id: "o1" }, host);
    const aRes = applied?.result as { isError?: boolean; content: { text: string }[] };
    expect(aRes.isError).toBeUndefined();
    expect(JSON.parse(aRes.content[0].text)).toMatchObject({ changed: true });
    const origin = await call("facet_set_origin", { id: "o1", origin: "bottom" }, host);
    expect((origin?.result as { isError?: boolean }).isError).toBeUndefined();
    for (const [name, args] of [["facet_set_origin", { id: "o1", origin: "top" }], ["facet_apply_transform", { id: "nope" }]] as const) {
      const bad = await call(name, args, host);
      expect((bad?.result as { isError?: boolean }).isError).toBe(true);
    }
  });

  it("facet_pack_uvs packs unwrapped UVs; without UVs it is a tool error", async () => {
    const host = hostWith(async () => ({}));
    const noUv = await call("facet_pack_uvs", { id: "o1" }, host);
    expect((noUv?.result as { isError?: boolean }).isError).toBe(true);
    await call("facet_unwrap_uv", { id: "o1", method: "smart" }, host);
    const ok = await call("facet_pack_uvs", { id: "o1", rotate: true }, host);
    const okResult = ok?.result as { isError?: boolean; content: { text: string }[] };
    expect(okResult.isError).toBeUndefined();
    expect(JSON.parse(okResult.content[0].text)).toMatchObject({ ok: true, islands: expect.any(Number), coverage: expect.any(Number) });
    const bad = await call("facet_pack_uvs", { id: "o1", margin: 2 }, host);
    expect((bad?.result as { isError?: boolean }).isError).toBe(true);
  });
});

type ListedTool = { name: string; title: string; group: string; readOnly: boolean; summary: string; inputSchema?: unknown };
const listTools = async (args: unknown, host: McpHost) => {
  const res = (await call("facet_list_tools", args, host))?.result as { isError?: boolean; content: { text: string }[] };
  return { res, data: res.isError ? null : (JSON.parse(res.content[0].text) as { count: number; tools: ListedTool[] }) };
};

describe("facet_list_tools", () => {
  const host = () => hostWith(async () => ({}));

  it("lists every tool with group, summary and read-only flag", async () => {
    const { data } = await listTools({}, host());
    expect(data!.count).toBe(toolDefinitions.length);
    expect(data!.tools.map((t) => t.name).sort()).toEqual(toolDefinitions.map((t) => t.name).sort());
    const decimate = data!.tools.find((t) => t.name === "facet_decimate")!;
    expect(decimate.group).toBe("mesh");
    expect(decimate.readOnly).toBe(false);
    expect(decimate.summary.length).toBeGreaterThan(10);
    expect(decimate.summary.length).toBeLessThanOrEqual(200);
    expect(decimate).not.toHaveProperty("inputSchema");
    expect(data!.tools.find((t) => t.name === "facet_get_scene")).toMatchObject({ group: "read", readOnly: true });
    expect(data!.tools.find((t) => t.name === "facet_pack_uvs")!.group).toBe("mesh");
  });

  it("filters by group and by search text (case-insensitive)", async () => {
    const mesh = (await listTools({ group: "mesh" }, host())).data!;
    expect(mesh.tools.length).toBeGreaterThan(5);
    expect(mesh.tools.every((t) => t.group === "mesh")).toBe(true);
    const found = (await listTools({ query: "UV" }, host())).data!;
    expect(found.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["facet_unwrap_uv", "facet_pack_uvs"]));
    const both = (await listTools({ group: "mesh", query: "pack uvs" }, host())).data!;
    expect(both.tools.map((t) => t.name)).toEqual(["facet_pack_uvs"]);
    expect((await listTools({ query: "zzz-no-such-tool" }, host())).data).toEqual({ count: 0, tools: [] });
  });

  it("includeSchemas adds input schemas", async () => {
    const { data } = await listTools({ query: "facet_pack_uvs", includeSchemas: true }, host());
    expect(data!.tools[0].inputSchema).toMatchObject({ type: "object" });
  });

  it("only lists tools the session exposes (?tools= groups) and never invents groups", async () => {
    const h = host();
    h.toolGroups = ["anim"];
    const { data } = await listTools({}, h);
    expect(data!.tools.length).toBeGreaterThan(0);
    expect(data!.tools.every((t) => TOOL_GROUPS.anim.includes(t.name))).toBe(true);
    expect(data!.tools.some((t) => t.name === "facet_list_tools")).toBe(false); // read group not enabled
    h.toolGroups = ["read"];
    expect((await listTools({}, h)).data!.tools.some((t) => t.name === "facet_list_tools")).toBe(true);
  });

  it("the group enum matches the worker's groups plus other", () => {
    const schema = toolDefinitions.find((t) => t.name === "facet_list_tools")!.inputSchema as { properties: { group: { enum: string[] } } };
    expect([...schema.properties.group.enum].sort()).toEqual([...Object.keys(TOOL_GROUPS), "other"].sort());
  });

  it("rejects invalid arguments as tool errors", async () => {
    for (const args of [{ group: "nope" }, { query: "" }, { query: "x".repeat(101) }, { includeSchemas: "yes" }]) {
      const { res } = await listTools(args, host());
      expect(res.isError).toBe(true);
    }
  });
});

describe("facet_engine_info", () => {
  it("reports engine versions, file version, server version and tool count", async () => {
    const host = hostWith(async () => ({}));
    const res = (await call("facet_engine_info", {}, host))?.result as { isError?: boolean; content: { text: string }[] };
    expect(res.isError).toBeUndefined();
    const info = JSON.parse(res.content[0].text);
    expect(info.server).toEqual(SERVER_INFO);
    expect(info.fileVersion).toBe(1);
    expect(info.toolCount).toBe(toolDefinitions.length);
    expect(info.engines.map((e: { name: string }) => e.name)).toEqual(
      expect.arrayContaining(["@facet/core", "@facet/texture", "@facet/decimate", "@facet/repair", "@facet/engine"]),
    );
    for (const e of info.engines) expect(e.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("rejects extra keys instead of silently ignoring typos", async () => {
    const host = hostWith(async () => ({}));
    const res = (await call("facet_engine_info", { extra: 1 }, host))?.result as { isError?: boolean };
    expect(res.isError).toBe(true);
  });

  it("every tool belongs to at least one ?tools= group", () => {
    const grouped = new Set(Object.values(TOOL_GROUPS).flat());
    const missing = toolDefinitions.map((t) => t.name).filter((n) => !grouped.has(n));
    expect(missing).toEqual([]);
  });

  it("facet_batch cannot bypass the CPU guard", async () => {
    const host = hostWith(async () => ({}));
    const res = (await call("facet_batch", {
      calls: [{ tool: "facet_array_object", args: { id: "o1", count: 100, offset: [1, 0, 0] } }],
    }, host))?.result as { isError?: boolean; content: { text: string }[] };
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("array limited to 50");
  });
});

type ToolResult = { isError?: boolean; content: { text: string }[] };
const resultOf = (res: Awaited<ReturnType<typeof call>>) => res?.result as ToolResult;

describe("idempotencyKey (audit 7.4)", () => {
  it("retry with same key and payload returns the original result without duplicating", async () => {
    const host = hostWith(async () => ({}));
    const args = { primitive: "sphere", name: "Ball", idempotencyKey: "add-ball-1" };
    const first = resultOf(await call("facet_add_object", args, host));
    const retry = resultOf(await call("facet_add_object", args, host));
    expect(first.isError).toBeUndefined();
    expect(retry).toEqual(first); // same object id, not a second sphere
    expect(host.doc().objects.size).toBe(2);
    // Argument order does not matter for the payload fingerprint.
    const reordered = resultOf(await call("facet_add_object", { idempotencyKey: "add-ball-1", name: "Ball", primitive: "sphere" }, host));
    expect(reordered).toEqual(first);
    expect(host.doc().objects.size).toBe(2);
  });

  it("same key with a different payload is a clear error and applies nothing", async () => {
    const host = hostWith(async () => ({}));
    await call("facet_add_object", { primitive: "sphere", idempotencyKey: "k" }, host);
    const clash = resultOf(await call("facet_add_object", { primitive: "cone", idempotencyKey: "k" }, host));
    expect(clash.isError).toBe(true);
    expect(clash.content[0].text).toContain("already used with different arguments");
    const otherTool = resultOf(await call("facet_delete_object", { id: "o1", idempotencyKey: "k" }, host));
    expect(otherTool.isError).toBe(true);
    expect(host.doc().objects.size).toBe(2); // sphere added once, cube not deleted
  });

  it("without a key the old behaviour is unchanged: every call applies", async () => {
    const host = hostWith(async () => ({}));
    await call("facet_add_object", { primitive: "sphere" }, host);
    await call("facet_add_object", { primitive: "sphere" }, host);
    expect(host.doc().objects.size).toBe(3);
  });

  it("batch retry does not duplicate the whole build; an inner key is rejected", async () => {
    const host = hostWith(async () => ({}));
    const batch = {
      calls: [
        { tool: "facet_add_object", args: { primitive: "cube", name: "A" } },
        { tool: "facet_add_object", args: { primitive: "cube", name: "B" } },
      ],
      idempotencyKey: "build-1",
    };
    const first = resultOf(await call("facet_batch", batch, host));
    const retry = resultOf(await call("facet_batch", batch, host));
    expect(retry).toEqual(first);
    expect(host.doc().objects.size).toBe(3);
    const inner = resultOf(await call("facet_batch", {
      calls: [{ tool: "facet_add_object", args: { primitive: "cube", idempotencyKey: "inner" } }],
    }, host));
    expect(inner.isError).toBe(true);
    expect(host.doc().objects.size).toBe(3);
  });

  it("a failed call is not remembered, so the key can be retried for real", async () => {
    const host = hostWith(async () => ({}));
    const bad = resultOf(await call("facet_rename_object", { id: "nope", name: "X", idempotencyKey: "rename-1" }, host));
    expect(bad.isError).toBe(true);
    const fixed = resultOf(await call("facet_rename_object", { id: "o1", name: "X", idempotencyKey: "rename-1" }, host));
    expect(fixed.isError).toBeUndefined();
    const replay = resultOf(await call("facet_rename_object", { id: "o1", name: "X", idempotencyKey: "rename-1" }, host));
    expect(replay).toEqual(fixed);
  });

  it("concurrent duplicates join the in-flight call instead of executing twice", async () => {
    let notifyCount = 0;
    const host = hostWith(async () => {
      notifyCount++;
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true };
    });
    const args = { message: "hi", idempotencyKey: "notify-1" };
    const [a, b] = await Promise.all([call("facet_notify", args, host), call("facet_notify", args, host)]);
    expect(notifyCount).toBe(1);
    expect(resultOf(a)).toEqual(resultOf(b));
  });

  it("keys expire after the TTL and the cache stays bounded", async () => {
    let now = 1_000_000;
    const cache = new IdempotencyCache(60_000, 2, () => now);
    const host = hostWith(async () => ({}), cache);
    const args = { primitive: "sphere", idempotencyKey: "ttl-1" };
    await call("facet_add_object", args, host);
    now += 61_000; // past TTL: the same key executes again
    await call("facet_add_object", args, host);
    expect(host.doc().objects.size).toBe(3);
    // Bound: maxEntries=2. Entries now {ttl-1}; e1 fills it, e2 evicts ttl-1,
    // e3 evicts e1. The newest keys replay, an evicted key re-executes.
    await call("facet_add_object", { primitive: "cone", idempotencyKey: "e1" }, host);
    await call("facet_add_object", { primitive: "cone", idempotencyKey: "e2" }, host);
    await call("facet_add_object", { primitive: "cone", idempotencyKey: "e3" }, host);
    const sizeBefore = host.doc().objects.size;
    await call("facet_add_object", { primitive: "cone", idempotencyKey: "e3" }, host); // replay
    expect(host.doc().objects.size).toBe(sizeBefore);
    await call("facet_add_object", { primitive: "cone", idempotencyKey: "e1" }, host); // evicted: re-executes
    expect(host.doc().objects.size).toBe(sizeBefore + 1);
  });

  it("persisted entries replay in a fresh instance (DO eviction)", async () => {
    let saved: unknown;
    const store = {
      load: async () => saved,
      save: async (entries: unknown) => { saved = structuredClone(entries); },
      clear: async () => { saved = undefined; },
    };
    let executions = 0;
    const exec = async () => ({ n: ++executions });
    const first = new IdempotencyCache(3_600_000, 128, Date.now, store);
    expect(await first.run("k1", "fp1", exec)).toMatchObject({ ok: true, replayed: false });
    // Simulated eviction: brand-new cache instance over the same storage.
    const second = new IdempotencyCache(3_600_000, 128, Date.now, store);
    const replay = await second.run("k1", "fp1", exec);
    expect(replay).toMatchObject({ ok: true, replayed: true });
    expect(executions).toBe(1);
    // Same key, different payload still errors after eviction.
    expect((await second.run("k1", "fp-other", exec)).ok).toBe(false);
    expect(executions).toBe(1);
    // Failed results are not persisted.
    await second.run("bad", "fp", async () => ({ isError: true }));
    const third = new IdempotencyCache(3_600_000, 128, Date.now, store);
    expect(await third.run("bad", "fp", exec)).toMatchObject({ replayed: false });
    // clear() wipes persisted entries too.
    await third.clear();
    const fourth = new IdempotencyCache(3_600_000, 128, Date.now, store);
    expect(await fourth.run("k1", "fp1", exec)).toMatchObject({ replayed: false });
  });

  it("rejects keys on read-only tools and malformed keys", async () => {
    const host = hostWith(async () => ({}));
    expect(resultOf(await call("facet_get_scene", { idempotencyKey: "k" }, host)).isError).toBe(true);
    expect(resultOf(await call("facet_add_object", { primitive: "cube", idempotencyKey: "" }, host)).isError).toBe(true);
    expect(resultOf(await call("facet_add_object", { primitive: "cube", idempotencyKey: 7 }, host)).isError).toBe(true);
    expect(host.doc().objects.size).toBe(1);
  });
});

describe("batch rate-limit weight (audit 7.5)", () => {
  const rpc = (name: string, args: unknown) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const batchOf = (n: number) => rpc("facet_batch", { calls: Array.from({ length: n }, () => ({ tool: "facet_add_object", args: {} })) });

  it("weighs a batch once per command inside it", () => {
    expect(toolCallWeight(rpc("facet_add_object", {}))).toBe(1);
    expect(toolCallWeight(batchOf(1))).toBe(1);
    expect(toolCallWeight(batchOf(50))).toBe(50);
    expect(toolCallWeight(batchOf(120))).toBe(120);
    expect(toolCallWeight(batchOf(121))).toBe(121);
    expect(toolCallWeight({ jsonrpc: "2.0", id: 1, method: "tools/list" })).toBe(0);
    expect(toolCallWeight(null)).toBe(0);
    // Malformed batches count as 1 and fail validation later, as before.
    expect(toolCallWeight(rpc("facet_batch", { calls: "nope" }))).toBe(1);
    expect(toolCallWeight(rpc("facet_batch", {}))).toBe(1);
    expect(toolCallWeight(batchOf(0))).toBe(1);
  });

  it("enforces the 150/minute boundary across batches and single calls ", () => {
    let now = 0;
    const rate = new RateWindow(150, 60_000, () => now);
    expect(rate.consume(toolCallWeight(batchOf(75)))).toBe(true);
    expect(rate.consume(toolCallWeight(batchOf(75)))).toBe(true); // exactly 150
    expect(rate.consume(1)).toBe(false); // 151st command in the window
    expect(rate.consume(toolCallWeight(batchOf(2)))).toBe(false);
    now += 60_000; // window rolls over
    expect(rate.consume(toolCallWeight(batchOf(150)))).toBe(true);
    expect(rate.consume(1)).toBe(false);
    now += 60_000;
    expect(rate.consume(toolCallWeight(batchOf(151)))).toBe(false); // a single over-limit batch never fits: split it
    expect(rate.retryAfterSeconds()).toBeGreaterThan(0);
    expect(rate.consume(150)).toBe(true); // the rejected batch consumed no budget
  });
});

describe("session-creation Origin gate (audit 7.9)", () => {
  it("allows the Facet app, local dev and non-browser clients", () => {
    expect(isAllowedSessionOrigin(null)).toBe(true); // curl / MCP tooling: no Origin header
    expect(isAllowedSessionOrigin("https://localhost")).toBe(true); // Capacitor Android WebView
    expect(isAllowedSessionOrigin("capacitor://localhost")).toBe(true); // Capacitor iOS WebView
    expect(isAllowedSessionOrigin("http://localhost:5173")).toBe(true); // vite dev
    expect(isAllowedSessionOrigin("http://127.0.0.1:5173")).toBe(true);
    expect(isAllowedSessionOrigin("http://[::1]:5173")).toBe(true);
  });

  it("rejects foreign browser origins and lookalikes", () => {
    for (const origin of [
      "https://evil.example",
      "http://evil.example",
      "https://localhost.evil.example",
      "https://evil-localhost.example",
      "https://sub.localhost",
      "capacitor://evil.example",
      "null", // sandboxed iframe / file:// page
      "file://",
      "https://localhost/", // not a serialized Origin (trailing slash)
      "https://localhost@evil.example",
      "not a url",
      "",
    ]) {
      expect(isAllowedSessionOrigin(origin), origin).toBe(false);
    }
  });
});

describe("facet_validate paging", () => {
  const objs = (counts: number[]) => counts.map((n, i) => ({ id: `o${i + 1}`, mesh: { faces: Array.from({ length: n }, () => [0, 1, 2]) } }));

  it("pages by face budget and ends with a null cursor", () => {
    const all = objs([10, 10, 10, 5]);
    const p1 = validatePage(all, undefined, 7, 25);
    expect(p1.ok && p1.page.map((o) => o.id)).toEqual(["o1", "o2"]);
    const p2 = validatePage(all, p1.ok ? p1.nextCursor! : "", 7, 25);
    expect(p2.ok && p2.page.map((o) => o.id)).toEqual(["o3", "o4"]);
    expect(p2.ok && p2.nextCursor).toBeNull();
  });

  it("a single object over budget still gets its own page", () => {
    const all = objs([100, 5]);
    const p1 = validatePage(all, undefined, 1, 25);
    expect(p1.ok && p1.page.map((o) => o.id)).toEqual(["o1"]);
    const p2 = validatePage(all, p1.ok ? p1.nextCursor! : "", 1, 25);
    expect(p2.ok && p2.page.map((o) => o.id)).toEqual(["o2"]);
    expect(p2.ok && p2.nextCursor).toBeNull();
  });

  it("rev guard: edits between pages and bad cursors restart cleanly", () => {
    const all = objs([10, 10, 10]);
    const p1 = validatePage(all, undefined, 7, 15);
    const cursor = p1.ok ? p1.nextCursor! : "";
    expect(validatePage(all, cursor, 8, 15).ok).toBe(false); // scene changed
    expect(validatePage(all, "not-a-cursor", 7, 15).ok).toBe(false);
    expect(validatePage([{ id: "zz", mesh: { faces: [[0, 1, 2]] } }], cursor, 7, 15).ok).toBe(false); // cursor object gone
  });

  it("tool call returns rev, nextCursor and page stats; objectId+cursor is an error", async () => {
    const host = hostWith(async () => ({}));
    const res = await call("facet_validate", {}, host);
    const text = (res?.result as { content: { text: string }[] }).content[0].text;
    const parsed = JSON.parse(text);
    expect(parsed.rev).toBe(3);
    expect(parsed.nextCursor).toBeNull();
    expect(parsed.page).toMatchObject({ objects: 1, objectsTotal: 1, faces: 6, facesTotal: 6 });
    for (const cursor of ["", null]) {
      const first = await call("facet_validate", { cursor }, host);
      expect((first?.result as { isError?: boolean }).isError).toBeFalsy();
    }
    const bad = await call("facet_validate", { objectId: "o1", cursor: "x" }, host);
    expect((bad?.result as { isError?: boolean }).isError).toBe(true);
  });
});

describe("idempotency + unpersisted ack (audit fix)", () => {
  it("replays a persisted:false result; retry never re-applies the edit", async () => {
    const cache = new IdempotencyCache(60_000);
    let calls = 0;
    const exec = async () => ({ content: [{ type: "text", text: JSON.stringify({ ok: true, persisted: false, n: ++calls }) }] });
    const first = await cache.run("k1", "fp", exec);
    const second = await cache.run("k1", "fp", exec);
    expect(first.ok && first.replayed).toBe(false);
    expect(second.ok && second.replayed).toBe(true);
    expect(calls).toBe(1);
  });
});

describe("assertPublicHttpsUrl (release gate 1.3.0)", () => {
  it("rejects URL credentials and CGNAT 100.64/10", () => {
    expect(() => assertPublicHttpsUrl(new URL("https://user:pass@example.com/x.png"))).toThrow();
    expect(() => assertPublicHttpsUrl(new URL("https://100.64.1.1/x.png"))).toThrow();
    expect(() => assertPublicHttpsUrl(new URL("https://100.127.255.1/x.png"))).toThrow();
    expect(() => assertPublicHttpsUrl(new URL("https://localhost./x.png"))).toThrow();
    expect(() => assertPublicHttpsUrl(new URL("https://metadata.google.internal./x.png"))).toThrow();
  });
  it("still allows ordinary public hosts", () => {
    expect(() => assertPublicHttpsUrl(new URL("https://example.com/x.png"))).not.toThrow();
    expect(() => assertPublicHttpsUrl(new URL("https://100.128.0.1/x.png"))).not.toThrow();
  });
});
