import { safeName, type ExportFormat } from "@facet/io";
import { activeClip, clipKeysExported, commitTime, createClip, deleteKeyAtPlayhead, keySelected, pause, play, seek, selectedKeyTimes } from "./anim";
import type { Command } from "@facet/protocol";
import { app, edgeKeyOf, emit, onChange, onPose, redo, run, runBatch, select, selectedIds, selectedObject, setToastHandler, toast, undo, type Mode, type SculptKind, documentReplaced } from "./state";
import { createSession, loadStoredSession, SyncClient } from "./sync";
import { APP_VERSION, autosaveState, backupOrConfirm, resetAutosaveState, DeliverCancelled, deliverFiles, importModel, listSavedProjects, openProject, openSavedProject, project, readPrevAutosave, restorePrevScene, saveProject, setProjectName, shareProject } from "./files";
import { applyBaseColor, ensurePaintTarget, sculptRadius } from "./tools";
import { createSliderGesture, type Viewport } from "./viewport";
import { icon, type IconName } from "./icons";
import { choiceDialog, confirmDialog, promptDialog } from "./dialog";
import { colorPicker } from "./colorpicker";
import { initHud } from "./hud";
import { initGuide, startGuide } from "./guide";
import { renderDock, type DockItem } from "./dock";
import { hintText } from "./hints";
import { setOverlayOpen } from "./render-gate";
import { hapticTick } from "./haptics";
import { shouldOpenSheet } from "./sheets";
import { shouldRebuild, signature } from "./render-sig";

type Child = HTMLElement | SVGSVGElement | string | null | undefined | false;

/** Set by initUi; sheets that need the camera/material preview use it. */
let viewportRef: Viewport | null = null;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { class?: string; text?: string; title?: string; onclick?: (e: MouseEvent) => void; [k: string]: unknown } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false) continue;
    if (k === "class") el.className = v as string;
    else if (k === "text") el.textContent = v as string;
    else if (k === "onclick") el.addEventListener("click", v as EventListener);
    else if (k in el) (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, String(v));
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const GLYPH_ICONS: Record<string, IconName> = {
  "✥": "move", "⤢": "transform", "◐": "material", "▦": "unwrap", "◠": "smooth", "⧉": "duplicate",
  "✎": "rename", "⌖": "frame", "🗑": "trash", "⬆": "extrude", "◱": "inset", "┿": "loopcut",
  "✂": "trash", "⇄": "flip", "▣": "select-all", "☐": "clear", "±": "invert", "▩": "fill",
  "＋": "plus", "⚙": "gear", "●": "key", "◆": "key", "◇": "key", "⟳": "retry", "⌫": "erase", "📂": "folder", "💾": "save", "⬇": "import", "✦": "sparkle",
  "▭": "object", "▮": "object", "◻": "object", "⬡": "edit", "✋": "sculpt", "🖌": "paint",
};
function ico(glyph: string, size = 20): HTMLElement {
  const name = GLYPH_ICONS[glyph];
  const span = h("span", { class: "ico" });
  if (name) span.append(icon(name, size));
  else span.textContent = glyph;
  return span;
}
function btn(label: string, onclick: (ev?: Event) => void, opts: { active?: boolean; disabled?: boolean; icon?: string; iconName?: IconName; danger?: boolean; className?: string; sub?: string } = {}): HTMLButtonElement {
  return h(
    "button",
    {
      class: `btn${opts.active ? " active" : ""}${opts.danger ? " danger" : ""}${opts.className ? ` ${opts.className}` : ""}`,
      title: label,
      "aria-label": label,
      ...(opts.active !== undefined ? { "aria-pressed": String(!!opts.active) } : {}),
      disabled: !!opts.disabled,
      onclick: (ev: Event) => onclick(ev),
    },
    opts.iconName ? h("span", { class: "ico" }, icon(opts.iconName, 22)) : opts.icon ? ico(opts.icon) : null,
    h("span", { text: label }),
    opts.sub ? h("span", { class: "btn-sub", text: opts.sub }) : null,
  );
}

type SliderEl = HTMLElement & { setValue: (v: number) => void };

function slider(
  label: string,
  value: number,
  min: number,
  max: number,
  step: number,
  onInput: (v: number) => void,
  fmt: (v: number) => string = (v) => v.toFixed(2),
  live = false,
  onPreview?: (v: number) => void,
  ariaLabel?: string,
  /** Tap the value to type it. Typed bounds may exceed the slider range
   *  (position 25, scale 8): the thumb clamps, the value does not. */
  numeric?: { lo: number; hi: number },
): SliderEl {
  let current = value;
  const input = h("input", { type: "range", min: String(min), max: String(max), step: String(step), value: String(Math.min(max, Math.max(min, value))), "aria-label": ariaLabel ?? label, "aria-valuetext": fmt(value) });
  // Document sliders with a preview: `input` only moves the rendered
  // object/material, `change` commits once per gesture (one undo step),
  // exactly like the colour picker. Brush/amount sliders are not document
  // commands: `live` applies immediately so the value tracks the finger.
  const gesture = onPreview ? createSliderGesture(value, onPreview, onInput) : null;
  const out: HTMLElement = numeric
    ? h("button", {
        class: "slider-value",
        type: "button",
        text: fmt(value),
        title: `Type ${ariaLabel ?? label} value`,
        "aria-label": `Type ${ariaLabel ?? label} value, now ${fmt(value)}`,
        onclick: async (e: MouseEvent) => {
          // Inside a <label>: without this, the label forwards the click to
          // the range input and the thumb jumps to the click position.
          e.preventDefault();
          e.stopPropagation();
          const typed = await promptDialog({ title: `${ariaLabel ?? label} value`, value: String(Math.round(current * 1000) / 1000), maxLength: 16 });
          if (typed === null) return;
          const parsed = Number(typed.replace(",", "."));
          if (!Number.isFinite(parsed)) return void toast(`"${typed}" is not a number`, "error");
          const v = Math.min(numeric.hi, Math.max(numeric.lo, parsed));
          current = v;
          input.value = String(Math.min(max, Math.max(min, v)));
          out.textContent = fmt(v);
          input.setAttribute("aria-valuetext", fmt(v));
          if (gesture) gesture.change(v);
          else onInput(v);
        },
      })
    : h("output", { text: fmt(value) });
  input.addEventListener("input", () => {
    current = Number(input.value);
    out.textContent = fmt(current);
    input.setAttribute("aria-valuetext", fmt(current));
    if (gesture) gesture.input(current);
    else if (live) onInput(current);
  });
  input.addEventListener("change", () => {
    current = Number(input.value);
    if (gesture) gesture.change(current);
    else onInput(current);
  });
  const el = h("label", { class: "slider" }, h("span", { text: label }), input, out) as unknown as SliderEl;
  el.setValue = (v: number) => {
    current = v;
    input.value = String(Math.min(max, Math.max(min, v)));
    out.textContent = fmt(v);
    input.setAttribute("aria-valuetext", fmt(v));
    gesture?.setCommitted(v);
  };
  return el;
}

// ------------------------------------------------------------------ toasts and sheets

function initToasts(): void {
  const root = $("toasts");
  root.setAttribute("aria-live", "polite");
  const timers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
  setToastHandler((message, kind = "info", opts) => {
    const ms = opts?.durationMs !== undefined ? Math.max(1000, opts.durationMs) : opts?.actionLabel ? 6000 : kind === "error" ? 5000 : 2600;
    // Identical repeats refresh the existing toast instead of stacking.
    const existing = [...root.children].find(
      (el) => el instanceof HTMLElement && el.dataset.message === message && el.dataset.kind === kind,
    ) as HTMLElement | undefined;
    if (existing && !opts?.actionLabel) {
      clearTimeout(timers.get(existing));
      timers.set(existing, setTimeout(() => existing.remove(), ms));
      return;
    }
    const t = h("div", { class: `toast ${kind}` }, h("span", { text: message }));
    t.dataset.message = message;
    t.dataset.kind = kind;
    if (opts?.actionLabel && opts.onAction) {
      const action = h("button", { class: "toast-action", text: opts.actionLabel });
      action.addEventListener("click", () => {
        opts.onAction?.();
        clearTimeout(timers.get(t));
        t.remove();
      });
      t.append(action);
    }
    root.append(t);
    while (root.children.length > 2) root.firstElementChild?.remove();
    timers.set(t, setTimeout(() => t.remove(), ms));
  });
}

let sheetGateSeq = 0;
const openSheetClosers: (() => void)[] = [];

/** Closes the topmost sheet (Android Back). True when one was open. */
export function closeTopSheet(): boolean {
  const close = openSheetClosers[openSheetClosers.length - 1];
  if (!close) return false;
  close();
  return true;
}

function openSheet(title: string, build: (body: HTMLElement, close: () => void) => void, onClose?: () => void, opts?: { compact?: boolean }): void {
  const root = $("sheet-root");
  // Double-tapping Menu (or any sheet opener) stacked two identical sheets;
  // the dimmed one underneath read as duplicated menu items. One sheet per
  // title at a time; different titles may still stack.
  if (!shouldOpenSheet([...root.children].map((el) => (el as HTMLElement).dataset.sheetTitle ?? ""), title)) return;
  const previouslyFocused = document.activeElement as HTMLElement | null;
  // Stack indicator: every open sheet shows how deep the stack is, so a
  // sheet opened from another sheet never looks like it replaced it.
  const syncStack = () => {
    const depth = root.children.length;
    [...root.children].forEach((el, i) => {
      const dots = el.querySelector(".sheet-stack");
      if (dots) dots.textContent = depth > 1 ? `${i + 1}/${depth}` : "";
      el.classList.toggle("under", i < depth - 1);
    });
  };
  const gateId = `sheet:${title}:${++sheetGateSeq}`;
  setOverlayOpen(gateId, true);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    const i = openSheetClosers.indexOf(close);
    if (i >= 0) openSheetClosers.splice(i, 1);
    document.removeEventListener("keydown", onKey);
    backdrop.remove();
    setOverlayOpen(gateId, false);
    syncStack();
    onClose?.();
    previouslyFocused?.focus?.();
  };
  openSheetClosers.push(close);
  const onKey = (e: KeyboardEvent) => {
    // Only the topmost sheet answers Escape.
    if (e.key === "Escape" && root.lastElementChild === backdrop) close();
  };
  document.addEventListener("keydown", onKey);
  const body = h("div", { class: "sheet-body" });
  const head = h(
    "div",
    { class: "sheet-head" },
    h("span", { class: "sheet-grab", "aria-hidden": "true" }),
    h("h2", { text: title }),
    h("span", { class: "sheet-stack", "aria-hidden": "true" }),
    h("button", { class: "icon-btn", "aria-label": "Close", onclick: close }, icon("close", 20)),
  );
  const sheet = h("div", { class: "sheet", role: "dialog", "aria-modal": "true", "aria-label": title }, head, body);
  // Compact sheets (Transform/Material) leave the viewport visible and
  // undimmed: their sliders preview on the model, which a full-height
  // dark sheet used to hide completely.
  const backdrop = h("div", { class: opts?.compact ? "backdrop compact" : "backdrop" }, sheet);
  backdrop.dataset.sheetTitle = title;
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  // Swipe down on the header closes the sheet. Locked to the header so it
  // can never fight sheet-body scrolling, sliders, or the colour field.
  let dragStart: { x: number; y: number } | null = null;
  let dragDy = 0;
  head.addEventListener("pointerdown", (e) => {
    if (!e.isPrimary || root.lastElementChild !== backdrop) return;
    if ((e.target as HTMLElement).closest("button")) return;
    dragStart = { x: e.clientX, y: e.clientY };
    dragDy = 0;
    try { head.setPointerCapture(e.pointerId); } catch { /* best-effort */ }
  });
  head.addEventListener("pointermove", (e) => {
    if (!dragStart) return;
    dragDy = e.clientY - dragStart.y;
    const dx = e.clientX - dragStart.x;
    sheet.style.transform = dragDy > 0 && dragDy > Math.abs(dx) * 1.5 ? `translateY(${dragDy}px)` : "";
  });
  const endDrag = (commit: boolean) => {
    if (!dragStart) return;
    dragStart = null;
    sheet.style.transform = "";
    if (commit && dragDy > 80) close();
    dragDy = 0;
  };
  head.addEventListener("pointerup", () => endDrag(true));
  head.addEventListener("pointercancel", () => endDrag(false));
  root.append(backdrop);
  syncStack();
  build(body, close);
  (sheet.querySelector(".icon-btn") as HTMLElement | null)?.focus();
}

// ------------------------------------------------------------------ helpers

function requireObject(): ReturnType<typeof selectedObject> {
  const obj = selectedObject();
  if (!obj) toast("Select an object first", "error");
  return obj;
}

function diag(): number {
  const obj = selectedObject();
  if (!obj) return 1;
  const { min, max } = obj.mesh.bounds();
  return Math.max(Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]), 1e-3);
}

