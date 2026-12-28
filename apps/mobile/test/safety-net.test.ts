import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FacetDocument } from "@facet/engine";
import { app, resetTransientState, run } from "../src/state";
import { backupCurrentScene } from "../src/files";
import { SyncClient, loadStoredSession, type StoredSession } from "../src/sync";

// Gelombang 1 batch 1A regression tests: the safety net must report failure
// honestly instead of silently discarding work or a live session.

const store = new Map<string, string>();
let storageThrows = false;
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (storageThrows) throw new Error("QuotaExceeded");
      store.set(k, v);
    },
    removeItem: (k: string) => void store.delete(k),
  },
  configurable: true,
});

const session: StoredSession = {
  baseUrl: "https://facet-mcp.example.workers.dev",
  sessionId: "s1",
  appToken: "app-token",
  agentToken: "agent-token",
  mcpUrl: "https://facet-mcp.example.workers.dev/mcp",
  documentUrl: "https://facet-mcp.example.workers.dev/api/sessions/s1/document",
  wsUrl: "wss://facet-mcp.example.workers.dev/ws",
} as StoredSession;

beforeEach(() => {
  app.doc = new FacetDocument();
  app.sync = null;
  app.selectedObject = null;
  app.multiSelected = new Set();
  app.multiSelectMode = false;
  app.placeTargetId = null;
  app.loopCutTool = false;
  app.anim = { clipId: null, time: 0, playing: false, autoKey: true };
  app.paint.layerId = null;
  store.clear();
  storageThrows = false;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("backupCurrentScene honesty", () => {
  it("empty scene needs no backup and reports success", async () => {
    await expect(backupCurrentScene()).resolves.toBe(true);
  });

  it("reports failure when the backup write fails", async () => {
    run({ type: "object.add", primitive: "cube", name: "Box" });
    storageThrows = true;
    await expect(backupCurrentScene()).resolves.toBe(false);
  });

  it("reports success and parks the scene when the write lands", async () => {
    run({ type: "object.add", primitive: "cube", name: "Box" });
    await expect(backupCurrentScene()).resolves.toBe(true);
    expect(store.get("facet.autosave.prev.facet")).toContain("Box");
  });
});

describe("resetTransientState", () => {
  it("full reset drops place/multi/anim/paint state from the old scene", () => {
    const add = run({ type: "object.add", primitive: "cube", name: "Box" });
    const id = (add as { result: { id: string } }).result.id;
    app.selectedObject = id;
    app.placeTargetId = id;
    app.loopCutTool = true;
    app.multiSelectMode = true;
    app.anim = { clipId: "clip-old", time: 2, playing: true, autoKey: true };
    app.paint.layerId = "layer-old";
    resetTransientState(true);
    expect(app.placeTargetId).toBeNull();
    expect(app.loopCutTool).toBe(false);
    expect(app.multiSelectMode).toBe(false);
    expect(app.anim).toEqual({ clipId: null, time: 0, playing: false, autoKey: true });
    expect(app.paint.layerId).toBeNull();
    // Selection itself survives a full reset when the id still exists;
    // wholesale-replacement callers select(null) explicitly first.
    expect(app.selectedObject).toBe(id);
  });

  it("partial reset (routine session reload) keeps animation and multi-select", () => {
    app.placeTargetId = "x";
    app.multiSelectMode = true;
    app.anim = { clipId: "c", time: 1, playing: true, autoKey: false };
    resetTransientState(false);
    expect(app.placeTargetId).toBeNull();
    expect(app.multiSelectMode).toBe(true);
    expect(app.anim.playing).toBe(true);
  });
});

describe("SyncClient.end honesty", () => {
  it("keeps the stored session when the server does not confirm", async () => {
    store.set("facet.session.v1", JSON.stringify(session));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));
    const client = new SyncClient(session);
    await expect(client.end()).resolves.toBe(false);
    expect(loadStoredSession()?.sessionId).toBe("s1");
  });

  it("keeps the stored session when the network fails", async () => {
    store.set("facet.session.v1", JSON.stringify(session));
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    const client = new SyncClient(session);
    await expect(client.end()).resolves.toBe(false);
    expect(loadStoredSession()?.sessionId).toBe("s1");
  });

  it("forgets the session on success and on already-gone (404)", async () => {
    store.set("facet.session.v1", JSON.stringify(session));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
    const client = new SyncClient(session);
    await expect(client.end()).resolves.toBe(true);
    expect(loadStoredSession()).toBeNull();
  });
  it("broken stored session shape is forgotten, not crashed on", () => {
    store.set("facet.session.v1", JSON.stringify({ hello: "world" }));
    expect(loadStoredSession()).toBeNull();
    expect(store.has("facet.session.v1")).toBe(false);
  });
});

import { decideBackAction } from "../src/back";

describe("Android Back priority", () => {
  const base = { dialogOpen: false, sheetOpen: false, guideActive: false, placing: false, mode: "object" };
  it("unwinds dialog, sheet, guide, place, mode before exiting", () => {
    expect(decideBackAction({ ...base, dialogOpen: true, sheetOpen: true })).toBe("dialog");
    expect(decideBackAction({ ...base, sheetOpen: true, guideActive: true })).toBe("sheet");
    expect(decideBackAction({ ...base, guideActive: true, placing: true })).toBe("guide");
    expect(decideBackAction({ ...base, placing: true, mode: "paint" })).toBe("place");
    expect(decideBackAction({ ...base, mode: "paint" })).toBe("mode");
    expect(decideBackAction(base)).toBe("exit");
  });
});
