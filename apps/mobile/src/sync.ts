import { PROTOCOL_VERSION, type CreateSessionResponse, type Operation, type ServerMessage } from "@facet/protocol";
import { app, emit, onDragEnd, resetTransientState, select, toast, validateSelection } from "./state";
import { backupCurrentScene } from "./files";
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

/** Shape check: a wrong URL answering JSON 200 must not store a broken
 *  session that crashes connect() on every launch (audit final). */
export function isValidStoredSession(v: unknown): v is StoredSession {
  if (!v || typeof v !== "object") return false;
  const s = v as Record<string, unknown>;
  return ["sessionId", "appToken", "agentToken", "mcpUrl", "wsUrl", "documentUrl", "baseUrl"]
    .every((k) => typeof s[k] === "string" && (s[k] as string).length > 0);
}

export function loadStoredSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isValidStoredSession(parsed)) {
      storeSession(null); // forget the broken copy instead of crashing forever
      return null;
    }
    return parsed;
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

export async function createSession(baseUrl: string, mintSecret = ""): Promise<StoredSession> {
  const base = baseUrl.trim().replace(/\/+$/, "");
  // Android blocks cleartext; only allow http for local development servers.
  if (!/^https:\/\//.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) {
    throw new Error("Server URL must start with https://");
  }
  const res = await fetchTimeout(`${base}/api/sessions`, {
    method: "POST",
    headers: mintSecret ? { "X-Facet-Mint-Secret": mintSecret } : undefined,
  });
  if (!res.ok) throw new Error(
    res.status === 429 ? "Too many sessions, try again later"
    : res.status === 401 ? "This server needs its owner secret — check the secret field below"
    : `Server returned ${res.status} — check that this is your Facet MCP server URL`,
  );
  let data: CreateSessionResponse;
  try {
    data = (await res.json()) as CreateSessionResponse;
  } catch {
    throw new Error("That URL did not answer like a Facet MCP server — check the URL");
  }
  const session = { ...data, baseUrl: base };
  if (!isValidStoredSession(session)) {
    throw new Error("That URL did not answer like a Facet MCP server — check the URL");
  }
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
  /** A download requested while one was in flight: run once more after it,
   *  instead of coalescing the newer revision away. */
  private downloadQueued = false;
  private downloadBackupQueued = false;
  /** User dismissed the scene-choice dialog: sync pauses (nothing uploads
   *  or downloads) until they choose. Dismissing must never mean "keep mine". */
  private choicePaused = false;
  private askingChoice = false;
  /** Remote change arrived mid-gesture: re-download once the gesture ends . */
  private deferredDownload = false;
  /** Edits made while offline: never silently dropped or overwritten on reconnect. */
  private localDirty = false;
  private offlineToastShown = false;

  private offDragEnd: () => void;
  constructor(readonly session: StoredSession) {
    this.offDragEnd = onDragEnd(() => {
      if (this.stopped || !this.deferredDownload) return;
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
    this.offDragEnd();
    this.deferredDownload = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.ws?.close(1000, "client closed");
    this.ws = null;
    this.setStatus("offline");
  }

  /**
   * Ends the session on the server and forgets it on this device.
   * Returns false when the server did not confirm: the stored session (and
   * the agent token the user believes revoked) must not be forgotten while
   * it may still be live. 404 means it is already gone: that is success.
   */
  async end(): Promise<boolean> {
    try {
      const res = await fetchTimeout(`${this.session.baseUrl}/api/sessions/${this.session.sessionId}`, { method: "DELETE", headers: this.auth() });
      if (!res.ok && res.status !== 404) throw new Error(`Server returned ${res.status}`);
    } catch (e) {
      toast(`Could not end the session (${e instanceof Error ? e.message : e}). It is still active — try again when the connection is back.`, "error");
      return false;
    }
    this.stop();
    storeSession(null);
    return true;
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
      // Ops sent but never acked may not have reached the server. Mark
      // local edits dirty so reconnect offers the scene choice instead of
      // silently diverging and later downloading over them (audit 1.2.0).
      if (this.pending.size > 0) {
        this.pending.clear();
        this.localDirty = true;
      }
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
        app.transientPose = false; // reconnect: no preview is running anymore
        this.retry = 0;
        this.setStatus("online");
        this.pingTimer = setInterval(() => this.ws?.send(JSON.stringify({ t: "ping" })), 25000);
        const prevRev = this.knownRev;
        const localHasContent = app.doc.objects.size > 0;
        // Edits made offline must never be silently overwritten by the server
        // scene (or silently diverge from it): let the user choose.
        if (this.localDirty) {
          this.offlineToastShown = false;
          this.knownRev = msg.rev;
          if (msg.hasDocument && msg.rev > 0) await this.askSceneChoice(msg.rev, true);
          else {
            this.localDirty = false;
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
        if (prevRev > 0 && msg.rev === prevRev) return; // plain reconnect, no divergence, no dialog
        this.knownRev = msg.rev;
        if (msg.hasDocument && msg.rev > 0) {
          if (!localHasContent) await this.download();
          // Keep mine (inside askSceneChoice) bases the upload on the
          // server's current rev: basing it on prevRev (0 on first connect)
          // always 409s and the 409 handler would then download the session
          // scene over the local one -- the exact opposite of the choice.
          else await this.askSceneChoice(msg.rev, false);
        } else if (localHasContent) {
          await this.uploadDocument(msg.rev);
        }
        return;
      }
      case "applied": {
        if (this.choicePaused) {
          this.deferredDownload = true;
          return;
        }
        if (msg.id && this.pending.delete(msg.id)) {
          this.knownRev = msg.rev;
          if (msg.persisted === false) {
            this.localDirty = true;
            toast("Session storage write failed; your edit is kept on this phone and the server is retrying.", "error");
          }
          return;
        }
        if (msg.transient) {
          // Preview pose: apply without touching rev (no persist server-side).
          const op = msg.op;
          if (op.kind === "cmd" && op.cmd.type === "anim.setTime") {
            app.transientPose = op.cmd.time !== 0;
            if (!app.doc.execute(op.cmd).ok) await this.download();
          }
          validateSelection();
          emit();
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
        if (this.choicePaused) {
          this.deferredDownload = true;
          return;
        }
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
        if (msg.code === "rejected" || msg.code === "invalid" || msg.code === "rate") await this.download();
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
    if (this.choicePaused) {
      // Paused on the scene choice: keep edits local, send nothing that
      // could overwrite the session scene before the user decides.
      this.localDirty = true;
      return;
    }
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
    const pendingAtStart = new Set(this.pending);
    if (this.choicePaused) {
      // Paused on the scene choice: a whole-document change (Open/New)
      // must not overwrite the session scene before the user decides.
      this.localDirty = true;
      return;
    }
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
        toast("Session scene changed on the server; loading the newer version (your scene is backed up first)", "error");
        await this.download({ backup: true });
        return;
      }
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      const ack = (await res.json()) as { rev: number; persisted?: boolean };
      this.knownRev = ack.rev;
      app.doc.resetHistory(); // DO clears its undo stack on PUT; keep parity
      for (const id of pendingAtStart) this.pending.delete(id); // ops sent mid-PUT stay pending
      if (ack.persisted !== false) this.localDirty = false;
      if (ack.persisted === false) {
        // Server holds the scene in memory only: stay dirty so reconnect
        // asks instead of silently downloading an older stored scene.
        this.localDirty = true;
        toast("Session storage write failed; your scene is kept on this phone and the server is retrying.", "error");
      }
    } catch (e) {
      // A failed upload diverges phone and session: mark it dirty so the
      // reconnect choice appears instead of a later download silently
      // replacing the scene that never made it to the server.
      this.localDirty = true;
      toast(`Upload failed: ${e instanceof Error ? e.message : e}. Your scene stays on this phone; you will be asked before anything replaces it.`, "error");
    }
  }

  /**
   * The keep-mine / use-session choice. Dismissing the dialog (tap outside,
   * Escape) pauses sync and asks again from the toast: it must never fall
   * through to uploading the local scene over the session's.
   */
  private async askSceneChoice(rev: number, offline: boolean): Promise<void> {
    if (this.askingChoice) return;
    this.askingChoice = true;
    this.choicePaused = true; // agent ops must not land while the user decides
    try {
      const choice = await choiceDialog({
        title: offline ? "You edited while offline" : "Session scene",
        body: offline
          ? "Keep your offline edits, or use the session scene? The other version is replaced (the replaced scene is backed up first)."
          : "This session already has a scene. Keep yours, or use the session scene? The replaced scene is backed up first.",
        choices: [
          { id: "mine", label: "Keep mine" },
          { id: "session", label: "Use session scene", kind: "primary" },
        ],
      });
      if (choice === null) {
        this.choicePaused = true;
        this.localDirty = true;
        toast("Sync paused — nothing was overwritten. Choose which scene to keep when you are ready.", "error", {
          actionLabel: "Choose now",
          durationMs: 10_000,
          onAction: () => void this.askSceneChoice(rev, offline),
        });
        return;
      }
      this.choicePaused = false;
      this.localDirty = false;
      this.deferredDownload = false;
      if (choice === "session") await this.download({ backup: true });
      else await this.uploadDocument(rev);
    } finally {
      this.askingChoice = false;
    }
  }

  private download(opts?: { backup?: boolean }): Promise<void> {
    if (this.choicePaused) {
      this.deferredDownload = true;
      return Promise.resolve();
    }
    if (this.downloading) {
      // Coalescing used to swallow the newer revision entirely: queue one
      // more pass so the phone cannot sit on a stale scene believing it synced.
      this.downloadQueued = true;
      if (opts?.backup) this.downloadBackupQueued = true;
      return this.downloading;
    }
    this.downloading = (async () => {
      try {
        let backup = opts?.backup ?? false;
        for (;;) {
          this.downloadQueued = false;
          this.downloadBackupQueued = false;
          await this.downloadOnce(backup);
          if (!this.downloadQueued) break;
          backup = this.downloadBackupQueued;
        }
      } finally {
        this.downloading = null;
      }
    })();
    return this.downloading;
  }

  private async downloadOnce(backupWanted: boolean): Promise<void> {
    const pendingAtStart = new Set(this.pending);
    try {
      const startVersion = app.doc.version;
      const res = await fetchTimeout(this.session.documentUrl, { headers: this.auth() }, 30_000);
      if (res.status === 404) return;
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      const rev = Number(res.headers.get("X-Facet-Rev") ?? this.knownRev);
      const text = await res.text();
      if (this.knownRev > 0 && rev < this.knownRev) {
        // The server went backwards (e.g. it lost un-persisted ops): loading
        // its older scene would erase newer work on this phone too.
        this.localDirty = true;
        toast("The session scene is older than this phone's copy, so it was not loaded. Your work is safe here.", "error", {
          actionLabel: "Upload mine",
          durationMs: 10_000,
          onAction: () => void this.uploadDocument(rev),
        });
        return;
      }
      const editedDuringFetch = app.doc.version !== startVersion;
      if ((backupWanted || editedDuringFetch || this.localDirty) && app.doc.objects.size > 0) {
        // Wholesale replacement gets the same safety net as Open/New. Only
        // when local work is actually at stake, so routine agent reloads do
        // not churn the single backup slot over a good Open/New backup.
        if (!(await backupCurrentScene())) {
          this.localDirty = true;
          toast("Could not back up your current scene, so the session scene was not loaded. Free some storage, then reopen the AI agent sheet.", "error");
          return;
        }
      }
      const hadUndo = app.doc.canUndo && app.doc.objects.size > 0;
      const backedUp = (backupWanted || editedDuringFetch || this.localDirty) && app.doc.objects.size > 0;
      app.doc.load(text);
      this.localDirty = false;
      if (hadUndo) toast(backedUp ? "Scene replaced from the session — Undo history was cleared. Previous scene: Menu → Restore previous scene." : "Scene replaced from the session — Undo history was cleared.");
      app.doc.resetHistory(); // stale undo closures must not apply to the new doc
      this.knownRev = rev;
      for (const id of pendingAtStart) this.pending.delete(id);
      if (backupWanted) {
        select(null);
        resetTransientState(true);
      } else {
        resetTransientState(false);
      }
      emit();
    } catch (e) {
      toast(`Sync failed: ${e instanceof Error ? e.message : e}`, "error");
    }
  }
}