function targetFaces(): number[] | undefined {
  return app.selectedFaces.size > 0 ? [...app.selectedFaces] : undefined;
}

/** Android Back from a non-Object mode (see back.ts). */
export function backToObjectMode(): void {
  if (app.mode !== "object") setMode("object");
}

function setMode(mode: Mode): void {
  if (app.mode === "animate" && mode !== "animate") pause();
  app.mode = mode;
  app.loopCutTool = false;
  app.boxSelect = false;
  app.paint.picking = false;
  app.placeTargetId = null;
  // Paint target is created lazily on the first stroke/Fill/Adjust, so merely
  // opening the Paint tab never changes the model or its material.
  emit();
}

const rgbToHex = (c: number[]) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
const hexToRgb = (hex: string): [number, number, number] => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];

// ------------------------------------------------------------------ sheets

function addSheet(): void {
  openSheet("Add object", (body, close) => {
    // Lean defaults: a fresh primitive should cost hundreds of triangles,
    // not thousands (subdivide/smooth is one tap away when detail is wanted).
    const items: { label: string; icon: string; cmd: Parameters<typeof run>[0] }[] = [
      { label: "Cube · 12 tris", icon: "▣", cmd: { type: "object.add", primitive: "cube", size: 1 } },
      { label: "Sphere · ~440 tris", icon: "●", cmd: { type: "object.add", primitive: "sphere", radius: 0.5, segments: 20, rings: 12 } },
      { label: "Cylinder · ~80 tris", icon: "▮", cmd: { type: "object.add", primitive: "cylinder", radius: 0.5, height: 1, segments: 20 } },
      { label: "Plane · 72 tris", icon: "▭", cmd: { type: "object.add", primitive: "plane", size: 2, subdivisions: 6 } },
      { label: "Cone · ~40 tris", icon: "△", cmd: { type: "object.add", primitive: "cone", radius: 0.5, height: 1, segments: 20 } },
      { label: "Torus · ~400 tris", icon: "◎", cmd: { type: "object.add", primitive: "torus", radius: 0.35, size: 0.3, segments: 20, rings: 10 } },
      { label: "Capsule · ~320 tris", icon: "⬭", cmd: { type: "object.add", primitive: "capsule", radius: 0.35, height: 0.6, segments: 16, rings: 5 } },
      { label: "Stairs · 36 tris", icon: "▤", cmd: { type: "object.add", primitive: "stairs", size: 1, height: 1, subdivisions: 4 } },
      { label: "Crystal · ~24 tris", icon: "⬡", cmd: { type: "object.add", primitive: "crystal", radius: 0.3, height: 1, segments: 6 } },
    ];
    body.append(
      btn("Starter scene · floor + cube", () => {
        // Same spiral offset as primitives: in a non-empty scene the pair
        // must not spawn inside whatever already sits at the origin.
        const n = app.doc.objects.size;
        const angle = n * 2.4;
        const radius = n === 0 ? 0 : Math.min(2.2 + 0.35 * n, 4.5);
        const cx = Math.cos(angle) * radius, cz = Math.sin(angle) * radius;
        const res = runBatch([
          { type: "object.add", primitive: "plane", size: 4, subdivisions: 4, position: [cx, 0, cz], name: "Floor" },
          { type: "object.add", primitive: "cube", size: 1, position: [cx, 0.5, cz], name: "Cube" },
        ]);
        if (!res.ok) return;
        select((res.results[1] as { id: string }).id);
        viewportRef?.frame(1.15, true);
        toast("Starter scene added");
        close();
      }, { icon: "▦" }),
      h(
        "div",
        { class: "grid" },
        ...items.map((it) =>
          btn(it.label, () => {
            // Offset each new object so it does not spawn inside the previous
            // one at the origin; frame it when it lands outside the view.
            const n = app.doc.objects.size;
            const angle = n * 2.4;
            const radius = n === 0 ? 0 : Math.min(0.7 + 0.35 * n, 2.4);
            const position: [number, number, number] = [
              Math.cos(angle) * radius,
              it.cmd.type === "object.add" && it.cmd.primitive === "plane" ? 0 : 0.5,
              Math.sin(angle) * radius,
            ];
            const res = run({ ...it.cmd, position } as typeof it.cmd);
            if (res.ok) {
              select((res.result as { id: string }).id);
              const approxRadius = it.cmd.type === "object.add" && it.cmd.primitive === "plane" ? 1.4 : 0.55;
              if (viewportRef && !viewportRef.isVisible(position, approxRadius)) {
                // Loose margin: a new object should land whole on screen with
                // breathing room, not fill the view and hide the scene behind it.
                viewportRef.frame(1.65);
                toast(`${it.label.split(" · ")[0]} added`);
              }
            }
            close();
          }, { icon: it.icon }),
        ),
      ),
    );
  });
}

function transformSheet(): void {
  const obj = requireObject();
  if (!obj) return;
  if (obj.locked) return void toast(`"${obj.name}" is locked — unlock it in Menu → Objects`, "error");
  openSheet(`Transform · ${obj.name}`, (body) => {
    const pos = [...obj.position] as [number, number, number];
    const rot = obj.rotation.map((r) => (r * 180) / Math.PI) as [number, number, number];
    const scl = [...obj.scale] as [number, number, number];
    const commit = () =>
      run({
        type: "object.transform",
        id: obj.id,
        position: [...pos],
        rotation: rot.map((d) => (d * Math.PI) / 180) as [number, number, number],
        scale: [...scl],
      });
    // Preview moves only the rendered node; releasing commits one command.
    const preview = () =>
      viewportRef?.previewTransform(obj.id, [...pos], rot.map((d) => (d * Math.PI) / 180) as [number, number, number], [...scl]);
    const axes = ["X", "Y", "Z"];
    // Sections in a grid: landscape lays them two-across so the whole
    // sheet fits a short screen without scrolling (scroll = WebView
    // ghosting that smeared headings over slider rows in beta-63 review).
    const grid = h("div", { class: "transform-grid" });
    body.append(grid);
    const section = (title: string, note?: string): HTMLElement => {
      const sec = h("div", { class: "transform-section" }, h("h3", { text: title }));
      if (note) sec.append(h("p", { class: "muted small", text: note }));
      grid.append(sec);
      return sec;
    };
    const posSec = section("Position", "Tap a value to type it exactly.");
    axes.forEach((a, i) =>
      posSec.append(slider(a, pos[i], -10, 10, 0.01, (v) => ((pos[i] = v), commit()), undefined, false, (v) => ((pos[i] = v), preview()), `Position ${a}`, { lo: -1000, hi: 1000 })),
    );
    const rotSec = section("Rotation (°)");
    axes.forEach((a, i) =>
      rotSec.append(slider(a, rot[i], -180, 180, 1, (v) => ((rot[i] = v), commit()), (v) => `${v.toFixed(0)}°`, false, (v) => ((rot[i] = v), preview()), `Rotation ${a} degrees`, { lo: -3600, hi: 3600 })),
    );
    const scaleSec = section("Scale");
    // "All" scales proportionally from the proportions the object already
    // has (it used to flatten X/Y/Z to one value, destroying non-uniform
    // scale from MCP/import on the first drag). X/Y/Z edit one axis.
    let baseScl = [...scl] as [number, number, number];
    const geoMean = (v: [number, number, number]) => Math.cbrt(Math.max(v[0], 1e-6) * Math.max(v[1], 1e-6) * Math.max(v[2], 1e-6));
    let allBase = geoMean(baseScl);
    const axisSliders: SliderEl[] = [];
    const syncScaleSliders = () => {
      axisSliders.forEach((el, i) => el.setValue(scl[i]));
      allSlider.setValue(geoMean(scl));
    };
    const applyAll = (v: number) => {
      const factor = v / Math.max(allBase, 1e-6);
      scl[0] = baseScl[0] * factor;
      scl[1] = baseScl[1] * factor;
      scl[2] = baseScl[2] * factor;
    };
    const allSlider = slider(
      "All",
      allBase,
      0.05,
      5,
      0.01,
      (v) => {
        applyAll(v);
        commit();
        baseScl = [...scl] as [number, number, number];
        allBase = geoMean(baseScl);
        syncScaleSliders();
      },
      undefined,
      false,
      (v) => {
        applyAll(v);
        preview();
        axisSliders.forEach((el, i) => el.setValue(scl[i]));
      },
      "Scale all axes proportionally",
      { lo: 0.001, hi: 100 },
    );
    scaleSec.append(allSlider);
    axes.forEach((a, i) => {
      const el = slider(
        a,
        scl[i],
        0.05,
        5,
        0.01,
        (v) => {
          scl[i] = v;
          commit();
          baseScl = [...scl] as [number, number, number];
          allBase = geoMean(baseScl);
          syncScaleSliders();
        },
        undefined,
        false,
        (v) => {
          scl[i] = v;
          preview();
          allSlider.setValue(geoMean(scl)); // All follows during the drag, not only on release
        },
        `Scale ${a}`,
        { lo: 0.001, hi: 100 },
      );
      axisSliders.push(el);
      scaleSec.append(el);
    });
    const depthSec = section("Depth layer", "Higher layers draw later (glass/decals above). 0 is normal.");
    depthSec.append(
      slider("Layer", obj.renderOrder ?? 0, -10, 10, 1, (v) => run({ type: "object.transform", id: obj.id, renderOrder: Math.round(v) }), (v) => `${Math.round(v)}`, false, undefined, "Depth layer"),
    );
  }, () => viewportRef?.syncTransforms(), { compact: true }); // drop any uncommitted preview
}

function materialSheet(): void {
  const obj = requireObject();
  if (!obj) return;
  openSheet(`Material · ${obj.name}`, (body, close) => {
    const slotId = obj.slots.find((s) => s !== "");
    const mat = slotId ? app.doc.materials.get(slotId) : undefined;
    if (!mat) {
      // No "Create material" gate: pick a colour and the material is created
      // lazily in the same gesture (one undo step), then the full sheet opens.
      body.append(
        h("h3", { text: "Base colour" }),
        colorPicker(
          [185, 190, 200],
          (rgb) => { if (applyBaseColor(rgb, targetFaces())) { close(); materialSheet(); } },
          (rgb) => viewportRef?.previewMaterialColor(obj.id, rgb),
        ),
        h("p", { class: "muted", text: "Pick a colour to give this object its own material." }),
      );
      return;
    }
    body.append(
      h("h3", { text: "Base colour" }),
      colorPicker(
        mat.baseColor.slice(0, 3).map((c) => Math.round(c * 255)) as [number, number, number],
        // Commit once per gesture: one undo step, one sync op.
        ([r, g, b]) => run({ type: "material.update", id: mat.id, baseColor: [r / 255, g / 255, b / 255, mat.baseColor[3]] }),
        // Preview on the rendered material only; the document is untouched.
        (rgb) => viewportRef?.previewMaterialColor(obj.id, rgb),
      ),
      // Preview on the rendered material while sliding; one commit on release.
      slider("Metallic", mat.metallic, 0, 1, 0.01, (v) => run({ type: "material.update", id: mat.id, metallic: v }), undefined, false, (v) => viewportRef?.previewMaterialProps(obj.id, { metallic: v })),
      slider("Roughness", mat.roughness, 0, 1, 0.01, (v) => run({ type: "material.update", id: mat.id, roughness: v }), undefined, false, (v) => viewportRef?.previewMaterialProps(obj.id, { roughness: v })),
      slider("Opacity", mat.baseColor[3], 0.05, 1, 0.01, (v) => run({ type: "material.update", id: mat.id, baseColor: [mat.baseColor[0], mat.baseColor[1], mat.baseColor[2], v] }), undefined, false, (v) => viewportRef?.previewMaterialProps(obj.id, { opacity: v })),
    );
    const presets: [string, Record<string, unknown>][] = [
      ["Car paint", { metallic: 0.85, roughness: 0.22, clearcoat: 1, transmission: 0, emissive: [0, 0, 0] }],
      ["Chrome", { baseColor: [0.92, 0.94, 0.97, 1], metallic: 1, roughness: 0.06, clearcoat: 0, transmission: 0, emissive: [0, 0, 0] }],
      ["Gold", { baseColor: [1, 0.72, 0.25, 1], metallic: 1, roughness: 0.24, clearcoat: 0, transmission: 0, emissive: [0, 0, 0] }],
      ["Glass", { baseColor: [0.85, 0.93, 1, 1], metallic: 0, roughness: 0.06, clearcoat: 1, transmission: 0.92, emissive: [0, 0, 0] }],
      ["Carbon", { baseColor: [0.03, 0.03, 0.04, 1], metallic: 0.6, roughness: 0.35, clearcoat: 0.6, transmission: 0, emissive: [0, 0, 0] }],
      ["Matte plastic", { metallic: 0, roughness: 0.85, clearcoat: 0, transmission: 0, emissive: [0, 0, 0] }],
      ["Neon", { metallic: 0, roughness: 0.4, clearcoat: 0, transmission: 0, emissive: [mat.baseColor[0], mat.baseColor[1], mat.baseColor[2]] }],
    ];
    const presetGrid = h("div", { class: "preset-grid" });
    for (const [label, props] of presets) {
      const chip = btn(label, () => {
        if (!run({ type: "material.update", id: mat.id, ...props } as never).ok) return;
        // Stay open (close-reopen flickered and reset scroll); mark the
        // active preset and say how to get back.
        presetGrid.querySelectorAll(".btn.active").forEach((el) => el.classList.remove("active"));
        chip.classList.add("active");
        toast(`${label} applied — Undo restores the previous material`, "info", { actionLabel: "Undo", onAction: undo });
      });
      presetGrid.append(chip);
    }
    body.append(
      h("h3", { text: "Presets" }),
      h("p", { class: "muted small", text: "Chrome, Gold and Carbon also change the colour. Neon glows in the colour above; choose another preset to turn the glow off. Undo restores everything." }),
      presetGrid,
    );
    if (mat.textureId) body.append(h("p", { class: "muted", text: "A paint texture is applied. Colour is multiplied with it in other apps." }));
  }, () => viewportRef?.refreshObjectGeometry(obj.id), { compact: true });
}

