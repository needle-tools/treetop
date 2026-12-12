import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright-core";
import { createServer } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

test("Needs attention disappears after Close and Escape", { timeout: 30000 }, async () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const fixture = await mkdtemp(join(root, "test/.git-attention-"));
  let server, browser;
  try {
    await writeFile(join(fixture, "index.html"), '<div id="app"></div><script type="module" src="./main.ts"></script>');
    await writeFile(join(fixture, "main.ts"), `
      import { mount } from "svelte";
      import "/src/styles/tokens.css";
      import "/src/styles/overlays.css";
      import GitAttention from "/src/GitAttention.svelte";
      mount(GitAttention, { target: document.getElementById("app"), props: {
        repos: [{ id: "fixture", name: "Fixture project", worktrees: [{
          path: "/checkout", branch: "main", branchStatus: { ahead: 1, behind: 0, upstream: "origin/main" },
          fileStatus: { staged: 0, unstaged: 0, untracked: 0 },
        }] }],
        push() {}, reveal() {},
      } });
    `);
    server = await createServer({
      root, configFile: false, cacheDir: join(fixture, ".vite"), logLevel: "error",
      resolve: { alias: { "@treetop/nicifier": resolve(root, "../nicifier/src/index.ts") } },
      plugins: [svelte()], server: { host: "127.0.0.1", port: 0 },
    });
    await server.listen();
    const address = server.httpServer!.address();
    assert(address && typeof address !== "string");
    browser = process.env.TREETOP_TEST_BROWSER === "webkit"
      ? await webkit.launch()
      : await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true });
    const page = await browser.newPage();
    const round = {
      id: "round-1", path: "/checkout", startedAt: 1, endedAt: 2,
      changed: true, agent: "codex", session: "session-1",
    };
    await page.route("**/api/session-review/queue", route => route.fulfill({ json: [round] }));
    await page.route("**/api/session-review?**", route => route.fulfill({
      json: new URL(route.request().url()).searchParams.has("round")
        ? "diff --git a/example.txt b/example.txt\n--- a/example.txt\n+++ b/example.txt\n@@ -1 +1 @@\n-before\n+after\n"
        : { rounds: [round], whole: [] },
    }));
    await page.goto(`http://127.0.0.1:${address.port}/test/${fixture.split(/[\\/]/).pop()}/index.html`);

    const trigger = page.getByRole("button", { name: /Needs attention/ });
    const dialog = page.locator('dialog[aria-labelledby="git-attention-title"]');
    await trigger.click();
    await dialog.getByText("Fixture project · main", { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Close attention" }).click();
    assert.equal(await dialog.evaluate(el => (el as HTMLDialogElement).open), false);
    assert.equal(await dialog.isVisible(), false, "A closed dialog must disappear from the dashboard");

    await trigger.focus();
    await page.keyboard.press("Enter");
    await dialog.getByRole("button", { name: /Ready for review 1/ }).click();
    const review = dialog.getByRole("button", { name: "Review changes" });
    const changes = page.getByRole("dialog", { name: "Session changes" });
    await review.focus();
    await page.keyboard.press("Enter");
    await changes.getByRole("button", { name: "Mark reviewed" }).waitFor();
    await page.keyboard.press("Escape");
    await changes.waitFor({ state: "hidden", timeout: 5000 });
    assert.equal(await dialog.evaluate(el => (el as HTMLDialogElement).open), true);
    assert.equal(await review.evaluate(el => el === document.activeElement), true);

    await review.click();
    await changes.getByRole("button", { name: "Close session changes" }).click();
    await changes.waitFor({ state: "hidden", timeout: 5000 });
    assert.equal(await dialog.evaluate(el => (el as HTMLDialogElement).open), true);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden", timeout: 5000 });
    assert.equal(await trigger.evaluate(el => el === document.activeElement), true);

    await page.reload();
    await trigger.waitFor();
    assert.equal(await dialog.isVisible(), false, "The dialog starts hidden on a fresh page");
  } finally {
    await browser?.close();
    await server?.close();
    assert.equal(dirname(fixture), join(root, "test"));
    await rm(fixture, { recursive: true, force: true });
  }
});

