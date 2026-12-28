import { beforeEach, describe, expect, it } from "vitest";
import { FacetDocument } from "@facet/engine";
import { app, friendlyError, run, select } from "../src/state";
import { applyBaseColor, ensurePaintTarget } from "../src/tools";
import { frameDistance } from "../src/viewport";
import {
  backupCurrentScene,
  loadProjectName,
  project,
  readAutosave,
  readAutosaveState,
  readPrevAutosave,
  setProjectName,
  writeAutosave,
} from "../src/files";

// Minimal localStorage for the web storage path (Capacitor reports non-native here).
const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  },
  configurable: true,
});

beforeEach(() => {
  app.doc = new FacetDocument();
  app.sync = null;
  app.selectedObject = null;
  app.selectedFaces = new Set();
  store.clear();
  project.name = "Untitled";
});

function addCubeWithRedMetalMaterial(): { objectId: string; materialId: string } {
  const add = run({ type: "object.add", primitive: "cube", name: "Box" });
  const objectId = (add as { result: { id: string } }).result.id;
  const mat = run({
    type: "material.create",
    name: "Red metal",
    baseColor: [0.8, 0.1, 0.1, 1],
    metallic: 0.9,
    roughness: 0.25,
  });
  const materialId = (mat as { result: { id: string } }).result.id;
  run({ type: "material.assign", objectId, materialId });
  select(objectId);
  return { objectId, materialId };
}

describe("ensurePaintTarget (lazy paint setup)", () => {
  it("keeps the existing material and its properties, in one undo step", () => {
    const { materialId } = addCubeWithRedMetalMaterial();
    const target = ensurePaintTarget();
    expect(target).not.toBeNull();

    const mat = app.doc.materials.get(materialId)!;
    expect(mat.textureId).toBe(target!.textureId);
    expect(mat.metallic).toBe(0.9);
    expect(mat.roughness).toBe(0.25);
    // Colour moved into the texture fill; material colour is white so the
    // model looks the same in the viewport and in exports.
    expect(mat.baseColor).toEqual([1, 1, 1, 1]);
    const tex = app.doc.textures.get(target!.textureId)!;
    const px = tex.doc.flatten();
    expect([px[0], px[1], px[2]]).toEqual([204, 26, 26]); // 0.8/0.1/0.1 in 0-255

    // One undo removes the whole paint setup and restores the red material.
    expect(app.doc.undo()).toBe(true);
    const restored = app.doc.materials.get(materialId)!;
    expect(restored.textureId).toBeNull();
    expect(restored.baseColor).toEqual([0.8, 0.1, 0.1, 1]);
    expect(app.doc.textures.size).toBe(0);
  });

  it("creates a paint material for a bare object, also in one undo step", () => {
    const add = run({ type: "object.add", primitive: "sphere", name: "Ball" });
    select((add as { result: { id: string } }).result.id);
    const target = ensurePaintTarget();
    expect(target).not.toBeNull();
    expect(app.doc.materials.size).toBe(1);
    expect(app.doc.textures.size).toBe(1);
    expect(app.doc.undo()).toBe(true);
    expect(app.doc.materials.size).toBe(0);
    expect(app.doc.textures.size).toBe(0);
  });

  it("is a no-op when a paint texture already exists", () => {
    addCubeWithRedMetalMaterial();
    const first = ensurePaintTarget();
    const version = app.doc.version;
    const second = ensurePaintTarget();
    expect(second).toEqual(first);
    expect(app.doc.version).toBe(version);
  });
});

