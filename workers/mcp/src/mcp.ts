import { importObj, bytesToBase64 } from "@facet/io";
import { ENGINES, FILE_VERSION, measureScene, pickFace, presetKeyframes, queryFaces, validateScene, type FacetDocument } from "@facet/engine";
import { commandFromToolCall, isReadTool, readToolSchemas, splitIdempotencyKey, toolDefinitions, type Operation } from "@facet/protocol";
import { decodePng, resizeRgba } from "./png-decode";

/**
 * Model Context Protocol over "Streamable HTTP", stateless JSON mode:
 * every POST carries one JSON-RPC message (or a batch) and is answered with application/json.
 * This file is runtime-agnostic so it can be unit tested without Workers.
 */

export const SERVER_INFO = { name: "facet", title: "Facet 3D", version: "1.3.0" };
const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_EXPORT_CHARS = 1_500_000;

export const INSTRUCTIONS = `Facet is a mobile 3D modelling app. You are editing the same scene the user sees on their phone; every change appears there live.

Conventions: right-handed, Y up, units are metres. Meshes are polygon meshes (quads and n-gons allowed). Faces wind counter-clockwise seen from outside. Object-level transforms (position / rotation as Euler XYZ radians / scale) are separate from mesh vertices, which are in object-local space. UV (0,0) is the bottom-left of a texture and v points up.

Workflow: call facet_get_scene first. You can see the scene with facet_screenshot (the app must be open in the foreground on the user's phone; if it errors, ask the user to open Facet). Find face indices with facet_query_faces or facet_pick instead of guessing from the image; screenshot highlightFaces shows which faces indices mean. Use facet_get_mesh to read vertex positions and face indices before targeting faces/edges/vertices; indices refer to the mesh as it is right now and change after topology edits (extrude, inset, subdivide, loop cut, delete, weld) - read the mesh again after those. Tool results for extrude/inset/bevel include "selectFaces" plus "sideFaces" (new walls/ring); subdivide/loop cut include "selectFaces". Rotation inputs accept radians or rotationDeg/rotationStepDeg degrees (one only). facet_duplicate_object takes ids+offset+group to copy a whole assembly in one undo. facet_validate pages large scenes: follow nextCursor until null. Prefer a few well-chosen operations over many tiny ones. Unwrap UVs (facet_unwrap_uv) before painting textures; facet_pack_uvs re-packs existing islands without overlap. Clean up imported or damaged meshes with facet_repair_mesh, cut triangle counts with facet_decimate, reshape softly with facet_proportional_move, move the pivot with facet_set_origin (centre or bottom) and bake scale/rotation with facet_apply_transform (both refuse animated objects), and bend/twist/taper with facet_deform_mesh (subdivide first for smooth results); sculpt, proportional move and deform accept an optional procedural "mask" (gradient, sphere or facing) that limits where they apply and is not saved in the file. Not sure which tool does what? Call facet_list_tools (filter by group or text); facet_engine_info reports engine and file-format versions. Animation: facet_create_clip, then facet_set_keyframe (or pose the object with facet_transform_object and call facet_key_object); times are seconds, rotation is Euler XYZ radians and is interpolated per component (4*PI = two full turns). facet_set_time moves the playhead and leaves the sampled pose on the objects; export animated glTF with facet_export format glb + clipId. Prefer facet_batch for multi-part builds (atomic, one undo, "$0.id" references; counts toward the rate limit once per command, max 150/minute). Mutating tools accept an optional idempotencyKey: after a timeout, retry with the same key and arguments to get the original result instead of applying the change twice. Save a facet_snapshot before risky edits; facet_get_changes shows what the user changed. Run facet_validate (preset roblox/gltf) before exporting and facet_measure for sizes. Changes are undoable by the user.`;

export interface McpHost {
  doc(): FacetDocument;
  /** Applies an operation in the shared session (execute + revision + broadcast). */
  apply(op: Operation): Promise<{ ok: true; result?: unknown; persisted?: boolean } | { ok: false; error: string }>;
  /** Pose-only apply for previews: no rev bump, no persist. */
  applyTransient(op: Operation): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Call after mutating the document outside `apply` (e.g. import) so clients reload it. */
  documentReplaced(): Promise<{ persisted: boolean; rev: number }>;
  /** Ask the connected app to perform a view action (screenshot/camera/selection). */
  view(action: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  snapshot(action: string, name?: string): Promise<unknown>;
  /** Optional ?tools= group filter for tools/list. */
  toolGroups?: string[];
  changes(sinceRev: number): unknown;
  /** Current document revision (validate paging guard). */
  rev(): number;
  /** Per-session idempotency result cache (one instance per session). */
  idempotency: IdempotencyCache;
}

/**
 * Bounded per-session cache of mutating tool results, keyed by the caller's
 * idempotencyKey (audit 7.4). Same key + same payload replays the original
 * result without re-executing (including while the first call is still in
 * flight); same key + different payload is an error. Only successful results
 * are kept, so a failed call can be retried for real. Wave 4: settled
 * entries are persisted through an optional store (Durable Object storage
 * in session.ts), so a retry after a DO eviction still replays instead of
 * re-executing. Without a store it behaves exactly as before (in-memory).
 */
export interface IdempotencyStore {
  load(): Promise<unknown>;
  save(entries: unknown): Promise<void>;
  clear(): Promise<void>;
}

interface PersistedEntry {
  key: string;
  fingerprint: string;
  expiresAt: number;
  result: unknown;
}

/** Total persisted size cap: DO storage values are limited (~2 MiB). */
const IDEMPOTENCY_PERSIST_MAX_CHARS = 1_000_000; // chars, not bytes: keep margin under the DO value limit
export class IdempotencyCache {
  private entries = new Map<string, { fingerprint: string; expiresAt: number; settled: boolean; result?: unknown; promise: Promise<unknown> }>();
  private loaded: Promise<void> | null = null;

