import { PROTOCOL_VERSION, type CreateSessionResponse, type Operation, type ServerMessage } from "@facet/protocol";
import { app, emit, onDragEnd, toast, validateSelection } from "./state";
import { choiceDialog } from "./dialog";

const STORAGE_KEY = "facet.session.v1";

export interface StoredSession extends CreateSessionResponse {
  baseUrl: string;
}

export type SyncStatus = "offline" | "connecting" | "online" | "version-mismatch";

/** Handles agent view requests (screenshot/camera/selection); registered by main.ts. */
export type ViewHandler = (action: string, params: Record<string, unknown>) => unknown;
let viewHandler: ViewHandler | null = null;
export function setViewHandler(fn: ViewHandler): void {
  viewHandler = fn;
}

export function loadStoredSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as StoredSession) : null;
  } catch {
    return null;
  }
}

function storeSession(s: StoredSession | null): void {
  try {
    if (s) localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* storage unavailable: the session just won't survive an app restart */
  }
}

/** fetch with a deadline, so a wrong/dead URL cannot hang the setup button forever. */
async function fetchTimeout(url: string, init: RequestInit = {}, ms = 15_000): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } catch (e) {
    if (ctl.signal.aborted) throw new Error("Server did not answer in time — check the URL and your connection");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export async function createSession(baseUrl: string): Promise<StoredSession> {
  const base = baseUrl.trim().replace(/\/+$/, "");
  // Android blocks cleartext; only allow http for local development servers.
  if (!/^https:\/\//.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) {
    throw new Error("Server URL must start with https://");
  }
  const res = await fetchTimeout(`${base}/api/sessions`, { method: "POST" });
  if (!res.ok) throw new Error(res.status === 429 ? "Too many sessions, try again later" : `Server returned ${res.status} — check that this is your Facet MCP server URL`);
  let data: CreateSessionResponse;
  try {
    data = (await res.json()) as CreateSessionResponse;
  } catch {
    throw new Error("That URL did not answer like a Facet MCP server — check the URL");
  }
  const session = { ...data, baseUrl: base };
  storeSession(session);
  return session;
}

/**
 * Keeps the local document and the shared session in step. See `@facet/protocol` (sync.ts)
 * for the rules this class implements.
 */
export class SyncClient {
  status: SyncStatus = "offline";
  private ws: WebSocket | null = null;
  private knownRev = 0;
  private pending = new Set<string>();
  private nextOpId = 1;
  private retry = 0;
  private stopped = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private downloading: Promise<void> | null = null;
  /** Remote change arrived mid-gesture: re-download once the gesture ends . */
  private deferredDownload = false;
  /** Edits made while offline: never silently dropped or overwritten on reconnect. */
  private localDirty = false;
  private offlineToastShown = false;

  constructor(readonly session: StoredSession) {
    onDragEnd(() => {
      if (!this.deferredDownload) return;
      this.deferredDownload = false;
      void this.download();
    });
  }

  private setStatus(s: SyncStatus): void {
    this.status = s;
    emit();
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.ws?.close(1000, "client closed");
    this.ws = null;
    this.setStatus("offline");
  }

  /** Ends the session on the server and forgets it on this device. */
  async end(): Promise<void> {
    this.stop();
    try {
      await fetch(`${this.session.baseUrl}/api/sessions/${this.session.sessionId}`, { method: "DELETE", headers: this.auth() });
    } catch {
      /* the server expires idle sessions anyway */
    }
    storeSession(null);
  }

  async rotateAgentToken(): Promise<string> {
    const res = await fetchTimeout(`${this.session.baseUrl}/api/sessions/${this.session.sessionId}/rotate`, { method: "POST", headers: this.auth() });
    if (!res.ok) throw new Error(`Server returned ${res.status} — check the connection and try again`);
    const { agentToken } = (await res.json()) as { agentToken: string };
    this.session.agentToken = agentToken;
    storeSession(this.session);
    return agentToken;
  }

  private auth(): HeadersInit {
    return { Authorization: `Bearer ${this.session.appToken}` };
  }

  private connect(): void {
    if (this.stopped) return;
    this.setStatus("connecting");
    const ws = new WebSocket(this.session.wsUrl);
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ t: "hello", v: PROTOCOL_VERSION, token: this.session.appToken }));
    ws.onmessage = (e) => {
      try {
        void this.onMessage(JSON.parse(String(e.data)) as ServerMessage);
      } catch (err) {
        console.error("bad server message", err);
      }
    };
    ws.onclose = (e) => {
      if (this.pingTimer) clearInterval(this.pingTimer);
      const wasOnline = this.status === "online";
      this.setStatus(e.code === 4002 ? "version-mismatch" : "offline");
      if (wasOnline && !this.stopped && e.code !== 4001 && !(e.code === 1000 && e.reason === "session ended")) {
        toast("Connection to the session lost — retrying. Your edits stay on this phone.", "error");
      }
      if (this.stopped) return;
      if (e.code === 4001) {
        toast("Session rejected (token invalid). Disconnected.", "error");
        this.stopped = true;
        return;
      }
      if (e.code === 4002) {
        // Protocol mismatch will never fix itself by retrying: stop and say
        // what to do instead of sitting on "Offline (retrying)" forever.
        toast("MCP server is out of date for this app version — deploy/update the Worker, then reopen this sheet.", "error");
        this.stopped = true;
        return;
      }
      if (e.code === 1000 && e.reason === "session ended") {
        toast("Session ended on the server", "error");
        this.stopped = true;
        storeSession(null);
        return;
      }
      const delay = Math.min(15000, 500 * 2 ** this.retry++);
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    };
    ws.onerror = () => ws.close();
  }

  private async onMessage(msg: ServerMessage): Promise<void> {
    switch (msg.t) {
      case "welcome": {
        this.retry = 0;
        this.setStatus("online");
        this.pingTimer = setInterval(() => this.ws?.send(JSON.stringify({ t: "ping" })), 25000);
        const prevRev = this.knownRev;
        const localHasContent = app.doc.objects.size > 0;
        // Edits made offline must never be silently overwritten by the server
        // scene (or silently diverge from it): let the user choose.
        if (this.localDirty) {
          this.localDirty = false;
          this.offlineToastShown = false;
          this.knownRev = msg.rev;
          if (msg.hasDocument && msg.rev > 0) {
            const useSession = await choiceDialog({
              title: "You edited while offline",
              body: "Keep your offline edits, or use the session scene? The other version is replaced.",
              choices: [
                { id: "mine", label: "Keep mine" },
                { id: "session", label: "Use session scene" },
              ],
            });
            if (useSession === "session") await this.download();
            else await this.uploadDocument(msg.rev);
          } else {
            await this.uploadDocument(msg.rev);
          }
          return;
        }
        // Reconnect with a rev gap : server moved while we were away — take its
        // document instead of sitting on a stale scene until the next op arrives.
        if (prevRev > 0 && msg.rev !== prevRev && msg.hasDocument) {
          await this.download();
          return;
        }
        this.knownRev = msg.rev;
        if (msg.hasDocument && msg.rev > 0) {
          const useSession = !localHasContent || (await choiceDialog({ title: "Session scene", body: "This session already has a scene.", choices: [{ id: "mine", label: "Keep mine" }, { id: "session", label: "Use session scene", kind: "primary" }] })) === "session";
          if (useSession) {
            await this.download();
          } else {
            // Keep mine means overwrite the session scene as it stands now:
            // base the upload on the server's current rev. Basing it on
            // prevRev (0 on first connect) always 409s and the 409 handler
            // then downloads the session scene over the local one -- the
            // exact opposite of the choice the user just made.
            await this.uploadDocument(msg.rev);
          }
        } else if (localHasContent) {
          await this.uploadDocument(msg.rev);
        }
        return;
      }
      case "applied": {
        if (msg.id && this.pending.delete(msg.id)) {
          this.knownRev = msg.rev;
          return;
        }
        // Never apply a remote op over a live gesture's dirty mesh/layer :
        // the gesture restores its snapshot at end(), which would erase the remote
        // change. Defer to a full re-download after the gesture instead.
        if (app.activeDrag) {
          this.deferredDownload = true;
          return;
        }
        if (msg.rev !== this.knownRev + 1) return void (await this.download());
        this.knownRev = msg.rev;
        const op = msg.op;
        const ok = op.kind === "cmd" ? app.doc.execute(op.cmd).ok : op.kind === "batch" ? app.doc.executeBatch(op.cmds).ok : op.kind === "undo" ? app.doc.undo() : app.doc.redo();
        if (!ok) return void (await this.download());
        validateSelection();
        emit();
        return;
      }
      case "reload":
        if (app.activeDrag) {
          this.deferredDownload = true;
          return;
        }
        if (msg.rev > this.knownRev) await this.download();
        return;
      case "error":
        if (msg.id) this.pending.delete(msg.id);
        // The 4002 close handler explains version mismatch in plain words.
        if (msg.code !== "version") toast(`Session: ${msg.message}`, "error");
        // "invalid" too: a command the server schema rejects (e.g. an older
        // Worker) was already applied locally, so resync from the server
        // instead of silently diverging until the next download.
        if (msg.code === "rejected" || msg.code === "invalid") await this.download();
        return;
      case "pong":
        return;
      case "view": {
        try {
          if (!viewHandler) throw new Error("view handler not ready");
          const result = await viewHandler(msg.action, msg.params);
          this.ws?.send(JSON.stringify({ t: "viewResult", id: msg.id, ok: true, result }));
        } catch (e) {
          // Protocol caps error at 500 chars; an over-long error would be
          // rejected by the server and leave the agent hanging until timeout.
          const error = (e instanceof Error ? e.message : String(e)).slice(0, 500);
          this.ws?.send(JSON.stringify({ t: "viewResult", id: msg.id, ok: false, error }));
        }
        return;
      }
    }
  }

  sendOp(op: Operation): void {
    if (this.ws?.readyState !== WebSocket.OPEN || this.status !== "online") {
      this.localDirty = true;
      if (!this.offlineToastShown) {
        this.offlineToastShown = true;
        toast("You're offline — edits are kept on this phone and will sync when the session reconnects.", "error");
      }
      return;
    }
    const id = `c${this.nextOpId++}`;
    this.pending.add(id);
    this.ws.send(JSON.stringify({ t: "op", id, op }));
  }

  async uploadDocument(expectedRev: number = this.knownRev): Promise<void> {
    if (this.status !== "online") {
      this.localDirty = true; // whole-document change while offline: resolve on reconnect
      return;
    }
    try {
      const res = await fetchTimeout(this.session.documentUrl, {
        method: "PUT",
        headers: { ...this.auth(), "If-Match": String(expectedRev), "X-Facet-Rev": String(expectedRev) },
        body: app.doc.serialize(),
      }, 30_000);
      if (res.status === 409) {
        toast("Session scene changed on the server; loaded the newer version", "error");
        await this.download();
        return;
      }
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      this.knownRev = ((await res.json()) as { rev: number }).rev;
      app.doc.resetHistory(); // DO clears its undo stack on PUT; keep parity 
      this.pending.clear();
    } catch (e) {
      toast(`Upload failed: ${e instanceof Error ? e.message : e}`, "error");
    }
  }

  private download(): Promise<void> {
    this.downloading ??= (async () => {
      try {
        const res = await fetchTimeout(this.session.documentUrl, { headers: this.auth() }, 30_000);
        if (res.status === 404) return;
        if (!res.ok) throw new Error(`Server returned ${res.status}`);
        const rev = Number(res.headers.get("X-Facet-Rev") ?? this.knownRev);
        const hadUndo = app.doc.canUndo && app.doc.objects.size > 0;
        app.doc.load(await res.text());
        if (hadUndo) toast("Scene replaced from the session — Undo history was cleared");
        app.doc.resetHistory(); // stale undo closures must not apply to the new doc 
        this.knownRev = rev;
        this.pending.clear();
        validateSelection();
        emit();
      } catch (e) {
        toast(`Sync failed: ${e instanceof Error ? e.message : e}`, "error");
      } finally {
        this.downloading = null;
      }
    })();
    return this.downloading;
  }
}
