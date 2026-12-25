import { DurableObject } from "cloudflare:workers";
import { FacetDocument } from "@facet/engine";
import { IDEMPOTENCY_TTL_MS, PROTOCOL_VERSION, clientMessageSchema, type Operation, type ServerMessage } from "@facet/protocol";
import { bearerToken, randomToken, safeEqual, sha256Hex } from "./crypto";
import { LIMITS, type Env } from "./env";
import { IdempotencyCache, RateWindow, handleRpc, toolCallWeight, type McpHost, type RpcResponse } from "./mcp";
import { deleteSnapshot, listSnapshots, readSnapshot, saveSnapshot, type SnapshotStorage } from "./snapshot";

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
 * One Durable Object per editing session. It owns the authoritative document, the revision
 * counter and the app's WebSockets (hibernation API, so idle sessions cost nothing), and it
 * serves the MCP endpoint — so app edits and agent edits are serialized in one place.
 */
export class SessionDO extends DurableObject<Env> {
  private meta: Meta | null = null;
  private doc: FacetDocument | null = null;
  private dirty = false;
  private ended = false;
  private persistChain: Promise<void> = Promise.resolve();
  // Fixed-window MCP tool-call rate limit (in-memory) and idempotency
  // result cache (settled entries persist in DO storage under
  // "idem", so agent retries survive an eviction).
  private rate = new RateWindow(LIMITS.mcpToolCallsPerMinute, LIMITS.mcpRateWindowMs);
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
    if (path !== "/ws" && !(await this.isApp(token))) return json({ error: "Unauthorized" }, 401);
    if (path !== "/ws") this.touch();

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
    if (declared > LIMITS.maxDocumentChars) return json({ error: "Document too large" }, 413);
    const body = await request.text();
    if (body.length > LIMITS.maxDocumentChars) return json({ error: "Document too large" }, 413);
    let next: FacetDocument;
    try {
      next = FacetDocument.fromText(body);
    } catch (e) {
      return json({ error: `Invalid document: ${e instanceof Error ? e.message : String(e)}` }, 400);
    }
    this.doc = next;
    const meta = this.meta!;
    meta.hasDoc = true;
    meta.rev++;
    await this.persist();
    this.broadcast({ t: "reload", rev: meta.rev });
    return json({ rev: meta.rev });
  }

  private async rotateAgentToken(): Promise<Response> {
    const token = randomToken(32);
    this.meta!.agentHash = await sha256Hex(token);
    await this.ctx.storage.put("meta", this.meta);
    return json({ agentToken: token });
  }

  private async end(): Promise<Response> {
    this.ended = true;
    for (const ws of this.ctx.getWebSockets()) ws.close(1000, "session ended");
    // A persist already past the ended gate would otherwise write chunks
    // + meta back after deleteAll and resurrect the session (audit
    // 1.2.0). Drain the chain first; new persists see ended and no-op.
    await this.persistChain;
    await this.ctx.storage.deleteAll();
    this.meta = null;
    this.doc = null;
    await this.idempotency.clear();
    return json({ ok: true });
  }

  // ----------------------------------------------------------------------------- operations

  /** Applies an operation, bumps the revision and tells every client. */
  private applyOp(op: Operation, origin: "app" | "agent", clientId?: string): { ok: true; result?: unknown } | { ok: false; error: string } {
    try {
      return this.applyOpInner(op, origin, clientId);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  private applyOpInner(op: Operation, origin: "app" | "agent", clientId?: string): { ok: true; result?: unknown } | { ok: false; error: string } {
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
    meta.rev++;
    meta.hasDoc = true;
    this.logOp(origin, op.kind === "cmd" ? op.cmd.type : op.kind);
    this.markDirty();
    this.broadcast({ t: "applied", rev: meta.rev, op, origin, id: clientId, result });
    return { ok: true, result };
  }

  private markDirty(): void {
    this.dirty = true;
    void this.scheduleAlarm(LIMITS.persistDelayMs);
  }

  private logOp(origin: string, kind: string): void {
    this.oplog.push({ rev: this.meta!.rev, origin, kind, at: Date.now() });
    if (this.oplog.length > 200) this.oplog.splice(0, this.oplog.length - 200);
    void this.ctx.storage.put("oplog", this.oplog);
  }

  private changes(sinceRev: number): unknown {
    const first = this.oplog[0];
    return {
      rev: this.meta!.rev,
      changes: this.oplog.filter((e) => e.rev > sinceRev),
      truncated: first !== undefined && sinceRev < first.rev - 1,
    };
  }

  private snapshotStorage(): SnapshotStorage {
    const storage = this.ctx.storage;
    return {
      get: ((keyOrKeys: string | string[]) =>
        Array.isArray(keyOrKeys) ? storage.get(keyOrKeys) : storage.get(keyOrKeys)) as SnapshotStorage["get"],
      put: ((keyOrEntries: string | Record<string, unknown>, value?: unknown) =>
        typeof keyOrEntries === "string" ? storage.put(keyOrEntries, value) : storage.put(keyOrEntries)) as SnapshotStorage["put"],
      delete: (keys) => storage.delete(keys as string[]),
    };
  }

  private async snapshot(action: string, name?: string): Promise<unknown> {
    const storage = this.snapshotStorage();
    if (action === "list") return { ok: true, snapshots: await listSnapshots(storage) };
    if (!name) throw new Error(`snapshot ${action} requires a name`);
    if (action === "save") {
      const entry = await saveSnapshot(
        storage,
        name,
        this.getDoc().serialize(),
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
      this.doc = restored;
      this.doc.resetHistory();
      const meta = this.meta!;
      meta.rev++;
      meta.hasDoc = true;
      this.logOp("agent", "snapshot-restore");
      this.markDirty();
      this.broadcast({ t: "reload", rev: meta.rev });
      return { ok: true, restored: name, rev: meta.rev };
    }
    if (action === "delete") {
      await deleteSnapshot(storage, name);
      return { ok: true, deleted: name };
    }
    throw new Error(`Unknown snapshot action "${action}"`);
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
      return json({ error: "Unauthorized" }, 401, { "WWW-Authenticate": 'Bearer realm="facet"' });
    }
    this.touch(); // authenticated agent activity extends the session
    const declared = Number(request.headers.get("Content-Length") ?? 0);
    if (declared > LIMITS.maxMcpBodyChars) return json({ error: "Request too large" }, 413);
    const raw = await request.text();
    if (raw.length > LIMITS.maxMcpBodyChars) return json({ error: "Request too large" }, 413);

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
      documentReplaced: () => {
        const meta = this.meta!;
        meta.rev++;
        meta.hasDoc = true;
        this.logOp("agent", "reload");
        this.markDirty();
        this.broadcast({ t: "reload", rev: meta.rev });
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

    const res = this.applyOp(msg.op, "app", msg.id);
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
    this.persistChain = this.persistChain.then(() => this.persistInner()).catch(() => {});
    return this.persistChain;
  }

  private async persistInner(): Promise<void> {
    const meta = this.meta;
    if (!meta || this.ended) return;
    const revAtStart = meta.rev;
    if (this.doc && meta.hasDoc) {
      const textDoc = this.doc.serialize();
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
      meta.generation = gen;
      meta.chunks = count;
      meta.docHash = await sha256Hex(textDoc);
      if (this.ended) return; // end()/expiry owns storage now
      await this.ctx.storage.put("meta", meta);
      // Best-effort cleanup of the previous generation (and legacy unversioned chunks).
      const stale = Array.from({ length: prevChunks }, (_, i) => (prevGen === undefined ? `doc:${i}` : `doc:${prevGen}:${i}`));
      if (stale.length > 0) await this.ctx.storage.delete(stale);
    } else {
      await this.ctx.storage.put("meta", meta);
    }
    // Edits that landed while persisting are not in textDoc; keep dirty so
    // the next alarm flushes them (review Claude P1).
    if (meta.rev === revAtStart) this.dirty = false;
    else void this.scheduleAlarm(LIMITS.persistDelayMs);
  }

  override async alarm(): Promise<void> {
    const meta = this.meta;
    if (!meta) return;
    const now = Date.now();

    if (now - meta.lastActive > LIMITS.sessionIdleTtlMs) {
      this.ended = true;
      for (const ws of this.ctx.getWebSockets()) ws.close(1001, "session expired");
      await this.persistChain; // same resurrection race as end()
      await this.ctx.storage.deleteAll();
      this.meta = null;
      this.doc = null;
      await this.idempotency.clear();
      return;
    }

    if (this.dirty) await this.persist();
    else await this.ctx.storage.put("meta", meta); // keeps lastActive fresh across evictions

    let waitingForHello = false;
    for (const ws of this.ctx.getWebSockets()) {
      const state = ws.deserializeAttachment() as SocketState | null;
      if (state?.authed) continue;
      if (now - (state?.created ?? 0) > LIMITS.helloTimeoutMs) ws.close(4001, "hello timeout");
      else waitingForHello = true;
    }

    const next = waitingForHello ? LIMITS.helloTimeoutMs : Math.min(LIMITS.sessionIdleTtlMs, 6 * 3_600_000);
    await this.ctx.storage.setAlarm(now + next);
  }
}
