import { z } from "zod";
import { commandSchema } from "./commands";

/**
 * Wire protocol between the Facet app and the MCP Worker's session Durable Object.
 *
 * - Small, frequent messages (operations) travel over a WebSocket as JSON text frames.
 * - The whole document (which can hold megabytes of texture data) travels over plain HTTPS:
 *   `PUT/GET /api/sessions/:sid/document`.
 *
 * The Durable Object is the single writer. Every change, from the app or from an AI agent, is
 * applied there, gets the next revision number and is broadcast to every connected client, which
 * replays it locally. Because `FacetDocument.execute` is deterministic, all copies stay equal.
 *
 * Client rules:
 *  - Apply your own operations immediately (optimistic) and tag them with an `id`; ignore the
 *    echoed `applied` message that carries one of your pending ids (but still advance `rev`).
 *  - Apply `applied` messages from others in order. If `rev` is not exactly `knownRev + 1`,
 *    or you receive `reload` with a newer rev, re-download the document.
 *  - After any change that is not a protocol command (import, open file, new project), upload the
 *    document with PUT and remember the returned rev.
 */
export const PROTOCOL_VERSION = 2;

export const operationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cmd"), cmd: commandSchema }),
  z.object({ kind: z.literal("batch"), cmds: z.array(commandSchema).min(1).max(150) }),
  z.object({ kind: z.literal("undo") }),
  z.object({ kind: z.literal("redo") }),
]);
export type Operation = z.infer<typeof operationSchema>;

export const clientMessageSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("hello"), v: z.number().int(), token: z.string().min(16).max(256) }),
  z.object({ t: z.literal("op"), id: z.string().min(1).max(64).optional(), op: operationSchema }),
  z.object({ t: z.literal("ping") }),
  // Answer to a server "view" request (screenshot / camera / selection). The result is
  // opaque to the protocol; for screenshots it carries a JPEG data URL.
  z.object({
    t: z.literal("viewResult"),
    id: z.string().min(1).max(64),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.string().max(500).optional(),
  }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

/** View actions an agent can ask the app to perform (agent vision). */
export type ViewAction = "screenshot" | "setCamera" | "getCamera" | "select" | "getSelection" | "notify" | "ask";

export type ServerMessage =
  | { t: "welcome"; v: number; rev: number; hasDocument: boolean }
  | { t: "applied"; rev: number; op: Operation; origin: "app" | "agent"; id?: string; result?: unknown; transient?: boolean; persisted?: boolean }
  | { t: "reload"; rev: number }
  | { t: "error"; message: string; code?: string; id?: string }
  | { t: "pong" }
  | { t: "view"; id: string; action: ViewAction; params: Record<string, unknown> };

/** Response shape of `POST /api/sessions`. */
export interface CreateSessionResponse {
  sessionId: string;
  /** Secret for the app's own WebSocket and document transfers. Keep it on the device. */
  appToken: string;
  /** Secret to give to an AI client as the MCP bearer token. Rotatable. */
  agentToken: string;
  mcpUrl: string;
  wsUrl: string;
  documentUrl: string;
}
