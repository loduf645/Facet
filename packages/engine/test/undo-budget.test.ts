import { describe, expect, it } from "vitest";
import type { Command } from "@facet/protocol";
import { FacetDocument, HISTORY_BYTE_LIMIT } from "../src";

// sculpt chunk undo, undo memory budget, batch history
// eviction, load() root validation.

function run(doc: FacetDocument, cmd: Command) {
  const res = doc.execute(cmd);
  if (!res.ok) throw new Error(res.error);
  return res.result as Record<string, any> | undefined;
}

function undoDepth(doc: FacetDocument): number {
  let n = 0;
  while (doc.undo()) n++;
  for (let i = 0; i < n; i++) doc.redo();
  return n;
}

describe("sculpt chunk undo (one stroke = one undo step)", () => {
  it("a >300-dab stroke committed as a batch undoes in a single step", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cube", size: 2 })!;
    const before = doc.serialize();
    const dab = { point: [0, 1, 0] as [number, number, number], normal: [0, 1, 0] as [number, number, number] };
    const chunk = (n: number): Command => ({
      type: "sculpt.stroke",
      id,
      dabs: Array.from({ length: n }, () => dab),
      brush: { type: "draw", radius: 2, strength: 0.5 },
    });
    const res = doc.executeBatch([chunk(300), chunk(300), chunk(50)]);
    expect(res.ok).toBe(true);
    expect(doc.serialize()).not.toBe(before);
    expect(doc.undo()).toBe(true); // ONE step for the whole stroke
    const after = JSON.parse(doc.serialize());
    const orig = JSON.parse(before);
    expect(after.objects[0].mesh).toEqual(orig.objects[0].mesh);
    expect(doc.redo()).toBe(true);
  });
});

describe("executeBatch at a full history", () => {
  it("evicts only one old step for the whole batch, and rollback evicts none", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cube", size: 1 })!;
    for (let i = 0; i < 250; i++) run(doc, { type: "object.rename", id, name: `n${i}` });
    expect(undoDepth(doc)).toBe(200); // HISTORY_LIMIT
    const batch: Command[] = Array.from({ length: 5 }, (_, i) => ({ type: "object.rename", id, name: `b${i}` }));
    expect(doc.executeBatch(batch).ok).toBe(true);
    expect(undoDepth(doc)).toBe(200); // batch = 1 step, 1 eviction (was 5)
    // Failed batch: history untouched.
    const bad: Command[] = [
      { type: "object.rename", id, name: "x" },
      { type: "object.rename", id: "nope", name: "y" },
    ];
    expect(doc.executeBatch(bad).ok).toBe(false);
    expect(undoDepth(doc)).toBe(200);
    expect(doc.objects.get(id)?.name).toBe("b4");
  });
});

describe("undo memory budget", () => {
  it("drops oldest heavy steps past the byte budget but keeps the newest", () => {
    const doc = new FacetDocument();
    // A 512x512 texture fill patch is ~2 MiB (before+after); 40 fills would
    // be ~80 MiB of history, past the 64 MiB budget.
    const { id: textureId } = run(doc, { type: "texture.create", name: "t", width: 512, height: 512 })!;
    for (let i = 0; i < 40; i++) {
      run(doc, { type: "texture.fill", textureId, color: [i, 0, 0, 255] });
    }
    const depth = undoDepth(doc);
    expect(depth).toBeLessThan(41); // some oldest steps dropped
    expect(depth).toBeGreaterThan(10); // but a useful history remains
    expect(HISTORY_BYTE_LIMIT).toBe(64 * 1024 * 1024);
    // Newest step still undoable after trimming.
    run(doc, { type: "texture.fill", textureId, color: [9, 9, 9, 255] });
    expect(doc.undo()).toBe(true);
  });

  it("light steps still reach the 200-step limit", () => {
    const doc = new FacetDocument();
    const { id } = run(doc, { type: "object.add", primitive: "cube", size: 1 })!;
    for (let i = 0; i < 150; i++) run(doc, { type: "object.rename", id, name: `n${i}` });
    expect(undoDepth(doc)).toBe(151);
  });
});

describe("load() root validation", () => {
  it("rejects missing/invalid version and non-list sections", () => {
    const doc = new FacetDocument();
    run(doc, { type: "object.add", primitive: "cube", size: 1 });
    const good = JSON.parse(doc.serialize());
    for (const bad of [
      { ...good, version: undefined },
      { ...good, version: "1" },
      { ...good, version: 0 },
      { ...good, objects: {} },
      { ...good, materials: null },
      { ...good, textures: "x" },
      { ...good, clips: 3 },
    ]) {
      expect(() => FacetDocument.fromText(JSON.stringify(bad))).toThrow();
    }
    expect(() => FacetDocument.fromText(JSON.stringify(good))).not.toThrow();
  });
});

describe("clip default naming reuses smallest free number ", () => {
  it("delete/recreate does not jump to Clip 7; ids stay unique", () => {
    const doc = new FacetDocument();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(run(doc, { type: "anim.createClip" })!.id as string);
    expect([...doc.clips.values()].map((c) => c.name)).toEqual(["Clip 1", "Clip 2", "Clip 3"]);
    run(doc, { type: "anim.deleteClip", id: ids[1] });
    const again = run(doc, { type: "anim.createClip" })!.id as string;
    expect(doc.clips.get(again)?.name).toBe("Clip 2");
    expect(ids).not.toContain(again);
    // A user-named "Clip 4" blocks reuse of 4.
    run(doc, { type: "anim.createClip", name: "Clip 4" });
    const next = run(doc, { type: "anim.createClip" })!.id as string;
    expect(doc.clips.get(next)?.name).toBe("Clip 5");
  });
});