  constructor(
    private ttlMs: number,
    private maxEntries = 128,
    private now: () => number = Date.now,
    private store?: IdempotencyStore,
  ) {}

  async clear(): Promise<void> {
    this.entries.clear();
    this.loaded = Promise.resolve();
    await this.store?.clear().catch(() => {});
  }

  /** Lazily restores persisted settled entries once (post-eviction instance). */
  private ensureLoaded(): Promise<void> {
    if (!this.store) return Promise.resolve();
    this.loaded ??= (async () => {
      try {
        const raw = await this.store!.load();
        if (!Array.isArray(raw)) return;
        for (const e of raw as PersistedEntry[]) {
          if (typeof e?.key !== "string" || typeof e.fingerprint !== "string" || typeof e.expiresAt !== "number") continue;
          if (e.expiresAt <= this.now() || this.entries.has(e.key)) continue;
          this.entries.set(e.key, {
            fingerprint: e.fingerprint,
            expiresAt: e.expiresAt,
            settled: true,
            result: e.result,
            promise: Promise.resolve(e.result),
          });
        }
        this.evictOverflow("");
      } catch {
        // Unreadable persisted cache only weakens the guarantee; never fail calls.
      }
    })();
    return this.loaded;
  }

  private async persist(): Promise<void> {
    if (!this.store) return;
    const settled: PersistedEntry[] = [];
    for (const [key, e] of this.entries) {
      if (e.settled && e.expiresAt > this.now()) settled.push({ key, fingerprint: e.fingerprint, expiresAt: e.expiresAt, result: e.result });
    }
    // Oldest first in Map order; drop from the front until it fits.
    while (settled.length > 1 && JSON.stringify(settled).length > IDEMPOTENCY_PERSIST_MAX_CHARS) settled.shift();
    await this.store.save(settled).catch(() => {});
  }

  async run(
    key: string,
    fingerprint: string,
    execute: () => Promise<unknown>,
  ): Promise<{ ok: true; result: unknown; replayed: boolean } | { ok: false; error: string }> {
    await this.ensureLoaded();
    this.prune();
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return { ok: false, error: `idempotencyKey "${key}" was already used with different arguments; use a new key for a different call` };
      }
      return { ok: true, result: structuredClone(await existing.promise), replayed: true };
    }
    const entry: { fingerprint: string; expiresAt: number; settled: boolean; result?: unknown; promise: Promise<unknown> } = {
      fingerprint,
      expiresAt: this.now() + this.ttlMs,
      settled: false,
      promise: (async () => execute())(),
    };
    this.entries.set(key, entry);
    try {
      const result = await entry.promise;
      entry.settled = true;
      // Failures and oversized results are not remembered: retrying them re-executes.
      // persisted:false results ARE cached and replayed: the edit was
      // applied and broadcast, so re-executing on retry would apply it
      // twice. The alarm retry lands the write; the ack stays honest.
      const failed = typeof result === "object" && result !== null && (result as { isError?: unknown }).isError === true;
      if (failed || JSON.stringify(result).length > 512_000) this.entries.delete(key);
      else {
        entry.result = result;
        this.evictOverflow(key);
        await this.persist();
      }
      return { ok: true, result, replayed: false };
    } catch (e) {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      throw e;
    }
  }

  private prune(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.settled && entry.expiresAt <= now) this.entries.delete(key);
    }
  }

  private evictOverflow(keepKey: string): void {
    while (this.entries.size > this.maxEntries) {
      let evicted = false;
      for (const [key, entry] of this.entries) {
        if (key !== keepKey && entry.settled) {
          this.entries.delete(key);
          evicted = true;
          break;
        }
      }
      if (!evicted) return; // everything else is in flight; allow temporary overflow
    }
  }
}

/** Canonical JSON (sorted object keys) so argument order does not change the fingerprint. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${canonical(record[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

async function payloadFingerprint(tool: string, args: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonical({ tool, args }));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Rate-limit weight of one JSON-RPC message (audit 7.5): a facet_batch counts
 * once per command inside it, not as a single call. Malformed batches count
 * as 1 and fail validation later as before.
 */
export function toolCallWeight(message: unknown): number {
  if (typeof message !== "object" || message === null || Array.isArray(message)) return 0;
  const req = message as { method?: unknown; params?: { name?: unknown; arguments?: { calls?: unknown } } };
  if (req.method !== "tools/call") return 0;
  if (req.params?.name === "facet_batch" && Array.isArray(req.params.arguments?.calls)) {
    return Math.max(1, req.params.arguments.calls.length);
  }
  return 1;
}

/** Fixed-window rate counter. A rejected consume() does not consume budget. */
export class RateWindow {
  private windowStart = 0;
  private count = 0;

  constructor(
    private limit: number,
    private windowMs: number,
    private now: () => number = Date.now,
  ) {}

