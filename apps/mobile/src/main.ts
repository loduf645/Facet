import "./style.css";
import { app, emit, onChange, select, toast, validateSelection } from "./state";
import { choiceDialog } from "./dialog";
import { loadStoredSession, setViewHandler, SyncClient } from "./sync";
import { loadProjectName, project, readAutosave, setProjectName, writeAutosave } from "./files";
import { createHooks } from "./tools";
import { backToObjectMode, closeTopSheet, initUi } from "./ui";
import { registerBackButton } from "./back";
import { startGuideIfNeeded } from "./guide";
import { Viewport } from "./viewport";

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
let viewport: Viewport;
viewport = new Viewport(canvas, createHooks(() => viewport));
initUi(viewport);
registerBackButton(closeTopSheet, backToObjectMode);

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

// restore the previous session's scene
void (async () => {
  const saved = await readAutosave();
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
  if (app.activeDrag) return scheduleAutosave(); // retry after the gesture settles
  if (app.doc.version === lastSaved) return;
  if (flushing) {
    flushQueued = true;
    return;
  }
  flushing = true;
  const version = app.doc.version;
  let landed = false;
  void writeAutosave(app.doc.serialize()).then((ok) => {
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
// Closing/backgrounding must not lose the last edits inside the debounce window.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushAutosave();
});
window.addEventListener("pagehide", flushAutosave);

// handy for debugging in the browser console and for automated smoke tests
Object.assign(window, { facet: { app, viewport, select, project } });
