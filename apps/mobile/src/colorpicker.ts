/**
 * Facet colour picker (Faceted Night redesign, Phase 2).
 *
 * Vanilla DOM component: saturation/value field, hue slider, preset +
 * recent swatches and a hex chip. Styling lives in style.css under the
 * cp-* classes; only dynamic values (field gradient, thumb position,
 * swatch colours) are set inline.
 */

type Rgb = [number, number, number];

const RECENT_KEY = "facet.recentColors";
const MAX_RECENT = 8;

const PRESETS: Rgb[] = [
  [255, 93, 93], // red
  [255, 157, 77], // orange (Object)
  [255, 209, 102], // yellow
  [91, 227, 160], // green
  [79, 216, 245], // cyan (Edit)
  [96, 165, 255], // blue
  [180, 155, 255], // violet (Sculpt)
  [255, 119, 180], // pink (Paint)
];

// ------------------------------------------------------------------ colour math

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

/** RGB 0-255 -> HSV (h 0-360, s/v 0-1). Achromatic colours report h = 0. */
function rgbToHsv([r, g, b]: Rgb): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === rn) h = 60 * (((gn - bn) / d) % 6);
    else if (max === gn) h = 60 * ((bn - rn) / d + 2);
    else h = 60 * ((rn - gn) / d + 4);
  }
  if (h < 0) h += 360;
  const s = max === 0 ? 0 : d / max;
  return [h, s, max];
}

/** HSV (h 0-360, s/v 0-1) -> RGB 0-255. */
function hsvToRgb(h: number, s: number, v: number): Rgb {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let rn = 0;
  let gn = 0;
  let bn = 0;
  if (h < 60) [rn, gn] = [c, x];
  else if (h < 120) [rn, bn] = [x, c];
  else if (h < 180) [gn, bn] = [c, x];
  else if (h < 240) [gn, bn] = [x, c];
  else if (h < 300) [rn, bn] = [x, c];
  else [rn, gn] = [c, x];
  return [
    Math.round((rn + m) * 255),
    Math.round((gn + m) * 255),
    Math.round((bn + m) * 255),
  ];
}

function rgbToHex([r, g, b]: Rgb): string {
  const part = (n: number) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, "0");
  return `#${part(r)}${part(g)}${part(b)}`.toUpperCase();
}

/** Parses "#RGB" / "RRGGBB" style input; returns null when invalid. */
function parseHex(text: string): Rgb | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text.trim());
  if (!m) return null;
  let hex = m[1];
  if (hex.length === 3) hex = hex.split("").map((ch) => ch + ch).join("");
  const n = parseInt(hex, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// ------------------------------------------------------------------ recent colours

function loadRecent(): Rgb[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: Rgb[] = [];
    for (const entry of parsed) {
      if (typeof entry !== "string") continue;
      const rgb = parseHex(entry);
      if (rgb) out.push(rgb);
      if (out.length >= MAX_RECENT) break;
    }
    return out;
  } catch {
    return [];
  }
}

function saveRecent(colors: Rgb[]): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(colors.map(rgbToHex)));
  } catch {
    // Storage may be unavailable (private mode, quota); recents are optional.
  }
}

// ------------------------------------------------------------------ component

/**
 * onPreview fires continuously while dragging (cheap, non-committal);
 * onChange fires once per gesture on commit. Without onPreview both go to
 * onChange (brush colour, where every update is already harmless).
 */