  consume(n: number): boolean {
    const now = this.now();
    if (now - this.windowStart >= this.windowMs) {
      this.windowStart = now;
      this.count = 0;
    }
    if (this.count + n > this.limit) return false;
    this.count += n;
    return true;
  }

  retryAfterSeconds(): number {
    return Math.max(1, Math.ceil((this.windowStart + this.windowMs - this.now()) / 1000));
  }
}

type Id = string | number | null;
interface RpcRequest {
  jsonrpc: "2.0";
  id?: Id;
  method: string;
  params?: Record<string, unknown>;
}
export interface RpcResponse {
  jsonrpc: "2.0";
  id: Id;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const rpcError = (id: Id, code: number, message: string): RpcResponse => ({ jsonrpc: "2.0", id, error: { code, message } });
const textResult = (value: unknown, isError = false) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
  ...(isError ? { isError: true } : {}),
});

/** Handles one JSON-RPC message. Returns null for notifications (no response expected). */
export const TOOL_GROUPS: Record<string, string[]> = {
  read: ["facet_list_tools", "facet_engine_info", "facet_get_scene", "facet_get_mesh", "facet_screenshot", "facet_get_camera", "facet_get_selection", "facet_query_faces", "facet_pick", "facet_validate", "facet_measure", "facet_groups", "facet_get_changes", "facet_get_animation", "facet_set_camera", "facet_select_object"],
  build: ["facet_add_object", "facet_delete_object", "facet_transform_object", "facet_duplicate_object", "facet_rename_object", "facet_set_object_visible", "facet_set_object_locked", "facet_mirror_object", "facet_place_on_surface", "facet_boolean", "facet_group_create", "facet_group_delete", "facet_group_set_objects", "facet_array_object", "facet_create_material", "facet_assign_material", "facet_batch", "facet_snapshot", "facet_undo", "facet_redo", "facet_adjust_texture", "facet_set_origin", "facet_apply_transform", "facet_create_mesh", "facet_update_material", "facet_set_material_texture", "facet_create_texture", "facet_paint_stroke", "facet_fill_texture", "facet_texture_add_layer", "facet_texture_delete_layer", "facet_texture_move_layer", "facet_texture_update_layer", "facet_texture_import_image"],
  mesh: ["facet_extrude_faces", "facet_inset_faces", "facet_bevel_faces", "facet_bevel_edges", "facet_delete_faces", "facet_subdivide", "facet_loop_cut", "facet_flip_normals", "facet_weld_vertices", "facet_unwrap_uv", "facet_pack_uvs", "facet_decimate", "facet_repair_mesh", "facet_proportional_move", "facet_deform_mesh", "facet_move_vertices", "facet_sculpt_stroke"],
  anim: ["facet_create_clip", "facet_set_keyframe", "facet_set_keyframes", "facet_key_object", "facet_delete_keyframe", "facet_anim_preset", "facet_set_time", "facet_preview_animation", "facet_get_animation", "facet_delete_clip", "facet_update_clip", "facet_move_keyframe"],
  io: ["facet_export", "facet_import_obj", "facet_notify", "facet_ask", "facet_snapshot"],
};

/** Tools this session exposes: all of them, or only those in the ?tools= groups. */
function visibleTools(host: McpHost) {
  const groups = host.toolGroups;
  return groups ? toolDefinitions.filter((t) => groups.some((g) => TOOL_GROUPS[g]?.includes(t.name))) : toolDefinitions;
}

/** First group a tool belongs to, or "other". */
function groupOf(name: string): string {
  for (const [group, names] of Object.entries(TOOL_GROUPS)) if (names.includes(name)) return group;
  return "other";
}

function firstSentence(text: string): string {
  const end = text.search(/[.!?](\s|$)/);
  const sentence = end === -1 ? text : text.slice(0, end + 1);
  return sentence.length > 200 ? `${sentence.slice(0, 197)}...` : sentence;
}

const CONVENTIONS = `# Facet conventions
- Units: metres. Right-handed, Y-up. Front view looks along -Z (camera at +Z); side camera at +X; top camera at +Y.
- Rotation: Euler XYZ radians. Scale is per-axis multipliers; negative scale mirrors (flips winding).
- Faces are counter-clockwise seen from outside; UV (0,0) is bottom-left.
- Roblox export: 1 metre = 3.5714 studs by default (1 stud = 0.28 m).
- Name objects descriptively; ids (o1, m2, c3) are stable within a session but change after import.
- Workflow: facet_get_scene first, facet_snapshot before risky edits, facet_validate before export.
- The app must be foreground for screenshot/notify/ask. Changes are undoable by the user.
`;