function unwrapSheet(): void {
  const obj = requireObject();
  if (!obj) return;
  openSheet("Unwrap UVs", (body, close) => {
    const go = (method: "smart" | "box" | "planar") => {
      run({ type: "uv.unwrap", id: obj.id, method });
      close();
    };
    body.append(
      h("p", { class: "muted", text: "UVs map the surface onto a flat texture so you can paint it. Re-unwrap after changing the shape." }),
      btn("Smart (best for most shapes)", () => go("smart")),
      btn("Box (six projections)", () => go("box")),
      btn("Planar from top", () => go("planar")),
    );
  });
}

const triangleCount = (faces: number[][]): number => faces.reduce((n, f) => n + Math.max(0, f.length - 2), 0);

/**
 * Large-mesh guard: confirm, paint the working toast one frame, then run.
 * projectedTris is the size AFTER the operation (Smooth/Subdivide multiply
 * faces ~4x per tap), so repeated taps cannot freeze the phone silently.
 */
async function guardLargeMesh(obj: { mesh: { faces: number[][] } }, what: string, fn: () => void, projectedTris?: number): Promise<void> {
  const tris = triangleCount(obj.mesh.faces);
  const projected = projectedTris ?? tris;
  if (projected > 100_000) {
    const ok = await confirmDialog({
      title: "Large mesh",
      body: projected > tris
        ? `${what} would grow this mesh from ${tris.toLocaleString()} to about ${projected.toLocaleString()} triangles. It may take a few seconds and the app will pause. Continue?`
        : `${what} on ${tris.toLocaleString()} triangles may take a few seconds and the app will pause. Continue?`,
      confirmLabel: "Continue",
    });
    if (!ok) return;
    toast("Working…");
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }
  fn();
}

// ------------------------------------------------------------------ mesh clean-up and shaping sheets

function repairObject(): void {
  const obj = requireObject();
  if (!obj) return;
  void guardLargeMesh(obj, "Repair", () => repairObjectNow(obj));
}

function repairObjectNow(obj: NonNullable<ReturnType<typeof requireObject>>): void {
  const res = run({ type: "mesh.repair", id: obj.id });
  if (!res.ok) return;
  const r = res.result as { changed: boolean; removedDegenerateFaces: number; removedDuplicateFaces: number; flippedFaces: number; filledHoles: number; removedVertices: number; closed: boolean; nonOrientablePieces: number };
  if (!r.changed) return void toast(r.closed ? "Mesh is already clean and watertight" : "Nothing to repair (mesh has open borders)");
  const parts = [
    r.removedDegenerateFaces && `${r.removedDegenerateFaces} degenerate`,
    r.removedDuplicateFaces && `${r.removedDuplicateFaces} duplicate faces removed`,
    r.flippedFaces && `${r.flippedFaces} flipped`,
    r.filledHoles && `${r.filledHoles} holes filled`,
    r.removedVertices && `${r.removedVertices} loose vertices removed`,
  ].filter(Boolean);
  toast(`Repaired: ${parts.join(", ")}${r.closed ? " · watertight" : ""}${r.nonOrientablePieces ? " · some pieces could not be oriented" : ""}`);
}

function packObjectUVs(): void {
  const obj = requireObject();
  if (!obj) return;
  if (!obj.mesh.uvs) return void toast("Unwrap UVs first", "error");
  const res = run({ type: "uv.pack", id: obj.id, rotate: true });
  if (res.ok) {
    const r = res.result as { islands: number; coverage: number };
    toast(`Packed ${r.islands} island${r.islands === 1 ? "" : "s"} · ${(r.coverage * 100).toFixed(0)}% of the texture used`);
  }
}

function decimateSheet(): void {
  const obj = requireObject();
  if (!obj) return;
  let ratio = 0.5;
  let protectBoundary = true;
  openSheet("Decimate", (body, close) => {
    const border = h("input", { type: "checkbox", checked: true, "aria-label": "Keep open borders in place" });
    border.addEventListener("change", () => (protectBoundary = border.checked));
    body.append(
      h("p", { class: "muted", text: "Reduces the triangle count while keeping the overall shape. UVs are dropped (unwrap again afterwards). Undo restores the original." }),
      slider("Keep", ratio, 0.05, 1, 0.05, (v) => (ratio = v), (v) => `${Math.round(v * 100)}%`),
      h("label", { class: "check" }, border, h("span", { text: " Keep open borders in place" })),
      btn("Decimate", () => void guardLargeMesh(obj, "Decimate", () => {
        const res = run({ type: "mesh.decimate", id: obj.id, ratio, protectBoundary });
        if (res.ok) {
          const r = res.result as { before: { triangles: number }; after: { triangles: number } };
          toast(r.after.triangles === r.before.triangles ? "Already within budget" : `${r.before.triangles} → ${r.after.triangles} triangles`);
          close();
        }
      })),
    );
  });
}

function deformSheet(): void {
  const obj = requireObject();
  if (!obj) return;
  type Kind = "twist" | "bend" | "taper";
  type Axis = "x" | "y" | "z";
  const ranges: Record<Kind, { min: number; max: number; step: number; value: number; unit: string; hint: string }> = {
    twist: { min: -360, max: 360, step: 5, value: 90, unit: "°", hint: "Rotates each slice a little more along the axis." },
    bend: { min: -180, max: 180, step: 5, value: 45, unit: "°", hint: "Curves the object. Smooth it first for a smooth curve." },
    taper: { min: -0.9, max: 3, step: 0.05, value: -0.5, unit: "", hint: "Scales the far end relative to the near end." },
  };
  let kind: Kind = "twist";
  let axis: Axis = "y";
  let amount = ranges.twist.value;
  let part: "all" | "upper" | "lower" = "all";
  openSheet("Deform", (body, close) => {
    const hint = h("p", { class: "muted", text: ranges[kind].hint });
    const amountHost = h("div");
    const buildAmount = () => {
      const r = ranges[kind];
      amountHost.replaceChildren(slider("Amount", amount, r.min, r.max, r.step, (v) => (amount = v), (v) => `${v.toFixed(r.unit ? 0 : 2)}${r.unit}`));
      hint.textContent = r.hint;
    };
    const pick = <T extends string>(label: string, current: () => T, options: [T, string][], set: (v: T) => void) => {
      const b = h("button", { class: "picker-btn", "aria-haspopup": "dialog", text: `${label}: ${options.find((o) => o[0] === current())?.[1]} ▾` });
      b.addEventListener("click", async () => {
        const v = await choiceDialog({ title: label, activeId: current(), choices: options.map(([id, l]) => ({ id, label: l })) });
        if (v) {
          set(v as T);
          b.textContent = `${label}: ${options.find((o) => o[0] === current())?.[1]} ▾`;
        }
      });
      return b;
    };
    buildAmount();
    body.append(
      hint,
      pick("Type", () => kind, [["twist", "Twist"], ["bend", "Bend"], ["taper", "Taper"]], (v) => {
        kind = v;
        amount = ranges[kind].value;
        buildAmount();
      }),
      pick("Axis", () => axis, [["x", "X"], ["y", "Y (up)"], ["z", "Z"]], (v) => (axis = v)),
      amountHost,
      pick("Apply to", () => part, [["all", "Whole object"], ["upper", "Upper part (fades in from the middle)"], ["lower", "Lower part (fades in from the middle)"]], (v) => (part = v)),
      btn("Apply", () => {
        const cmd: Extract<Command, { type: "mesh.deform" }> = { type: "mesh.deform", id: obj.id, kind, axis, amount };
        if (part !== "all") {
          const i = axis === "x" ? 0 : axis === "y" ? 1 : 2;
          let lo = Infinity;
          let hi = -Infinity;
          for (const p of obj.mesh.positions) {
            if (p[i] < lo) lo = p[i];
            if (p[i] > hi) hi = p[i];
          }
          cmd.mask = { kind: "gradient", axis, from: (lo + hi) / 2, to: part === "upper" ? hi : lo };
        }
        if (run(cmd).ok) close();
      }),
    );
  });
}


const BLEND_MODES = ["normal", "multiply", "screen", "add", "overlay"] as const;

function layersSheet(): void {
  const target = ensurePaintTarget();
  if (!target) return;
  const tex = app.doc.textures.get(target.textureId);
  if (!tex) return;
  const doc = tex.doc;
  if (!app.paint.layerId || !doc.layers.some((l) => l.id === app.paint.layerId)) app.paint.layerId = target.layerId;
  openSheet(`Layers · ${tex.name}`, (body, close) => {
    const rerender = () => { close(); layersSheet(); };
    body.append(h("p", { class: "muted", text: "Top layer paints over the ones below. Tap a layer to paint on it." }));
    [...doc.layers].reverse().forEach((layer) => {
      const index = doc.layers.indexOf(layer);
      const active = app.paint.layerId === layer.id;
      body.append(h("div", { class: "list" },
        btn(`${active ? "● " : ""}${layer.name}${layer.visible ? "" : " (hidden)"}`, () => { app.paint.layerId = layer.id; rerender(); }, { active }),
        h("div", { class: "list menu-grid" },
          btn(layer.visible ? "Hide" : "Show", () => { run({ type: "texture.updateLayer", textureId: target.textureId, layerId: layer.id, visible: !layer.visible }); rerender(); }),
          btn(`Blend: ${layer.blend}`, () => {
            const next = BLEND_MODES[(BLEND_MODES.indexOf(layer.blend) + 1) % BLEND_MODES.length];
            run({ type: "texture.updateLayer", textureId: target.textureId, layerId: layer.id, blend: next });
            rerender();
          }),
          btn("Move up", () => { run({ type: "texture.moveLayer", textureId: target.textureId, layerId: layer.id, toIndex: index + 1 }); rerender(); }, { disabled: index >= doc.layers.length - 1 }),
          btn("Move down", () => { run({ type: "texture.moveLayer", textureId: target.textureId, layerId: layer.id, toIndex: index - 1 }); rerender(); }, { disabled: index <= 0 }),
          btn("Rename", async () => {
            const name = await promptDialog({ title: "Layer name", value: layer.name, maxLength: 120 });
            if (name?.trim()) { run({ type: "texture.updateLayer", textureId: target.textureId, layerId: layer.id, name: name.trim().slice(0, 120) }); rerender(); }
          }),
          btn("Delete layer", () => {
            if (run({ type: "texture.deleteLayer", textureId: target.textureId, layerId: layer.id }).ok) {
              if (app.paint.layerId === layer.id) app.paint.layerId = null;
              rerender();
            }
          }, { danger: true, disabled: doc.layers.length <= 1 }),
        ),
        slider("Opacity", layer.opacity, 0, 1, 0.01, (v) => run({ type: "texture.updateLayer", textureId: target.textureId, layerId: layer.id, opacity: v })),
      ));
    });
    body.append(h("div", { class: "list menu-grid" },
      btn("Add layer", () => {
        const res = run({ type: "texture.addLayer", textureId: target.textureId });
        if (res.ok) { app.paint.layerId = (res.result as { layerId: string }).layerId; rerender(); }
      }),
      btn("Import image…", () => importImageIntoTexture(target.textureId, doc.width, doc.height, rerender)),
    ));
  });
}

