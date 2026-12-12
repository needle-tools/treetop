import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright-core";
import { createServer } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

test("the dock wave rocks only in view with motion enabled and follows the arrow theme", {
  timeout: 60000,
}, async () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const fixture = await mkdtemp(join(root, "test/.dirty-glyph-"));
  let server, browser;
  try {
    await writeFile(join(fixture, "index.html"), `
      <body style="--arrow-color: rgb(12, 34, 56)">
        <script type="module" src="./main.ts"></script>
      </body>`);
    await writeFile(join(fixture, "main.ts"), `
      import { mount } from "svelte";
      import DirtyGlyph from "/src/DirtyGlyph.svelte";
      mount(DirtyGlyph, { target: document.body });`);
    server = await createServer({
      root,
      configFile: false,
      cacheDir: join(fixture, ".vite"),
      optimizeDeps: { entries: [join(fixture, "index.html")] },
      plugins: [svelte()],
      server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
      logLevel: "error",
    });
    await server.listen();
    const address = server.httpServer!.address();
    assert(address && typeof address !== "string");
    browser = process.env.TREETOP_TEST_BROWSER === "webkit"
      ? await webkit.launch()
      : await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome" });
    const page = await browser.newPage({ reducedMotion: "no-preference" });
    page.setDefaultTimeout(5000);
    const path = relative(root, fixture).replaceAll("\\", "/");
    await page.goto(`http://127.0.0.1:${address.port}/${path}/index.html`);
    const glyph = page.locator("svg");
    const animation = glyph.locator('path > animate[attributeName="d"][repeatCount="indefinite"]');
    await animation.waitFor({ state: "attached" });
    assert.equal(await glyph.locator("path").evaluate(p => getComputedStyle(p).stroke), "rgb(12, 34, 56)");

    // CSS path interpolation can freeze in WebKit. Sample the curve in two
    // phases of the SVG timeline, without depending on wall-clock timing.
    const positions = await glyph.evaluate((svg: SVGSVGElement) => {
      const curve = svg.querySelector("path")!;
      const duration = svg.querySelector("animate")!.getSimpleDuration();
      svg.pauseAnimations();
      return [0, 0.05, 1.05].map(fraction => {
        svg.setCurrentTime(duration * fraction);
        return curve.getPointAtLength(curve.getTotalLength() / 4).y;
      });
    });
    assert(Math.abs(positions[0] - positions[1]) > 1, "the wave should change shape");
    assert(Math.abs(positions[1] - positions[2]) < 0.1, "the wave should repeat");

    await glyph.evaluate(svg => { svg.style.transform = "translateY(200vh)"; });
    await animation.waitFor({ state: "detached" });
    await glyph.evaluate(svg => { svg.style.transform = ""; });
    await animation.waitFor({ state: "attached" });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await animation.waitFor({ state: "detached" });
    await glyph.locator("path").waitFor({ state: "visible" });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await animation.waitFor({ state: "attached" });
  } finally {
    await browser?.close();
    await server?.close();
    await rm(fixture, { recursive: true, force: true });
  }
});
