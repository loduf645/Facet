import { app, onChange, selectedObject } from "./state";
import type { Viewport } from "./viewport";

type Vec3 = [number, number, number];

const AXES: { name: string; dir: Vec3; color: string }[] = [
  { name: "X", dir: [1, 0, 0], color: "#ff7070" },
  { name: "Y", dir: [0, 1, 0], color: "#6ee59a" },
  { name: "Z", dir: [0, 0, 1], color: "#60a5ff" },
];

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: Vec3): Vec3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

/**
 * Viewport HUD overlay: axis gizmo (tap an axis to snap the camera to that
 * view) and a small info readout for the selected object. Pure DOM overlay,
 * so agent screenshots (WebGL canvas) never include it.
 */
export function initHud(vp: Viewport): void {
  const root = document.getElementById("app");
  if (!root || document.getElementById("hud")) return;

  const hud = document.createElement("div");
  hud.id = "hud";
  hud.className = "hud";

  const gizmo = document.createElement("canvas");
  gizmo.className = "gizmo";
  gizmo.width = 132;
  gizmo.height = 132;
  gizmo.setAttribute("role", "button");
  gizmo.setAttribute("aria-label", "Snap camera to axis view");

  const info = document.createElement("div");
  info.className = "hud-info";

  hud.append(gizmo, info);
  root.append(hud);

  // ---- gizmo -------------------------------------------------------------
  let endpoints: { x: number; y: number; axis: (typeof AXES)[number] }[] = [];
  let lastCamKey = "";

  const drawGizmo = () => {
    const { position, target } = vp.getCameraState();
    const key = [...position, ...target].map((n) => n.toFixed(3)).join(",");
    if (key === lastCamKey) return;
    lastCamKey = key;

    const ctx = gizmo.getContext("2d");
    if (!ctx) return;
    const size = gizmo.width;
    const centre = size / 2;
    const radius = size / 2 - 16;
    ctx.clearRect(0, 0, size, size);

    const forward = norm(sub(target, position));
    let right = cross(forward, [0, 1, 0]);
    if (Math.hypot(...right) < 1e-6) right = [1, 0, 0];
    right = norm(right);
    const up = cross(right, forward);

    const projected = AXES.map((axis) => {
      const x = dot(axis.dir, right);
      const y = dot(axis.dir, up);
      const depth = dot(axis.dir, forward);
      return { axis, x: centre + x * radius, y: centre - y * radius, depth };
    }).sort((a, b) => a.depth - b.depth);
    endpoints = projected.map((p) => ({ x: p.x, y: p.y, axis: p.axis }));

    for (const p of projected) {
      const dim = p.depth > 0.35;
      ctx.globalAlpha = dim ? 0.45 : 1;
      ctx.strokeStyle = p.axis.color;
      ctx.fillStyle = p.axis.color;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(centre, centre);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(p.x, p.y, 11, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.fillStyle = "#10131a";
      ctx.font = "600 13px 'Space Grotesk', system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(p.axis.name, p.x, p.y + 0.5);
    }
    ctx.fillStyle = "rgba(238,241,248,.8)";
    ctx.beginPath();
    ctx.arc(centre, centre, 3.5, 0, Math.PI * 2);
    ctx.fill();
  };

  gizmo.addEventListener("click", (e) => {
    const rect = gizmo.getBoundingClientRect();
    const scaleX = gizmo.width / rect.width;
    const scaleY = gizmo.height / rect.height;
    const cx = (e.clientX - rect.left) * scaleX;
    const cy = (e.clientY - rect.top) * scaleY;
    let best: (typeof endpoints)[number] | null = null;
    let bestDist = Infinity;
    for (const p of endpoints) {
      const d = Math.hypot(p.x - cx, p.y - cy);
      if (d < bestDist) {
        bestDist = d;
        best = p;
      }
    }
    if (!best) return;
    const { position, target } = vp.getCameraState();
    const distance = Math.hypot(...sub(position, target)) || 4;
    const dir = best.axis.name === "Y" ? norm([0, 1, 0.001]) : best.axis.dir;
    vp.setCameraState(
      [target[0] + dir[0] * distance, target[1] + dir[1] * distance, target[2] + dir[2] * distance],
      target,
    );
    lastCamKey = "";
    drawGizmo();
  });

  let lastFpsText = "";
  const loop = () => {
    drawGizmo();
    // FPS readout piggybacks the existing HUD loop; viewport.fps() only
    // counts frames the render loop already drew (no extra rendering).
    const fps = vp.fps();
    // ms/frame is the honest number under on-demand rendering (fps tracks
    // input rate); show both while actively rendering.
    const fpsText = fps >= 5 ? ` · ${fps} fps · ${vp.frameMs().toFixed(0)} ms` : "";
    if (fpsText !== lastFpsText && info.style.display !== "none" && info.dataset.base) {
      lastFpsText = fpsText;
      info.textContent = `${info.dataset.base}${fpsText}`;
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);

  // ---- object info ---------------------------------------------------------
  const updateInfo = () => {
    const obj = selectedObject();
    const show = !!obj && (app.mode === "object" || app.mode === "edit" || app.mode === "animate");
    info.style.display = show ? "" : "none";
    if (!show || !obj) return;
    const { min, max } = obj.mesh.bounds();
    const size = [0, 1, 2].map((i) => ((max[i] - min[i]) * Math.abs(obj.scale[i])).toFixed(2));
    const triangles = obj.mesh.faces.reduce((n, f) => n + Math.max(0, f.length - 2), 0);
    info.dataset.base = `${obj.name} · ${triangles} tris · ${obj.mesh.positions.length} verts · ${size[0]}×${size[1]}×${size[2]} m`;
    lastFpsText = "";
    info.textContent = info.dataset.base;
  };
  onChange(updateInfo); // bounds/tris only change with the document; no polling interval
  updateInfo();
}