describe("autosave slots", () => {
  it("writeAutosave reports success and round-trips", async () => {
    addCubeWithRedMetalMaterial();
    const text = app.doc.serialize();
    await expect(writeAutosave(text)).resolves.toBe(true);
    await expect(readAutosave()).resolves.toBe(text);
  });

  it("rotating slots: a torn newest write falls back to the older copy", async () => {
    addCubeWithRedMetalMaterial();
    const older = app.doc.serialize();
    await writeAutosave(older);
    app.doc.execute({ type: "object.add", primitive: "sphere", radius: 0.5 });
    const newer = app.doc.serialize();
    await writeAutosave(newer);
    await expect(readAutosave()).resolves.toBe(newer);
    // Simulate a crash mid-write corrupting the newest slot.
    const newestSlot = store.get("facet.autosaveSlot");
    store.set(`facet.${newestSlot}`, "{torn");
    await expect(readAutosave()).resolves.toBe(older);
  });

  it("damaged autosave is reported, not silently treated as a fresh install", async () => {
    store.set("facet.autosave.facet", "{torn");
    store.set("facet.autosave.b.facet", "{also torn");
    const state = await readAutosaveState();
    expect(state.text).toBeNull();
    expect(state.damagedText).toBe("{torn");
    // Fresh install: no slots at all -> no damage reported.
    store.clear();
    await expect(readAutosaveState()).resolves.toEqual({ text: null, damagedText: null });
  });

  it("backupCurrentScene parks the scene + name in the previous slot", async () => {
    addCubeWithRedMetalMaterial();
    setProjectName("Robotku");
    await backupCurrentScene();
    const prev = await readPrevAutosave();
    expect(prev).toContain("Box");
    expect(store.get("facet.prevProjectName")).toBe("Robotku");
  });

  it("backupCurrentScene does nothing for an empty scene", async () => {
    await backupCurrentScene();
    await expect(readPrevAutosave()).resolves.toBeNull();
  });

  it("project name persists", () => {
    setProjectName("Robotku");
    expect(project.name).toBe("Robotku");
    expect(loadProjectName()).toBe("Robotku");
  });
});

describe("friendlyError", () => {
  it("translates engine errors users actually hit", () => {
    expect(friendlyError('Unknown object "o7"')).toContain("no longer exists");
    expect(friendlyError("Face 99 out of range")).toContain("Select again");
    expect(friendlyError("mesh.faces: Required")).toContain("could not be applied");
    expect(friendlyError("Object has no UVs; run uv.unwrap first")).toContain("uv.unwrap");
  });
});

describe("applyBaseColor (lazy material from the colour picker)", () => {
  it("creates and assigns a material in one undo step for a default object", () => {
    const add = run({ type: "object.add", primitive: "sphere", name: "Ball" });
    const objectId = (add as { result: { id: string } }).result.id;
    select(objectId);
    expect(app.doc.materials.size).toBe(0);

    expect(applyBaseColor([255, 0, 0])).toBe(true);
    const obj = app.doc.objects.get(objectId)!;
    const matId = obj.slots.find((s) => s !== "")!;
    expect(app.doc.materials.get(matId)!.baseColor).toEqual([1, 0, 0, 1]);

    // One undo removes creation + assignment together.
    expect(app.doc.undo()).toBe(true);
    expect(app.doc.materials.size).toBe(0);
    expect(app.doc.objects.get(objectId)!.slots.every((s) => s === "")).toBe(true);
  });

  it("updates an existing material in place, keeping opacity", () => {
    const { materialId } = addCubeWithRedMetalMaterial();
    expect(applyBaseColor([0, 128, 255])).toBe(true);
    expect(app.doc.materials.size).toBe(1);
    expect(app.doc.materials.get(materialId)!.baseColor[2]).toBe(1);
    expect(app.doc.materials.get(materialId)!.metallic).toBe(0.9);
  });
});

describe("frameDistance (new-object framing)", () => {
  it("loose margin puts a 1 m sphere well back, portrait fits the narrow axis", () => {
    const landscape = frameDistance(0.55, 50, 2.2, 1.65);
    const tight = frameDistance(0.55, 50, 2.2, 1.1);
    expect(landscape).toBeGreaterThan(tight * 1.4);
    expect(landscape).toBeGreaterThan(1.8);
    // Portrait: horizontal FOV is tighter, so the camera must go further.
    expect(frameDistance(0.55, 50, 0.5, 1.65)).toBeGreaterThan(landscape);
  });
});