export function colorPicker(
  initial: [number, number, number],
  onChange: (rgb: [number, number, number]) => void,
  onPreview?: (rgb: [number, number, number]) => void,
): HTMLElement {
  let [h, s, v] = rgbToHsv(initial);
  let recent = loadRecent();

  const root = document.createElement("div");
  root.className = "cp";

  // Saturation / value field -------------------------------------------------
  const field = document.createElement("div");
  field.className = "cp-field";
  field.setAttribute("role", "slider");
  field.setAttribute("aria-label", "Saturation and brightness");
  field.tabIndex = 0; // keyboard reachable ; arrows below
  field.style.touchAction = "none";

  const thumb = document.createElement("div");
  thumb.className = "cp-thumb";
  thumb.setAttribute("aria-hidden", "true");
  field.append(thumb);

  // Hue slider ---------------------------------------------------------------
  const hue = document.createElement("input");
  hue.type = "range";
  hue.className = "cp-hue";
  hue.min = "0";
  hue.max = "360";
  hue.step = "1";
  hue.setAttribute("aria-label", "Hue");

  // Swatches -----------------------------------------------------------------
  const swatches = document.createElement("div");
  swatches.className = "cp-swatches";

  // Hex chip -----------------------------------------------------------------
  const hexChip = document.createElement("button");
  hexChip.type = "button";
  hexChip.className = "cp-hex";
  hexChip.setAttribute("aria-label", "Edit hex colour");

  root.append(field, hue, swatches, hexChip);

  // State sync ---------------------------------------------------------------
  let editingHex = false;

  function currentRgb(): Rgb {
    return hsvToRgb(h, s, v);
  }

  function render(): void {
    field.style.background =
      `linear-gradient(to top, #000, transparent), ` +
      `linear-gradient(to right, #fff, hsl(${h}, 100%, 50%))`;
    thumb.style.left = `${s * 100}%`;
    thumb.style.top = `${(1 - v) * 100}%`;
    if (document.activeElement !== hue) hue.value = String(Math.round(h));
    if (!editingHex) hexChip.textContent = rgbToHex(currentRgb());
    field.setAttribute(
      "aria-valuetext",
      `Saturation ${Math.round(s * 100)}%, brightness ${Math.round(v * 100)}%`,
    );
  }

  function emit(): void {
    render();
    (onPreview ?? onChange)(currentRgb());
  }

  /** Commits the colour once per gesture and records it in the recent list. */
  function commit(): void {
    onChange(currentRgb());
    const hex = rgbToHex(currentRgb());
    recent = [currentRgb(), ...recent.filter((c) => rgbToHex(c) !== hex)].slice(0, MAX_RECENT);
    saveRecent(recent);
    renderSwatches();
  }

  function setRgb(rgb: Rgb): void {
    const [nh, ns, nv] = rgbToHsv(rgb);
    // Keep the previous hue for achromatic colours so dragging saturation
    // back up does not snap to red.
    if (ns > 0) h = nh;
    s = ns;
    v = nv;
    emit();
  }

  // Field dragging -----------------------------------------------------------
  let dragging = false;

  function fieldToSv(e: PointerEvent): void {
    const rect = field.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    s = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    v = 1 - clamp((e.clientY - rect.top) / rect.height, 0, 1);
    emit();
  }

  field.addEventListener("pointerdown", (e) => {
    dragging = true;
    try {
      field.setPointerCapture(e.pointerId);
    } catch {
      // Capture is best-effort; move/up on the field still work without it.
    }
    fieldToSv(e);
    e.preventDefault();
  });
  field.addEventListener("pointermove", (e) => {
    if (dragging) fieldToSv(e);
  });
  const endDrag = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    try {
      field.releasePointerCapture(e.pointerId);
    } catch {
      // Already released.
    }
    commit();
  };
  field.addEventListener("pointerup", endDrag);
  field.addEventListener("pointercancel", endDrag);

  // Keyboard: arrows move saturation/brightness (Shift = coarse), preview
  // live, commit once when the key is released — same contract as dragging.
  let keyDirty = false;
  field.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    if (e.key === "ArrowRight") s = clamp(s + step, 0, 1);
    else if (e.key === "ArrowLeft") s = clamp(s - step, 0, 1);
    else if (e.key === "ArrowUp") v = clamp(v + step, 0, 1);
    else if (e.key === "ArrowDown") v = clamp(v - step, 0, 1);
    else if (e.key === "Home") s = 0;
    else if (e.key === "End") s = 1;
    else return;
    e.preventDefault();
    keyDirty = true;
    emit();
  });
  field.addEventListener("keyup", () => {
    if (!keyDirty) return;
    keyDirty = false;
    commit();
  });
  field.addEventListener("blur", () => {
    if (!keyDirty) return;
    keyDirty = false;
    commit();
  });

  // Hue ----------------------------------------------------------------------
  hue.addEventListener("input", () => {
    h = clamp(Number(hue.value), 0, 360);
    emit();
  });
  hue.addEventListener("change", commit);

  // Swatches -----------------------------------------------------------------
  function swatchButton(rgb: Rgb): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cp-swatch";
    btn.style.background = rgbToHex(rgb);
    btn.title = rgbToHex(rgb);
    btn.setAttribute("aria-label", `Colour ${rgbToHex(rgb)}`);
    btn.addEventListener("click", () => {
      setRgb(rgb);
      commit();
    });
    return btn;
  }

  function renderSwatches(): void {
    swatches.replaceChildren(
      ...PRESETS.map(swatchButton),
      ...recent.map(swatchButton),
    );
  }

  // Hex editing --------------------------------------------------------------
  hexChip.addEventListener("click", () => {
    if (editingHex) return;
    editingHex = true;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "cp-hex";
    input.value = rgbToHex(currentRgb());
    input.maxLength = 7;
    input.setAttribute("aria-label", "Hex colour");
    input.autocomplete = "off";
    input.spellcheck = false;
    hexChip.replaceWith(input);
    input.focus();
    input.select();

    let done = false;
    const finish = (apply: boolean) => {
      if (done) return;
      done = true;
      editingHex = false;
      input.replaceWith(hexChip);
      if (apply) {
        const rgb = parseHex(input.value);
        if (rgb) {
          setRgb(rgb);
          commit();
          return;
        }
      }
      render();
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") finish(true);
      else if (e.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
  });

  renderSwatches();
  render();
  return root;
}
