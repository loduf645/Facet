import { DurableObject } from "cloudflare:workers";
import { FacetDocument } from "@facet/engine";
import { IDEMPOTENCY_TTL_MS, PROTOCOL_VERSION, clientMessageSchema, type Operation, type ServerMessage } from "@facet/protocol";
import { bearerToken, randomToken, safeEqual, sha256Hex } from "./crypto";
import { LIMITS, type Env } from "./env";
import { IdempotencyCache, RateWindow, handleRpc, toolCallWeight, type McpHost, type RpcResponse } from "./mcp";
import { deleteSnapshot, drainSnapshots, listSnapshots, readSnapshot, saveSnapshot, type SnapshotStorage } from "./snapshot";

interface Meta {
  appHash: string;
  agentHash: string;
  created: number;
  lastActive: number;
  rev: number;
  hasDoc: boolean;
  chunks: number;
  /** Persist generation: chunks live under doc:<generation>:<i>; meta is written last . */
  generation?: number;
  /** SHA-256 of the serialized document, to detect mixed-generation chunks on load. */
  docHash?: string;
}

interface OpLogEntry { rev: number; origin: string; kind: string; at: number }

interface SocketState {
  authed: boolean;
  created: number;
}

const json = (body: unknown, status = 200, headers: HeadersInit = {}) => Response.json(body, { status, headers });
const text = (body: string, status: number, headers: HeadersInit = {}) => new Response(body, { status, headers });

/**
 * Reads a request body with a hard cap enforced while streaming, so a
 * lying/absent Content-Length cannot make the Worker buffer up to the
 * platform's 100 MB body limit before the size check runs. Returns null
 * when the cap is exceeded.
 */
async function readBodyCapped(request: Request, maxChars: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
    if (out.length > maxChars) {
      await reader.cancel().catch(() => {});
      return null;
    }
  }
  out += decoder.decode();
  return out.length > maxChars ? null : out;
}

/**
 * One Durable Object per editing session. It owns the authoritative document, the revision
 * counter and the app's WebSockets (hibernation API, so idle sessions cost nothing), and it
 * serves the MCP endpoint — so app edits and agent edits are serialized in one place.
 */