/** Decodes a picked image, scales it to the texture size and writes it as a new top layer. */
function importImageIntoTexture(textureId: string, width: number, height: number, done: () => void): void {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const bitmap = await createImageBitmap(file);
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("no 2d context");
      ctx.drawImage(bitmap, 0, 0, width, height);
      const data = ctx.getImageData(0, 0, width, height).data;
      let binary = "";
      const CHUNK = 0x8000;
      for (let i = 0; i < data.length; i += CHUNK) binary += String.fromCharCode(...data.subarray(i, i + CHUNK));
      const res = run({
        type: "texture.importImage", textureId, width, height,
        name: file.name.replace(/\.[^.]+$/, "").slice(0, 120) || "Imported image",
        pixels: btoa(binary),
      });
      if (res.ok) {
        app.paint.layerId = (res.result as { layerId: string }).layerId;
        toast("Image imported as a new layer", "info", { actionLabel: "Undo", onAction: undo });
        done();
      }
    } catch {
      toast("Could not read that image", "error");
    }
  };
  input.click();
}

function adjustSheet(): void {
  const target = ensurePaintTarget();
  if (!target) return;
  let op: "invert" | "grayscale" | "brightness" | "contrast" = "brightness";
  let amount = 0.2;
  openSheet("Adjust colours", (body, close) => {
    const amountRow = slider("Amount", amount, -1, 1, 0.05, (v) => (amount = v));
    const sync = () => (amountRow.style.display = op === "brightness" || op === "contrast" ? "" : "none");
    const ops: [typeof op, string][] = [["invert", "Invert"], ["grayscale", "Grayscale"], ["brightness", "Brightness"], ["contrast", "Contrast"]];
    const buttons = new Map<string, HTMLButtonElement>();
    const choose = (next: typeof op) => {
      op = next;
      for (const [id, b] of buttons) b.classList.toggle("active", id === op);
      sync();
    };
    for (const [id, label] of ops) buttons.set(id, btn(label, () => choose(id), { active: id === op }));
    sync();
    body.append(
      h("p", { class: "muted", text: "Changes the colours of the layer you paint on. Undo restores it." }),
      h("div", { class: "list adjust-ops" }, ...buttons.values()),
      amountRow,
      btn("Apply", () => {
        const cmd: Command = { type: "texture.adjust", textureId: target.textureId, layerId: target.layerId, op, ...(op === "brightness" || op === "contrast" ? { amount } : {}) };
        if (run(cmd).ok) close();
      }),
    );
  });
}

function robloxTriangleWarning(onDecimated?: () => void): HTMLElement[] {
  const over = [...app.doc.objects.values()]
    .map((o) => ({ o, tris: triangleCount(o.mesh.faces) }))
    .filter((x) => x.tris > 20_000)
    .sort((a, b) => b.tris - a.tris);
  if (over.length === 0) return [];
  const worst = over[0];
  return [
    h("p", { class: "muted", text: `⚠ Roblox rejects MeshParts over 20,000 triangles. ${over.length} object(s) are over — largest: "${worst.o.name}" at ${worst.tris.toLocaleString()}.` }),
    btn(`Decimate "${worst.o.name}" to 19,500`, async () => {
      if (!(await confirmDialog({ title: "Decimate?", body: `"${worst.o.name}" goes from ${worst.tris.toLocaleString()} to about 19,500 triangles. Undo can restore it.`, confirmLabel: "Decimate" }))) return;
      void guardLargeMesh(worst.o, "Decimate", () => {
        const res = run({ type: "mesh.decimate", id: worst.o.id, targetTriangles: 19_500 });
        if (res.ok) {
          toast(`"${worst.o.name}" decimated to about 19,500 triangles`);
          onDecimated?.(); // refresh the warning in place instead of telling the user to reopen
        }
      });
    }),
  ];
}

function exportSheet(): void {
  if (app.doc.objects.size === 0) return void toast("Nothing to export yet", "error");
  if ([...app.doc.objects.values()].every((o) => o.visible === false)) {
    return void toast("Every object is hidden, and hidden objects do not export. Show one in Menu → Objects.", "error");
  }
  openSheet("Export", (body, close) => {
    let selectedOnly = false;
    let includeAnim = true;
    let rbxmMode: "meshpart" | "wedges" = "meshpart";
    let studs = 3.5714;
    const only = h("input", { type: "checkbox", disabled: !app.selectedObject, "aria-label": "Selected object only" });
    only.addEventListener("change", () => { selectedOnly = only.checked; renderBody(); });
    const active = activeClip();
    const clip = active && active.tracks.some((t) => t.keys.length > 0) ? active : null;
    const animToggle = h("input", { type: "checkbox", checked: true, "aria-label": "Include animation in GLB/glTF export" });
    animToggle.addEventListener("change", () => { includeAnim = animToggle.checked; });
    const modeBtn = h("button", { class: "picker-btn", "aria-haspopup": "dialog", "aria-label": "RBXM mode", text: "MeshParts + OBJ to upload ▾", onclick: async () => {
      const v = await choiceDialog({ title: "RBXM mode", choices: [{ id: "meshpart", label: "MeshParts + OBJ to upload" }, { id: "wedges", label: "Wedge parts (experimental)" }] });
      if (v) { rbxmMode = v as typeof rbxmMode; modeBtn.textContent = (v === "wedges" ? "Wedge parts (experimental)" : "MeshParts + OBJ to upload") + " ▾"; }
    } });
    const studsInput = h("input", { type: "number", value: String(studs), min: "0.01", step: "0.1", "aria-label": "Studs per metre" });
    studsInput.addEventListener("change", () => (studs = Math.max(0.01, Number(studsInput.value) || 3.5714)));

    const doExport = async (format: ExportFormat) => {
      if (selectedOnly && app.selectedObject && app.doc.objects.get(app.selectedObject)?.visible === false) {
        return void toast("The selected object is hidden, and hidden objects do not export. Show it in Menu → Objects.", "error");
      }
      const ids = selectedOnly && app.selectedObject ? [app.selectedObject] : undefined;
      try {
        // One export path for the menu and MCP: exportAs carries the active
        // clip into GLB/glTF (and ignores it when it keys nothing exported).
        const files = app.doc.exportAs(format, {
          objectIds: ids,
          baseName: safeName(project.name, "facet-scene"),
          clipId: includeAnim && clip && app.doc.clips.has(clip.id) ? clip.id : undefined,
          defaultMaterial: false,
          rbxm: { mode: rbxmMode, studsPerUnit: studs, modelName: project.name, texturePng: true },
        });
        const where = await deliverFiles(files, `${project.name} (${format})`, { confirmOverwrite: true });
        close();
        toast(files.length > 1 ? `Exported ${files.length} files to ${where}` : `Exported ${files[0].name} to ${where}`);
      } catch (e) {
        if (e instanceof DeliverCancelled) return void toast("Export cancelled — existing files kept");
        toast(e instanceof Error ? e.message : String(e), "error");
      }
    };

    const renderBody = () => {
      const objs = (selectedOnly && app.selectedObject
        ? [app.doc.objects.get(app.selectedObject)].filter((o): o is NonNullable<typeof o> => !!o)
        : [...app.doc.objects.values()]).filter((o) => o.visible !== false);
      const hiddenCount = [...app.doc.objects.values()].filter((o) => o.visible === false).length;
      const totalTris = objs.reduce((n, o) => n + triangleCount(o.mesh.faces), 0);
      body.replaceChildren(
        h("p", { class: "muted", text: `${objs.length} object${objs.length === 1 ? "" : "s"} · ${totalTris.toLocaleString()} triangles${selectedOnly ? " (selected only)" : ""}${hiddenCount ? ` · ${hiddenCount} hidden (not exported)` : ""}` }),
        h("label", { class: "row" }, h("span", { text: app.selectedObject ? "Selected object only" : "Selected object only (no object selected)" }), only),
        ...(clip && clipKeysExported(
          clip,
          objs.map((o) => ({ id: o.id, faceCount: o.mesh.faceCount, locked: o.locked, mirrorSourceId: o.mirrorOf?.sourceId })),
          new Set([...app.doc.objects.values()].filter((o) => o.locked).map((o) => o.id)),
        ) ? [h("label", { class: "row" }, h("span", { text: `Include animation "${clip.name}" (GLB/glTF)` }), animToggle)] : []),
        h("p", { class: "muted small", text: "OBJ: universal mesh, colours included · GLB: one glTF file with textures inside (best for most apps) · glTF: separate files · STL: 3D printing, no colour." }),
        h("div", { class: "grid" }, ...(["obj", "glb", "gltf", "stl"] as const).map((f) => btn(f === "gltf" ? "glTF" : f.toUpperCase(), () => void doExport(f)))),
        h("h3", { text: "Roblox (.rbxm)" }),
        h("p", { class: "muted", text: "MeshPart mode: upload each OBJ in Studio, then set each MeshPart MeshId to its asset id (boxes show until then; steps in README-roblox.txt). Wedges mode is visible immediately." }),
        h("label", { class: "row" }, h("span", { text: "Mode" }), modeBtn),
        h("details", {}, h("summary", { text: "Advanced" }),
          h("label", { class: "row" }, h("span", { text: "Studs per metre (leave as is for correct Roblox size)" }), studsInput)),
        ...robloxTriangleWarning(renderBody),
        btn("Export .rbxm", () => void doExport("rbxm")),
      );
    };
    renderBody();
  });
}