export async function handleRpc(message: unknown, host: McpHost): Promise<RpcResponse | null> {
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    return rpcError(null, -32600, "Invalid Request");
  }
  const req = message as RpcRequest;
  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") return rpcError((req.id as Id) ?? null, -32600, "Invalid Request");
  const isNotification = req.id === undefined;
  const id = (req.id ?? null) as Id;

  switch (req.method) {
    case "initialize": {
      const requested = typeof req.params?.protocolVersion === "string" ? req.params.protocolVersion : "";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        },
      };
    }
    case "ping":
      return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: visibleTools(host) } };
    case "resources/list":
      return { jsonrpc: "2.0", id, result: { resources: [{ uri: "facet://conventions", name: "Facet conventions", description: "Units, axes, naming and workflow conventions for this Facet session", mimeType: "text/markdown" }] } };
    case "resources/read": {
      if (req.params?.uri !== "facet://conventions") return rpcError(id, -32602, `Unknown resource: ${String(req.params?.uri)}`);
      return { jsonrpc: "2.0", id, result: { contents: [{ uri: "facet://conventions", mimeType: "text/markdown", text: CONVENTIONS }] } };
    }
    case "tools/call": {
      const name = req.params?.name;
      if (typeof name !== "string") return rpcError(id, -32602, "tools/call requires a tool name");
      const known = toolDefinitions.some((t) => t.name === name);
      if (!known) return rpcError(id, -32602, `Unknown tool: ${name}`);
      // ?tools= groups are enforced here, not just hidden from tools/list:
      // a read-group session must not mutate by calling a tool name directly.
      // facet_list_tools is exempt: it only ever lists the visible tools,
      // and a group-restricted agent needs it to discover what it may call.
      if (host.toolGroups && name !== "facet_list_tools" && !visibleTools(host).some((t) => t.name === name)) {
        return rpcError(id, -32602, `Tool ${name} is not in this session's tool groups (${host.toolGroups.join(",")})`);
      }
      try {
        const split = splitIdempotencyKey(name, req.params?.arguments ?? {});
        if (!split.ok) return { jsonrpc: "2.0", id, result: textResult(`Error: ${split.error}`, true) };
        if (split.key === null) {
          return { jsonrpc: "2.0", id, result: await callTool(name, split.args, host) };
        }
        const fingerprint = await payloadFingerprint(name, split.args);
        const outcome = await host.idempotency.run(split.key, fingerprint, () => callTool(name, split.args, host));
        return {
          jsonrpc: "2.0",
          id,
          result: outcome.ok ? outcome.result : textResult(`Error: ${outcome.error}`, true),
        };
      } catch (e) {
        return { jsonrpc: "2.0", id, result: textResult(`Error: ${e instanceof Error ? e.message : String(e)}`, true) };
      }
    }
    default:
      if (isNotification) return null; // e.g. notifications/initialized, notifications/cancelled
      return rpcError(id, -32601, `Method not found: ${req.method}`);
  }
}


type Vec3 = [number, number, number];
const VIEW_DIRS: Record<string, { dir: Vec3; up: Vec3 }> = {
  front: { dir: [0, 0, 1], up: [0, 1, 0] },
  side: { dir: [1, 0, 0], up: [0, 1, 0] },
  top: { dir: [0, 1, 0], up: [0, 0, -1] },
  perspective: { dir: [0.62, 0.45, 0.62], up: [0, 1, 0] },
};
export const CAMERA_FOV = 50;

/** Scene (or one object's) world centre + radius, from local bounds + position (rotation ignored: framing only). */
function sceneFrame(doc: FacetDocument, frameObjectId?: string): { centre: Vec3; radius: number } {
  const objs = [...doc.objects.values()].filter((o) => !frameObjectId || o.id === frameObjectId);
  if (frameObjectId && objs.length === 0) throw new Error(`No object ${frameObjectId}`);
  if (objs.length === 0) return { centre: [0, 0.5, 0], radius: 1 };
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const o of objs) {
    const b = o.mesh.bounds();
    for (let i = 0; i < 3; i++) {
      const lo = o.position[i] + b.min[i] * o.scale[i];
      const hi = o.position[i] + b.max[i] * o.scale[i];
      min[i] = Math.min(min[i], lo, hi);
      max[i] = Math.max(max[i], lo, hi);
    }
  }
  const centre = min.map((v, i) => (v + max[i]) / 2) as Vec3;
  const radius = Math.max(0.25, Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2);
  return { centre, radius };
}

/** Resolves view/position/target params to an explicit camera, shared by screenshot and pick. */
async function resolveCamera(doc: FacetDocument, host: McpHost, input: Record<string, any>, view = "perspective") {
  if (view === "current" && !input.position) {
    const cam = (await host.view("getCamera", {})) as { position: Vec3; target: Vec3; fov?: number };
    return { name: view, position: cam.position, target: cam.target, up: [0, 1, 0] as Vec3, fov: cam.fov ?? CAMERA_FOV };
  }
  const { centre, radius } = sceneFrame(doc, input.frameObjectId);
  const target = (input.target as Vec3 | undefined) ?? centre;
  if (input.position) {
    // Vertical explicit cameras: three.js lookAt and pickFace must agree on up .
    const fwd = target.map((v, i) => v - (input.position as Vec3)[i]);
    const fl = Math.hypot(...fwd) || 1;
    const up: Vec3 = Math.abs(fwd[1] / fl) > 0.9999 ? [0, 0, -1] : [0, 1, 0];
    return { name: view, position: input.position as Vec3, target, up, fov: CAMERA_FOV };
  }
  const { dir, up } = VIEW_DIRS[view] ?? VIEW_DIRS.perspective;
  const dist = Math.max(2, (radius / Math.sin((CAMERA_FOV * Math.PI) / 360)) * 1.15);
  const len = Math.hypot(...dir);
  const position = target.map((v, i) => v + (dir[i] / len) * dist) as Vec3;
  return { name: view, position, target, up, fov: CAMERA_FOV };
}

