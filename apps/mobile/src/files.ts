import { Capacitor } from "@capacitor/core";
import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import { Share } from "@capacitor/share";
import { bytesToBase64, importGltf, importObj, importRbxm, importStl, safeName, type ExportFile, type ImportResult } from "@facet/io";
import { FacetDocument } from "@facet/engine";
import { app, documentReplaced, emit, select, toast } from "./state";
import { confirmDialog } from "./dialog";

export const project = { name: "Untitled" };

import pkg from "../package.json";
export const APP_VERSION: string = pkg.version;
/** Last autosave outcome, shown under the project name (1.3.0). */
export const autosaveState: { at: number | null; ok: boolean; project: string | null } = { at: null, ok: true, project: null };
/** Call when a different project replaces the scene (even with the same name). */
export function resetAutosaveState(): void {
  lastSavedFile = null; // a different project must re-confirm overwriting a same-named file
  autosaveState.at = null;
  autosaveState.ok = true;
  autosaveState.project = null;
  emit();
}

const NAME_KEY = "facet.projectName";
const PREV_NAME_KEY = "facet.prevProjectName";

/** Project name survives restarts alongside the autosave (it is not in the document). */
export function setProjectName(name: string): void {
  project.name = name;
  try { localStorage.setItem(NAME_KEY, name); } catch { /* storage unavailable */ }
}
export function loadProjectName(): string | null {
  try { return localStorage.getItem(NAME_KEY); } catch { return null; }
}

const native = () => Capacitor.isNativePlatform();

// ------------------------------------------------------------------ delivering files to the user

/** The user declined to replace existing files: not an error, no toast spam. */
export class DeliverCancelled extends Error {
  constructor() {
    super("Cancelled");
    this.name = "DeliverCancelled";
  }
}

/**
 * Saves files straight into the public Documents/Facet folder on Android
 * (visible in any file manager, no share sheet), plain downloads in a
 * browser. Returns where they landed, for the toast. Falls back to the
 * app-specific external folder if Documents is not writable.
 *
 * With confirmOverwrite, existing files are named in a confirmation first:
 * save/export used to replace a same-named project (or a name that collides
 * after safeName, "My Model!" vs "My Model?") without a word. A write that
 * fails mid-set removes the new partial files it just created in that
 * folder, so a fallback never leaves a mixed old/new set behind.
 */
