// End-to-end smoke test against a running Worker:
//   pnpm --filter @facet/mcp-worker dev        (in one terminal)
//   BASE_URL=http://127.0.0.1:8787 node workers/mcp/scripts/e2e.mjs
// Exercises: session creation, MCP (initialize / tools), the app WebSocket, shared edits in both
// directions, document upload/download, auth failures. Needs Node 22+ (global fetch and WebSocket).

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8787";
let failures = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${extra}`}`);
  if (!ok) failures++;
};

const rpc = async (session, method, params, id = 1, token = session.agentToken) =>
  fetch(session.mcpUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
const tool = async (session, name, args) => {
  const res = await rpc(session, "tools/call", { name, arguments: args });
  const body = await res.json();
  const text = body.result?.content?.[0]?.text;
  return { isError: !!body.result?.isError, text, data: (() => { try { return JSON.parse(text); } catch { return text; } })(), body };
};

class AppSocket {
  constructor(session) {
    this.messages = [];
    this.waiters = [];
    this.ws = new WebSocket(session.wsUrl);
    this.opened = new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = (e) => reject(new Error("websocket error"));
    });
    this.closed = new Promise((resolve) => (this.ws.onclose = (e) => resolve(e.code)));
    this.ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      this.messages.push(msg);
      this.waiters = this.waiters.filter((w) => !w(msg));
    };
  }
  send(m) { this.ws.send(JSON.stringify(m)); }
  next(pred, ms = 4000) {
    const hit = this.messages.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timeout waiting for message")), ms);
      this.waiters.push((m) => (pred(m) ? (clearTimeout(t), resolve(m), true) : false));
    });
  }
}

// ---------------------------------------------------------------- session
const created = await fetch(`${BASE}/api/sessions`, { method: "POST" });
check("create session -> 201", created.status === 201, String(created.status));
const session = await created.json();
check("session has urls and distinct tokens", !!session.mcpUrl && !!session.wsUrl && session.appToken !== session.agentToken);

