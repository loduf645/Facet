import type { CreateSessionResponse } from "@facet/protocol";
import { makeSessionId, randomToken, safeEqual, sha256Hex, verifySessionId } from "./crypto";
import { LIMITS, type Env } from "./env";
import { isAllowedSessionOrigin } from "./origin";

export { SessionDO } from "./session";
export { RateLimiter } from "./ratelimit";

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, Accept, If-Match, X-Facet-Rev, X-Facet-Mint-Secret",
  "Access-Control-Expose-Headers": "X-Facet-Rev",
  "Access-Control-Max-Age": "86400",
};

function withCors(res: Response): Response {
  if (res.status === 101) return res; // WebSocket handshake: leave untouched
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
  return out;
}

const json = (body: unknown, status = 200, headers: HeadersInit = {}) => Response.json(body, { status, headers });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    try {
      return withCors(await route(request, env));
    } catch (e) {
      console.error("unhandled error", e instanceof Error ? e.message : "unknown error");
      return withCors(json({ error: "Internal error" }, 500));
    }
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (path === "/" || path === "/health") {
    return json({ name: "facet-mcp", ok: true, docs: "Create a session from the Facet app (POST /api/sessions), then add its MCP URL to your AI client." });
  }
  if (!env.SESSION_SECRET) return json({ error: "Server is not configured (missing SESSION_SECRET)" }, 500);

  if (path === "/api/sessions" && request.method === "POST") return createSession(request, env);

  // /api/sessions/:sid/(ws|document|rotate)   and   DELETE /api/sessions/:sid
  let m = /^\/api\/sessions\/([^/]+)(?:\/(ws|document|rotate))?$/.exec(path);
  if (m) {
    const [, sid, sub] = m;
    const target = sub ? `/${sub}` : "/end";
    if (!sub && request.method !== "DELETE") return json({ error: "Not found" }, 404);
    return forward(request, env, sid, target);
  }

  // /mcp/:sid
  m = /^\/mcp\/([^/]+)$/.exec(path);
  if (m) return forward(request, env, m[1], "/mcp");

  return json({ error: "Not found" }, 404);
}

async function forward(request: Request, env: Env, sessionId: string, internalPath: string): Promise<Response> {
  if (!(await verifySessionId(env.SESSION_SECRET, sessionId))) return json({ error: "Session not found" }, 404);
  const stub = env.SESSIONS.get(env.SESSIONS.idFromName(sessionId));
  const target = new URL(request.url);
  target.pathname = internalPath;
  return stub.fetch(new Request(target, request));
}

async function createSession(request: Request, env: Env): Promise<Response> {
  // Reject foreign browser origins before spending rate-limit budget (audit 7.9).
  // The app (Capacitor WebView: https://localhost / capacitor://localhost) and
  // non-browser clients without an Origin header pass; see origin.ts.
  if (!isAllowedSessionOrigin(request.headers.get("Origin"))) {
    return json({ error: "Sessions can only be created from the Facet app" }, 403);
  }
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const limiter = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(ip));
  const verdict = (await (
    await limiter.fetch(`https://limiter/?limit=${LIMITS.sessionsPerIpPerHour}&windowMs=3600000`)
  ).json()) as { allowed: boolean; retryAfterSeconds: number };
  if (!verdict.allowed) {
    return json({ error: "Too many sessions created, try again later" }, 429, { "Retry-After": String(verdict.retryAfterSeconds) });
  }
  if (env.MINT_SECRET) {
    const given = request.headers.get("X-Facet-Mint-Secret") ?? "";
    if (!safeEqual(await sha256Hex(given), await sha256Hex(env.MINT_SECRET))) {
      return json({ error: "This server requires its owner secret to create a session" }, 401);
    }
  }
  // Global ceiling: rotating IPs must not mint unbounded sessions/DOs.
  const global = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName("__global_mint__"));
  const globalVerdict = (await (
    await global.fetch(`https://limiter/?limit=${LIMITS.sessionsGlobalPerDay}&windowMs=86400000`)
  ).json()) as { allowed: boolean; retryAfterSeconds: number };
  if (!globalVerdict.allowed) {
    return json({ error: "This server has reached its daily session limit, try again later" }, 429, { "Retry-After": String(globalVerdict.retryAfterSeconds) });
  }

  const sessionId = await makeSessionId(env.SESSION_SECRET);
  const appToken = randomToken(32);
  const agentToken = randomToken(32);
  const stub = env.SESSIONS.get(env.SESSIONS.idFromName(sessionId));
  const init = await stub.fetch("https://session/init", {
    method: "POST",
    body: JSON.stringify({ appHash: await sha256Hex(appToken), agentHash: await sha256Hex(agentToken) }),
  });
  if (!init.ok) return json({ error: "Could not create session" }, 500);

  const origin = new URL(request.url).origin;
  const body: CreateSessionResponse = {
    sessionId,
    appToken,
    agentToken,
    mcpUrl: `${origin}/mcp/${sessionId}`,
    wsUrl: `${origin.replace(/^http/, "ws")}/api/sessions/${sessionId}/ws`,
    documentUrl: `${origin}/api/sessions/${sessionId}/document`,
  };
  return json(body, 201);
}