/** Face budget per facet_validate page (Worker CPU); scenes larger than this page by object. */
export const VALIDATE_PAGE_FACES = 15_000;

interface ValidateCursor { v: 1; rev: number; after: string }

function encodeValidateCursor(cursor: ValidateCursor): string {
  return btoa(JSON.stringify(cursor)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeValidateCursor(raw: string): ValidateCursor | null {
  try {
    const parsed = JSON.parse(atob(raw.replaceAll("-", "+").replaceAll("_", "/"))) as ValidateCursor;
    return parsed?.v === 1 && Number.isInteger(parsed.rev) && typeof parsed.after === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * One page of objects to validate, in document order, up to the face budget
 * (a single object larger than the budget still gets its own page, matching
 * the per-objectId path). The cursor pins the revision: any edit between
 * pages invalidates it instead of silently skipping or repeating objects.
 */
export function validatePage<T extends { id: string; mesh: { faces: unknown[] } }>(
  objects: T[],
  cursor: string | undefined,
  rev: number,
  budget = VALIDATE_PAGE_FACES,
): { ok: true; page: T[]; nextCursor: string | null } | { ok: false; error: string } {
  let start = 0;
  if (cursor !== undefined) {
    const decoded = decodeValidateCursor(cursor);
    if (!decoded) return { ok: false, error: "Invalid validate cursor; restart facet_validate without a cursor" };
    if (decoded.rev !== rev) return { ok: false, error: `Scene changed since the previous validate page (rev ${decoded.rev} -> ${rev}); restart facet_validate without a cursor` };
    const at = objects.findIndex((o) => o.id === decoded.after);
    if (at < 0) return { ok: false, error: "Validate cursor object no longer exists; restart facet_validate without a cursor" };
    start = at + 1;
  }
  const page: T[] = [];
  let faces = 0;
  for (let i = start; i < objects.length; i++) {
    const count = objects[i].mesh.faces.length;
    if (page.length > 0 && faces + count > budget) break;
    page.push(objects[i]);
    faces += count;
    if (faces >= budget) break;
  }
  const done = start + page.length >= objects.length;
  return { ok: true, page, nextCursor: done || page.length === 0 ? null : encodeValidateCursor({ v: 1, rev, after: page[page.length - 1].id }) };
}

function cpuGuard(cmd: { type: string; [k: string]: any }): string | null {
  if (cmd.type === "mesh.bevel" && cmd.faces.length > 5_000) return "bevel limited to 5000 faces per call in the Worker; split it";
  if (cmd.type === "anim.setKeys" && cmd.keys.length > 500) return "setKeys limited to 500 keys per call in the Worker; split it";
  if (cmd.type === "object.array" && cmd.count > 50) return "array limited to 50 copies per call in the Worker";
  return null;
}

const PNG_URL_MAX_BYTES = 8_000_000;

/** Normalizes an IP literal in any notation (decimal/octal/hex/mapped) to dotted IPv4, or null. */
function normalizeIpv4(host: string): string | null {
  const mapped = host.match(/^::ffff:(.+)$/i);
  const h = mapped ? mapped[1] : host;
  const parts = h.split(".");
  const num = (t: string): number | null => {
    if (/^0x[0-9a-f]+$/i.test(t)) return parseInt(t, 16);
    if (/^0[0-7]+$/.test(t)) return parseInt(t, 8);
    if (/^\d+$/.test(t)) return parseInt(t, 10);
    return null;
  };
  if (parts.length === 1) {
    const n = num(parts[0]);
    if (n === null || n > 0xffffffff) return null;
    return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
  }
  if (parts.length > 4) return null;
  const nums = parts.map(num);
  if (nums.some((n) => n === null)) return null;
  // inet_aton shorthand: last part spans the remaining bytes.
  const last = nums[nums.length - 1]!;
  const head = nums.slice(0, -1);
  if (head.some((n) => n! > 255) || last >= 256 ** (5 - parts.length)) return null;
  const bytes = [...head];
  for (let i = parts.length - 1; i < 4; i++) bytes.push((last >>> (8 * (3 - i))) & 255);
  return bytes.join(".");
}

export function assertPublicHttpsUrl(parsed: URL): void {
  if (parsed.protocol !== "https:") throw new Error("url must be https");
  if (parsed.port && parsed.port !== "443") throw new Error("url port is not allowed");
  if (parsed.username || parsed.password) throw new Error("url credentials are not allowed");
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, ""); // trailing dot: localhost. == localhost
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("url host is not allowed");
  }
  const v4 = normalizeIpv4(host);
  if (!v4 && /^[0-9.]+$/.test(host)) throw new Error("url host is not allowed"); // malformed numeric host
  if (v4) {
    const [a, b] = v4.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) || (a === 169 && b === 254) || a >= 224 ||
        (a === 100 && b >= 64 && b <= 127)) { // 100.64/10 CGNAT
      throw new Error("url host is not allowed");
    }
    return;
  }
  if (host.includes(":")) {
    // IPv6 literal: only global unicast 2000::/3 (mapped v4 handled above).
    const first = parseInt(host.split(":")[0] || "0", 16);
    if (!(first >= 0x2000 && first < 0x4000)) throw new Error("url host is not allowed");
  }
}