test("changed-file preview renders streamed filenames while line counts are pending", { timeout: 60000 }, async () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const cacheRoot = resolve(root, "../../.cache");
  await mkdir(cacheRoot, { recursive: true });
  const fixture = await mkdtemp(join(cacheRoot, "git-summary-browser-"));
  let server, browser;
  let finishDetails: (() => void) | undefined;
  try {
    await writeFile(join(fixture, "index.html"), '<div id="app"></div><script type="module" src="./main.ts"></script>');
    await writeFile(join(fixture, "main.ts"), "import {mount} from 'svelte';import Harness from './Harness.svelte';mount(Harness,{target:document.getElementById('app')});");
    await writeFile(join(fixture, "Harness.svelte"), `<script>
      import {onMount} from 'svelte';
      import Body from '/src/ChangedFilesTooltipBody.svelte';
      import {consumeWorktreeSummary} from '/src/status-summary';
      let summary='loading';
      onMount(()=>{ void fetch('/summary').then(response=>consumeWorktreeSummary(response,value=>{summary=value;window.summary=value;})); });
    </script><Body {summary} refreshing={summary.detailsLoaded === false} />`);
    const files = { staged: [], unstaged: ["pending-file.ts"], untracked: [], commitsLoaded: false, detailsLoaded: false };
    server = await createServer({
      root: fixture, configFile: false, cacheDir: join(fixture, ".vite"),
      resolve: { alias: { "/src": resolve(root, "src"), "@treetop/nicifier": resolve(root, "../nicifier/src/index.ts") } },
      plugins: [svelte(), { name: "stream-summary-fixture", configureServer(vite) {
        vite.middlewares.use((request, response, next) => {
          if (request.url !== "/summary") return next();
          response.setHeader("Content-Type", "application/x-ndjson");
          response.write(JSON.stringify(files) + "\n");
          finishDetails = () => response.end(JSON.stringify({ ...files, detailsLoaded: true, commitsLoaded: true,
            stats: { "pending-file.ts": { added: 17, removed: 3, binary: false } } }) + "\n");
        });
      } }],
      server: { host: "127.0.0.1", port: 0, fs: { allow: [resolve(root, "../..")] } }, logLevel: "error",
    });
    await server.listen();
    const address = server.httpServer!.address(); assert(address && typeof address !== "string");
    browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${address.port}`);
    await page.getByText("pending-file.ts", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => (window as any).summary.detailsLoaded), false);
    assert.equal(await page.getByText("Loading…", { exact: true }).count(), 0);
    assert(finishDetails); finishDetails();
    await page.waitForFunction(() => (window as any).summary.detailsLoaded === true);
    await page.getByText("+17", { exact: true }).waitFor();
  } finally {
    finishDetails?.();
    await browser?.close(); await server?.close();
    assert.equal(dirname(fixture), cacheRoot);
    await rm(fixture, { recursive: true, force: true });
  }
});

test(
  "tag hover lazily opens the same commit rows and allows inspecting a commit",
  { timeout: 60_000 },
  async () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const cacheRoot = resolve(root, "../../.cache");
    await mkdir(cacheRoot, { recursive: true });
    const fixture = await mkdtemp(join(cacheRoot, "git-history-browser-"));
    let server, browser;
    try {
      await writeFile(
        join(fixture, "index.html"),
        '<div id="app"></div><script type="module" src="./main.ts"></script>',
      );
      await writeFile(
        join(fixture, "main.ts"),
        "import {mount} from 'svelte'; import Harness from './Harness.svelte'; mount(Harness,{target:document.getElementById('app')});",
      );
      await writeFile(
        join(fixture, "Harness.svelte"),
        `<script>
      import GitHistory from '/src/GitHistory.svelte';
      import Tooltip from '/src/Tooltip.svelte';
      let switching=false, revision=0;
      import '/src/styles/tokens.css'; import '/src/styles/base.css';
    </script><div style="width:700px">
      <div style="display:flex;justify-content:flex-end"><Tooltip escapeClip variant="wide" disabled={switching}>
        <button slot="trigger" on:click={()=>switching=!switching}>main branch</button>
        <div slot="content" aria-label="Branch commit history"><GitHistory wtPath="/repo" branch="main" source="branch-preview" daemonId="remote" fsChangeKey={revision} preview /></div>
      </Tooltip></div>
      {#if switching}<p>Switch branch</p>{/if}
      <button on:click={()=>revision++}>Advance repo revision</button>
      <GitHistory wtPath="/repo" source="history" daemonId="remote" />
    </div>`,
      );
      server = await createServer({
        root: fixture,
        configFile: false,
        cacheDir: join(fixture, ".vite"),
        resolve: {
          alias: {
            "/src": resolve(root, "src"),
            "@treetop/nicifier": resolve(root, "../nicifier/src/index.ts"),
          },
        },
        plugins: [svelte()],
        server: {
          host: "127.0.0.1",
          port: 0,
          fs: { allow: [resolve(root, "../..")] },
        },
        logLevel: "error",
      });
      await server.listen();
      const address = server.httpServer!.address();
      assert(address && typeof address !== "string");
      browser = await chromium.launch({
        channel: process.platform === "win32" ? "msedge" : "chrome",
        headless: true,
      });
      const page = await browser.newPage({
        viewport: { width: 900, height: 700 },
      });
      const tagRequests: string[] = [];
      let branchReads = 0,
        holdRefresh = false,
        releaseRefresh: (() => void) | undefined;
      const release = {
        sha: "aaa",
        shortSha: "aaa",
        subject: "Release commit",
        author: "Author",
        time: new Date().toISOString(),
        refs: ["tag: v1.0", "tag: broken"],
      };
      await page.route("**/api/**", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith("/commits")) {
          if (url.searchParams.get("tag") === "broken") {
            await route.fulfill({
              status: 503,
              json: { error: "History temporarily unavailable" },
            });
            return;
          }
          if (url.searchParams.has("tag")) {
            tagRequests.push(url.pathname + url.search);
            await route.fulfill({
              json: [
                release,
                {
                  ...release,
                  sha: "bbb",
                  shortSha: "bbb",
                  subject: "Earlier commit",
                  refs: [],
                },
              ],
            });
          } else {
            if (url.searchParams.get("limit") === "10")
              assert.equal(url.searchParams.get("branch"), "main");
            branchReads++;
            if (holdRefresh)
              await new Promise<void>((resolve) => {
                releaseRefresh = resolve;
              });
            await route.fulfill({ json: [release] });
          }
        } else if (url.pathname.endsWith("/commit"))
          await route.fulfill({
            body: "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n",
          });
        else await route.fulfill({ json: [] });
      });
      await page.goto(`http://127.0.0.1:${address.port}/index.html`);
      const tag = page.locator(".gh-ref-tag").first();
      await tag.waitFor();
      assert.equal(tagRequests.length, 0);
      const branch = page.getByRole("button", {
        name: "main branch",
        exact: true,
      });
      await branch.hover();
      await page.getByRole("tooltip").locator(".gh-commit").waitFor();
      assert.equal(
        await page
          .getByRole("tooltip")
          .getByText("Release commit", { exact: true })
          .count(),
        1,
      );
      const tooltipBounds = await page.getByRole("tooltip").boundingBox();
      assert(
        tooltipBounds &&
          tooltipBounds.x >= 0 &&
          tooltipBounds.x + tooltipBounds.width <= 900,
      );
      const shaBounds = await page
        .getByRole("tooltip")
        .locator(".gh-sha")
        .boundingBox();
      const rowBounds = await page
        .getByRole("tooltip")
        .locator(".gh-commit-row")
        .boundingBox();
      assert(
        shaBounds &&
          rowBounds &&
          shaBounds.x + shaBounds.width <= rowBounds.x + rowBounds.width + 1,
      );
      await branch.click();
      await page.getByRole("tooltip").waitFor({ state: "detached" });
      await page.getByText("Switch branch", { exact: true }).waitFor();
      const readsBefore = branchReads;
      await branch.click();
      await page.mouse.move(850, 650);
      await branch.hover();
      await page
        .getByRole("tooltip")
        .getByText("Release commit", { exact: true })
        .waitFor();
      assert.equal(branchReads, readsBefore);
      await page.mouse.move(850, 650);
      await page.getByRole("tooltip").waitFor({ state: "detached" });
      await page.getByRole("button", { name: "Advance repo revision" }).click();
      holdRefresh = true;
      await branch.hover();
      await page
        .getByRole("tooltip")
        .getByText("Release commit", { exact: true })
        .waitFor();
      await page.waitForTimeout(150);
      assert.equal(branchReads, readsBefore + 1);
      releaseRefresh?.();
      holdRefresh = false;
      await page.mouse.move(850, 650);
      await page.getByRole("tooltip").waitFor({ state: "detached" });
      await tag.hover();
      const popup = page.getByRole("dialog", { name: "History at v1.0" });
      await popup.getByText("Earlier commit", { exact: true }).waitFor();
      assert.equal(tagRequests.length, 1);
      assert.match(tagRequests[0], /^\/api\/daemons\/remote\/commits\?/);
      assert.equal(
        new URL("http://local" + tagRequests[0]).searchParams.get("tag"),
        "v1.0",
      );
      assert.equal(await popup.locator(".gh-commit-row .gh-commit").count(), 2);
      await popup.getByText("Earlier commit", { exact: true }).click();
      await popup.locator(".gh-diff").waitFor();
      await page.waitForTimeout(350);
      assert.equal(await popup.isVisible(), true);
      const bounds = await popup.boundingBox();
      assert(bounds);
      assert(bounds.x >= 0 && bounds.x + bounds.width <= 900);
      await page.keyboard.press("Escape");
      await popup.waitFor({ state: "detached" });
      await tag.focus();
      await page.getByRole("dialog", { name: "History at v1.0" }).waitFor();
      assert.equal(tagRequests.length, 1);
      await page.keyboard.press("Escape");
      await page
        .getByRole("button", { name: "View history at broken", exact: true })
        .hover();
      await page
        .getByRole("dialog", { name: "History at broken" })
        .getByRole("alert")
        .getByText("History temporarily unavailable", { exact: true })
        .waitFor();
    } finally {
      await browser?.close();
      await server?.close();
      assert(
        fixture.startsWith(
          cacheRoot + (process.platform === "win32" ? "\\" : "/"),
        ),
      );
      await rm(fixture, { recursive: true, force: true });
    }
  },
);