// ---------------------------------------------------------------- MCP basics
let res = await rpc(session, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } });
let body = await res.json();
check("initialize", res.status === 200 && body.result?.serverInfo?.name === "facet" && body.result.protocolVersion === "2025-06-18");
res = await fetch(session.mcpUrl, { method: "POST", headers: { Authorization: `Bearer ${session.agentToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
check("notification -> 202", res.status === 202, String(res.status));
res = await rpc(session, "tools/list", {});
body = await res.json();
check("tools/list has tools", body.result?.tools?.length >= 25 && body.result.tools.some((t) => t.name === "facet_add_object"), JSON.stringify(body).slice(0, 200));

// ---------------------------------------------------------------- auth
res = await rpc(session, "tools/list", {}, 2, "wrong-token");
check("bad agent token -> 401", res.status === 401, String(res.status));
res = await rpc(session, "tools/list", {}, 3, session.appToken);
check("app token cannot use MCP", res.status === 401, String(res.status));
res = await fetch(session.documentUrl, { headers: { Authorization: `Bearer ${session.agentToken}` } });
check("agent token cannot read document endpoint", res.status === 401, String(res.status));
res = await fetch(session.mcpUrl.replace(/.$/, (c) => (c === "A" ? "B" : "A")), { method: "POST", headers: { Authorization: `Bearer ${session.agentToken}` }, body: "{}" });
check("forged session id -> 404", res.status === 404, String(res.status));
res = await fetch(`${session.mcpUrl}?token=${session.agentToken}`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }) });
check("token in query string rejected", res.status === 401, String(res.status));
res = await fetch(session.mcpUrl, { method: "POST", headers: { Authorization: `Bearer ${session.agentToken}`, Origin: "https://evil.example", "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping" }) });
check("browser Origin on /mcp -> 403", res.status === 403, String(res.status));
res = await fetch(session.mcpUrl, { headers: { Authorization: `Bearer ${session.agentToken}` } });
check("GET /mcp -> 405", res.status === 405, String(res.status));

// ---------------------------------------------------------------- app socket
const app = new AppSocket(session);
await app.opened;
app.send({ t: "hello", v: 1, token: session.appToken });
const welcome = await app.next((m) => m.t === "welcome");
check("welcome (no document yet)", welcome.rev === 0 && welcome.hasDocument === false, JSON.stringify(welcome));

// agent edits -> app receives
let r = await tool(session, "facet_add_object", { primitive: "cube", size: 2, name: "AgentCube" });
check("agent adds cube", !r.isError && r.data.id === "o1", r.text);
const applied = await app.next((m) => m.t === "applied" && m.op.cmd?.type === "object.add");
check("app receives agent op with origin=agent and rev=1", applied.origin === "agent" && applied.rev === 1, JSON.stringify(applied));

// app edits -> agent sees them
app.send({ t: "op", id: "c1", op: { kind: "cmd", cmd: { type: "object.transform", id: "o1", position: [5, 0, 0] } } });
const echoed = await app.next((m) => m.t === "applied" && m.id === "c1");
check("app op echoed with its id, origin=app, rev=2", echoed.origin === "app" && echoed.rev === 2, JSON.stringify(echoed));
r = await tool(session, "facet_get_scene", {});
check("agent sees app's transform", r.data.objects?.[0]?.position?.[0] === 5, r.text);

// agent operations on real geometry
r = await tool(session, "facet_extrude_faces", { id: "o1", faces: [4], distance: 1 });
check("extrude returns selectFaces", !r.isError && Array.isArray(r.data.selectFaces), r.text);
r = await tool(session, "facet_get_mesh", { id: "o1", maxFaces: 3 });
check("get_mesh truncates", r.data.faceCount === 10 && r.data.faces.length === 3 && r.data.truncated === true, r.text);
r = await tool(session, "facet_extrude_faces", { id: "o1", faces: [99], distance: 1 });
check("bad face -> isError result (not a protocol error)", r.isError && /out of range|invalid face/i.test(r.text), r.text);
r = await tool(session, "facet_extrude_faces", { id: "o1", faces: [] });
check("invalid arguments -> isError", r.isError && /Invalid arguments/.test(r.text), r.text);
res = await rpc(session, "tools/call", { name: "facet_nope", arguments: {} });
body = await res.json();
check("unknown tool -> JSON-RPC error", body.error?.code === -32602, JSON.stringify(body));

// app sends an invalid op -> error to that socket only
app.send({ t: "op", id: "bad1", op: { kind: "cmd", cmd: { type: "mesh.extrude", id: "nope", faces: [0], distance: 1 } } });
const err = await app.next((m) => m.t === "error" && m.id === "bad1");
check("rejected app op reports error with id", err.code === "rejected", JSON.stringify(err));

// undo through the agent is broadcast
r = await tool(session, "facet_undo", {});
const undone = await app.next((m) => m.t === "applied" && m.op.kind === "undo");
check("agent undo broadcast", !r.isError && undone.origin === "agent");

// import + export
r = await tool(session, "facet_import_obj", { text: "o Tri\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n", name: "Tri" });
check("import OBJ", !r.isError && r.data.ids?.length === 1, r.text);
const reload = await app.next((m) => m.t === "reload");
check("import triggers reload", reload.rev > 0);
r = await tool(session, "facet_export", { format: "obj" });
check("export OBJ", !r.isError && r.data.files?.[0]?.name.endsWith(".obj") && /^v /m.test(r.data.files[0].data), String(r.text).slice(0, 200));
r = await tool(session, "facet_export", { format: "glb" });
check("export GLB as base64", !r.isError && r.data.files?.[0]?.encoding === "base64");

// animation through MCP
r = await tool(session, "facet_get_scene", {});
const animTarget = r.data.objects[0].id;
r = await tool(session, "facet_create_clip", { name: "Slide", duration: 2, fps: 10 });
check("create clip", !r.isError && r.data.id, r.text);
const clipId = r.data.id;
await tool(session, "facet_set_keyframe", { clipId, objectId: animTarget, channel: "position", time: 0, value: [0, 0, 0] });
r = await tool(session, "facet_set_keyframe", { clipId, objectId: animTarget, channel: "position", time: 2, value: [4, 0, 0], interp: "linear" });
check("set keyframes", !r.isError, r.text);
r = await tool(session, "facet_get_animation", { clipId, time: 1 });
check("sampled pose at 1s", !r.isError && r.data.pose?.[animTarget]?.position?.[0] === 2, r.text?.slice?.(0, 200));
r = await tool(session, "facet_set_time", { clipId, time: 1 });
check("set_time moves the object", !r.isError, r.text);
r = await tool(session, "facet_get_scene", {});
check("scene shows animated pose", r.data.objects[0].position[0] === 2, JSON.stringify(r.data.objects[0].position));
r = await tool(session, "facet_export", { format: "glb", clipId });
check("export animated GLB", !r.isError && r.data.files?.[0]?.encoding === "base64", String(r.text).slice(0, 200));
r = await tool(session, "facet_get_animation", { clipId: "c999" });
check("unknown clip is a clean error", r.isError === true);

// ---------------------------------------------------------------- document transfer
res = await fetch(session.documentUrl, { headers: { Authorization: `Bearer ${session.appToken}` } });
const rev = Number(res.headers.get("X-Facet-Rev"));
const docText = await res.text();
check("GET document", res.status === 200 && JSON.parse(docText).format === "facet" && rev > 0, String(res.status));
res = await fetch(session.documentUrl, { method: "PUT", headers: { Authorization: `Bearer ${session.appToken}` }, body: "not json" });
check("PUT garbage -> 400", res.status === 400, String(res.status));
res = await fetch(session.documentUrl, { method: "PUT", headers: { Authorization: `Bearer ${session.appToken}` }, body: docText });
const put = await res.json();
check("PUT document returns new rev", res.status === 200 && put.rev === rev + 1, JSON.stringify(put));

// ---------------------------------------------------------------- socket auth
const stranger = new AppSocket(session);
await stranger.opened;
stranger.send({ t: "hello", v: 1, token: "x".repeat(40) });
check("socket with wrong token is closed (4001)", (await stranger.closed) === 4001);
const silent = new AppSocket(session);
await silent.opened;
silent.send({ t: "ping" });
check("unauthenticated socket is closed (4001)", (await silent.closed) === 4001);

// ---------------------------------------------------------------- rotate + end
res = await fetch(`${BASE}/api/sessions/${session.sessionId}/rotate`, { method: "POST", headers: { Authorization: `Bearer ${session.appToken}` } });
const rotated = await res.json();
check("rotate agent token", res.status === 200 && !!rotated.agentToken);
res = await rpc(session, "ping", {}, 5, session.agentToken);
check("old agent token revoked", res.status === 401, String(res.status));
res = await rpc(session, "ping", {}, 6, rotated.agentToken);
check("new agent token works", res.status === 200, String(res.status));

res = await fetch(`${BASE}/api/sessions/${session.sessionId}`, { method: "DELETE", headers: { Authorization: `Bearer ${session.appToken}` } });
check("end session", res.status === 200, String(res.status));
check("app socket closed by end", (await app.closed) === 1000);
res = await rpc(session, "ping", {}, 7, rotated.agentToken);
check("ended session -> 404", res.status === 404, String(res.status));

console.log(failures === 0 ? "\nALL PASSED" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
