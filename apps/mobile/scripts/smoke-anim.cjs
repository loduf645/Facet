const { chromium, devices } = require("playwright");
const SHOT = process.argv[2];
(async () => {
  const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
  const ctx = await browser.newContext({ ...devices["Pixel 7"], acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push("console: " + m.text()); });
  let fails = 0;
  const check = (name, ok, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  " + extra}`); if (!ok) fails++; };

  await page.goto("http://127.0.0.1:4173/");
  await page.waitForFunction(() => window.facet);
  await page.click(".fab");
  await page.getByRole("button", { name: /Cube/ }).click();
  await page.evaluate(() => facet.viewport.frame());

  await page.getByRole("button", { name: /Animate/ }).click();
  check("animate tab shows empty-state", await page.getByText("No animation yet").isVisible());
  await page.getByRole("button", { name: /New clip/ }).click();
  check("clip created", await page.evaluate(() => facet.app.doc.clips.size) === 1);

  // key at t=0 (rest), move the slider to t=2 (duration default), drag object, auto-key
  await page.getByRole("button", { name: /^Key$/ }).click();
  check("Key adds 3 tracks", await page.evaluate(() => [...facet.app.doc.clips.values()][0].tracks.length) === 3);

  const slider = page.getByLabel("Timeline");
  await slider.evaluate((el) => { el.value = el.max; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); });
  check("playhead at end", await page.evaluate(() => facet.app.anim.time) === 2);

  // drag the object to the right with the move tool (auto-key on)
  const box = await page.locator("#viewport").boundingBox();
  const cx = box.x + box.width / 2, cy = box.y + box.height * 0.4;
  await page.mouse.move(cx, cy); await page.mouse.down(); await page.mouse.move(cx + 80, cy, { steps: 6 }); await page.mouse.up();
  const keys = await page.evaluate(() => { const c = [...facet.app.doc.clips.values()][0]; const t = c.tracks.find((t) => t.channel === "position"); return t.keys.map((k) => ({ t: k.time, x: Math.round(k.value[0] * 100) / 100 })); });
  check("auto-key wrote a position key at 2s", keys.length === 2 && keys[1].t === 2 && keys[1].x > 0.1, JSON.stringify(keys));

  // scrub back to the middle: object should be halfway
  await slider.evaluate((el) => { el.value = "1"; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); });
  const mid = await page.evaluate(() => { const o = facet.app.doc.objects.get(facet.app.selectedObject); return o.position[0]; });
  check("scrubbing interpolates position", Math.abs(mid - keys[1].x / 2) < 0.01, `mid=${mid} end=${keys[1].x}`);
  const nodeX = await page.evaluate(() => facet.viewport.objectNode(facet.app.selectedObject).position.x);
  check("three.js node follows the pose", Math.abs(nodeX - mid) < 1e-6, `node=${nodeX}`);
  await page.waitForTimeout(250);
  await page.screenshot({ path: SHOT + "-animate.png" });

  // playback
  await page.getByRole("button", { name: /Play/ }).click();
  await page.waitForTimeout(600);
  const playing = await page.evaluate(() => ({ p: facet.app.anim.playing, t: facet.app.anim.time }));
  check("play advances time", playing.p && playing.t > 0 && playing.t !== 1, JSON.stringify(playing));
  const verBefore = await page.evaluate(() => facet.app.doc.version);
  await page.waitForTimeout(300);
  check("playback does not bump document version", (await page.evaluate(() => facet.app.doc.version)) === verBefore);
  await page.getByRole("button", { name: /Pause/ }).click();
  check("pause stops", !(await page.evaluate(() => facet.app.anim.playing)));

  // undo goes back through key edits
  const undoStack = await page.evaluate(() => { let n = 0; while (facet.app.doc.undo()) n++; return n; });
  check("undo walks back through keyframes", undoStack >= 3 && (await page.evaluate(() => facet.app.doc.clips.size)) === 0, `undo=${undoStack}`);
  while (await page.evaluate(() => facet.app.doc.redo())) {}

  // animated export
  const exp = await page.evaluate(() => {
    const clip = [...facet.app.doc.clips.keys()][0];
    const [f] = facet.app.doc.exportAs("glb", { clipId: clip });
    const d = f.data; const len = new DataView(d.buffer, d.byteOffset).getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(d.subarray(20, 20 + len)));
    return { anims: json.animations?.length, paths: json.animations?.[0].channels.map((c) => c.target.path).sort() };
  });
  check("animated GLB export", exp.anims === 1 && exp.paths.join() === "rotation,scale,translation", JSON.stringify(exp));

  // reload from autosave keeps the clip
  await page.waitForTimeout(1800);
  await page.reload(); await page.waitForFunction(() => window.facet);
  await page.waitForFunction(() => facet.app.doc.clips.size === 1, null, { timeout: 4000 }).catch(() => {});
  check("autosave restores clip", await page.evaluate(() => facet.app.doc.clips.size) === 1);

  check("no console errors", errors.length === 0, errors.join(" | "));
  await browser.close();
  console.log(fails ? `${fails} FAILED` : "ALL PASSED");
  process.exit(fails ? 1 : 0);
})();
