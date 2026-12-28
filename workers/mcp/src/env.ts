export interface Env {
  SESSIONS: DurableObjectNamespace;
  RATE_LIMITER: DurableObjectNamespace;
  /** Secret used to sign session ids. Set with `wrangler secret put SESSION_SECRET`. */
  SESSION_SECRET: string;
  /**
   * Optional owner secret: when set, POST /api/sessions also requires the
   * X-Facet-Mint-Secret header, so knowing the Worker URL is not enough to
   * mint sessions and burn the owner's free-tier quota (release gate 1.3.0).
   * Unset = previous behaviour (per-IP + global caps only).
   */
  MINT_SECRET?: string;
}

export const LIMITS = {
  /** Largest document accepted by PUT /document, in characters. */
  maxDocumentChars: 25_000_000,
  /** Largest MCP request body, in characters. */
  maxMcpBodyChars: 12_000_000,
  /** Largest WebSocket text frame. */
  maxSocketMessageChars: 2_000_000, // viewResult screenshots (JPEG data URL) travel this way
  /** Sessions that see no traffic for this long are deleted. */
  sessionIdleTtlMs: 3 * 24 * 3_600_000,
  /** Delay between a change and writing it to storage. */
  persistDelayMs: 4_000,
  /** WebSockets that have not sent a valid `hello` by then are closed. */
  helloTimeoutMs: 30_000,
  /** New sessions allowed per IP per window. */
  sessionsPerIpPerHour: 20,
  /** Hard ceiling on new sessions per Worker per day, all IPs combined. */
  sessionsGlobalPerDay: 500,
  /** App-channel operations (PUT document / WS ops) per session per minute. */
  appOpsPerMinute: 1_200,
  /** Failed auth attempts per session per minute before 429. */
  authFailuresPerMinute: 60,
  /** Simultaneous app WebSockets per session. */
  maxSocketsPerSession: 8,
  /** MCP tool calls allowed per session per fixed window (facet_batch counts per command; the number is quoted in its tool description). */
  mcpToolCallsPerMinute: 150,
  mcpRateWindowMs: 60_000,
  /** Idempotency keys remembered per session (TTL lives in @facet/protocol IDEMPOTENCY_TTL_MS). */
  idempotencyMaxEntries: 128,
  /** Document chunk size in storage (stays well under the 2 MiB value limit even for UTF-8). */
  chunkChars: 500_000,
  /** Snapshots per session, and their total size in characters (chunked like the document). */
  snapshotMaxCount: 20,
  snapshotTotalChars: 50_000_000,
} as const;
