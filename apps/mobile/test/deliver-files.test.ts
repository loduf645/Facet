import { afterEach, describe, expect, it, vi } from "vitest";
import { deliverFiles } from "../src/files";

// 1.3.0: deliverFiles had no automated test. Browser path: one download
// anchor per file, object URL revoked after the click.
describe("deliverFiles (browser)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("downloads every file and reports Downloads", async () => {
    const clicks: string[] = [];
    const anchors: any[] = [];
    vi.stubGlobal("document", {
      createElement: () => {
        const a: any = { href: "", download: "", click: () => clicks.push(a.download), remove: () => {} };
        anchors.push(a);
        return a;
      },
      body: { appendChild: () => {} },
    });
    const revoked: string[] = [];
    vi.stubGlobal("URL", {
      createObjectURL: () => `blob:${anchors.length}`,
      revokeObjectURL: (u: string) => revoked.push(u),
    });
    vi.useFakeTimers();
    const where = await deliverFiles(
      [
        { name: "model.obj", mime: "text/plain", data: "o model" },
        { name: "model.mtl", mime: "text/plain", data: "newmtl x" },
      ],
      "model",
    );
    expect(where).toBe("Downloads");
    expect(clicks).toEqual(["model.obj", "model.mtl"]);
    vi.advanceTimersByTime(10_000);
    expect(revoked).toHaveLength(2);
    vi.useRealTimers();
  });
});