/** Fetches an HTTPS PNG, re-validating every redirect hop, body capped while streaming. */
async function fetchPngUrl(url: string): Promise<Uint8Array> {
  let current = new URL(url);
  for (let hop = 0; hop <= 3; hop++) {
    assertPublicHttpsUrl(current);
    const res = await fetch(current, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new Error(`fetching PNG failed: HTTP ${res.status} without Location`);
      current = new URL(location, current);
      continue;
    }
    if (!res.ok) throw new Error(`fetching PNG failed: HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > PNG_URL_MAX_BYTES) throw new Error("PNG at url is larger than 8 MB");
    if (!res.body) throw new Error("PNG response has no body");
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > PNG_URL_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error("PNG at url is larger than 8 MB");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) { bytes.set(c, at); at += c.length; }
    return bytes;
  }
  throw new Error("PNG url redirects too many times");
}

/** Decodes a png/url texture import into the plain pixels command. */
async function resolveTextureImport(
  cmd: Extract<import("@facet/protocol").Command, { type: "texture.importImage" }>,
  host: McpHost,
): Promise<{ cmd: import("@facet/protocol").Command; sourceSize: string; scaledTo: string }> {
  const bytes = cmd.png
    ? Uint8Array.from(atob(cmd.png.replace(/^data:image\/png;base64,/, "")), (c) => c.charCodeAt(0))
    : await fetchPngUrl(cmd.url!);
  const img = await decodePng(bytes);
  const tex = host.doc().textures.get(cmd.textureId);
  if (!tex) throw new Error(`Unknown texture "${cmd.textureId}"`);
  const scaled = resizeRgba(img, tex.doc.width, tex.doc.height);
  let bin = "";
  for (let i = 0; i < scaled.length; i += 0x8000) bin += String.fromCharCode(...scaled.subarray(i, i + 0x8000));
  return {
    cmd: { type: "texture.importImage", textureId: cmd.textureId, layerId: cmd.layerId, name: cmd.name, width: tex.doc.width, height: tex.doc.height, pixels: btoa(bin) },
    sourceSize: `${img.width}x${img.height}`,
    scaledTo: `${tex.doc.width}x${tex.doc.height}`,
  };
}

async function callTool(name: string, args: unknown, host: McpHost) {
  if (!isReadTool(name)) {
    const parsed = commandFromToolCall(name, args);
    if (!parsed.ok) return textResult(`Invalid arguments: ${parsed.error}`, true);
    const guard = cpuGuard(parsed.command);
    if (guard) return textResult(`Error: ${guard}`, true);
    // PNG/URL texture import (agent feedback): decode + scale here, then
    // apply the plain pixels command so undo/broadcast stay identical.
    if (parsed.command.type === "texture.importImage" && (parsed.command.png || parsed.command.url)) {
      try {
        const resolved = await resolveTextureImport(parsed.command, host);
        const res = await host.apply({ kind: "cmd", cmd: resolved.cmd });
        return res.ok
          ? textResult({ ok: true, ...(res.result as object | undefined), sourceSize: resolved.sourceSize, scaledTo: resolved.scaledTo, ...(res.persisted === false ? { persisted: false, warning: "Imported in memory but storage write failed; retrying automatically." } : {}) })
          : textResult(`Error: ${res.error}`, true);
      } catch (e) {
        return textResult(`Error: ${e instanceof Error ? e.message : String(e)}`, true);
      }
    }
    const res = await host.apply({ kind: "cmd", cmd: parsed.command });
    return res.ok
      ? textResult({ ok: true, ...(res.result as object | undefined), ...(res.persisted === false ? { persisted: false, warning: "Edit applied in memory but storage write failed; retrying automatically. It may be lost if the session is evicted before the retry lands." } : {}) })
      : textResult(`Error: ${res.error}`, true);
  }

  const schema = readToolSchemas[name];
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    return textResult(`Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`, true);
  }
  const input = parsed.data as Record<string, any>;
  const doc = host.doc();

  switch (name) {
    case "facet_list_tools": {
      const needle = typeof input.query === "string" ? input.query.toLowerCase() : null;
      const tools = visibleTools(host)
        .map((t) => ({ t, group: groupOf(t.name) }))
        .filter(({ t, group }) => (!input.group || group === input.group || (TOOL_GROUPS[input.group]?.includes(t.name) ?? false)) && (!needle || `${t.name} ${t.title} ${t.description}`.toLowerCase().includes(needle)))
        .map(({ t, group }) => ({
          name: t.name,
          title: t.title,
          group,
          readOnly: t.annotations.readOnlyHint,
          summary: firstSentence(t.description),
          ...(input.includeSchemas ? { inputSchema: t.inputSchema } : {}),
        }));
      return textResult({ count: tools.length, tools });
    }
    case "facet_engine_info":
      return textResult({ server: SERVER_INFO, fileVersion: FILE_VERSION, engines: ENGINES, toolCount: visibleTools(host).length });
    case "facet_get_scene":
      return textResult(doc.describe());
    case "facet_get_mesh":
      return textResult(doc.describeMesh(input.id, input.maxFaces ?? 500));
    case "facet_get_animation": {
      try {
        return textResult(doc.describeAnimation(input.clipId, input.time));
      } catch (e) {
        return textResult(`Error: ${e instanceof Error ? e.message : String(e)}`, true);
      }
    }
    case "facet_import_obj": {
      const imported = importObj(input.text, input.name ?? "Imported");
      if (imported.objects.length === 0) return textResult(`Error: ${imported.warnings.join("; ") || "nothing to import"}`, true);
      const ids = doc.importObjects(imported.objects);
      const replaced = await host.documentReplaced();
      return textResult({ ok: true, ids, warnings: imported.warnings, ...(replaced.persisted ? {} : { persisted: false, warning: "Import applied in memory but storage write failed; retrying automatically." }) });
    }
    case "facet_export": {
      if (doc.objects.size === 0) return textResult("Error: the scene is empty", true);
      let files;
      try {
        files = doc.exportAs(input.format, { objectIds: input.objectIds, clipId: input.clipId, rbxm: { mode: input.mode, texturePng: input.texturePng }, obj: { vertexColors: input.vertexColors, scale: input.scale } });
      } catch (e) {
        return textResult(`Error: ${e instanceof Error ? e.message : String(e)}`, true);
      }
      // Estimate encoded size before base64 so an over-limit export (e.g. a
      // large texturePng) is rejected without allocating the encoded copy.
      const estimated = files.reduce(
        (n, f) => n + (typeof f.data === "string" ? f.data.length : Math.ceil(f.data.length / 3) * 4),
        0,
      );
      if (estimated > MAX_EXPORT_CHARS) {
        return textResult(
          `Error: export is about ${estimated} characters, over the ${MAX_EXPORT_CHARS} limit for a tool response. Export fewer objects (objectIds) or ask the user to export from the app.`,
          true,
        );
      }
      const encoded = files.map((f) =>
        typeof f.data === "string"
          ? { name: f.name, mime: f.mime, encoding: "utf8", data: f.data }
          : { name: f.name, mime: f.mime, encoding: "base64", data: bytesToBase64(f.data) },
      );
      const warnings: string[] = [];
      if (input.format === "obj" || input.format === "rbxm") {
        const wanted = input.objectIds ? new Set(input.objectIds as string[]) : null;
        const exportedSlots = [...doc.objects.values()]
          .filter((o) => o.visible !== false && (!wanted || wanted.has(o.id)))
          .flatMap((o) => o.slots);
        const glassy = [...new Set(exportedSlots
          .map((id) => (id ? doc.materials.get(id) : undefined))
          .filter((m) => (m?.transmission ?? 0) > 0)
          .map((m) => m!.name))];
        for (const n of glassy) warnings.push(`Material "${n}" uses transmission (glass-like); Roblox ignores it — set Transparency manually on the imported part.`);
      }
      return textResult({ ok: true, files: encoded, ...(warnings.length ? { warnings } : {}) });
    }
    case "facet_screenshot": {
      const views = input.position ? ["perspective"] : ((input.views as string[] | undefined) ?? ["perspective"]);
      const cameras = [];
      for (const v of views) cameras.push(await resolveCamera(doc, host, input, v));
      const shot = (await host.view("screenshot", {
        views: cameras,
        width: input.width ?? 768,
        wireframe: !!input.wireframe,
        highlightFaces: input.highlightFaces ?? null,
      })) as { dataUrl: string; width: number; height: number };
      if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(shot.dataUrl) || shot.dataUrl.length > 1_500_000) {
        return textResult("Error: app returned an invalid or oversized screenshot; retry with a smaller width", true);
      }
      const base64 = shot.dataUrl.replace(/^data:image\/jpeg;base64,/, "");
      return {
        content: [
          { type: "image", data: base64, mimeType: "image/jpeg" },
          { type: "text", text: JSON.stringify({ ok: true, views: cameras.map((c) => c.name), width: shot.width, height: shot.height, cameras }) },
        ],
      };
    }
    case "facet_anim_preset": {
      const obj = doc.objects.get(input.objectId);
      const clip = doc.clips.get(input.clipId);
      if (!obj) return textResult(`Error: No object ${input.objectId}`, true);
      if (!clip) return textResult(`Error: No clip ${input.clipId}`, true);
      const keys = presetKeyframes(input.preset, {
        duration: clip.duration,
        base: { position: obj.position, rotation: obj.rotation, scale: obj.scale },
        axis: input.axis, amount: input.amount, cycles: input.cycles,
      }).map((k) => ({ objectId: obj.id, ...k }));
      const applied = await host.apply({ kind: "cmd", cmd: { type: "anim.setKeys", clipId: clip.id, keys } });
      return applied.ok ? textResult({ ok: true, keys: keys.length, ...(applied.persisted === false ? { persisted: false, warning: "Keys applied in memory but storage write failed; retrying automatically." } : {}) }) : textResult(`Error: ${applied.error}`, true);
    }
    case "facet_preview_animation": {
      const clip = doc.clips.get(input.clipId);
      if (!clip) return textResult(`Error: No clip ${input.clipId}`, true);
      const frames = input.frames ?? 4;
      const cam = await resolveCamera(doc, host, {}, "perspective");
      const content: unknown[] = [];
      try {
        for (let i = 0; i < frames; i++) {
          const time = (clip.duration * i) / frames;
          const posed = await host.applyTransient({ kind: "cmd", cmd: { type: "anim.setTime", clipId: clip.id, time } });
          if (!posed.ok) return textResult(`Error: ${posed.error}`, true);
          const shot = (await host.view("screenshot", { views: [cam], width: input.width ?? 640, wireframe: false, highlightFaces: null })) as { dataUrl: string };
          if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(shot.dataUrl)) return textResult("Error: invalid frame from app", true);
          content.push({ type: "image", data: shot.dataUrl.replace(/^data:image\/jpeg;base64,/, ""), mimeType: "image/jpeg" });
          content.push({ type: "text", text: `t=${time.toFixed(2)}s` });
        }
      } finally {
        await host.applyTransient({ kind: "cmd", cmd: { type: "anim.setTime", clipId: clip.id, time: 0 } });
      }
      return { content };
    }
    case "facet_set_camera": {
      const cam = await resolveCamera(doc, host, input, input.view ?? "perspective");
      return textResult(await host.view("setCamera", { ...cam }));
    }
    case "facet_get_camera":
      return textResult(await host.view("getCamera", {}));
    case "facet_notify":
      return textResult(await host.view("notify", { message: input.message, kind: input.kind ?? "info" }));
    case "facet_ask":
      return textResult(await host.view("ask", { title: input.title, body: input.body ?? null, choices: input.choices }, 120_000));
    case "facet_select_object":
      return textResult(await host.view("select", { id: input.id }));
    case "facet_get_selection":
      return textResult(await host.view("getSelection", {}));
    case "facet_query_faces":
      return textResult({ faces: queryFaces(doc.objects.values(), input) });
    case "facet_pick": {
      const cam = await resolveCamera(doc, host, input, input.view ?? "perspective");
      const hit = pickFace(doc.objects.values(), { position: cam.position, target: cam.target, fovDeg: cam.fov, aspect: 1, up: cam.up }, { x: input.x, y: input.y });
      return textResult(hit ?? { hit: null });
    }
    case "facet_batch": {
      if (JSON.stringify(input.calls).length > 500_000) return textResult("Error: batch payload too large (500k chars); split it", true);
      const cmds = [];
      let textureImports = 0;
      for (let i = 0; i < input.calls.length; i++) {
        const parsed = commandFromToolCall(input.calls[i].tool, input.calls[i].args ?? {});
        if (!parsed.ok) return textResult(`Error: batch call ${i} (${input.calls[i].tool}): ${parsed.error}`, true);
        const guard = cpuGuard(parsed.command); // batch must not bypass the Worker CPU guard
        if (guard) return textResult(`Error: batch call ${i} (${input.calls[i].tool}): ${guard}`, true);
        if (parsed.command.type === "texture.importImage" && (parsed.command.png || parsed.command.url)) {
          if (++textureImports > 4) return textResult("Error: at most 4 PNG/URL texture imports per batch; split it", true);
          try {
            cmds.push((await resolveTextureImport(parsed.command, host)).cmd);
          } catch (e) {
            return textResult(`Error: batch call ${i} (${input.calls[i].tool}): ${e instanceof Error ? e.message : String(e)}`, true);
          }
        } else cmds.push(parsed.command);
      }
      const res = await host.apply({ kind: "batch", cmds });
      return res.ok
        ? textResult({ ok: true, results: (res.result as { results: unknown[] }).results, ...(res.persisted === false ? { persisted: false, warning: "Batch applied in memory but storage write failed; retrying automatically." } : {}) })
        : textResult(`Error: batch failed and rolled back: ${res.error}`, true);
    }
    case "facet_snapshot":
      try {
        return textResult(await host.snapshot(input.action, input.name));
      } catch (e) {
        return textResult(`Error: ${e instanceof Error ? e.message : String(e)}`, true);
      }
    case "facet_validate": {
      const rev = host.rev();
      const all = [...doc.objects.values()];
      const sceneTriangles = all.reduce((n, o) => n + o.mesh.faces.reduce((m, f) => m + Math.max(0, f.length - 2), 0), 0);
      if (input.objectId) {
        if (input.cursor) return textResult("Error: facet_validate takes objectId or cursor, not both", true);
        const objs = all.filter((o) => o.id === input.objectId);
        if (objs.length === 0) return textResult(`Error: No object ${input.objectId}`, true);
        return textResult({ ...validateScene(objs, { preset: input.preset, sceneTriangles }), rev, nextCursor: null });
      }
      const paged = validatePage(all, input.cursor || undefined, rev); // null/"" cursor = first page
      if (!paged.ok) return textResult(`Error: ${paged.error}`, true);
      const result = validateScene(paged.page, { preset: input.preset, sceneTriangles });
      return textResult({
        ...result,
        rev,
        nextCursor: paged.nextCursor,
        page: {
          objects: paged.page.length,
          objectsTotal: all.length,
          faces: result.stats.faces,
          facesTotal: all.reduce((n, o) => n + o.mesh.faces.length, 0),
        },
      });
    }
    case "facet_measure":
      if (input.objectId && !doc.objects.has(input.objectId)) return textResult(`Error: No object ${input.objectId}`, true);
      return textResult(measureScene(doc.objects.values(), input));
    case "facet_groups":
      return textResult({ groups: doc.groupStats() });
    case "facet_get_changes":
      return textResult(host.changes(input.sinceRev));
    case "facet_undo":
    case "facet_redo": {
      const res = await host.apply({ kind: name === "facet_undo" ? "undo" : "redo" });
      return res.ok ? textResult({ ok: true, ...(res.persisted === false ? { persisted: false, warning: "Applied in memory but storage write failed; retrying automatically." } : {}) }) : textResult(`Error: ${res.error}`, true);
    }
  }
  return textResult(`Error: unhandled tool ${name}`, true);
}
