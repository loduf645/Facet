import "./style.css";
import { app, emit, onChange, select, toast, validateSelection } from "./state";
import { choiceDialog } from "./dialog";
import { loadStoredSession, setViewHandler, SyncClient } from "./sync";
import { loadProjectName, preserveDamagedAutosave, project, readAutosaveState, setProjectName, writeAutosave } from "./files";
import { createHooks } from "./tools";
import { backToObjectMode, closeTopSheet, initUi } from "./ui";
import { registerBackButton } from "./back";
import { startGuideIfNeeded } from "./guide";
import { Viewport } from "./viewport";

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
let viewport: Viewport;
viewport = new Viewport(canvas, createHooks(() => viewport));
initUi(viewport);
registerBackButton(closeTopSheet, backToObjectMode, async () => { await flushAutosaveNow(); });

// Agent vision : screenshot/camera/selection requests from the MCP session.
setViewHandler((action, params) => {
  switch (action) {
    case "screenshot":
      return viewport.screenshot(params as Parameters<Viewport["screenshot"]>[0]);
    case "setCamera": {
      const p = params as { position: [number, number, number]; target: [number, number, number] };
      viewport.setCameraState(p.position, p.target);
      return { ok: true, camera: viewport.getCameraState() };
    }
    case "getCamera":
      return viewport.getCameraState();
    case "select": {
      const id = (params as { id: string | null }).id;
      if (id !== null && !app.doc.objects.has(id)) throw new Error(`No object ${id}`);
      select(id);
      emit();
      return { ok: true, selectedObject: app.selectedObject };
    }
    case "getSelection":
      return { selectedObject: app.selectedObject, selectedFaces: [...app.selectedFaces] };
    case "notify": {
      const p = params as { message: string; kind?: "info" | "error" };
      toast(p.message, p.kind ?? "info");
      return { ok: true };
    }
    case "ask": {
      const p = params as { title: string; body?: string | null; choices: { id: string; label: string }[] };
      return choiceDialog({ title: p.title, body: p.body ?? undefined, choices: p.choices }).then((choice) => ({ ok: true, choice }));
    }
    default:
      throw new Error(`Unknown view action ${action}`);
  }
});

// Restore gate: the UI renders before the async restore lands, and the
// empty-state invites edits that the restored scene would then silently
// overwrite on a slow phone. Block input until restore settles.
const restoreGate = document.createElement("div");
restoreGate.className = "restore-gate";
restoreGate.setAttribute("role", "status");
restoreGate.textContent = "Loading your scene…";
document.body.appendChild(restoreGate);

let restoreDone = false;
// restore the previous session's scene
void (async () => {
 try {
  const { text: saved, damagedText } = await readAutosaveState();
  if (damagedText) {
    const where = await preserveDamagedAutosave(damagedText);
    toast(
      saved
        ? "One autosave copy was damaged; your scene was restored from the good copy and the damaged one was kept aside."
        : where
          ? `Your previous scene could not be opened (damaged or too large for this version). A copy was saved${where !== "aside" ? ` to ${where}/recovered-autosave.facet` : " aside"} so it is not lost.`
          : "Your previous scene could not be opened (damaged or too large for this version), and saving a copy failed too — storage may be full.",
      "error",
      { durationMs: 9000 },
    );
  }
  if (saved) {
    try {
      app.doc.load(saved);
      const name = loadProjectName();
      if (name) setProjectName(name);
      validateSelection();
      emit();
      viewport.frame();
    } catch (e) {
      console.warn("autosave could not be restored", e);
      // Never open to a silently empty scene: say what happened and
      // where the recoverable copy lives (audit 1.2.0).
      toast("Your previous scene could not be restored automatically. Menu → Restore previous scene may still have it.", "error", { durationMs: 7000 });
    }
  }
 } finally {
  restoreDone = true;
  restoreGate.remove(); // never lock the app behind the loading overlay
 }
  // First-install guide starts only now: UI rendered, scene restored.
  startGuideIfNeeded();
  const session = loadStoredSession();
  if (session) {
    app.sync = new SyncClient(session);
    app.sync.start();
  }
})();

// autosave, debounced; never while a gesture has the document dirty 
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let lastSaved = -1;
let saveFailureToastShown = false;
// Single-flight: two overlapping flushes used to race for the same rotating
// slot, and a slow older write could land after a newer one, quietly
// restoring stale work on the next launch. Queue instead of overlapping.
let flushing = false;
let flushQueued = false;
const flushAutosave = () => {
  if (!restoreDone) return; // never overwrite the stored scene before restore reads it
  if (app.activeDrag || app.transientPose) return scheduleAutosave(); // retry after gesture/preview settles
  if (app.doc.version === lastSaved) return;
  if (flushing) {
    flushQueued = true;
    return;
  }
  flushing = true;
  const version = app.doc.version;
  let landed = false;
  let serialized: string;
  try {
    serialized = app.doc.serialize();
  } catch {
    flushing = false;
    return;
  }
  void writeAutosave(serialized).then((ok) => {
    landed = ok;
    if (ok) {
      lastSaved = Math.max(lastSaved, version); // only mark saved after the write actually landed
      saveFailureToastShown = false;
    } else if (!saveFailureToastShown) {
      saveFailureToastShown = true;
      toast("Autosave failed — storage may be full. Save the project from the menu to keep it safe.", "error");
    }
  }).finally(() => {
    flushing = false;
    // Edits that arrived mid-write (or a queued flush) save right away,
    // in order, instead of waiting for the next change that may never come.
    // A failed write does not retry itself in a loop: the next edit (or a
    // queued flush from backgrounding) tries again.
    if (flushQueued || (landed && app.doc.version !== lastSaved)) {
      flushQueued = false;
      flushAutosave();
    }
  });
};
const scheduleAutosave = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (app.activeDrag) return scheduleAutosave(); // retry after the gesture settles
    if ("requestIdleCallback" in window) requestIdleCallback(flushAutosave, { timeout: 2000 });
    else flushAutosave();
  }, 1500);
};
onChange(() => {
  if (app.doc.version !== lastSaved) scheduleAutosave();
});
/** Immediate autosave for Back-exit: waits for the write to land. */
async function flushAutosaveNow(): Promise<void> {
  clearTimeout(saveTimer);
  if (!restoreDone || app.activeDrag || app.transientPose || app.doc.version === lastSaved) return;
  // Join the single-flight queue instead of racing the debounce flush.
  for (let i = 0; flushing && i < 40; i++) await new Promise((r) => setTimeout(r, 50));
  if (flushing || app.doc.version === lastSaved) return;
  flushing = true;
  try {
    const version = app.doc.version;
    if (await writeAutosave(app.doc.serialize())) lastSaved = Math.max(lastSaved, version);
  } finally {
    flushing = false;
  }
}
// Closing/backgrounding must not lose the last edits inside the debounce window.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushAutosave();
});
window.addEventListener("pagehide", flushAutosave);

// handy for debugging in the browser console and for automated smoke tests
Object.assign(window, { facet: { app, viewport, select, project } });
