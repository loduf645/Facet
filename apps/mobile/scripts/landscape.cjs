const { chromium, devices } = require("playwright");
(async () => {
  const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
  const ctx = await browser.newContext({ ...devices["Pixel 7 landscape"] });
  const page = await ctx.newPage();
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("http://127.0.0.1:4173/"); await page.waitForFunction(() => window.facet);
  await page.click(".fab"); await page.getByRole("button", { name: /Cube/ }).click();
  await page.evaluate(() => facet.viewport.frame()); await page.waitForTimeout(300);
  await page.screenshot({ path: process.argv[2] + "-land-object.png" });
  await page.getByRole("button", { name: /Animate/ }).click();
  await page.getByRole("button", { name: /New clip/ }).click();
  await page.getByRole("button", { name: /^Key$/ }).click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: process.argv[2] + "-land-animate.png" });
  const r = await page.evaluate(() => { const bad = []; for (const el of document.querySelectorAll("#tabs .tab, #strip .btn, .fab, #topbar .icon-btn")) { const b = el.getBoundingClientRect(); if (b.width && (b.right > innerWidth + 1 || b.bottom > innerHeight + 1)) bad.push(el.textContent.trim()); } return bad; });
  console.log("offscreen:", JSON.stringify(r), "errors:", errors.length);
  await browser.close();
})();
