import { describe, expect, it } from "vitest";
import {
  deleteSnapshot,
  drainSnapshots,
  listSnapshots,
  readSnapshot,
  saveSnapshot,
  type SnapshotLimits,
  type SnapshotStorage,
} from "../src/snapshot";

class FakeStorage implements SnapshotStorage {
  map = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined>;
  async get<T>(keys: string[]): Promise<Map<string, T>>;
  async get(keyOrKeys: string | string[]) {
    if (Array.isArray(keyOrKeys)) {
      const out = new Map<string, unknown>();
      for (const k of keyOrKeys) if (this.map.has(k)) out.set(k, this.map.get(k));
      return out;
    }
    return this.map.get(keyOrKeys);
  }
  async put(key: string, value: unknown): Promise<void>;
  async put(entries: Record<string, unknown>): Promise<void>;
  async put(keyOrEntries: string | Record<string, unknown>, value?: unknown) {
    if (typeof keyOrEntries === "string") this.map.set(keyOrEntries, value);
    else for (const [k, v] of Object.entries(keyOrEntries)) this.map.set(k, v);
  }
  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.map.delete(k);
    return true;
  }
}

// Deterministic stand-in for SHA-256; the real one is injected by session.ts.
const hash = async (text: string) => `h${text.length}:${[...text].reduce((n, c) => n + c.charCodeAt(0), 0)}`;
const limits: SnapshotLimits = { maxChars: 1_000, totalChars: 250, maxCount: 3, chunkChars: 10 };
const info = { rev: 7, objects: 2 };

describe("chunked snapshots", () => {
  it("round-trips a document larger than one chunk (the old 1.9M single-value cap)", async () => {
    const storage = new FakeStorage();
    const text = "x".repeat(95) + "END";
    const entry = await saveSnapshot(storage, "big", text, info, limits, hash);
    expect(entry).toMatchObject({ name: "big", rev: 7, objects: 2, bytes: 98 });
    expect(entry).not.toHaveProperty("hash");
    expect(entry).not.toHaveProperty("generation");
    // Stored as many chunks, never as one legacy value.
    expect(storage.map.has("snap:big")).toBe(false);
    expect([...storage.map.keys()].filter((k) => k.startsWith("snap:big:"))).toHaveLength(10);
    expect(await readSnapshot(storage, "big", hash)).toBe(text);
    expect(await listSnapshots(storage)).toEqual([entry]);
  });

  it("overwrite replaces content and cleans the previous generation's chunks", async () => {
    const storage = new FakeStorage();
    await saveSnapshot(storage, "s", "a".repeat(50), info, limits, hash);
    await saveSnapshot(storage, "s", "b".repeat(12), info, limits, hash);
    expect(await readSnapshot(storage, "s", hash)).toBe("b".repeat(12));
    expect([...storage.map.keys()].filter((k) => k.startsWith("snap:s:"))).toHaveLength(2);
  });

  it("reads legacy single-value snapshots and migrates them on overwrite", async () => {
    const storage = new FakeStorage();
    storage.map.set("snapshots", [{ name: "old", at: 1, rev: 3, objects: 1, bytes: 11 }]);
    storage.map.set("snap:old", "legacy-text");
    expect(await readSnapshot(storage, "old", hash)).toBe("legacy-text");
    await saveSnapshot(storage, "old", "new-text-that-is-longer", info, limits, hash);
    expect(storage.map.has("snap:old")).toBe(false); // legacy value gone
    expect(await readSnapshot(storage, "old", hash)).toBe("new-text-that-is-longer");
  });

  it("enforces total cap and count without damaging existing snapshots", async () => {
    const storage = new FakeStorage();
    await saveSnapshot(storage, "a", "a".repeat(200), info, limits, hash);
    await expect(saveSnapshot(storage, "b", "b".repeat(100), info, limits, hash)).rejects.toThrow(/storage limit/);
    expect(await readSnapshot(storage, "a", hash)).toBe("a".repeat(200));
    // Overwriting the same name only counts the new size.
    await saveSnapshot(storage, "a", "a".repeat(240), info, limits, hash);
    await expect(saveSnapshot(storage, "huge", "x".repeat(1_001), info, limits, hash)).rejects.toThrow(/too large/);

    const many = new FakeStorage();
    for (const n of ["1", "2", "3"]) await saveSnapshot(many, n, "tiny", info, limits, hash);
    await expect(saveSnapshot(many, "4", "tiny", info, limits, hash)).rejects.toThrow(/limit reached \(3\)/);
    await saveSnapshot(many, "1", "tiny2", info, limits, hash); // overwrite still allowed at cap
  });

  it("detects missing chunks and corruption instead of restoring garbage", async () => {
    const storage = new FakeStorage();
    await saveSnapshot(storage, "s", "0123456789".repeat(3), info, limits, hash);
    const chunkKeys = [...storage.map.keys()].filter((k) => k.startsWith("snap:s:"));
    storage.map.delete(chunkKeys[1]);
    await expect(readSnapshot(storage, "s", hash)).rejects.toThrow(/incomplete/);

    const storage2 = new FakeStorage();
    await saveSnapshot(storage2, "s", "0123456789".repeat(3), info, limits, hash);
    const key = [...storage2.map.keys()].find((k) => k.startsWith("snap:s:"))!;
    storage2.map.set(key, "tampered!!");
    await expect(readSnapshot(storage2, "s", hash)).rejects.toThrow(/corrupted/);
    await expect(readSnapshot(storage2, "nope", hash)).rejects.toThrow(/No snapshot named/);
  });

  it("delete removes index entry and all chunks; deleting twice fails", async () => {
    const storage = new FakeStorage();
    await saveSnapshot(storage, "s", "x".repeat(35), info, limits, hash);
    await deleteSnapshot(storage, "s");
    expect(await listSnapshots(storage)).toEqual([]);
    expect([...storage.map.keys()].filter((k) => k.startsWith("snap:"))).toEqual([]);
    await expect(deleteSnapshot(storage, "s")).rejects.toThrow(/No snapshot named/);
  });
});

