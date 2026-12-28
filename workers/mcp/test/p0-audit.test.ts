import { describe, expect, it } from "vitest";
import { FacetDocument } from "@facet/engine";
import { handleRpc, TOOL_GROUPS, type McpHost } from "../src/mcp";

function hostWithGroups(toolGroups?: string[]): McpHost {
  const doc = new FacetDocument();
  doc.execute({ type: "object.add", primitive: "cube", name: "Cube" } as never);
  return {
    doc: () => doc,
    apply: async (op) => {
      if (op.kind === "cmd") {
        const r = doc.execute(op.cmd);
        return r.ok ? { ok: true, result: r.result } : { ok: false, error: r.error };
      }
      return { ok: true };
    },
    documentReplaced: async () => ({ persisted: true, rev: 1 }),
    applyTransient: async () => ({ ok: true as const }),
    view: async () => ({}),
    snapshot: async () => ({ ok: true }),
    rev: () => 1,
    changes: () => ({ rev: 1, changes: [], truncated: false }),
    idempotency: { run: async (_k: string, _f: string, fn: () => Promise<unknown>) => ({ ok: true, result: await fn() }) } as never,
    toolGroups,
  };
}

const call = (name: string, args: unknown, host: McpHost) =>
  handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, host);

describe("P0 audit blockers (MCP tool groups)", () => {
  it("read group is enforced on tools/call, not just hidden from tools/list", async () => {
    const host = hostWithGroups(["read"]);
    const del = await call("facet_delete_object", { id: "o1" }, host);
    expect(del?.error?.message).toMatch(/not in this session's tool groups/);
    expect(host.doc().objects.has("o1")).toBe(true);

    const list = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, host);
    const names = (list?.result as { tools: { name: string }[] }).tools.map((t) => t.name);
    expect(names).toContain("facet_get_scene");
    expect(names).not.toContain("facet_delete_object");
    // preview moves the playhead/pose: it must not be in the read group
    expect(names).not.toContain("facet_preview_animation");
    expect(TOOL_GROUPS.read).not.toContain("facet_preview_animation");

    const read = await call("facet_get_scene", {}, host);
    expect(read?.error).toBeUndefined();
  });

  it("unrestricted sessions still call mutating tools", async () => {
    const host = hostWithGroups(undefined);
    const del = await call("facet_delete_object", { id: "o1" }, host);
    expect(del?.error).toBeUndefined();
    expect(host.doc().objects.has("o1")).toBe(false);
  });
});