function syncSheet(): void {
  openSheet("AI agent (MCP)", (body, close) => {
    const session = app.sync?.session ?? loadStoredSession();
    if (!session) {
      const saved = (() => {
        try {
          return localStorage.getItem("facet.server") ?? "";
        } catch {
          return "";
        }
      })();
      const url = h("input", { type: "url", "aria-label": "Server URL", placeholder: "https://facet-mcp.your-name.workers.dev", value: saved, autocapitalize: "off", spellcheck: false });
      const savedSecret = (() => {
        try {
          return localStorage.getItem("facet.mintSecret") ?? "";
        } catch {
          return "";
        }
      })();
      const mintSecret = h("input", { type: "password", "aria-label": "Server secret (optional)", placeholder: "Only if you set MINT_SECRET on your server", value: savedSecret, autocapitalize: "off", spellcheck: false });
      body.append(
        h("p", { class: "muted", text: "Start a shared session on your own Facet MCP server (Cloudflare Worker). An AI client connected to it can see and edit this scene live. Facet has no central server, so this one is yours and free." }),
        h("a", {
          class: "btn",
          href: "https://github.com/loduf645/Facet/blob/main/docs/SELF-HOST.md",
          target: "_blank",
          rel: "noopener",
          text: "No server yet? Create one free (needs a computer, ~5 min)",
        }),
        h("label", { class: "col" }, h("span", { text: "Server URL" }), url),
        h("label", { class: "col" }, h("span", { text: "Server secret (optional)" }), mintSecret),
        btn("Start session", async (ev) => {
          const b = ev?.currentTarget as HTMLButtonElement | undefined;
          if (b?.disabled) return;
          if (b) { b.disabled = true; b.textContent = "Starting…"; }
          try {
            try {
              localStorage.setItem("facet.server", url.value);
              localStorage.setItem("facet.mintSecret", mintSecret.value);
            } catch {
              /* ignore */
            }
            const s = await createSession(url.value, mintSecret.value.trim());
            app.sync = new SyncClient(s);
            app.sync.start();
            close();
            syncSheet();
          } catch (e) {
            if (b) { b.disabled = false; b.textContent = "Start session"; }
            toast(e instanceof Error ? e.message : String(e), "error");
          }
        }),
      );
      return;
    }

    if (!app.sync) {
      app.sync = new SyncClient(session);
      app.sync.start();
    }
    const sync = app.sync;
    const copy = (label: string, value: string) =>
      h(
        "div",
        { class: "copy" },
        h("span", { class: "muted", text: label }),
        h("code", { text: value.length > 60 ? `${value.slice(0, 57)}…` : value }),
        btn("Copy", async () => {
          try {
            await navigator.clipboard.writeText(value);
            toast(`${label} copied`);
          } catch {
            toast("Copy failed", "error");
          }
        }),
      );
    const cliCommand = (token: string) => `claude mcp add --transport http facet ${session.mcpUrl} --header "Authorization: Bearer ${token}"`;
    const jsonConfig = (token: string) => JSON.stringify({ mcpServers: { facet: { type: "http", url: session.mcpUrl, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);

    body.append(
      h("p", { class: `status ${sync.status}`, text: sync.status === "online" ? "● Connected" : sync.status === "connecting" ? "● Connecting…" : sync.status === "version-mismatch" ? "● Server out of date — update the MCP Worker" : "● Offline (retrying)" }),
      h("p", { class: "muted", text: "Give an AI client the URL and token below. Treat the token like a password: anyone with it can edit this scene." }),
      copy("MCP URL", session.mcpUrl),
      copy("Token", session.agentToken),
      copy("Claude Code command", cliCommand(session.agentToken)),
      copy("JSON config", jsonConfig(session.agentToken)),
      btn("New token (revokes the old one)", async () => {
        if (!(await confirmDialog({ title: "New token", body: "The old token stops working immediately. AI clients using it will be disconnected.", confirmLabel: "Replace token", danger: true }))) return;
        try {
          await sync.rotateAgentToken();
          close();
          syncSheet();
          toast("Token replaced");
        } catch (e) {
          toast(e instanceof Error ? e.message : String(e), "error");
        }
      }),
      btn(
        "End session",
        async () => {
          if (!(await confirmDialog({ title: "End session", body: "Connected AI clients lose access.", confirmLabel: "End session", danger: true }))) return;
          if (!(await sync.end())) return; // still live on the server: stay here, toast already explained
          app.sync = null;
          close();
          emit();
        },
        { danger: true },
      ),
    );
  });
}


function openProjectSheet(): void {
  openSheet("Open project", (body, close) => {
    body.append(h("p", { class: "muted", text: "Projects saved by Facet live in Documents/Facet." }));
    const list = h("div", { class: "list" }, h("p", { class: "muted", text: "Looking…" }));
    body.append(list, btn("Browse files…", () => { close(); void openProject(); }));
    void listSavedProjects().then((saved) => {
      list.replaceChildren(
        ...(saved.length === 0
          ? [h("p", { class: "muted", text: "No saved projects yet. Save project writes straight to Documents/Facet." })]
          : saved.map((f) => {
              const when = f.mtime ? new Date(f.mtime).toLocaleDateString(undefined, { day: "numeric", month: "short" }) : "";
              const dup = saved.filter((x) => x.name === f.name).length > 1;
              const label = [f.name, when, dup ? String(f.directory) : ""].filter(Boolean).join(" · ");
              return btn(label, () => { close(); void openSavedProject(f.name, f.directory); });
            })),
      );
    });
  });
}


function objectsSheet(): void {
  openSheet("Objects", (body, close) => {
    let query = "";
    const listBox = h("div", { class: "objects-list" });
    let searchEl: HTMLInputElement | null = null;
    const render = () => {
      const all = [...app.doc.objects.values()];
      if (searchEl) searchEl.style.display = all.length > 8 || query ? "" : "none";
      const objs = query ? all.filter((o) => o.name.toLowerCase().includes(query)) : all;
      if (all.length === 0) {
        listBox.replaceChildren(h("p", { class: "muted", text: "No objects yet. Tap ＋ to add a shape." }));
        return;
      }
      if (objs.length === 0) {
        listBox.replaceChildren(h("p", { class: "muted", text: `No objects match "${query}".` }));
        return;
      }
      const rows = objs.map((o) => {
        const isPrimary = app.selectedObject === o.id;
        const inMulti = app.multiSelected.has(o.id);
        const badges = [
          o.visible === false ? "hidden" : "",
          o.locked ? "locked" : "",
          o.mirrorOf ? "live mirror" : "",
        ].filter(Boolean).join(" · ");
        const iconBtn = (glyph: string | SVGSVGElement, label: string, fn: () => void, active = false) => {
          const el = h("button", {
            class: `icon-btn object-action${active ? " active" : ""}`,
            type: "button",
            ...(typeof glyph === "string" ? { text: glyph } : {}),
            title: label,
            "aria-label": label,
            "aria-pressed": String(active),
            onclick: fn,
          });
          if (typeof glyph !== "string") el.append(glyph);
          return el;
        };
        return h(
          "div",
          { class: `object-row${isPrimary || inMulti ? " selected" : ""}${o.visible === false ? " is-hidden" : ""}` },
          h(
            "button",
            {
              class: "object-main",
              type: "button",
              "aria-label": `Select ${o.name}`,
              onclick: () => {
                select(o.id);
                close();
              },
            },
            h("span", { class: "object-name", text: o.name }),
            h("span", { class: "muted small", text: `${triangleCount(o.mesh.faces).toLocaleString()} tris${badges ? ` · ${badges}` : ""}` }),
          ),
          iconBtn(inMulti || isPrimary ? "✓" : "＋", `${inMulti || isPrimary ? "Remove" : "Add"} ${o.name} ${inMulti || isPrimary ? "from" : "to"} multi-selection`, () => {
            if (isPrimary) {
              const [next, ...rest] = [...app.multiSelected];
              app.selectedObject = next ?? null;
              app.multiSelected = new Set(rest);
            } else if (inMulti) app.multiSelected.delete(o.id);
            else if (!app.selectedObject) {
              select(o.id);
            } else {
              app.multiSelected.add(o.id);
              app.multiSelectMode = true;
            }
            emit();
            render();
          }, isPrimary || inMulti),
          iconBtn(icon(o.visible === false ? "eye-off" : "eye", 20), `${o.visible === false ? "Show" : "Hide"} ${o.name}`, () => {
            const show = o.visible === false; // capture first: the command mutates o in place
            if (run({ type: "object.setVisible", id: o.id, visible: show }).ok) {
              toast(show ? `"${o.name}" shown` : `"${o.name}" hidden — it will not export`, "info", { actionLabel: "Undo", onAction: undo });
            }
            render();
          }, o.visible === false),
          iconBtn(icon(o.locked ? "lock" : "unlock", 20), `${o.locked ? "Unlock" : "Lock"} ${o.name}`, () => {
            const lock = !o.locked;
            if (run({ type: "object.setLocked", id: o.id, locked: lock }).ok) {
              toast(lock ? `"${o.name}" locked — editing is blocked until unlocked` : `"${o.name}" unlocked`, "info", { actionLabel: "Undo", onAction: undo });
            }
            render();
          }, !!o.locked),
          iconBtn(icon("rename", 20), `Rename ${o.name}`, async () => {
            const name = await promptDialog({ title: "Object name", value: o.name, maxLength: 120 });
            if (name?.trim()) run({ type: "object.rename", id: o.id, name: name.trim().slice(0, 120) });
            render();
          }),
          iconBtn(icon("trash", 20), `Delete ${o.name}`, async () => {
            if (o.locked) return void toast(`"${o.name}" is locked — unlock it before deleting`, "error");
            if (!(await confirmDialog({ title: "Delete object", body: `Delete "${o.name}"? Undo can restore it.`, confirmLabel: "Delete", danger: true }))) return;
            if (run({ type: "object.delete", id: o.id }).ok) {
              if (app.selectedObject === o.id) select(null);
              app.multiSelected.delete(o.id);
              toast(`Deleted "${o.name}"`, "info", { actionLabel: "Undo", onAction: undo });
            }
            render();
          }),
        );
      });
      listBox.replaceChildren(
        h("p", { class: "muted small", text: "Tap a name to select it. Tick two objects to combine them with Boolean. Hidden objects do not export. Locked objects cannot be edited until unlocked." }),
        ...rows,
      );
    };
    {
      const search = h("input", {
        class: "objects-search", type: "search", placeholder: "Search objects…",
        "aria-label": "Search objects",
      }) as HTMLInputElement;
      search.addEventListener("input", () => { query = search.value.trim().toLowerCase(); render(); });
      searchEl = search;
      body.append(search);
    }
    body.append(listBox);
    render();
  });
}

function menuSheet(): void {
  openSheet("Menu", (body, close) => {
    const item = (label: string, fn: () => void | Promise<void>, icon: string) => btn(label, () => (close(), void fn()), { icon });
    const list = h(
        "div",
        { class: "list menu-grid" },
        item("New project", async () => {
          if (app.doc.objects.size > 0 && !(await confirmDialog({ title: "New project", body: "Start over with an empty scene? The current scene is kept as a backup (Menu → Restore previous scene).", confirmLabel: "Start new", danger: true }))) return;
          if (!(await backupOrConfirm())) return;
          app.doc.clear();
          resetAutosaveState();
          setProjectName("Untitled");
          select(null);
          documentReplaced();
        }, "＋"),
        item("Open project…", openProjectSheet, "📂"),
        item("Save project", saveProject, "💾"),
        item("Share project…", shareProject, "↗"),
        item("Import model…", importModel, "⬇"),
        item("Export…", exportSheet, "↗"),
        item("Objects…", objectsSheet, "▭"),
        item("AI agent (MCP)…", syncSheet, "✦"),
        item("Guide", () => startGuide(), "✦"),
        item("Rename project", async () => {
          const name = await promptDialog({ title: "Project name", value: project.name, maxLength: 80 });
          if (name?.trim()) {
            setProjectName(name.trim().slice(0, 80));
            emit();
          }
        }, "✎"),
      );
    body.append(
      list,
      h("p", { class: "muted small", text: `Facet ${APP_VERSION} · free & open source · exports OBJ, glTF/GLB, STL, Roblox .rbxm` }),
      h("p", { class: "muted small" }, h("a", { class: "privacy-link", href: "https://loduf645.github.io/Facet/PRIVACY", target: "_blank", rel: "noreferrer", text: "Privacy policy" })),
    );
    void readPrevAutosave().then((prev) => {
      if (prev) list.append(item("Restore previous scene", restorePrevScene, "⟳"));
    });
  });
}

// ------------------------------------------------------------------ contextual tool strip

/** Strip scroll is remembered per mode; one mode's offset must not leak into another. */
const stripScrollByMode: Partial<Record<Mode, number>> = {};
let stripMode: Mode | null = null;


// ------------------------------------------------------------------ object tools (Wave 2: mirror / array / weld / place)

type Axis = "x" | "y" | "z";

/** Picker row shared by the small tool sheets (same pattern as Deform). */
function choiceRow<T extends string>(label: string, options: [T, string][], current: () => T, set: (v: T) => void): HTMLButtonElement {
  const b = h("button", { class: "picker-btn", "aria-haspopup": "dialog", text: `${label}: ${options.find((o) => o[0] === current())?.[1]} ▾` });
  b.addEventListener("click", async () => {
    const v = await choiceDialog({ title: label, activeId: current(), choices: options.map(([id, l]) => ({ id, label: l })) });
    if (v) {
      set(v as T);
      b.textContent = `${label}: ${options.find((o) => o[0] === current())?.[1]} ▾`;
    }
  });
  return b;
}

function mirrorSheet(): void {
  const obj = requireObject();
  if (!obj) return;
  let axis: Axis = "x";
  let mode: "copy" | "live" | "merge" = "copy";
  let planeAt: "origin" | "object" = "origin";
  openSheet(`Mirror · ${obj.name}`, (body, close) => {
    body.append(
      h("p", { class: "muted", text: "Flip a copy of this object across a flat plane — handy for the other shoe, wing or wheel." }),
      choiceRow("Mirror across", [["x", "X (left ↔ right)"], ["y", "Y (up ↕ down)"], ["z", "Z (front ↔ back)"]], () => axis, (v) => (axis = v)),
      choiceRow("Plane", [["origin", "Through the scene centre"], ["object", "Through this object"]], () => planeAt, (v) => (planeAt = v)),
      choiceRow("Result", [
        ["copy", "Mirrored copy"],
        ["live", "Live copy (follows your edits)"],
        ["merge", "Merge into this object"],
      ], () => mode, (v) => (mode = v)),
      btn("Mirror", () => {
        const plane = planeAt === "object" ? obj.position[{ x: 0, y: 1, z: 2 }[axis]] : 0;
        const res = run({
          type: "object.mirror", id: obj.id, axis, plane,
          ...(mode === "live" ? { live: true } : {}),
          ...(mode === "merge" ? { apply: true } : {}),
        });
        if (!res.ok) return;
        close();
        if (mode === "merge") toast(`Mirrored half merged into "${obj.name}" — Undo separates`, "info", { actionLabel: "Undo", onAction: undo });
        else {
          const id = (res.result as { id: string }).id;
          select(id);
          const overlaps = Math.abs(obj.position[{ x: 0, y: 1, z: 2 }[axis]] - plane) < 0.01;
          toast(
            (mode === "live" ? "Live mirror added — it follows edits to the original" : "Mirrored copy added") +
              (overlaps ? " — it sits exactly on the original, drag it aside" : ""),
          );
        }
      }),
    );
  });
}

function arraySheet(): void {
  const obj = requireObject();
  if (!obj) return;
  let count = 3;
  let axis: Axis = "x";
  let spacing = Math.max(0.1, diag() * 0.6);
  let turnDeg = 0;
  openSheet(`Array · ${obj.name}`, (body, close) => {
    body.append(
      h("p", { class: "muted", text: "Repeat this object in a row — fence posts, windows, stairs. Count includes the original." }),
      slider("Count", count, 2, 20, 1, (v) => (count = Math.round(v)), (v) => `${Math.round(v)}`),
      choiceRow("Direction", [["x", "X (sideways)"], ["y", "Y (up)"], ["z", "Z (depth)"]], () => axis, (v) => (axis = v)),
      slider("Spacing", spacing, 0.05, 5, 0.05, (v) => (spacing = v), (v) => `${v.toFixed(2)} m`),
      slider("Turn each copy", turnDeg, -180, 180, 5, (v) => (turnDeg = v), (v) => `${Math.round(v)}°`),
      btn("Create array", () => {
        const offset: [number, number, number] = [0, 0, 0];
        offset[{ x: 0, y: 1, z: 2 }[axis]] = spacing;
        const res = run({
          type: "object.array", id: obj.id, count, offset,
          ...(turnDeg !== 0 ? { rotationStep: [0, (turnDeg * Math.PI) / 180, 0] as [number, number, number] } : {}),
        });
        if (!res.ok) return;
        close();
        const ids = (res.result as { ids: string[] }).ids;
        select(obj.id);
        app.multiSelected = new Set(ids);
        app.multiSelectMode = true;
        emit();
        toast(`${count} in a row — Undo removes the copies`, "info", { actionLabel: "Undo", onAction: undo });
      }),
    );
  });
}

function weldSheet(): void {
  const obj = requireObject();
  if (!obj) return;
  let distance = Math.max(0.001, diag() * 0.01);
  openSheet(`Weld points · ${obj.name}`, (body, close) => {
    body.append(
      h("p", { class: "muted", text: "Merge points that sit almost on top of each other. Fixes cracks and seams in imported models. Too large a distance squashes real detail — Undo brings it back." }),
      slider("Merge within", distance, 0.001, 0.5, 0.001, (v) => (distance = v), (v) => (v < 0.01 ? `${(v * 1000).toFixed(0)} mm` : `${(v * 100).toFixed(1)} cm`)),
      btn("Weld", () => void guardLargeMesh(obj, "Weld", () => {
        const res = run({ type: "mesh.weld", id: obj.id, distance });
        if (!res.ok) return;
        const r = res.result as { merged: number; facesBefore: number; facesAfter: number };
        close();
        toast(
          r.merged === 0
            ? "No points that close together — nothing merged"
            : `Merged ${r.merged} point${r.merged === 1 ? "" : "s"}${r.facesAfter < r.facesBefore ? `, removed ${r.facesBefore - r.facesAfter} collapsed faces` : ""}`,
          "info",
          r.merged ? { actionLabel: "Undo", onAction: undo } : undefined,
        );
      })),
    );
  });
}

/** Duplicate the whole selection (one undo step), shifted so copies are visible. */
function duplicateSelected(): void {
  const ids = selectedIds();
  if (ids.length === 0) return;
  const res = run({ type: "object.duplicate", ids, offset: [Math.max(0.2, diag() * 0.25), 0, 0], group: ids.length > 1 });
  if (!res.ok) return;
  const copies = (res.result as { ids: string[] }).ids;
  select(copies[0]);
  app.multiSelected = new Set(copies.slice(1));
  if (copies.length > 1) app.multiSelectMode = true;
  emit();
  toast(ids.length > 1 ? `Duplicated ${ids.length} objects` : "Duplicated — copy is selected");
}

function togglePlaceOnSurface(): void {
  const obj = requireObject();
  if (!obj) return;
  if (app.placeTargetId === obj.id) {
    app.placeTargetId = null;
    toast("Place on surface cancelled");
  } else {
    app.placeTargetId = obj.id;
    toast(`Tap another object's surface to place "${obj.name}" on it`);
  }
  emit();
}

function booleanSheet(): void {
  const [aId, bId] = selectedIds();
  const a = aId ? app.doc.objects.get(aId) : undefined;
  const b = bId ? app.doc.objects.get(bId) : undefined;
  if (!a || !b) return;
  openSheet(`Boolean · ${a.name} + ${b.name}`, (body, close) => {
    const apply = (op: "union" | "subtract" | "intersect") => {
      close();
      if (run({ type: "object.boolean", id: a.id, otherId: b.id, op }).ok) {
        select(a.id);
        toast(`Boolean ${op} done — Undo restores both`, "info", { actionLabel: "Undo", onAction: undo });
      }
    };
    body.append(h("div", { class: "list menu-grid" },
      btn(`Union (merge)`, () => apply("union")),
      btn(`Subtract (${a.name} − ${b.name})`, () => apply("subtract")),
      btn(`Intersect (overlap only)`, () => apply("intersect")),
    ));
    body.append(h("p", { class: "muted", text: "Both objects must be closed solids. The result replaces the first object; the second is consumed. One Undo restores both." }));
  });
}

function groupsSheet(): void {
  openSheet("Groups", (body, close) => {
    const stats = app.doc.groupStats();
    if (stats.length === 0) {
      body.append(h("p", { class: "muted", text: "No groups yet. Turn on Select multiple, tap objects, then Group." }));
      return;
    }
    for (const g of stats) {
      body.append(h("div", { class: "list" },
        btn(`${g.name} · ${g.objectCount} objects · ${g.triangles.toLocaleString()} tris`, () => {
          close();
          const [first, ...rest] = g.objectIds;
          select(first ?? null);
          app.multiSelected = new Set(rest);
          app.multiSelectMode = rest.length > 0;
          emit();
        }),
        btn(`Delete group "${g.name}"`, () => { run({ type: "group.delete", id: g.id }); close(); groupsSheet(); }, { danger: true }),
      ));
    }
  });
}

function renderStrip(vp: Viewport): void {
  const strip = $("strip");
  if (stripMode !== null) stripScrollByMode[stripMode] = strip.scrollLeft;
  stripMode = app.mode;
  const scrollLeft = stripScrollByMode[app.mode] ?? 0; // rebuilding must not yank the tool strip back to the start
  strip.replaceChildren();
  strip.className = app.mode === "animate" ? "timeline" : "";
  const obj = selectedObject();
  const items: HTMLElement[] = [];
  const need = !obj;

  if (app.mode === "object" && app.doc.objects.size === 0) {
    // Empty scene (1.3.0): three real next steps instead of a dock of
    // dead tools — the other modes already did this, Object did not.
    items.push(
      h("span", { class: "muted", text: "Nothing here yet." }),
      btn("Add a shape", addSheet, { icon: "＋" }),
      btn("Import model…", () => void importModel(), { icon: "⬇" }),
      btn("Open project…", openProjectSheet, { icon: "📂" }),
      btn(`Snap step: ${app.snap.step} m`, async () => {
        const v = await choiceDialog({ title: "Snap step", activeId: String(app.snap.step), choices: ["0.1", "0.25", "0.5", "1"].map((n) => ({ id: n, label: `${n} m` })) });
        if (!v) return;
        app.snap.step = Number(v);
        try { localStorage.setItem("facet.snapStep", v); } catch { /* ignore */ }
        emit();
      }, { icon: "▦" }),
    );
    strip.append(...items);
    strip.scrollLeft = scrollLeft;
    return;
  }
  if (app.mode === "object") {
    const dock: DockItem[] = [
      { label: "Move", icon: "move", active: app.moveTool && !need, disabled: need, onTap: () => ((app.moveTool = !app.moveTool), emit()) },
      { label: app.moveAxis === "free" ? "Axis: free" : `Axis: ${app.moveAxis.toUpperCase()}`, icon: "move", active: app.moveAxis !== "free", disabled: need || !app.moveTool, onTap: async () => {
        const v = await choiceDialog({ title: "Move axis", activeId: app.moveAxis, choices: [
          { id: "free", label: "Free (any direction)" },
          { id: "x", label: "X only (left ↔ right)" },
          { id: "y", label: "Y only (up ↕ down)" },
          { id: "z", label: "Z only (front ↔ back)" },
        ] });
        if (!v) return;
        app.moveAxis = v as typeof app.moveAxis;
        toast(app.moveAxis === "free" ? "Move axis: free" : `Move axis locked to ${app.moveAxis.toUpperCase()}`);
        emit();
      } },
      { label: `Snap ${app.snap.step}`, icon: "frame", active: app.snap.on, disabled: need || !app.moveTool, onTap: () => {
        app.snap.on = !app.snap.on;
        toast(app.snap.on ? `Grid snap on (${app.snap.step} m)` : "Grid snap off");
        emit();
      } },
      { label: "Transform", icon: "transform", disabled: need, onTap: transformSheet },
      { label: "Material", icon: "material", disabled: need, onTap: materialSheet },
      { label: "Frame", icon: "frame", onTap: () => vp.frame() },
      { label: "Objects", icon: "object", disabled: app.doc.objects.size === 0, onTap: objectsSheet },
      ...(selectedIds().length === 2 ? [{ label: "Boolean", icon: "boolean", onTap: booleanSheet } satisfies DockItem] : []),
      ...(selectedIds().length >= 2 ? [{ label: `Group (${selectedIds().length})`, icon: "group", onTap: async () => {
        const name = await promptDialog({ title: "Group name", value: "Group", maxLength: 120 });
        if (name?.trim() && run({ type: "group.create", name: name.trim().slice(0, 120), objectIds: selectedIds() }).ok) toast(`Group "${name.trim()}" created`);
      } } satisfies DockItem] : []),
      { label: selectedIds().length > 1 ? `Delete (${selectedIds().length})` : "Delete", icon: "trash", disabled: need, danger: !need, onTap: () => {
        if (!obj) return;
        const ids = selectedIds();
        const label = ids.length > 1 ? `${ids.length} objects` : `"${obj.name}"`;
        // Live mirror copies first: deleting a source also removes its
        // copies, so source-first order made the copy's delete fail the batch.
        const ordered = [...ids].sort((a, b) =>
          Number(Boolean(app.doc.objects.get(b)?.mirrorOf)) - Number(Boolean(app.doc.objects.get(a)?.mirrorOf)));
        const ok = ids.length > 1
          ? runBatch(ordered.map((id) => ({ type: "object.delete", id }) as Command)).ok
          : run({ type: "object.delete", id: obj.id }).ok;
        if (ok) {
          select(null);
          hapticTick();
          toast(`Deleted ${label}`, "info", { actionLabel: "Undo", onAction: undo });
        }
      } },
    ];
    const overflow: DockItem[] = [
      { label: `Snap step: ${app.snap.step} m`, icon: "frame", group: "Selection", sub: "grid size for Snap", onTap: async () => {
        const v = await choiceDialog({ title: "Snap step", activeId: String(app.snap.step), choices: ["0.1", "0.25", "0.5", "1"].map((n) => ({ id: n, label: `${n} m` })) });
        if (!v) return;
        app.snap.step = Number(v);
        try { localStorage.setItem("facet.snapStep", v); } catch { /* ignore */ }
        toast(app.snap.on ? `Grid snap step ${app.snap.step} m` : `Snap step set to ${app.snap.step} m (snap is off)`);
        emit();
      } },
      { label: "Frame all", icon: "frame", group: "Selection", sub: "fit whole scene", onTap: () => vp.frame(1.15, true) },
      { label: app.multiSelectMode ? "Select multiple: ON" : "Select multiple", icon: "select-multi", group: "Selection", active: app.multiSelectMode, onTap: () => { app.multiSelectMode = !app.multiSelectMode; if (!app.multiSelectMode) app.multiSelected = new Set(); emit(); } },
      { label: "Groups…", icon: "group", group: "Selection", onTap: groupsSheet },
      { label: selectedIds().length === 2 ? "Boolean" : "Boolean (pick 2 objects)", icon: "boolean", group: "Selection", disabled: selectedIds().length !== 2, onTap: booleanSheet },
      { label: obj?.visible === false ? "Show object" : "Hide object", icon: "object", group: "Object", disabled: need, onTap: () => obj && run({ type: "object.setVisible", id: obj.id, visible: obj.visible === false }) },
      { label: obj?.locked ? "Unlock object" : "Lock object", icon: "object", group: "Object", disabled: need, active: !!obj?.locked, onTap: () => obj && run({ type: "object.setLocked", id: obj.id, locked: !obj.locked }) },
      { label: selectedIds().length > 1 ? `Duplicate (${selectedIds().length})` : "Duplicate", icon: "duplicate", group: "Object", disabled: need, onTap: duplicateSelected },
      { label: "Mirror…", icon: "mirror", group: "Object", disabled: need, onTap: mirrorSheet },
      { label: "Array…", icon: "array", group: "Object", disabled: need, onTap: arraySheet },
      { label: app.placeTargetId ? "Place on surface: ON" : "Place on surface", icon: "place", group: "Object", active: !!app.placeTargetId, disabled: need, onTap: togglePlaceOnSurface },
      { label: "Rename", icon: "rename", group: "Object", disabled: need, onTap: async () => {
        const name = obj && (await promptDialog({ title: "Object name", value: obj.name, maxLength: 120 }));
        if (obj && name?.trim()) run({ type: "object.rename", id: obj.id, name: name.trim().slice(0, 120) });
      } },
      { label: "Center origin", icon: "origin", group: "Origin & transform", disabled: need, onTap: () => obj && run({ type: "object.setOrigin", id: obj.id, origin: "center" }) },
      { label: "Origin to bottom", icon: "origin-bottom", group: "Origin & transform", disabled: need, onTap: () => obj && run({ type: "object.setOrigin", id: obj.id, origin: "bottom" }) },
      { label: "Apply transform", icon: "transform", group: "Origin & transform", disabled: need, onTap: () => obj && run({ type: "object.applyTransform", id: obj.id }) },
      { label: "Repair mesh", icon: "repair", group: "Mesh", sub: "fix holes & bad faces", disabled: need, onTap: repairObject },
      { label: "Weld points…", icon: "weld", group: "Mesh", sub: "merge close points", disabled: need, onTap: weldSheet },
      { label: "Decimate…", icon: "decimate", group: "Mesh", sub: "reduce triangles", disabled: need, onTap: decimateSheet },
      { label: "Deform…", icon: "deform", group: "Mesh", disabled: need, onTap: deformSheet },
      { label: "Smooth", icon: "smooth", group: "Mesh", disabled: need, onTap: () => obj && void guardLargeMesh(obj, "Smooth", () => run({ type: "mesh.subdivide", id: obj.id, smooth: true }), triangleCount(obj.mesh.faces) * 4) },
      { label: "Unwrap UVs", icon: "unwrap", group: "UV", sub: "prepare for painting", disabled: need, onTap: unwrapSheet },
      { label: "Pack UVs", icon: "pack", group: "UV", sub: "tidy texture layout", disabled: need, onTap: packObjectUVs },
    ];
    renderDock(strip, dock, overflow, (n, sz) => icon(n, sz), (more) =>
      openSheet("More tools", (body, close) => {
        // Grouped icon tiles: the overflow items always carried icons, the
        // old sheet just never rendered them (plain text boxes, no groups).
        const groups = new Map<string, DockItem[]>();
        for (const m of more) groups.set(m.group ?? "Tools", [...(groups.get(m.group ?? "Tools") ?? []), m]);
        for (const [group, items] of groups) {
          body.append(
            h("h3", { class: "menu-group", text: group }),
            h(
              "div",
              { class: "list menu-grid" },
              ...items.map((m) =>
                btn(m.label, () => (close(), m.onTap()), {
                  iconName: m.icon,
                  active: m.active,
                  disabled: m.disabled,
                  danger: m.danger,
                  sub: m.sub,
                  className: "menu-tile",
                }),
              ),
            ),
          );
        }
      }),
    );
    strip.scrollLeft = scrollLeft;
    return;
  } else if (app.mode === "animate" && app.doc.objects.size > 0) {
    renderTimeline(strip);
    strip.scrollLeft = scrollLeft;
    return;
  } else if (app.doc.objects.size === 0) {
    // Empty scene: one clear next step instead of a strip of dead tools.
    items.push(
      h("span", { class: "muted", text: "Nothing here yet." }),
      btn("Add a shape", addSheet, { icon: "＋" }),
    );
  } else if (app.mode === "edit") {
    const n = app.selectedFaces.size;
    const faces = targetFaces();
    items.push(
      btn("Faces", () => ((app.selectKind = "face"), emit()), { active: app.selectKind === "face" }),
      btn("Edges", () => ((app.selectKind = "edge"), emit()), { active: app.selectKind === "edge" }),
      btn("Points", () => ((app.selectKind = "vertex"), emit()), { active: app.selectKind === "vertex" }),
      btn("Box select", () => {
        app.boxSelect = !app.boxSelect;
        if (app.boxSelect) toast("Drag a box around what you want to select");
        emit();
      }, { active: app.boxSelect }),
    );
    if (app.selectKind === "vertex") {
      const m = app.selectedVertices.size;
      const axisBtn = (axis: typeof app.vertexAxis, label: string) =>
        btn(label, () => ((app.vertexAxis = axis), emit()), { active: app.vertexAxis === axis });
      items.push(
        h("span", { class: "muted", text: m ? `${m} point${m === 1 ? "" : "s"}` : "Tap points" }),
        axisBtn("free", "Free"),
        axisBtn("x", "X"),
        axisBtn("y", "Y"),
        axisBtn("z", "Z"),
        btn("Soft drag", () => ((app.proportional.on = !app.proportional.on), emit()), { active: app.proportional.on }),
      );
      if (app.proportional.on) {
        items.push(
          h("div", { class: "strip-slider" }, slider("Reach", app.proportional.radius, 0.05, 1, 0.01, (v) => (app.proportional.radius = v), (v) => `${Math.round(v * 100)}%`, true, undefined, "Soft drag reach")),
        );
      }
      items.push(
        btn("Weld close points", weldSheet, { disabled: need }),
        btn("Select all", () => {
          if (!obj) return;
          if (obj.mesh.vertexCount > 250_000) return void toast("Too many points to select all at once — use Box select on a smaller area", "error");
          app.selectedVertices = new Set(obj.mesh.positions.map((_, i) => i));
          emit();
        }, { icon: "▣", disabled: need }),
        btn("Clear", () => ((app.selectedVertices = new Set()), emit()), { icon: "☐", disabled: m === 0 }),
      );
    } else if (app.selectKind === "edge") {
      const m = app.selectedEdges.size;
      items.push(
        btn("Bevel edges", () => {
          if (!obj || m === 0) return;
          const edges = [...app.selectedEdges].map((k) => k.split(":").map(Number) as [number, number]);
          run({ type: "mesh.bevelEdges", id: obj.id, edges, width: app.amount * diag() * 0.2, segments: 2 });
        }, { icon: "◱", disabled: need || m === 0 }),
        btn("Select all", () => {
          if (!obj) return;
          if (obj.mesh.faces.length > 250_000) return void toast("Too many edges to select all at once — use Box select on a smaller area", "error");
          const all = new Set<string>();
          for (const face of obj.mesh.faces) for (let i = 0; i < face.length; i++) all.add(edgeKeyOf(face[i], face[(i + 1) % face.length]));
          app.selectedEdges = all;
          emit();
        }, { icon: "▣", disabled: need }),
        btn("Clear", () => ((app.selectedEdges = new Set()), emit()), { icon: "☐", disabled: m === 0 }),
        h("span", { class: "muted", text: m ? `${m} edge${m === 1 ? "" : "s"}` : "Tap edges" }),
        h("div", { class: "strip-slider" }, slider("Amount", app.amount, 0.02, 1, 0.01, (v) => (app.amount = v), undefined, true, undefined, "Bevel width")),
      );
    } else items.push(
      btn("Extrude", () => { if (obj && n > 0 && run({ type: "mesh.extrude", id: obj.id, faces: [...app.selectedFaces], distance: app.amount * diag() * 0.5 }).ok) app.selectedEdges = new Set(); }, { icon: "⬆", disabled: need || n === 0 }),
      btn("Inset", () => { if (obj && n > 0 && run({ type: "mesh.inset", id: obj.id, faces: [...app.selectedFaces], amount: Math.min(0.9, app.amount) }).ok) app.selectedEdges = new Set(); }, { icon: "◱", disabled: need || n === 0 }),
      btn("Bevel", () => { if (obj && n > 0 && run({ type: "mesh.bevel", id: obj.id, faces: [...app.selectedFaces], amount: Math.min(0.9, Math.max(0.01, app.amount)) }).ok) app.selectedEdges = new Set(); }, { iconName: "bevel", disabled: need || n === 0 }),
      btn("Subdivide", () => {
        if (!obj) return;
        const total = triangleCount(obj.mesh.faces);
        const targeted = faces ? faces.reduce((sum, f) => sum + Math.max(0, (obj.mesh.faces[f]?.length ?? 2) - 2), 0) : total;
        void guardLargeMesh(obj, "Subdivide", () => { if (run({ type: "mesh.subdivide", id: obj.id, faces }).ok) { app.selectedEdges = new Set(); emit(); } }, total + targeted * 3);
      }, { icon: "▦", disabled: need }),
      btn("Loop cut", () => ((app.loopCutTool = !app.loopCutTool), emit()), { icon: "┿", active: app.loopCutTool, disabled: need }),
      btn("Delete faces", () => {
        if (obj && n > 0 && run({ type: "mesh.deleteFaces", id: obj.id, faces: [...app.selectedFaces] }).ok) {
          app.selectedEdges = new Set();
          hapticTick();
          toast(`Deleted ${n} face${n === 1 ? "" : "s"}`, "info", { actionLabel: "Undo", onAction: undo });
        }
      }, { icon: "✂", disabled: need || n === 0, danger: true }),
      btn("Flip", () => obj && run({ type: "mesh.flipNormals", id: obj.id, faces }), { icon: "⇄", disabled: need }),
      btn("Select all", () => { if (!obj) return; if (obj.mesh.faces.length > 250_000) return void toast("Too many faces to select all at once — use Box select on a smaller area", "error"); app.selectedFaces = new Set(obj.mesh.faces.map((_, i) => i)); emit(); }, { icon: "▣", disabled: need }),
      btn("Clear", () => ((app.selectedFaces = new Set()), emit()), { icon: "☐", disabled: n === 0 }),
      h("div", { class: "strip-slider" }, slider("Amount", app.amount, 0.02, 1, 0.01, (v) => (app.amount = v), undefined, true, undefined, "Extrude and inset amount")),
    );
  } else if (app.mode === "sculpt") {
    const kinds: [SculptKind, string][] = [["draw", "Draw"], ["smooth", "Smooth"], ["inflate", "Inflate"], ["flatten", "Flatten"], ["pinch", "Pinch"]];
    for (const [k, label] of kinds) items.push(btn(label, () => ((app.sculpt.type = k), emit()), { active: app.sculpt.type === k }));
    items.push(
      btn("Invert", () => ((app.sculpt.invert = !app.sculpt.invert), emit()), { active: app.sculpt.invert, icon: "±" }),
      btn("Mirror X", () => ((app.sculpt.symmetry = !app.sculpt.symmetry), emit()), { active: app.sculpt.symmetry }),
      h("div", { class: "strip-slider" }, slider("Size", app.sculpt.radius, 0.02, 1, 0.01, (v) => (app.sculpt.radius = v), () => (obj ? sculptRadius(obj.mesh).toFixed(2) : "–"), true, undefined, "Sculpt brush size")),
      h("div", { class: "strip-slider" }, slider("Strength", app.sculpt.strength, 0.05, 1, 0.01, (v) => (app.sculpt.strength = v), undefined, true, undefined, "Sculpt brush strength")),
    );
  } else {
    const swatch = h("button", { class: "swatch-btn", "aria-label": "Brush colour", onclick: () => openSheet("Brush colour", (body) => body.append(colorPicker(app.paint.color, (rgb) => { app.paint.color = rgb; swatch.style.background = rgbToHex(rgb); }))) });
    swatch.style.background = rgbToHex(app.paint.color);
    items.push(swatch,
      btn("Paint", () => ((app.paint.erase = false), (app.paint.picking = false), emit()), { icon: "🖌", active: !app.paint.erase && !app.paint.picking }),
      btn("Erase", () => ((app.paint.erase = true), (app.paint.picking = false), emit()), { icon: "⌫", active: app.paint.erase }),
      btn("Pick colour", () => {
        app.paint.picking = !app.paint.picking;
        if (app.paint.picking) toast("Tap the model to pick its colour");
        emit();
      }, { active: app.paint.picking }),
      btn("Fill layer", () => {
        const t = ensurePaintTarget();
        if (t && run({ type: "texture.fill", textureId: t.textureId, layerId: t.layerId, color: [...app.paint.color, 255] }).ok) {
          toast("Layer filled", "info", { actionLabel: "Undo", onAction: undo });
        }
      }, { icon: "▩", disabled: need }),
      btn("Unwrap UVs", unwrapSheet, { icon: "▦", disabled: need }),
      btn("Adjust", adjustSheet, { icon: "◐", disabled: need }),
      btn("Layers", layersSheet, { icon: "▤", disabled: need }),
      h("div", { class: "strip-slider" }, slider("Size", app.paint.size, 2, 200, 1, (v) => (app.paint.size = v), (v) => `${v.toFixed(0)}px`, true, undefined, "Paint brush size")),
      h("div", { class: "strip-slider" }, slider("Hardness", app.paint.hardness, 0, 1, 0.01, (v) => (app.paint.hardness = v), undefined, true, undefined, "Paint brush hardness")),
      h("div", { class: "strip-slider" }, slider("Opacity", app.paint.opacity, 0.05, 1, 0.01, (v) => (app.paint.opacity = v), undefined, true, undefined, "Paint brush opacity")),
    );
  }
  strip.append(...items);
  strip.scrollLeft = scrollLeft;
}

// ------------------------------------------------------------------ animation timeline

const fmtTime = (t: number) => `${t.toFixed(2)}s`;
let timelineRefs: { slider: HTMLInputElement; readout: HTMLElement; marks: HTMLElement } | null = null;

function renderTimeline(strip: HTMLElement): void {
  const clip = activeClip();
  const obj = selectedObject();
  timelineRefs = null;

  if (!clip) {
    strip.append(
      h("div", { class: "timeline-empty" }, h("div", { class: "muted", text: "No animation yet. Create a clip, select an object, then add keyframes." }), btn("New clip", createClip, { icon: "＋" })),
    );
    return;
  }

  const slider = h("input", { type: "range", min: "0", max: String(clip.duration), step: String(1 / clip.fps), value: String(app.anim.time), "aria-label": "Timeline" });
  const readout = h("output", { class: "time", text: `${fmtTime(app.anim.time)} / ${fmtTime(clip.duration)}` });
  const marks = h("div", { class: "marks" });
  const drawMarks = () => {
    marks.replaceChildren(
      ...selectedKeyTimes().map((t) => {
        const b = h("button", { class: "mark", "aria-label": `Keyframe at ${fmtTime(t)}`, onclick: () => (pause(), seek(t), commitTime(), emit()) });
        b.style.left = `calc(10px + (100% - 20px) * ${t / clip.duration})`;
        return b;
      }),
    );
  };
  drawMarks();
  slider.addEventListener("pointerdown", () => pause());
  slider.addEventListener("input", () => seek(Number(slider.value)));
  slider.addEventListener("change", () => (commitTime(), emit()));
  timelineRefs = { slider, readout, marks };

  const clips = [...app.doc.clips.values()];
  const select_ = h("button", { class: "picker-btn clip-picker", "aria-haspopup": "dialog", "aria-label": "Clip", text: `${clip.name} ▾`, onclick: async () => {
    const v = await choiceDialog({ title: "Clip", activeId: clip.id, choices: clips.map((c) => ({ id: c.id, label: c.name })) });
    if (!v) return;
    app.anim.clipId = v;
    app.anim.time = 0;
    pause();
    seek(0);
    commitTime();
    emit();
  } });

  const hasKeyHere = obj ? selectedKeyTimes().some((t) => Math.abs(t - app.anim.time) < 0.5 / clip.fps) : false;
  strip.append(
    h("div", { class: "timeline-row" }, select_, btn("New", createClip, { icon: "＋" }), btn("Clip settings", clipSheet, { icon: "⚙" }), btn("Delete clip", () => void deleteClipFlow(), { icon: "🗑", danger: true, className: "keep-label" }), btn("Auto-key", () => ((app.anim.autoKey = !app.anim.autoKey), emit()), { icon: "●", active: app.anim.autoKey })),
    h("div", { class: "timeline-row" }, btn(app.anim.playing ? "Pause" : "Play", () => (app.anim.playing ? pause() : play()), { icon: app.anim.playing ? "⏸" : "▶", active: app.anim.playing }), h("div", { class: "scrub" }, slider, marks), readout),
    h(
      "div",
      { class: "timeline-row" },
      btn("Add key", () => keySelected(), { icon: "◆", disabled: !obj }),
      btn("Pos", () => keySelected(["position"]), { icon: "✥", disabled: !obj }),
      btn("Rot", () => keySelected(["rotation"]), { icon: "⟳", disabled: !obj }),
      btn("Scale", () => keySelected(["scale"]), { icon: "⤢", disabled: !obj }),
      btn("Delete key", deleteKeyAtPlayhead, { icon: "◇", disabled: !hasKeyHere, danger: true }),
    ),
  );
}

async function deleteClipFlow(): Promise<boolean> {
  const clip = activeClip();
  if (!clip) return false;
  if (!(await confirmDialog({ title: "Delete clip", body: `Delete "${clip.name}" and its keyframes?`, confirmLabel: "Delete", danger: true }))) return false;
  run({ type: "anim.deleteClip", id: clip.id });
  app.anim.clipId = null;
  hapticTick();
  toast(`Deleted clip "${clip.name}"`, "info", { actionLabel: "Undo", onAction: undo });
  return true;
}

function clipSheet(): void {
  const clip = activeClip();
  if (!clip) return;
  openSheet("Clip settings", (body, close) => {
    const name = h("input", { type: "text", value: clip.name, maxLength: 120, "aria-label": "Clip name" });
    const duration = h("input", { type: "number", min: "0.1", max: "3600", step: "0.1", value: String(clip.duration), "aria-label": "Duration in seconds" });
    const fps = h("input", { type: "number", min: "1", max: "240", step: "1", value: String(clip.fps), "aria-label": "Frames per second" });
    const loop = h("input", { type: "checkbox", checked: clip.loop, "aria-label": "Loop" });
    body.append(
      h("div", { class: "col" }, h("span", { class: "muted small", text: "Name" }), name),
      h("div", { class: "col" }, h("span", { class: "muted small", text: "Duration (seconds)" }), duration),
      h("div", { class: "col" }, h("span", { class: "muted small", text: "Frames per second" }), fps),
      h("label", { class: "row" }, h("span", { text: "Loop" }), loop),
      btn("Apply", () => {
        run({ type: "anim.updateClip", id: clip.id, name: name.value.trim() || clip.name, duration: Math.max(0.1, Number(duration.value) || clip.duration), fps: Math.round(Math.min(240, Math.max(1, Number(fps.value) || clip.fps))), loop: loop.checked });
        close();
      }),
      btn("Delete clip", async () => { if (await deleteClipFlow()) close(); }, { icon: "🗑", danger: true }),
    );
  });
}


export function initUi(vp: Viewport): void {
  viewportRef = vp;
  initToasts();
  initHud(vp);
  initGuide({
    onOpenAiAgent: syncSheet,
    prepare: () => {
      if (app.mode !== "object") setMode("object");
      if (document.body.classList.contains("ui-hidden")) {
        document.body.classList.remove("ui-hidden");
        const hideBtn = document.querySelector(".hide-ui-btn");
        hideBtn?.setAttribute("aria-label", "Hide interface");
        hideBtn?.setAttribute("aria-pressed", "false");
      }
    },
    getObjectCount: () => app.doc.objects.size,
    hasSelection: () => !!selectedObject(),
    isMoveOn: () => app.moveTool,
    materialSignature: () => {
      const o = selectedObject();
      const m = o?.slots.map((s) => (s ? app.doc.materials.get(s) : undefined)).find(Boolean);
      const sig = m ? [m.id, ...m.baseColor, m.metallic, m.roughness].join(":") : "default";
      return `${o?.id ?? ""}|${sig}`;
    },
    cameraMoved: (cb) => {
      const start = vp.getCameraState().position;
      const timer = window.setInterval(() => {
        const p = vp.getCameraState().position;
        if (Math.hypot(p[0] - start[0], p[1] - start[1], p[2] - start[2]) > 0.05) cb();
      }, 300);
      return () => window.clearInterval(timer);
    },
  });

  const top = $("topbar");
  const tabs = $("tabs");
  const hint = $("hint");

  const fab = h("button", { class: "fab cut", "aria-label": "Add object", onclick: addSheet }, icon("plus", 26));
  const hideBtn = h("button", { class: "hide-ui-btn", "aria-label": "Hide interface", title: "Hide interface", "aria-pressed": "false" }, icon("eye", 22));
  hideBtn.onclick = () => {
    const hidden = document.body.classList.toggle("ui-hidden");
    hideBtn.setAttribute("aria-label", hidden ? "Show interface" : "Hide interface");
    hideBtn.setAttribute("aria-pressed", String(hidden));
  };
  document.getElementById("app")!.append(fab, hideBtn);

  const renderTop = () => {
    top.replaceChildren(
      h("button", { class: "icon-btn", "aria-label": "Menu", title: "Menu", onclick: menuSheet }, icon("menu", 22)),
      h("div", { class: "title-block" },
        h("div", { class: "title", text: project.name }),
        autosaveState.at && autosaveState.project === project.name
          ? h("div", { class: `autosave-status${autosaveState.ok ? "" : " bad"}`, text: autosaveState.ok
              ? `Autosaved ${new Date(autosaveState.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
              : "Autosave failed" })
          : null,
      ),
      h("button", { class: "icon-btn", "aria-label": "Undo", disabled: !app.doc.canUndo, onclick: undo }, icon("undo", 22)),
      h("button", { class: "icon-btn", "aria-label": "Redo", disabled: !app.doc.canRedo, onclick: redo }, icon("redo", 22)),
      h("button", { class: `icon-btn sync ${app.sync?.status ?? "none"}`, "aria-label": "AI agent session", title: "AI agent (MCP)", onclick: syncSheet }, icon("sparkle", 22)),
    );
  };

  const renderTabs = () => {
    const modes: [Mode, string, IconName][] = [["object", "Object", "object"], ["edit", "Edit", "edit"], ["sculpt", "Sculpt", "sculpt"], ["paint", "Paint", "paint"], ["animate", "Animate", "animate"]];
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Mode");
    tabs.replaceChildren(
      ...modes.map(([m, label, name], i) =>
        h(
          "button",
          {
            class: `tab${app.mode === m ? " active" : ""}`,
            role: "tab",
            "aria-selected": String(app.mode === m),
            "aria-label": label,
            onclick: () => setMode(m),
            // Arrow/Home/End keys move between modes like a native tab list.
            onkeydown: (e: KeyboardEvent) => {
              const next =
                e.key === "ArrowRight" || e.key === "ArrowDown" ? (i + 1) % modes.length
                : e.key === "ArrowLeft" || e.key === "ArrowUp" ? (i + modes.length - 1) % modes.length
                : e.key === "Home" ? 0
                : e.key === "End" ? modes.length - 1
                : -1;
              if (next < 0) return;
              e.preventDefault();
              setMode(modes[next][0]);
              (tabs.children[next] as HTMLElement | undefined)?.focus();
            },
          },
          h("span", { class: "ico" }, icon(name, 22)),
          h("span", { text: label }),
        ),
      ),
    );
  };

  let lastTopSig: string | null = null;
  let lastTabsSig: string | null = null;
  let lastStripSig: string | null = null;
  const render = () => {
    // Rebuilding top/tabs/strip destroys the focused element and drops
    // keyboard focus to <body> . Remember it by region +
    // aria-label/text and restore after the rebuild; disabled targets
    // (e.g. Undo with an empty stack) simply stay unfocused.
    const active = document.activeElement as HTMLElement | null;
    const region = active && active !== document.body
      ? [top, tabs, $("strip")].find((r) => r.contains(active))
      : undefined;
    const focusKey = region && active
      ? active.getAttribute("aria-label") ?? active.textContent?.trim() ?? null
      : null;
    document.getElementById("app")!.dataset.mode = app.mode;
    // Only rebuild a region when what it displays actually changed.
    // Recreating identical DOM on every emit leaves ghost/double text
    // on Android WebView (old layer under new at a sub-pixel offset).
    const clip = activeClip();
    const topSig = signature([project.name, app.doc.canUndo, app.doc.canRedo, app.sync?.status ?? "none", autosaveState.at, autosaveState.ok]);
    const tabsSig = signature([app.mode]);
    const stripSig = signature([
      app.mode, app.selectedObject, app.doc.objects.size, app.doc.version,
      app.selectedFaces.size, app.selectKind, app.selectedEdges.size, app.selectedVertices.size, app.vertexAxis, app.proportional.on, app.moveTool, app.moveAxis, app.snap.on, app.loopCutTool, app.boxSelect, app.amount,
      app.multiSelectMode, [...app.multiSelected].join(","), app.doc.groups.size, app.snap.step,
      app.sculpt, app.paint, app.anim.playing, app.anim.autoKey, app.anim.clipId,
      Math.round(app.anim.time * 1000), clip?.name, clip?.duration, clip?.fps,
      selectedObject()?.name,
    ]);
    if (shouldRebuild(lastTopSig, topSig)) { lastTopSig = topSig; renderTop(); }
    if (shouldRebuild(lastTabsSig, tabsSig)) { lastTabsSig = tabsSig; renderTabs(); }
    if (shouldRebuild(lastStripSig, stripSig)) { lastStripSig = stripSig; renderStrip(vp); }
    const nextHint = hintText(app.mode, !!selectedObject(), app.doc.objects.size > 0, selectedObject()?.name, app.moveTool, app.loopCutTool, app.selectKind, app.multiSelectMode, !!app.placeTargetId, app.paint.picking, app.boxSelect);
    if (hint.textContent !== nextHint) hint.textContent = nextHint;
    hint.classList.toggle("hidden", false);
    if (region && focusKey && document.activeElement === document.body) {
      const target = [...region.querySelectorAll<HTMLElement>("button, input, [tabindex]")].find(
        (el) => (el.getAttribute("aria-label") ?? el.textContent?.trim()) === focusKey && !el.hasAttribute("disabled"),
      );
      target?.focus({ preventScroll: true });
    }
  };
  onChange(render);
  onPose(() => {
    const clip = activeClip();
    if (!timelineRefs || !clip) return;
    timelineRefs.slider.value = String(app.anim.time);
    timelineRefs.readout.textContent = `${fmtTime(app.anim.time)} / ${fmtTime(clip.duration)}`;
  });
  render();
}
