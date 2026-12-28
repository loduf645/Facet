import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { closeTopDialog } from "./dialog";
import { dismissGuideIfActive } from "./guide";
import { app, emit, toast } from "./state";

/**
 * Android Back, in the order a user expects it to unwind the screen:
 * dialog → sheet → guide → armed Place → non-Object mode → leave the app.
 * Before this, Back exited the app from anywhere, sheet open or not.
 */
export type BackAction = "dialog" | "sheet" | "guide" | "place" | "mode" | "exit";

export function decideBackAction(s: {
  dialogOpen: boolean;
  sheetOpen: boolean;
  guideActive: boolean;
  placing: boolean;
  mode: string;
}): BackAction {
  if (s.dialogOpen) return "dialog";
  if (s.sheetOpen) return "sheet";
  if (s.guideActive) return "guide";
  if (s.placing) return "place";
  if (s.mode !== "object") return "mode";
  return "exit";
}

export function registerBackButton(closeTopSheet: () => boolean, backToObjectMode: () => void, beforeExit?: () => Promise<void>): void {
  if (!Capacitor.isNativePlatform()) return;
  void App.addListener("backButton", () => {
    // Dialog/sheet/guide closers report whether they consumed the press;
    // decideBackAction documents the same priority for tests. The closers
    // are tried in that order because only they know if they are open.
    if (closeTopDialog()) return;
    if (closeTopSheet()) return;
    if (dismissGuideIfActive()) return;
    if (app.placeTargetId) {
      app.placeTargetId = null;
      emit();
      toast("Place on surface cancelled");
      return;
    }
    if (app.mode !== "object") {
      backToObjectMode(); // through setMode: pauses animation, disarms tools
      return;
    }
    // Flush the autosave debounce first: Back-exit is the most common way
    // out on Android and must not drop the last edits (audit final).
    void (async () => {
      try {
        await Promise.race([beforeExit?.(), new Promise((r) => setTimeout(r, 2000))]);
      } catch { /* exit anyway */ }
      await App.exitApp();
    })();
  });
}
