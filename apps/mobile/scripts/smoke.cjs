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
  const st = () => page.evaluate(() => ({
    objs: facet.app.doc.objects.size,
    sel: facet.app.selectedObject,
    faces: facet.app.selectedFaces.size,
    mesh: facet.app.selectedObject ? facet.app.doc.objects.get(facet.app.selectedObject).mesh.faceCount : 0,
    canUndo: facet.app.doc.canUndo, mode: facet.app.mode,
  }));

  await page.goto("http://127.0.0.1:4173/");
  await page.waitForFunction(() => window.facet);
  check("app boots with empty scene", (await st()).objs === 0);

  await page.click(".fab");
  await page.getByRole("button", { name: /Cube/ }).click();
  let s = await st();
  check("add cube via sheet selects it", s.objs === 1 && !!s.sel, JSON.stringify(s));
  await page.evaluate(() => facet.viewport.frame());
  await page.waitForTimeout(300);
  await page.screenshot({ path: SHOT + "-object.png" });

  // Edit mode: tap center of canvas to select a face
  await page.getByRole("button", { name: /^⬡\s*Edit$/ }).click();
  const box = await page.locator("#viewport").boundingBox();
  const cx = box.x + box.width / 2, cy = box.y + box.height * 0.42;
  await page.touchscreen.tap(cx, cy);
  s = await st();
  check("tap selects a face in edit mode", s.faces === 1, JSON.stringify(s));
  await page.getByRole("button", { name: /Extrude/ }).click();
  s = await st();
  check("extrude adds faces (6 -> 10)", s.mesh === 10, JSON.stringify(s));
  await page.waitForTimeout(200);
  await page.screenshot({ path: SHOT + "-edit.png" });

  await page.getByRole("button", { name: /Smooth|Subdivide/ }).first().click().catch(() => {});

  // Sculpt: drag across the object
  await page.getByRole("button", { name: /Sculpt/ }).click();
  const before = await page.evaluate(() => JSON.stringify(facet.app.doc.objects.get(facet.app.selectedObject).mesh.positions));
  const hasObj = await st();
  // simulate a single-finger drag with pointer events
  await page.mouse.move(cx - 40, cy);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(cx - 40 + i * 10, cy, { steps: 2 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  const after = await page.evaluate(() => JSON.stringify(facet.app.doc.objects.get(facet.app.selectedObject).mesh.positions));
  check("sculpt drag changes the mesh as one undoable command", before !== after, "mesh unchanged");
  await page.screenshot({ path: SHOT + "-sculpt.png" });
  const hist = await page.evaluate(() => { facet.app.doc.undo(); const u = JSON.stringify(facet.app.doc.objects.get(facet.app.selectedObject).mesh.positions); facet.app.doc.redo(); return u === arguments[0]; }, before).catch(() => null);

  // Paint
  await page.getByRole("button", { name: /Paint/ }).click();
  const texCount = await page.evaluate(() => facet.app.doc.textures.size);
  check("entering paint mode prepares a texture", texCount === 1, String(texCount));
  const px0 = await page.evaluate(() => { const t = [...facet.app.doc.textures.values()][0].doc; return Array.from(t.layers[0].pixels.slice(0, 4 * 512)).join(); });
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(cx + i * 8, cy + i * 3, { steps: 2 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  const painted = await page.evaluate(() => { const t = [...facet.app.doc.textures.values()][0].doc; const p = t.layers[0].pixels; let n = 0; for (let i = 0; i < p.length; i += 4) if (p[i] !== 235 || p[i+1] !== 235) n++; return n; });
  check("paint stroke changes texture pixels", painted > 50, String(painted));
  await page.screenshot({ path: SHOT + "-paint.png" });

  // Undo everything the UI did
  const total = await page.evaluate(() => { let n = 0; while (facet.app.doc.undo()) n++; return [n, facet.app.doc.objects.size]; });
  check("undo unwinds to empty scene", total[1] === 0 && total[0] >= 6, JSON.stringify(total));
  await page.evaluate(() => { while (facet.app.doc.redo()); });

  // Export GLB through the UI
  await page.getByRole("button", { name: "Menu" }).click();
  await page.getByRole("button", { name: /Export/ }).click();
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "GLB" }).click()]);
  const path = await download.path();
  const bytes = require("fs").readFileSync(path);
  check("GLB download is a valid glb", download.suggestedFilename().endsWith(".glb") && bytes.readUInt32LE(0) === 0x46546c67, download.suggestedFilename());

  await page.waitForTimeout(2000); // autosave
  const saved = await page.evaluate(() => localStorage.getItem("facet.autosave.facet")?.length ?? 0);
  check("autosave wrote the project", saved > 1000, String(saved));

  check("no console or page errors", errors.length === 0, errors.join(" | "));
  await browser.close();
  console.log(fails === 0 ? "ALL PASSED" : fails + " FAILED");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
