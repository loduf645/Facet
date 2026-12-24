/**
 * Chunked scene snapshots in Durable Object storage.
 *
 * A snapshot used to be one storage value, which capped it at 1.9M chars
 * while documents may reach 25M — big scenes simply could not snapshot.
 * Snapshots now use the same pattern as document persistence: chunks of
 * `chunkChars` under a generation, the index written last (so a crash
 * mid-save leaves the previous generation intact), and a SHA-256 of the
 * whole text to detect mixed or missing chunks on read.
 *
 * Legacy single-value snapshots (`snap:<name>`, no generation in the index)
 * stay readable, and are migrated to chunks on the next save of that name.
 */

export interface SnapshotStorage {
  get<T>(key: string): Promise<T | undefined>;
  get<T>(keys: string[]): Promise<Map<string, T>>;
  put(key: string, value: unknown): Promise<void>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string | string[]): Promise<unknown>;
}

export interface SnapshotMeta {
  name: string;
  at: number;
  rev: number;
  objects: number;
  bytes?: number;
  /** Chunked storage (absent on legacy single-value snapshots). */
  chunks?: number;
  generation?: number;
  hash?: string;
}

export type PublicSnapshotMeta = Omit<SnapshotMeta, "chunks" | "generation" | "hash">;

export interface SnapshotLimits {
  /** Largest single snapshot, in characters (the document size limit). */
  maxChars: number;
  /** Total characters across all snapshots in the session. */
  totalChars: number;
  maxCount: number;
  chunkChars: number;
}

const INDEX_KEY = "snapshots";
const legacyKey = (name: string) => `snap:${encodeURIComponent(name)}`;
const chunkKey = (name: string, generation: number, i: number) => `snap:${encodeURIComponent(name)}:${generation}:${i}`;
const chunkKeys = (meta: SnapshotMeta) =>
  meta.generation !== undefined && meta.chunks !== undefined
    ? Array.from({ length: meta.chunks }, (_, i) => chunkKey(meta.name, meta.generation!, i))
    : [];

const publicMeta = ({ chunks: _chunks, generation: _generation, hash: _hash, ...rest }: SnapshotMeta): PublicSnapshotMeta => rest;

async function loadIndex(storage: SnapshotStorage): Promise<SnapshotMeta[]> {
  return (await storage.get<SnapshotMeta[]>(INDEX_KEY)) ?? [];
}

export async function listSnapshots(storage: SnapshotStorage): Promise<PublicSnapshotMeta[]> {
  return (await loadIndex(storage)).map(publicMeta);
}

export async function saveSnapshot(
  storage: SnapshotStorage,
  name: string,
  textDoc: string,
  info: { rev: number; objects: number },
  limits: SnapshotLimits,
  hash: (text: string) => Promise<string>,
): Promise<PublicSnapshotMeta> {
  if (textDoc.length > limits.maxChars) {
    throw new Error(`Document too large to snapshot (${textDoc.length} chars, limit ${limits.maxChars})`);
  }
  const index = await loadIndex(storage);
  const existingAt = index.findIndex((s) => s.name === name);
  const existing = existingAt >= 0 ? index[existingAt] : undefined;
  if (!existing && index.length >= limits.maxCount) {
    throw new Error(`Snapshot limit reached (${limits.maxCount}); delete one first`);
  }
  const totalBytes = index.reduce((n, s) => n + (s.name === name ? 0 : (s.bytes ?? 0)), 0);
  if (totalBytes + textDoc.length > limits.totalChars) {
    throw new Error(
      `Snapshot storage limit reached (${Math.round(limits.totalChars / 1_000_000)} MB total); delete one first`,
    );
  }

  const generation = (existing?.generation ?? 0) + 1;
  const chunks: Record<string, string> = {};
  let count = 0;
  for (let i = 0; i < textDoc.length; i += limits.chunkChars) {
    chunks[chunkKey(name, generation, count++)] = textDoc.slice(i, i + limits.chunkChars);
  }
  if (count === 0) chunks[chunkKey(name, generation, count++)] = "";
  const keys = Object.keys(chunks);
  for (let i = 0; i < keys.length; i += 100) {
    await storage.put(Object.fromEntries(keys.slice(i, i + 100).map((k) => [k, chunks[k]])));
  }

  const entry: SnapshotMeta = {
    name,
    at: Date.now(),
    rev: info.rev,
    objects: info.objects,
    bytes: textDoc.length,
    chunks: count,
    generation,
    hash: await hash(textDoc),
  };
  const nextIndex = existing ? index.map((s, i) => (i === existingAt ? entry : s)) : [...index, entry];
  // Index last: until this write lands, readers still see the old generation.
  await storage.put(INDEX_KEY, nextIndex);

  // Best-effort cleanup of the previous generation and any legacy value.
  const stale = [...(existing ? chunkKeys(existing) : []), legacyKey(name)];
  if (stale.length > 0) await storage.delete(stale).catch(() => undefined);
  return publicMeta(entry);
}

export async function readSnapshot(
  storage: SnapshotStorage,
  name: string,
  hash: (text: string) => Promise<string>,
): Promise<string> {
  const index = await loadIndex(storage);
  const entry = index.find((s) => s.name === name);
  if (!entry) throw new Error(`No snapshot named "${name}"`);
  if (entry.generation === undefined || entry.chunks === undefined) {
    const legacy = await storage.get<string>(legacyKey(name));
    if (legacy === undefined) throw new Error(`Snapshot "${name}" is missing its data`);
    return legacy;
  }
  const keys = chunkKeys(entry);
  const parts = await storage.get<string>(keys);
  if (keys.some((k) => !parts.has(k))) throw new Error(`Snapshot "${name}" is incomplete (missing chunks)`);
  const joined = keys.map((k) => parts.get(k) ?? "").join("");
  if (entry.hash && (await hash(joined)) !== entry.hash) {
    throw new Error(`Snapshot "${name}" is corrupted (hash mismatch)`);
  }
  return joined;
}

export async function deleteSnapshot(storage: SnapshotStorage, name: string): Promise<void> {
  const index = await loadIndex(storage);
  const entry = index.find((s) => s.name === name);
  if (!entry) throw new Error(`No snapshot named "${name}"`);
  // Index first: a crash after this leaves orphan chunks, never a listed
  // snapshot whose data is gone.
  await storage.put(
    INDEX_KEY,
    index.filter((s) => s.name !== name),
  );
  await storage.delete([...chunkKeys(entry), legacyKey(name)]).catch(() => undefined);
}
