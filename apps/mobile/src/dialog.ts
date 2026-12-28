/**
 * In-app dialogs (redesign Phase 2), replacing native confirm()/prompt().
 * Rendered into #sheet-root; styling lives in style.css
 * (.dialog-scrim, .dialog, .dialog-body, .dialog-actions, .dialog-input).
 * No imports from ui.ts to avoid cycles.
 */

import { setOverlayOpen } from "./render-gate";

export interface ConfirmOptions {
  title: string;
  body?: string;
  confirmLabel: string;
  danger?: boolean;
}

export interface Choice {
  id: string;
  label: string;
  kind?: "primary" | "danger" | "ghost";
}

export interface ChoiceOptions {
  title: string;
  body?: string;
  choices: Choice[];
  /** Currently active choice: focused first and marked, so Enter is a no-op. */
  activeId?: string;
}

export interface PromptOptions {
  title: string;
  value: string;
  maxLength: number;
  placeholder?: string;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

interface Mounted<T> {
  panel: HTMLDivElement;
  actions: HTMLDivElement;
  resolve: (value: T) => void;
  cleanup: () => void;
}

/** Mounts scrim + panel into #sheet-root and wires Escape-to-cancel. */
let dialogGateSeq = 0;
const openDialogCancels: (() => void)[] = [];

/** Cancels the topmost dialog (Android Back). True when one was open. */
export function closeTopDialog(): boolean {
  const cancel = openDialogCancels[openDialogCancels.length - 1];
  if (!cancel) return false;
  cancel();
  return true;
}
function mount<T>(title: string, body: string | undefined, cancelValue: T): Mounted<T> & { promise: Promise<T> } {
  const root = document.getElementById("sheet-root") ?? document.body;
  const gateId = `dialog:${title}:${++dialogGateSeq}`;
  setOverlayOpen(gateId, true);
  const scrim = el("div", "dialog-scrim");
  const panel = el("div", "dialog cut");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.setAttribute("aria-label", title);
  panel.append(el("h2", undefined, title));
  if (body) panel.append(el("p", "dialog-body", body));
  const actions = el("div", "dialog-actions");
  panel.append(actions);
  scrim.append(panel);
  root.append(scrim);

  let resolveFn: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => {
    resolveFn = res;
  });
  let settled = false;
  const cancelSelf = () => resolve(cancelValue);
  openDialogCancels.push(cancelSelf);
  const cleanup = () => {
    document.removeEventListener("keydown", onKey, true);
    const i = openDialogCancels.indexOf(cancelSelf);
    if (i >= 0) openDialogCancels.splice(i, 1);
    scrim.remove();
    setOverlayOpen(gateId, false);
  };
  const resolve = (value: T) => {
    if (settled) return;
    settled = true;
    cleanup();
    resolveFn(value);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      resolve(cancelValue);
    }
  };
  document.addEventListener("keydown", onKey, true);
  scrim.addEventListener("mousedown", (e) => {
    if (e.target === scrim) resolve(cancelValue);
  });

  return { panel, actions, resolve, cleanup, promise };
}

function actionButton(label: string, kind: "primary" | "danger" | "ghost" | undefined, onClick: () => void): HTMLButtonElement {
  const btn = el("button", `btn${kind === "primary" ? " dialog-primary" : kind === "danger" ? " dialog-danger" : ""}`);
  btn.type = "button";
  btn.textContent = label;
  btn.setAttribute("aria-label", label);
  btn.addEventListener("click", onClick);
  return btn;
}

export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  const { actions, resolve, promise } = mount<boolean>(opts.title, opts.body, false);
  const cancel = actionButton("Cancel", "ghost", () => resolve(false));
  const confirm = actionButton(opts.confirmLabel, opts.danger ? "danger" : "primary", () => resolve(true));
  actions.append(cancel, confirm);
  // Focus the safe choice so an accidental Enter/Space doesn't confirm.
  cancel.focus();
  return promise;
}

export function choiceDialog(opts: ChoiceOptions): Promise<string | null> {
  const { actions, resolve, promise } = mount<string | null>(opts.title, opts.body, null);
  let focusTarget: HTMLButtonElement | null = null;
  for (const choice of opts.choices) {
    const active = choice.id === opts.activeId;
    const btn = actionButton(active ? `${choice.label} ✓` : choice.label, choice.kind, () => resolve(choice.id));
    if (active) btn.setAttribute("aria-current", "true");
    actions.append(btn);
    if (active) focusTarget = btn;
    else if (!focusTarget && choice.kind !== "danger") focusTarget = btn;
  }
  (focusTarget ?? actions.querySelector("button"))?.focus();
  return promise;
}

export function promptDialog(opts: PromptOptions): Promise<string | null> {
  const { panel, actions, resolve, promise } = mount<string | null>(opts.title, undefined, null);
  const input = el("input", "dialog-input");
  input.type = "text";
  input.value = opts.value;
  input.maxLength = opts.maxLength;
  if (opts.placeholder) input.placeholder = opts.placeholder;
  input.setAttribute("aria-label", opts.title);
  panel.insertBefore(input, actions);

  const submit = () => {
    const value = input.value.trim();
    resolve(value === "" ? null : value);
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    }
  });
  actions.append(
    actionButton("Cancel", "ghost", () => resolve(null)),
    actionButton("OK", "primary", submit),
  );
  input.focus();
  input.select();
  return promise;
}