export async function deliverFiles(
  files: ExportFile[],
  _title: string,
  opts?: { confirmOverwrite?: boolean },
): Promise<string> {
  if (native()) {
    for (const directory of [Directory.Documents, Directory.External]) {
      const paths = files.map((f) => `Facet/${safeName(f.name, "file")}`);
      const existing: string[] = [];
      for (const [i, path] of paths.entries()) {
        try {
          await Filesystem.stat({ path, directory });
          existing.push(files[i].name);
        } catch {
          /* does not exist yet */
        }
      }
      if (opts?.confirmOverwrite && existing.length > 0) {
        const ok = await confirmDialog({
          title: "Replace existing file?",
          body: `${existing.join(", ")} already exists in ${directory === Directory.Documents ? "Documents/Facet" : "the app folder"}. Replace ${existing.length === 1 ? "it" : "them"}? The old ${existing.length === 1 ? "file is" : "files are"} lost.`,
          confirmLabel: "Replace",
          danger: true,
        });
        if (!ok) throw new DeliverCancelled();
      }
      const writtenNew: string[] = [];
      try {
        for (const [i, f] of files.entries()) {
          const path = paths[i];
          await Filesystem.writeFile(
            typeof f.data === "string"
              ? { path, data: f.data, directory, encoding: Encoding.UTF8, recursive: true }
              : { path, data: bytesToBase64(f.data), directory, recursive: true },
          );
          if (!existing.includes(f.name)) writtenNew.push(path);
        }
        return directory === Directory.Documents ? "Documents/Facet" : "Android/data app folder/Facet";
      } catch (e) {
        if (e instanceof DeliverCancelled) throw e;
        // Remove only files this attempt created; pre-existing files that
        // were already replaced cannot be restored, but no new partial set
        // is left next to them.
        for (const path of writtenNew) {
          try { await Filesystem.deleteFile({ path, directory }); } catch { /* best effort */ }
        }
        // try the next location
      }
    }
    throw new Error("Could not write to device storage");
  }
  for (const f of files) {
    const blob = new Blob([f.data as BlobPart], { type: f.mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = f.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
  return "Downloads";
}

/** Explicit share-sheet path (Menu → Share project), separate from saving. */
export async function shareProject(): Promise<void> {
  const name = safeName(project.name, "project");
  const file: ExportFile = { name: `${name}.facet`, mime: "application/json", data: app.doc.serialize() };
  try {
    if (!native()) {
      await deliverFiles([file], `${project.name}.facet`);
      return;
    }
    const path = `facet-export/${file.name}`;
    const written = await Filesystem.writeFile({ path, data: file.data as string, directory: Directory.Cache, encoding: Encoding.UTF8, recursive: true });
    await Share.share({ title: `${project.name}.facet`, files: [written.uri], dialogTitle: `${project.name}.facet` });
  } catch (e) {
    // Dismissing the share sheet is a choice, not an error.
    const msg = e instanceof Error ? e.message : String(e);
    if (!/cancel/i.test(msg)) toast(`Could not share project: ${msg}`, "error");
  }
}

/** .facet files this app saved into Documents/Facet (newest first). */
export async function listSavedProjects(): Promise<{ name: string; directory: Directory; mtime: number }[]> {
  if (!native()) return [];
  const found: { name: string; directory: Directory; mtime: number }[] = [];
  for (const directory of [Directory.Documents, Directory.External]) {
    try {
      const { files } = await Filesystem.readdir({ path: "Facet", directory });
      for (const f of files) {
        if (f.type === "file" && /\.facet$/i.test(f.name)) found.push({ name: f.name, directory, mtime: f.mtime ?? 0 });
      }
    } catch {
      // folder does not exist yet
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime);
}

export async function openSavedProject(name: string, directory: Directory): Promise<void> {
  try {
    const r = await Filesystem.readFile({ path: `Facet/${name}`, directory, encoding: Encoding.UTF8 });
    if (typeof r.data !== "string") throw new Error("Unreadable file");
    await openProjectText(r.data, name);
  } catch (e) {
    toast(`Could not open file: ${e instanceof Error ? e.message : e}`, "error");
  }
}

// ------------------------------------------------------------------ autosave

const AUTOSAVE = "autosave.facet";
const AUTOSAVE_B = "autosave.b.facet";
const AUTOSAVE_META_KEY = "facet.autosaveSlot";
/** One backup slot: the scene that Open / New / Restore replaced, so one wrong tap is recoverable. */
const AUTOSAVE_PREV = "autosave.prev.facet";

async function writeSlot(path: string, text: string): Promise<boolean> {
  try {
    if (native()) await Filesystem.writeFile({ path, data: text, directory: Directory.Data, encoding: Encoding.UTF8 });
    else localStorage.setItem(`facet.${path}`, text);
    return true;
  } catch (e) {
    console.warn("autosave failed", e);
    return false;
  }
}

async function readSlot(path: string): Promise<string | null> {
  try {
    if (native()) {
      const r = await Filesystem.readFile({ path, directory: Directory.Data, encoding: Encoding.UTF8 });
      return typeof r.data === "string" ? r.data : null;
    }
    return localStorage.getItem(`facet.${path}`);
  } catch {
    return null;
  }
}

/**
 * Two rotating autosave slots: each write lands in the slot that does NOT
 * hold the newest good copy, so a crash mid-write can only destroy the
 * older copy. readAutosave returns the newest slot that still parses as
 * a Facet file, falling back to the older one.
 */
export async function writeAutosave(text: string): Promise<boolean> {
  let newest: string | null = null;
  try { newest = localStorage.getItem(AUTOSAVE_META_KEY); } catch { /* ignore */ }
  const target = newest === AUTOSAVE ? AUTOSAVE_B : AUTOSAVE;
  if (!(await writeSlot(target, text))) {
    autosaveState.at = Date.now(); autosaveState.ok = false; autosaveState.project = project.name; emit();
    return false;
  }
  try { localStorage.setItem(AUTOSAVE_META_KEY, target); } catch { /* ignore */ }
  autosaveState.at = Date.now(); autosaveState.ok = true; autosaveState.project = project.name; emit();
  return true;
}

export interface AutosaveRead {
  /** Newest slot that still parses, or null (fresh install / both damaged). */
  text: string | null;
  /**
   * Newest non-empty slot that failed to parse (torn write, or a legacy
   * scene the current caps reject). Reported so the caller can warn and
   * preserve it instead of silently opening an empty scene and letting
   * the next edits overwrite both slots (release gate 1.3.0).
   */
  damagedText: string | null;
}

export async function readAutosaveState(): Promise<AutosaveRead> {
  let newest: string | null = null;
  try { newest = localStorage.getItem(AUTOSAVE_META_KEY); } catch { /* ignore */ }
  const order = newest === AUTOSAVE_B ? [AUTOSAVE_B, AUTOSAVE] : [AUTOSAVE, AUTOSAVE_B];
  let damagedText: string | null = null;
  let good: { slot: string; text: string } | null = null;
  for (const slot of order) {
    const text = await readSlot(slot);
    if (!text) continue;
    try {
      FacetDocument.fromText(text);
      good ??= { slot, text };
    } catch {
      // torn write in this slot: remember it, try the older copy
      damagedText ??= text;
    }
  }
  if (good) {
    // Point metadata at the good slot: the next write must target the
    // damaged slot, not overwrite the only surviving copy.
    if (good.slot !== order[0]) { try { localStorage.setItem(AUTOSAVE_META_KEY, good.slot); } catch { /* ignore */ } }
    return { text: good.text, damagedText };
  }
  return { text: null, damagedText };
}

export async function readAutosave(): Promise<string | null> {
  return (await readAutosaveState()).text;
}

const AUTOSAVE_DAMAGED = "autosave.damaged.facet";

/**
 * Keeps a damaged autosave out of the rotating slots' reach: parked in
 * app data, and on Android also copied to Documents/Facet as
 * recovered-autosave.facet so the user can see/share the raw file.
 * Returns where the visible copy landed, or null when only parked.
 */
export async function preserveDamagedAutosave(text: string): Promise<string | null> {
  const slotOk = await writeSlot(AUTOSAVE_DAMAGED, text);
  if (!native()) return slotOk ? "aside" : null;
  // Same damaged text on every launch must not overwrite a copy the user
  // may have edited in Documents/Facet meanwhile.
  try {
    if (localStorage.getItem("facet.damagedPreserved") === `${text.length}:${[...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7)}`) return "Documents/Facet";
  } catch { /* ignore */ }
  try {
    const where = await deliverFiles(
      [{ name: "recovered-autosave.facet", mime: "application/json", data: text }],
      "recovered-autosave.facet",
    );
    try { localStorage.setItem("facet.damagedPreserved", `${text.length}:${[...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7)}`); } catch { /* ignore */ }
    return where;
  } catch {
    return slotOk ? "aside" : null;
  }
}
export const readPrevAutosave = (): Promise<string | null> => readSlot(AUTOSAVE_PREV);

/**
 * Parks the current scene in the backup slot before something replaces it.
 * Returns false when the write failed: callers promised the user a backup,
 * so they must ask before continuing without one instead of silently
 * discarding the only copy.
 */
export async function backupCurrentScene(): Promise<boolean> {
  if (app.doc.objects.size === 0) return true;
  // Name only after the scene itself is stored, so a failed write cannot
  // leave the backup name pointing at the previous backup's data.
  if (!(await writeSlot(AUTOSAVE_PREV, app.doc.serialize()))) return false;
  try { localStorage.setItem(PREV_NAME_KEY, project.name); } catch { /* ignore */ }
  return true;
}

/** Backup, or explicit user consent to continue without one. False = abort. */
export async function backupOrConfirm(): Promise<boolean> {
  if (await backupCurrentScene()) return true;
  return confirmDialog({
    title: "Backup failed",
    body: "The current scene could not be backed up (storage may be full). Continue without a backup? The current scene will be lost.",
    confirmLabel: "Continue without backup",
    danger: true,
  });
}

/** Swaps the current scene with the backup slot (Restore previous scene in the menu). */
export async function restorePrevScene(): Promise<void> {
  const prev = await readPrevAutosave();
  if (!prev) return void toast("No previous scene saved", "error");
  let prevName = "Restored scene";
  try { prevName = localStorage.getItem(PREV_NAME_KEY) || prevName; } catch { /* ignore */ }
  if (app.doc.objects.size > 0 && !(await confirmDialog({
    title: "Restore previous scene",
    body: `Replace the current scene with "${prevName}"? The current scene becomes the new backup.`,
    confirmLabel: "Restore",
  }))) return;
  try {
    FacetDocument.fromText(prev); // validate before touching the live document
  } catch {
    return void toast("The saved previous scene is damaged and cannot be restored", "error");
  }
  if (!(await backupOrConfirm())) return;
  app.doc.load(prev);
  resetAutosaveState();
  setProjectName(prevName);
  select(null);
  documentReplaced();
  toast(`Restored "${prevName}"`);
}

// ------------------------------------------------------------------ picking and importing files

export function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.style.display = "none";
    input.onchange = () => {
      resolve(input.files?.[0] ?? null);
      input.remove();
    };
    input.oncancel = () => {
      resolve(null);
      input.remove();
    };
    document.body.appendChild(input);
    input.click();
  });
}

async function openProjectText(text: string, fileName: string): Promise<void> {
  FacetDocument.fromText(text); // validate first: a bad file must not cost the current scene
  if (app.doc.objects.size > 0 && !(await confirmDialog({
    title: "Open project",
    body: `Replace the current scene with "${fileName}"? The current scene is kept as a backup (Menu → Restore previous scene).`,
    confirmLabel: "Open",
  }))) return;
  if (!(await backupOrConfirm())) return;
  app.doc.load(text);
  resetAutosaveState();
  setProjectName(fileName.replace(/\.facet$/i, ""));
  select(null);
  documentReplaced();
  toast(`Opened ${fileName}`);
}

/** Reject absurd files before reading them into WebView memory (parsers cap geometry, but too late). */
const MAX_PICK_BYTES = 128 * 1024 * 1024;
function tooLarge(file: File): boolean {
  if (file.size <= MAX_PICK_BYTES) return false;
  toast(`"${file.name}" is ${(file.size / 1048576).toFixed(0)} MB — too large for Facet to open safely (limit 128 MB).`, "error", { durationMs: 7000 });
  return true;
}

/** Browse-anywhere fallback (system picker); the in-app list is the main path. */
export async function openProject(): Promise<void> {
  const file = await pickFile(".facet,application/json");
  if (!file || tooLarge(file)) return;
  try {
    await openProjectText(await file.text(), file.name);
  } catch (e) {
    toast(`Could not open file: ${e instanceof Error ? e.message : e}`, "error");
  }
}

export async function importModel(): Promise<void> {
  const file = await pickFile(".obj,.stl,.glb,.gltf,.rbxm");
  if (!file || tooLarge(file)) return;
  const ext = file.name.split(".").pop()?.toLowerCase();
  const base = file.name.replace(/\.[^.]+$/, "");
  try {
    let result: ImportResult;
    if (ext === "obj") result = importObj(await file.text(), base);
    else if (ext === "stl") result = importStl(new Uint8Array(await file.arrayBuffer()), base);
    else if (ext === "glb") result = importGltf(new Uint8Array(await file.arrayBuffer()), { name: base });
    else if (ext === "gltf") result = importGltf(await file.text(), { name: base });
    else if (ext === "rbxm") result = importRbxm(new Uint8Array(await file.arrayBuffer()));
    else throw new Error("Unsupported file type");
    if (result.objects.length === 0) throw new Error(result.warnings[0] ?? "Nothing to import");
    const ids = app.doc.importObjects(result.objects);
    select(ids[0] ?? null);
    documentReplaced();
    const n = result.warnings.length;
    toast(
      n > 0
        ? `Imported with ${n} note${n === 1 ? "" : "s"}: ${result.warnings[0]}${n > 1 ? ` (+${n - 1} more)` : ""}`
        : `Imported ${ids.length} object${ids.length === 1 ? "" : "s"}`,
      "info",
      // Import warnings are long and matter; 2.6s was not enough to read.
      n > 0 ? { durationMs: 7000 } : undefined,
    );
  } catch (e) {
    toast(`Import failed: ${e instanceof Error ? e.message : e}`, "error");
  }
}

/** Last file this session saved: re-saving it is routine, no confirmation.
 *  Saving onto any other existing file (another project, a safeName
 *  collision) asks first. */
let lastSavedFile: string | null = null;

export async function saveProject(): Promise<void> {
  const name = safeName(project.name, "project");
  const fileName = `${name}.facet`;
  try {
    const where = await deliverFiles(
      [{ name: fileName, mime: "application/json", data: app.doc.serialize() }],
      fileName,
      { confirmOverwrite: lastSavedFile !== fileName },
    );
    lastSavedFile = fileName;
    toast(`Saved ${fileName} to ${where}`);
  } catch (e) {
    if (e instanceof DeliverCancelled) return void toast("Save cancelled — existing file kept");
    toast(`Could not save project: ${e instanceof Error ? e.message : e}`, "error");
  }
}