describe("snapshot concurrency (1.3.0)", () => {
  it("parallel saves cannot bypass the total cap or lose index entries", async () => {
    const storage = new FakeStorage();
    // Slow hash widens the interleave window between index read and index write.
    const slowHash = async (text: string) => { await new Promise((r) => setTimeout(r, 5)); return hash(text); };
    const results = await Promise.allSettled([
      saveSnapshot(storage, "a", "a".repeat(200), info, limits, slowHash),
      saveSnapshot(storage, "b", "b".repeat(200), info, limits, slowHash),
    ]);
    // totalChars is 250: exactly one may land, the other must see it and refuse.
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const listed = await listSnapshots(storage);
    expect(listed).toHaveLength(1);
    expect(await readSnapshot(storage, listed[0].name, hash)).toHaveLength(200);
  });

  it("parallel overwrite of the same name stays hash-consistent", async () => {
    const storage = new FakeStorage();
    const slowHash = async (text: string) => { await new Promise((r) => setTimeout(r, 5)); return hash(text); };
    await Promise.all([
      saveSnapshot(storage, "s", "a".repeat(50), info, limits, slowHash),
      saveSnapshot(storage, "s", "b".repeat(30), info, limits, slowHash),
    ]);
    const text = await readSnapshot(storage, "s", hash); // must not throw hash mismatch
    expect(["a".repeat(50), "b".repeat(30)]).toContain(text);
  });
});

describe("drainSnapshots (audit fix)", () => {
  it("waits for an in-flight save so end() cannot delete under it", async () => {
    const storage = new FakeStorage();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const origPut = storage.put.bind(storage);
    let gated = true;
    storage.put = (async (...args: unknown[]) => {
      if (gated) { gated = false; await gate; }
      return (origPut as (...a: unknown[]) => Promise<void>)(...args);
    }) as typeof storage.put;
    const save = saveSnapshot(storage, "s", "{}", { rev: 1, objects: 0 }, limits, hash);
    let drained = false;
    const drain = drainSnapshots(storage).then(() => (drained = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(drained).toBe(false);
    release();
    await save;
    await drain;
    expect(drained).toBe(true);
    expect(await listSnapshots(storage)).toHaveLength(1);
  });
});