export class SessionDO extends DurableObject<Env> {
  private meta: Meta | null = null;
  private doc: FacetDocument | null = null;
  private dirty = false;
  private ended = false;
  /** Meta snapshot actually in storage; outside writers pin to it whole. */
  private persistedMeta: Pick<Meta, "rev" | "hasDoc" | "chunks" | "generation" | "docHash"> =
    { rev: 0, hasDoc: false, chunks: 0 };
  private get persistedRev(): number { return this.persistedMeta.rev; }
  /** Base transforms while a transient preview pose is on the live doc. */
  private transientBase: Map<string, { position: number[]; rotation: number[]; scale: number[] }> | null = null;
  private restoreInFlight = false;
  private persistChain: Promise<void> = Promise.resolve();
  // Fixed-window MCP tool-call rate limit (in-memory) and idempotency
  // result cache (settled entries persist in DO storage under
  // "idem", so agent retries survive an eviction).
  private rate = new RateWindow(LIMITS.mcpToolCallsPerMinute, LIMITS.mcpRateWindowMs);
  // App channel + auth failures get their own in-memory windows: the MCP
  // limit alone left PUT/WS floods free to burn quota (release gate 1.3.0).
  private appRate = new RateWindow(LIMITS.appOpsPerMinute, 60_000);
  private authFailRate = new RateWindow(LIMITS.authFailuresPerMinute, 60_000);
  private idempotency = new IdempotencyCache(IDEMPOTENCY_TTL_MS, LIMITS.idempotencyMaxEntries, Date.now, {
    load: () => this.ctx.storage.get("idem"),
    // Flush the document first: a persisted idempotency result must never
    // outlive the edit it reports (review Claude P0).
    save: async (entries) => {
      if (this.ended) return;
      if (this.dirty) await this.persist();
      if (!this.ended) await this.ctx.storage.put("idem", entries);
    },
    clear: () => this.ctx.storage.delete("idem").then(() => {}),
  });
  /** Pending agent view requests (screenshot/camera/selection) awaiting the app. */
  private pendingViews = new Map<string, { socket: WebSocket; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private nextViewId = 1;
  private oplog: OpLogEntry[] = [];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.meta = (await ctx.storage.get<Meta>("meta")) ?? null;
      if (this.meta) this.persistedMeta = { rev: this.meta.rev, hasDoc: this.meta.hasDoc, chunks: this.meta.chunks, generation: this.meta.generation, docHash: this.meta.docHash };
      this.oplog = (await ctx.storage.get<OpLogEntry[]>("oplog")) ?? [];
      if (this.meta?.hasDoc && this.meta.chunks > 0) {
        const gen = this.meta.generation;
        const keys = Array.from({ length: this.meta.chunks }, (_, i) => (gen === undefined ? `doc:${i}` : `doc:${gen}:${i}`));
        const parts = await ctx.storage.get<string>(keys);
        const joined = keys.map((k) => parts.get(k) ?? "").join("");
        try {
          if (this.meta.docHash && (await sha256Hex(joined)) !== this.meta.docHash) {
            throw new Error("stored document hash mismatch (mixed chunks)");
          }
          this.doc = FacetDocument.fromText(joined);
        } catch (e) {
          console.error("stored document is unreadable, starting empty", e instanceof Error ? e.message : "unknown error");
          this.doc = null;
          this.meta.hasDoc = false;
        }
      }
    });
  }

  // ----------------------------------------------------------------------------- routing

  override async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;

    if (path === "/init" && request.method === "POST") return this.init(request);
    if (!this.meta) return json({ error: "Session not found or expired" }, 404);
    // No touch() here: an unauthenticated request that merely knows the
    // sessionId must not extend the session's life (audit 1.2.0 — the
    // 3-day auto-delete promise). Touch happens after auth succeeds.
    if (path === "/mcp") return this.mcp(request);

    // everything below is for the app and needs the app token
    const token = bearerToken(request);
    if (path !== "/ws" && !(await this.isApp(token))) {
      if (!this.authFailRate.consume(1)) return json({ error: "Too many failed attempts, try again later" }, 429);
      return json({ error: "Unauthorized" }, 401);
    }
    if (path !== "/ws") {
      this.touch();
      if (!this.appRate.consume(1)) return json({ error: "Too many requests, slow down" }, 429);
    }

    switch (path) {
      case "/ws":
        return this.upgrade(request);
      case "/document":
        if (request.method === "GET") return this.getDocument();
        if (request.method === "PUT") return this.putDocument(request);
        break;
      case "/rotate":
        if (request.method === "POST") return this.rotateAgentToken();
        break;
      case "/end":
        if (request.method === "DELETE") return this.end();
        break;
    }
    return json({ error: "Not found" }, 404);
  }

  private async init(request: Request): Promise<Response> {
    if (this.meta) return json({ error: "Already initialised" }, 409);
    const body = (await request.json()) as { appHash: string; agentHash: string };
    this.meta = {
      appHash: body.appHash,
      agentHash: body.agentHash,
      created: Date.now(),
      lastActive: Date.now(),
      rev: 0,
      hasDoc: false,
      chunks: 0,
    };
    await this.ctx.storage.put("meta", this.meta);
    await this.scheduleAlarm(LIMITS.sessionIdleTtlMs);
    return json({ ok: true });
  }

  private touch(): void {
    if (this.meta) this.meta.lastActive = Date.now();
  }

  private async isApp(token: string | null): Promise<boolean> {
    return !!token && !!this.meta && safeEqual(await sha256Hex(token), this.meta.appHash);
  }

  private async isAgent(token: string | null): Promise<boolean> {
    return !!token && !!this.meta && safeEqual(await sha256Hex(token), this.meta.agentHash);
  }

  private getDoc(): FacetDocument {
    if (!this.doc) this.doc = new FacetDocument();
    return this.doc;
  }

  // ----------------------------------------------------------------------------- document

  private getDocument(): Response {
    if (!this.meta?.hasDoc || !this.doc) return json({ error: "No document in this session yet" }, 404);
    return text(this.doc.serialize(), 200, { "Content-Type": "application/json", "X-Facet-Rev": String(this.meta.rev) });
  }

  private async putDocument(request: Request): Promise<Response> {
    if (this.ended) return json({ error: "Session ended" }, 410);
    // Optimistic concurrency : a client that knows the rev it based its document on
    // sends If-Match / X-Facet-Rev; a stale base is rejected instead of silently winning.
    const precondition = request.headers.get("If-Match") ?? request.headers.get("X-Facet-Rev");
    if (precondition !== null) {
      const expected = Number(precondition.replace(/^"|"$/g, ""));
      if (!Number.isInteger(expected) || expected < 0) return json({ error: "Invalid If-Match revision" }, 400);
      if (expected !== this.meta!.rev) {
        return json({ error: "Document changed on the server", rev: this.meta!.rev }, 409, { "X-Facet-Rev": String(this.meta!.rev) });
      }
    }
    const declared = Number(request.headers.get("Content-Length") ?? 0);
    if (declared > LIMITS.maxDocumentChars * 3) return json({ error: "Document too large" }, 413); // bytes vs chars
    const body = await readBodyCapped(request, LIMITS.maxDocumentChars);
    if (body === null) return json({ error: "Document too large" }, 413);
    if (this.ended || !this.meta) return json({ error: "Session ended" }, 410); // /end raced the body stream
    // Re-check after the body await (1.3.0): a concurrent edit that landed
    // while the body streamed in must not be overwritten by this stale write.
    if (precondition !== null) {
      const expected = Number(precondition.replace(/^"|"$/g, ""));
      if (expected !== this.meta!.rev) {
        return json({ error: "Document changed on the server", rev: this.meta!.rev }, 409, { "X-Facet-Rev": String(this.meta!.rev) });
      }
    }
    let next: FacetDocument;
    try {
      next = FacetDocument.fromText(body);
    } catch (e) {
      return json({ error: `Invalid document: ${e instanceof Error ? e.message : String(e)}` }, 400);
    }
    this.doc = next;
    this.transientBase = null;
    const meta = this.meta!;
    meta.hasDoc = true;
    const rev = ++meta.rev;
    let persisted = true;
    try {
      await this.persist();
    } catch (e) {
      // Never ack a persist that did not happen (1.3.0): the edit stays in
      // memory, dirty, with an alarm retry; the client is told plainly.
      persisted = false;
      this.markDirty();
      console.error("putDocument persist failed", e instanceof Error ? e.message : String(e));
    }
    this.broadcast({ t: "reload", rev });
    return persisted
      ? json({ rev })
      : json({ rev, persisted: false, warning: "Document accepted in memory but could not be written to storage yet; retrying automatically." }, 202);
  }

  /** Live meta with document pointers pinned to what storage actually holds. */
  private pinnedMeta(): Meta {
    return { ...this.meta!, ...this.persistedMeta };
  }

  private async rotateAgentToken(): Promise<Response> {
    if (this.ended) return json({ error: "Session ended" }, 410);
    const token = randomToken(32);
    this.meta!.agentHash = await sha256Hex(token);
    await this.ctx.storage.put("meta", this.pinnedMeta());
    return json({ agentToken: token });
  }

  private async end(): Promise<Response> {
    this.ended = true;
    for (const ws of this.ctx.getWebSockets()) ws.close(1000, "session ended");
    // A persist already past the ended gate would otherwise write chunks
    // + meta back after deleteAll and resurrect the session (audit
    // 1.2.0). Drain the chain first; new persists see ended and no-op.
    await this.persistChain;
    await drainSnapshots(this.snapshotStorage());
    await this.ctx.storage.deleteAll();
    this.meta = null;
    this.doc = null;
    await this.idempotency.clear();
    return json({ ok: true });
  }

  // ----------------------------------------------------------------------------- operations

  /** Applies an operation, bumps the revision and tells every client. */
  private async applyOp(op: Operation, origin: "app" | "agent", clientId?: string): Promise<{ ok: true; result?: unknown; persisted: boolean } | { ok: false; error: string }> {
    try {
      return await this.applyOpInner(op, origin, clientId);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  private async applyOpInner(op: Operation, origin: "app" | "agent", clientId?: string): Promise<{ ok: true; result?: unknown; persisted: boolean } | { ok: false; error: string }> {
    if (this.ended || !this.meta) return { ok: false, error: "Session ended" };
    // A real edit ends any running preview first: serializeResting would
    // otherwise swap the user's edit back out of the stored copy.
    const endedPreview = this.restoreTransientBase();
    const doc = this.getDoc();
    let result: unknown;
    if (op.kind === "cmd") {
      const res = doc.execute(op.cmd);
      if (!res.ok) return res;
      result = res.result;
    } else if (op.kind === "batch") {
      const res = doc.executeBatch(op.cmds);
      if (!res.ok) return { ok: false, error: `batch call ${res.index} failed: ${res.error}` };
      result = { results: res.results };
    } else if (op.kind === "undo") {
      if (!doc.undo()) return { ok: false, error: "Nothing to undo" };
    } else if (!doc.redo()) {
      return { ok: false, error: "Nothing to redo" };
    }
    const meta = this.meta!;
    const rev = ++meta.rev;
    meta.hasDoc = true;
    this.logOp(origin, op.kind === "cmd" ? op.cmd.type : op.kind, rev);
    // Persist before ack/broadcast (1.3.0): an acknowledged edit must
    // survive DO eviction. On storage failure the edit stays dirty with
    // an alarm retry and is still broadcast — clients already diverged
    // from storage either way, and hiding the edit would diverge them
    // from each other too.
    let persisted = true;
    try {
      await this.persist();
    } catch (e) {
      persisted = false;
      this.markDirty();
      console.error("applyOp persist failed", e instanceof Error ? e.message : String(e));
    }
    // A huge pixels payload must not ride the WebSocket broadcast; the app
    // reloads the document over HTTP instead.
    const hugePixels = op.kind === "cmd" && op.cmd.type === "texture.importImage" && (op.cmd.pixels?.length ?? 0) > 2_000_000;
    if (hugePixels || endedPreview) this.broadcast({ t: "reload", rev });
    else this.broadcast({ t: "applied", rev, op, origin, id: clientId, result, persisted });
    return { ok: true, result, persisted };
  }

  /** Pose-only apply (animation preview): no rev, no persist, no oplog. */
  private async applyTransient(op: Operation): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.ended || !this.meta) return { ok: false, error: "Session ended" };
    if (op.kind !== "cmd" || op.cmd.type !== "anim.setTime") {
      return { ok: false, error: "transient apply only supports anim.setTime" };
    }
    const doc = this.getDoc();
    // Remember the resting pose: a persist/snapshot during preview must
    // serialize that, not the preview frame (audit r2).
    this.transientBase ??= new Map([...doc.objects.values()].map((o) => [o.id,
      { position: [...o.position], rotation: [...o.rotation], scale: [...o.scale] }]));
    const res = doc.execute(op.cmd);
    if (!res.ok) {
      // Reset failed (e.g. clip deleted mid-preview): restore the resting
      // pose ourselves instead of persisting the last preview frame.
      if (this.restoreTransientBase()) this.broadcast({ t: "reload", rev: this.meta!.rev });
      return res;
    }
    if (op.cmd.time === 0) this.transientBase = null;
    this.broadcast({ t: "applied", rev: this.meta!.rev, op, origin: "agent", transient: true });
    return { ok: true };
  }

  /** Restores resting transforms and clears the preview bookkeeping. */
  private restoreTransientBase(): boolean {
    if (!this.transientBase) return false;
    const doc = this.getDoc();
    for (const [id, base] of this.transientBase) {
      const o = doc.objects.get(id);
      if (o) { o.position = base.position as typeof o.position; o.rotation = base.rotation as typeof o.rotation; o.scale = base.scale as typeof o.scale; }
    }
    this.transientBase = null;
    return true;
  }

  /** Serializes with the resting pose swapped in during a preview. */
  private serializeResting(): string {
    const doc = this.getDoc();
    if (!this.transientBase) return doc.serialize();
    const posed = new Map([...doc.objects.values()].map((o) => [o.id,
      { position: o.position, rotation: o.rotation, scale: o.scale }]));
    for (const [id, base] of this.transientBase) {
      const o = doc.objects.get(id);
      if (o) { o.position = base.position as typeof o.position; o.rotation = base.rotation as typeof o.rotation; o.scale = base.scale as typeof o.scale; }
    }
    try {
      return doc.serialize();
    } finally {
      for (const [id, pose] of posed) {
        const o = doc.objects.get(id);
        if (o) { o.position = pose.position; o.rotation = pose.rotation; o.scale = pose.scale; }
      }
    }
  }

  private markDirty(): void {
    this.dirty = true;
    void this.scheduleAlarm(LIMITS.persistDelayMs);
  }

  private logOp(origin: string, kind: string, rev: number): void {
    this.oplog.push({ rev, origin, kind, at: Date.now() });
    if (this.oplog.length > 200) this.oplog.splice(0, this.oplog.length - 200);
    if (!this.ended) void this.ctx.storage.put("oplog", this.oplog).catch(() => {});
  }

  private changes(sinceRev: number): unknown {
    const first = this.oplog[0];
    return {
      rev: this.meta!.rev,
      changes: this.oplog.filter((e) => e.rev > sinceRev),
      truncated: first !== undefined && sinceRev < first.rev - 1,
    };
  }

  private snapshotStorageCache: SnapshotStorage | null = null;
  private snapshotStorage(): SnapshotStorage {
    // Stable identity: snapshot.ts serializes per storage object (1.3.0).
    if (this.snapshotStorageCache) return this.snapshotStorageCache;
    const storage = this.ctx.storage;
    this.snapshotStorageCache = {
      // Gate writes on ended inside the wrapper: an operation queued
      // before end() but executing after deleteAll must not resurrect data.
      get: ((keyOrKeys: string | string[]) =>
        Array.isArray(keyOrKeys) ? storage.get(keyOrKeys) : storage.get(keyOrKeys)) as SnapshotStorage["get"],
      put: (async (keyOrEntries: string | Record<string, unknown>, value?: unknown) => {
        if (this.ended) throw new Error("Session ended");
        return typeof keyOrEntries === "string" ? storage.put(keyOrEntries, value) : storage.put(keyOrEntries);
      }) as SnapshotStorage["put"],
      delete: async (keys) => {
        if (this.ended) throw new Error("Session ended");
        return storage.delete(keys as string[]);
      },
    };
    return this.snapshotStorageCache;
  }

  private async snapshot(action: string, name?: string): Promise<unknown> {
    if (this.ended || !this.meta) throw new Error("Session ended");
    const storage = this.snapshotStorage();
    if (action === "list") return { ok: true, snapshots: await listSnapshots(storage) };
    if (!name) throw new Error(`snapshot ${action} requires a name`);
    if (action === "save") {
      const entry = await saveSnapshot(
        storage,
        name,
        this.serializeResting(),
        { rev: this.meta!.rev, objects: this.getDoc().objects.size },
        {
          maxChars: LIMITS.maxDocumentChars,
          totalChars: LIMITS.snapshotTotalChars,
          maxCount: LIMITS.snapshotMaxCount,
          chunkChars: LIMITS.chunkChars,
        },
        sha256Hex,
      );
      return { ok: true, snapshot: entry };
    }
    if (action === "restore") {
      if (this.restoreInFlight) throw new Error("Another restore is already in progress; retry when it finishes.");
      this.restoreInFlight = true;
      try {
        return await this.restoreSnapshot(storage, name);
      } finally {
        this.restoreInFlight = false;
      }
    }
    if (action === "delete") {
      await deleteSnapshot(storage, name);
      return { ok: true, deleted: name };
    }
    throw new Error(`Unknown snapshot action "${action}"`);
  }

  private async restoreSnapshot(storage: SnapshotStorage, name: string): Promise<unknown> {
    const revAtStart = this.meta!.rev;
      // Load and parse the target first: a typo or corrupt snapshot must not
      // overwrite the auto-pre-restore backup, and a failed backup must abort
      // the restore instead of silently replacing the scene with no way back.
      const textDoc = await readSnapshot(storage, name, sha256Hex);
      let restored: FacetDocument;
      try {
        restored = FacetDocument.fromText(textDoc);
      } catch (e) {
        throw new Error(`Snapshot "${name}" is unreadable: ${e instanceof Error ? e.message : String(e)}`);
      }
      try {
        await this.snapshot("save", "auto-pre-restore");
      } catch (e) {
        throw new Error(
          `Restore aborted: could not save the auto-pre-restore backup (${e instanceof Error ? e.message : String(e)}). Delete a snapshot and retry.`,
        );
      }
      // A concurrent edit during read/backup must not be silently
      // overwritten by the restore (1.3.0).
      if (this.ended || !this.meta || this.meta.rev !== revAtStart) {
        throw new Error("Restore aborted: the document changed while the snapshot was being read. Retry the restore.");
      }
      this.doc = restored;
      this.doc.resetHistory();
      const meta = this.meta!;
      const rev = ++meta.rev;
      meta.hasDoc = true;
      this.logOp("agent", "snapshot-restore", rev);
      let persisted = true;
      try {
        await this.persist();
      } catch (e) {
        persisted = false;
        this.markDirty();
        console.error("restore persist failed", e instanceof Error ? e.message : String(e));
      }
      this.broadcast({ t: "reload", rev });
      return { ok: true, restored: name, rev, ...(persisted ? {} : { persisted: false, warning: "Restored in memory; storage write failed and is retrying automatically." }) };
  }

  private broadcast(message: ServerMessage): void {
    const payload = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets()) {
      const state = ws.deserializeAttachment() as SocketState | null;
      if (state?.authed) {
        try {
          ws.send(payload);
        } catch {
          /* socket is closing */
        }
      }
    }
  }

  // ----------------------------------------------------------------------------- MCP

  private async mcp(request: Request): Promise<Response> {
    if (request.method !== "POST") return text("MCP endpoint accepts POST only", 405, { Allow: "POST" });
    // Browser pages always send Origin; MCP clients (Claude Code, Cursor, ...) do not.
    // Rejecting Origin-bearing requests blocks CSRF-style calls from arbitrary websites .
    if (request.headers.has("Origin")) return json({ error: "Browser-origin requests are not accepted on the MCP endpoint" }, 403);
    if (!(await this.isAgent(bearerToken(request)))) {
      if (!this.authFailRate.consume(1)) return json({ error: "Too many failed attempts, try again later" }, 429);
      return json({ error: "Unauthorized" }, 401, { "WWW-Authenticate": 'Bearer realm="facet"' });
    }
    this.touch(); // authenticated agent activity extends the session
    const declared = Number(request.headers.get("Content-Length") ?? 0);
    if (declared > LIMITS.maxMcpBodyChars * 3) return json({ error: "Request too large" }, 413);
    const raw = await readBodyCapped(request, LIMITS.maxMcpBodyChars);
    if (raw === null) return json({ error: "Request too large" }, 413);

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    }

    // facet_batch weighs one per command inside it (7.5), not 1 per batch.
    const toolCalls = (Array.isArray(body) ? body : [body]).reduce((n, item) => n + toolCallWeight(item), 0);
    if (toolCalls > 0 && !this.rate.consume(toolCalls)) {
      const message = `Rate limit exceeded: max ${LIMITS.mcpToolCallsPerMinute} tool calls per minute per session (facet_batch counts once per command in the batch; split large batches)`;
      const items = Array.isArray(body) ? body : [body];
      const errors = items
        .filter((item) => item !== null && typeof item === "object" && "id" in item)
        .map((item) => ({ jsonrpc: "2.0", id: (item as { id?: unknown }).id ?? null, error: { code: -32000, message } }));
      return json(Array.isArray(body) ? errors : (errors[0] ?? { jsonrpc: "2.0", id: null, error: { code: -32000, message } }), 429, {
        "Retry-After": String(this.rate.retryAfterSeconds()),
      });
    }

    const host: McpHost = {
      doc: () => this.getDoc(),
      apply: (op) => this.applyOp(op, "agent"),
      view: (action, params, timeoutMs) => this.view(action, params, timeoutMs),
      applyTransient: (op) => this.applyTransient(op),
      documentReplaced: async () => {
        if (this.ended || !this.meta) throw new Error("Session ended");
        const meta = this.meta!;
        const rev = ++meta.rev;
        meta.hasDoc = true;
        this.logOp("agent", "reload", rev);
        let persisted = true;
        try {
          await this.persist();
        } catch (e) {
          persisted = false;
          this.markDirty();
          console.error("documentReplaced persist failed", e instanceof Error ? e.message : String(e));
        }
        this.broadcast({ t: "reload", rev });
        return { persisted, rev };
      },
      snapshot: (action, name) => this.snapshot(action, name),
      toolGroups: new URL(request.url).searchParams.get("tools")?.split(",").map((g) => g.trim()).filter(Boolean),
      changes: (sinceRev) => this.changes(sinceRev),
      rev: () => this.meta?.rev ?? 0,
      idempotency: this.idempotency,
    };

    if (Array.isArray(body)) {
      // Cap batch items: without it one body can carry hundreds of thousands
      // of tools/list items, each expanding to the full tool definitions --
      // response/CPU amplification that never touches the tool-call limit.
      if (body.length > 20) {
        return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "JSON-RPC batch too large: max 20 items" } }, 400);
      }
      const responses: RpcResponse[] = [];
      for (const item of body) {
        const r = await handleRpc(item, host);
        if (r) responses.push(r);
      }
      return responses.length === 0 ? new Response(null, { status: 202 }) : json(responses);
    }
    const response = await handleRpc(body, host);
    return response ? json(response) : new Response(null, { status: 202 });
  }

  /** Sends a view request to the connected app and awaits its viewResult (20 s). */
  private view(action: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<unknown> {
    const socket = this.ctx.getWebSockets().find((ws) => (ws.deserializeAttachment() as SocketState | null)?.authed);
    if (!socket) return Promise.reject(new Error("Facet app is not connected. Ask the user to open Facet with this session active."));
    const id = `v${this.nextViewId++}-${randomToken(8)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingViews.delete(id);
        reject(new Error("App did not answer in time (it may be in the background; ask the user to bring Facet to the foreground)."));
      }, timeoutMs);
      this.pendingViews.set(id, { socket, resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ t: "view", id, action, params }));
      } catch {
        clearTimeout(timer);
        this.pendingViews.delete(id);
        reject(new Error("App connection closed while sending the view request."));
      }
    });
  }

  // ----------------------------------------------------------------------------- WebSocket (hibernation API)

  private async upgrade(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return text("Expected a WebSocket upgrade", 426);
    if (this.ctx.getWebSockets().length >= LIMITS.maxSocketsPerSession) return text("Too many app connections for this session", 429);
    // Unauthenticated upgrade loop must not burn storage writes via
    // scheduleAlarm: same window as failed auth attempts.
    if (!this.authFailRate.consume(1)) return text("Too many connection attempts, try again later", 429);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ authed: false, created: Date.now() } satisfies SocketState);
    await this.scheduleAlarm(LIMITS.helloTimeoutMs);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (!this.meta) return void ws.close(1011, "session ended");
    if (typeof message !== "string") return void ws.close(1003, "text frames only");
    if (message.length > LIMITS.maxSocketMessageChars) return void ws.close(1009, "message too large");

    let raw: unknown;
    try {
      raw = JSON.parse(message);
    } catch {
      return this.send(ws, { t: "error", message: "Invalid JSON" });
    }
    const parsed = clientMessageSchema.safeParse(raw);
    if (!parsed.success) {
      const id = typeof (raw as { id?: unknown })?.id === "string" ? (raw as { id: string }).id : undefined;
      return this.send(ws, { t: "error", message: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "), code: "invalid", id });
    }
    const msg = parsed.data;
    const state = (ws.deserializeAttachment() as SocketState | null) ?? { authed: false, created: Date.now() };

    if (msg.t === "hello") {
      if (msg.v !== PROTOCOL_VERSION) {
        this.send(ws, { t: "error", message: `Unsupported protocol version ${msg.v}`, code: "version" });
        return void ws.close(4002, "unsupported protocol version");
      }
      if (!(await this.isApp(msg.token))) return void ws.close(4001, "unauthorized");
      this.touch();
      ws.serializeAttachment({ ...state, authed: true } satisfies SocketState);
      return this.send(ws, { t: "welcome", v: PROTOCOL_VERSION, rev: this.meta.rev, hasDocument: this.meta.hasDoc });
    }
    if (!state.authed) return void ws.close(4001, "unauthorized");
    this.touch();
    if (!this.appRate.consume(1)) return this.send(ws, { t: "error", message: "Too many operations, slow down", code: "rate" });
    if (msg.t === "ping") return this.send(ws, { t: "pong" });
    if (msg.t === "viewResult") {
      const pending = this.pendingViews.get(msg.id);
      if (pending && pending.socket === ws) {
        this.pendingViews.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok) pending.resolve(msg.result ?? { ok: true });
        else pending.reject(new Error(msg.error ?? "App view request failed"));
      }
      return;
    }

    const res = await this.applyOp(msg.op, "app", msg.id);
    if (!res.ok) this.send(ws, { t: "error", message: res.error, code: "rejected", id: msg.id });
  }

  /** Rejects view requests still waiting on a socket that just went away. */
  private rejectPendingViews(ws: WebSocket): void {
    for (const [id, pending] of this.pendingViews) {
      if (pending.socket !== ws) continue;
      this.pendingViews.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error("Facet app disconnected while answering. Ask the user to bring Facet to the foreground and retry."));
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    // Without this, screenshot/ask calls hang until their 20-120 s timeout
    // when the phone locks, backgrounds the app, or ends the session.
    this.rejectPendingViews(ws);
    try {
      ws.close(code === 1005 ? 1000 : code, reason);
    } catch {
      /* already closed */
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.rejectPendingViews(ws);
  }

  private send(ws: WebSocket, message: ServerMessage): void {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      /* socket is closing */
    }
  }

  // ----------------------------------------------------------------------------- persistence & expiry

  private async scheduleAlarm(inMs: number): Promise<void> {
    const at = Date.now() + inMs;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  private persist(): Promise<void> {
    // Errors propagate to the caller (1.3.0 — no fake acks); the chain
    // itself stays alive for the next persist.
    const run = this.persistChain.then(() => this.persistInner());
    this.persistChain = run.catch(() => {});
    return run;
  }

  private async persistInner(): Promise<void> {
    const meta = this.meta;
    if (!meta) return;
    if (this.ended) throw new Error("Session ended before persist");
    const revAtStart = meta.rev;
    // Coalescing: a queued persist whose rev a later write already covered
    // (persistInner serializes the live doc, so it may include newer edits)
    // must not rewrite the whole document again.
    if (revAtStart <= this.persistedRev && !this.dirty) return;
    if (this.doc && meta.hasDoc) {
      const textDoc = this.serializeResting();
      // Write chunks under a NEW generation, then meta last : a crash mid-persist
      // leaves the old meta pointing at intact old chunks, never a mixed document.
      const prevGen = meta.generation;
      const prevChunks = meta.chunks;
      const gen = (prevGen ?? 0) + 1;
      const chunks: Record<string, string> = {};
      let count = 0;
      for (let i = 0; i < textDoc.length; i += LIMITS.chunkChars) chunks[`doc:${gen}:${count++}`] = textDoc.slice(i, i + LIMITS.chunkChars);
      const keys = Object.keys(chunks);
      for (let i = 0; i < keys.length; i += 100) {
        await this.ctx.storage.put(Object.fromEntries(keys.slice(i, i + 100).map((k) => [k, chunks[k]])));
      }
      const docHash = await sha256Hex(textDoc);
      if (this.ended) throw new Error("Session ended before persist");
      // Store a clone pinned to revAtStart (1.3.0): an edit that landed
      // during the hash await must not make stored meta claim a newer
      // rev than the chunks/hash beside it. Live meta still learns the
      // generation so the next persist does not reuse it.
      await this.ctx.storage.put("meta", { ...meta, rev: revAtStart, generation: gen, chunks: count, docHash });
      meta.generation = gen;
      meta.chunks = count;
      meta.docHash = docHash;
      if (revAtStart >= this.persistedMeta.rev) {
        this.persistedMeta = { rev: revAtStart, hasDoc: meta.hasDoc, chunks: count, generation: gen, docHash };
      }
      // Best-effort cleanup: the document is already safe; a cleanup
      // failure must not make this persist look failed.
      const stale = Array.from({ length: prevChunks }, (_, i) => (prevGen === undefined ? `doc:${i}` : `doc:${prevGen}:${i}`));
      if (stale.length > 0) await this.ctx.storage.delete(stale).catch(() => {});
    } else {
      await this.ctx.storage.put("meta", { ...meta, rev: revAtStart });
      if (revAtStart >= this.persistedMeta.rev) {
        this.persistedMeta = { rev: revAtStart, hasDoc: meta.hasDoc, chunks: meta.chunks, generation: meta.generation, docHash: meta.docHash };
      }
    }
    // Edits that landed while persisting are not in textDoc; keep dirty so
    // the next alarm flushes them (review Claude P1).
    if (meta.rev === revAtStart) this.dirty = false;
    else void this.scheduleAlarm(LIMITS.persistDelayMs);
    // On throw above, dirty stays true and callers schedule the retry.
  }

  override async alarm(): Promise<void> {
    const meta = this.meta;
    if (!meta) return;
    const now = Date.now();

    if (now - meta.lastActive > LIMITS.sessionIdleTtlMs) {
      this.ended = true;
      for (const ws of this.ctx.getWebSockets()) ws.close(1001, "session expired");
      await this.persistChain; // same resurrection race as end()
      await drainSnapshots(this.snapshotStorage());
      await this.ctx.storage.deleteAll();
      this.meta = null;
      this.doc = null;
      await this.idempotency.clear();
      return;
    }

    try {
      if (this.dirty) await this.persist();
      else await this.ctx.storage.put("meta", this.pinnedMeta()); // lastActive fresh, pointers pinned
    } catch (e) {
      // A storage failure must not kill the alarm chain: retry + expiry
      // both depend on the next alarm being scheduled below.
      this.dirty = true;
      console.error("alarm persist failed", e instanceof Error ? e.message : String(e));
    }

    let waitingForHello = false;
    for (const ws of this.ctx.getWebSockets()) {
      const state = ws.deserializeAttachment() as SocketState | null;
      if (state?.authed) continue;
      if (now - (state?.created ?? 0) > LIMITS.helloTimeoutMs) ws.close(4001, "hello timeout");
      else waitingForHello = true;
    }

    const next = this.dirty
      ? LIMITS.persistDelayMs // retry the failed persist in seconds, not hours
      : waitingForHello ? LIMITS.helloTimeoutMs : Math.min(LIMITS.sessionIdleTtlMs, 6 * 3_600_000);
    await this.ctx.storage.setAlarm(now + next);
  }
}
