import { after, before, describe, test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { chromium, webkit, type Browser, type Page, type WebSocketRoute } from "playwright-core";
import { createServer, type Plugin, type ViteDevServer } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

const uiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const test = (name: string, run: () => Promise<void>, timeout: number) =>
  nodeTest(name, { timeout }, run);
let server: ViteDevServer;
let cacheDir: string;
let browser: Browser;
let origin = "";
let latestTurnComplete = false;
let sessionModel = "gpt-6.1";
let usageHistoryItems: Record<string, unknown>[] = [];
let childUsageHistoryItems: Record<string, unknown>[] = [];
let historicalWorkGroupCount = 0;
let historicalTurnCount = 18;
let historicalSubagentOnly = false;
let olderHistoryAvailable = false;
let terminalStopStatus = 200;
let terminalStopCalls = 0;
let turnRequestDelayMs = 120;
let historyRequestDelayMs = 0;
let historyRequestCount = 0;
let turnRequestCount = 0;
let turnResponseIds: string[] = [];
let turnResponseStatus = 200;
let turnResponseGates: Promise<void>[] = [];
const turnRequestInputs: { threadId: string; text: string }[] = [];
const eventClients = new Set<ServerResponse>();
const threadId = "lifecycle-thread";
const latestTurnId = "turn-latest";

function threadPage(complete: boolean) {
  const turns = Array.from({ length: historicalTurnCount }, (_, index) => {
    const turnNumber = index + 1;
    return {
      id: `turn-${turnNumber}`,
      startedAt: 1_780_000_000 + index * 10,
      completedAt: 1_780_000_005 + index * 10,
      items: [
        {
          id: `user-${turnNumber}`,
          type: "userMessage",
          content: [
            {
              type: "text",
              text: `Historical request ${turnNumber} with enough text to occupy a visible transcript row.`,
            },
          ],
        },
        {
          id: `answer-${turnNumber}`,
          type: "agentMessage",
          text: `Historical answer ${turnNumber} with enough text to exercise real browser layout and scrolling.`,
        },
      ],
    };
  });
  turns.push({
    id: latestTurnId,
    startedAt: 1_780_000_200,
    ...(complete ? { completedAt: 1_780_000_208 } : {}),
    items: [
      {
        id: "latest-user",
        type: "userMessage",
        content: [{ type: "text", text: "Finish the previous request" }],
      },
      {
        id: "latest-reasoning",
        type: "reasoning",
        summary: [
          { type: "summary_text", text: "Completing the previous request" },
        ],
      },
      {
        id: "latest-command",
        type: "commandExecution",
        command: "/bin/zsh -lc 'pwd'",
        cwd: "/tmp/treetop-session-lifecycle",
        status: "completed",
        aggregatedOutput: "/tmp/treetop-session-lifecycle\n",
      },
      ...Array.from({ length: historicalWorkGroupCount }, (_, index) => [
        {
          id: `historical-reasoning-${index}`,
          type: "reasoning",
          summary: [
            {
              type: "summary_text",
              text: `Planning historical command ${index}`,
            },
          ],
        },
        {
          id: `historical-command-${index}`,
          type: "commandExecution",
          command: `/bin/zsh -lc 'echo ${index}'`,
          cwd: "/tmp/treetop-session-lifecycle",
          status: "completed",
          aggregatedOutput: `${index}\n`,
        },
        {
          id: `historical-response-${index}`,
          type: "agentMessage",
          text: `Historical checkpoint ${index}`,
        },
      ]).flat(),
      {
        id: "latest-subagent-spawn",
        type: "dynamicToolCall",
        tool: "spawn_agent",
        arguments: {
          task_name: "layout_review",
          model: "gpt-6-astra",
          reasoning_effort: "high",
          message: "Review the lifecycle layout without changing it.",
        },
        result: {
          agent_id: "child-layout-review",
          nickname: "Kierkegaard",
        },
      },
      {
        id: "latest-subagent-activity",
        type: "subAgentActivity",
        kind: "started",
        agentThreadId: "child-layout-review",
        agentPath: "/root/layout_review",
      },
      {
        id: "latest-question",
        type: "agentMessage",
        delivery: "async",
        text: "Which scope should this use?\n\n1. Current file\n2. Whole project",
        questions: [
          {
            title: "Which scope should this use?",
            options: ["Current file", "Whole project"],
          },
        ],
      },
      ...usageHistoryItems,
      ...(complete
        ? [
            {
              id: "latest-answer",
              type: "agentMessage",
              text: [
                "The previous answer arrived during completion reconciliation.",
                "",
                "```mermaid",
                "graph LR",
                "request --> response",
                "```",
              ].join("\n"),
            },
          ]
        : []),
    ],
  });
  if (historicalSubagentOnly) {
    const latest = turns.at(-1)!;
    const subagentItems = latest.items.filter((item) => item.id.startsWith("latest-subagent"));
    latest.items = latest.items.filter((item) => !item.id.startsWith("latest-subagent"));
    turns[0]!.items.push(...subagentItems);
  }
  return {
    ok: true,
    thread: {
      id: threadId,
      cwd: "/tmp/treetop-session-lifecycle",
      createdAt: 1_780_000_000,
      turns: turns.reverse(),
    },
    model: sessionModel,
    nextCursor: olderHistoryAvailable ? "older-page" : null,
  };
}

function olderThreadPage(): unknown {
  const turns = Array.from({ length: 80 }, (_, index) => ({
    id: `turn-older-page-${index}`,
    startedAt: 1_779_999_000 + index * 10,
    completedAt: 1_779_999_005 + index * 10,
    items: [
      {
        id: `user-older-page-${index}`,
        type: "userMessage",
        content: [
          {
            type: "text",
            text:
              index === 0
                ? "Oldest loaded request must remain reachable without a cursor"
                : index === 30
                ? "Older paged request that must remain in scrollback"
                : `Older paged request ${index}`,
          },
        ],
      },
      {
        id: `answer-older-page-${index}`,
        type: "agentMessage",
        text: `Older paged response ${index} that must remain in scrollback`,
      },
    ],
  })).reverse();
  return {
    ok: true,
    thread: {
      id: threadId,
      cwd: "/tmp/treetop-session-lifecycle",
      createdAt: 1_779_999_900,
      turns,
    },
    model: "gpt-6.1",
    nextCursor: null,
  };
}

function lifecycleApiPlugin(): Plugin {
  return {
    name: "session-lifecycle-api",
    configureServer(viteServer) {
      viteServer.middlewares.use(async (request, response, next) => {
        const url = new URL(request.url ?? "/", "http://localhost");
        if (url.pathname === "/api/codex-app/events") {
          response.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          response.write(": connected\n\n");
          eventClients.add(response);
          response.on("close", () => eventClients.delete(response));
          return;
        }
        if (url.pathname === "/api/codex-app/thread") {
          if (url.searchParams.get("threadId") === "child-layout-review") {
            response.setHeader("Content-Type", "application/json");
            response.end(JSON.stringify({ thread: { id: "child-layout-review", createdAt: 1780000200, turns: [{ id: "child-turn", startedAt: 1780000201, items: childUsageHistoryItems }] }, model: "gpt-6.1", nextCursor: null }));
            return;
          }
          historyRequestCount += 1;
          if (historyRequestDelayMs) await new Promise(resolveDelay => setTimeout(resolveDelay, historyRequestDelayMs));
          response.setHeader("Content-Type", "application/json");
          if (url.searchParams.get("threadId") === "other-lifecycle-thread") {
            response.end(JSON.stringify({ ok: true, thread: { id: "other-lifecycle-thread", cwd: "/tmp/treetop-session-lifecycle", turns: [{ id: "other-turn", items: [{ id: "other-answer", type: "agentMessage", text: "OTHER_SESSION_ANSWER" }] }] }, nextCursor: null }));
            return;
          }
          response.end(
            JSON.stringify(
              url.searchParams.get("cursor") === "older-page"
                ? olderThreadPage()
                : threadPage(latestTurnComplete),
            ),
          );
          return;
        }
        if (url.pathname === "/api/terminals/test-terminal" && request.method === "DELETE") {
          terminalStopCalls++;
          response.statusCode = terminalStopStatus;
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify(terminalStopStatus === 200 ? { ok: true } : { error: "Terminal stop rejected" }));
          return;
        }
        if (
          url.pathname === "/api/codex-app/turns" &&
          request.method === "POST"
        ) {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const input = JSON.parse(Buffer.concat(chunks).toString());
          turnRequestInputs.push({ threadId: input.threadId, text: input.text });
          const responseTurnId = input.steer ? input.expectedTurnId : (turnResponseIds.shift() ?? "turn-next");
          const responseStatus = turnResponseStatus;
          turnRequestCount += 1;
          const gate = turnResponseGates.shift();
          if (gate) await gate;
          else await new Promise((resolveDelay) => setTimeout(resolveDelay, turnRequestDelayMs));
          response.setHeader("Content-Type", "application/json");
          response.statusCode = responseStatus;
          response.end(
            JSON.stringify({
              ok: true,
              threadId,
              turnId: responseTurnId,
            }),
          );
          return;
        }
        if (url.pathname.startsWith("/api/")) {
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify(url.pathname === "/api/active-sends" ? [] : {}));
          return;
        }
        next();
      });
    },
  };
}

before(async () => {
  cacheDir = await mkdtemp(resolve(tmpdir(), "treetop-lifecycle-vite-"));
  server = await createServer({
    root: uiRoot,
    configFile: false,
    cacheDir,
    resolve: { alias: { "@treetop/nicifier": resolve(uiRoot, "../nicifier/src/index.ts") } },
    // The dock and the two session fixtures load different module graphs.
    // Discovering an extra dependency after the first page opens can
    // invalidate its Svelte imports with a Vite 504 mid-navigation.
    optimizeDeps: {
      entries: ["test/browser/session-view-lifecycle.html"],
      include: [
        "@xterm/xterm", "@xterm/addon-fit", "@xterm/addon-web-links", "@xterm/addon-webgl",
        "acorn", "dompurify", "marked", "mermaid",
      ],
    },
    logLevel: "error",
    plugins: [svelte(), lifecycleApiPlugin()],
    server: {
      host: "127.0.0.1",
      port: 0,
      strictPort: false,
      watch: null,
      proxy: {},
      warmup: { clientFiles: ["./test/browser/session-view-lifecycle-main.ts"] },
    },
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") {
    throw new Error("Vite lifecycle-test server did not bind a TCP port");
  }
  origin = `http://127.0.0.1:${address.port}`;
  const engine = process.env.TREETOP_TEST_BROWSER ?? "chromium";
  if (engine !== "chromium" && engine !== "webkit") throw new Error(`Unsupported TREETOP_TEST_BROWSER: ${engine}`);
  browser = engine === "webkit"
    ? await webkit.launch({ headless: true })
    : await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true });
}, { timeout: 30_000 });

after(async () => {
  for (const client of eventClients) client.end();
  eventClients.clear();
  await browser?.close();
  server?.httpServer?.closeAllConnections();
  await server?.close();
  if (cacheDir) {
    assert.equal(dirname(cacheDir), resolve(tmpdir()));
    await rm(cacheDir, { recursive: true, force: true });
  }
}, { timeout: 30_000 });

async function openHarness(options: { query?: string; setup?: (page: Page) => Promise<void> } = {}): Promise<Page> {
  latestTurnComplete = false;
  const currentPage = await browser.newPage({
    viewport: { width: 900, height: 680 },
  });
  const startupErrors: string[] = [];
  currentPage.on("pageerror", error => startupErrors.push(error.message));
  currentPage.on("requestfailed", request => startupErrors.push(`${request.url()}: ${request.failure()?.errorText}`));
  // Observe this page's stream, rather than a connection left by another page.
  // Start the deadline before navigation so cold Vite transforms share it.
  const streamReady = currentPage.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/codex-app/events" && response.status() === 200,
    { timeout: 20_000 },
  );
  // Attach immediately: navigation failures must not leave an unhandled timer.
  void streamReady.catch(() => {});
  try {
    await options.setup?.(currentPage);
    await currentPage.goto(
      `${origin}/test/browser/session-view-lifecycle.html${options.query ? `?${options.query}` : ""}`,
      { waitUntil: "networkidle" },
    );
    await currentPage.locator(".session-lifecycle-stage .messages").waitFor();
    await waitForCondition(
      async () =>
        historicalWorkGroupCount > 0
          ? (await currentPage.locator(".work-row").count()) > 0
          : (await currentPage.locator(".msg").count()) > 20,
      "SessionView did not render its history",
    );
    await streamReady;
    return currentPage;
  } catch (error) {
    await currentPage.close();
    throw new Error(`${error instanceof Error ? error.message : error}\nBrowser startup errors: ${startupErrors.join("; ") || "none"}`, { cause: error });
  }
}

async function waitForCondition(
  condition: () => Promise<boolean>,
  message: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  throw new Error(message);
}

async function completeLatestTurn(currentPage: Page): Promise<void> {
  latestTurnComplete = true;
  const event = {
    kind: "notification",
    method: "turn/completed",
    params: { threadId, turnId: latestTurnId },
    threadId,
    turnId: latestTurnId,
    receivedAt: "2026-10-01T10:00:08.000Z",
  };
  for (const client of eventClients) {
    client.write(`event: codex\ndata: ${JSON.stringify([event])}\n\n`);
  }
  await currentPage
    .getByText("The previous answer arrived during completion reconciliation.")
    .waitFor();
}

function emitCodexEvents(events: readonly unknown[]): void {
  for (const client of eventClients) {
    client.write(`event: codex\ndata: ${JSON.stringify(events)}\n\n`);
  }
}

describe("SessionView browser lifecycle", { concurrency: false }, () => {
  test("visual Codex settings explain models waiting for a background update", async () => {
    let surface: string | null = null;
    let updated = false;
    const restartError = "Restart Treetop’s background broker to use the selected model.";
    const page = await openHarness({
      setup: async page => {
        await page.route("**/api/codex-app/turns", route =>
          route.fulfill({ status: 409, json: { error: restartError } }),
        );
        await page.route("**/api/codex-app/models?**", route => {
          surface = new URL(route.request().url()).searchParams.get("surface");
          return route.fulfill({ json: updated
            ? { models: [{ id: "current", displayName: "Current model" }, { id: "new", displayName: "New model" }] }
            : { models: [{ id: "current", displayName: "Current model" }], modelsAwaitingRestart: ["new"] },
          });
        });
      },
    });
    try {
      const trigger = page.getByTitle("codex settings — model & effort", { exact: true });
      const dialog = page.getByRole("dialog", { name: "Codex settings" });
      const notice = dialog.getByText(/Restart Treetop’s background broker/);
      const newModel = dialog.getByRole("button", { name: "New model", exact: true });
      await trigger.click();
      await notice.waitFor();
      assert.equal(surface, "app-server");
      assert.equal(await newModel.count(), 0);
      await dialog.getByRole("button", { name: "Current model", exact: true }).waitFor();
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      const composer = page.locator("textarea.composer-input");
      await composer.fill("Keep this draft when the server rejects the model");
      await composer.press("Enter");
      await page.getByRole("button", { name: "Show warnings" }).click({ timeout: 5000 });
      await page.getByLabel("Codex warnings").getByText(restartError, { exact: true }).waitFor({ timeout: 5000 });
      assert.equal(await composer.inputValue(), "Keep this draft when the server rejects the model");

      updated = true;
      await trigger.click();
      await newModel.waitFor();
      assert.equal(await notice.count(), 0);
    } finally { await page.close(); }
  }, 30000);

  test("anchors a large model catalog to its pill outside a clipped lane", async () => {
    const page = await openHarness({
      query: "lanes=horizontal",
      setup: async (page) => {
        await page.route("**/api/codex-app/models?**", (route) =>
          route.fulfill({
            json: {
              models: Array.from({ length: 60 }, (_, i) => ({
                id: `test-model-${i}`,
                displayName: `Test model ${i}`,
              })),
            },
          }),
        );
      },
    });
    try {
      await page.setViewportSize({ width: 900, height: 420 });
      await page.locator(".lane-viewport").evaluate((el) => {
        (el as HTMLElement).style.width = "245px";
      });
      const trigger = page.getByTitle("codex settings — model & effort", {
        exact: true,
      });
      await trigger.click();
      const dialog = page.getByRole("dialog", { name: "Codex settings" });
      await dialog.waitFor({ timeout: 3000 });
      assert(await dialog.evaluate((el) => el.matches(":modal")));
      const pill = (await trigger.boundingBox())!;
      const menu = (await dialog.boundingBox())!;
      assert(
        Math.abs(menu.x - pill.x) < 2,
        "The picker should align with its pill",
      );
      assert(
        menu.y >= pill.y + pill.height && menu.y - (pill.y + pill.height) < 12,
        "The picker should open just below its pill",
      );
      const apply = dialog.getByRole("button", { name: "Apply", exact: true });
      const lastModel = dialog.getByRole("button", {
        name: "Test model 59",
        exact: true,
      });
      await lastModel.scrollIntoViewIfNeeded();
      await lastModel.click();
      assert(
        await apply.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return (
            r.left > 245 &&
            r.bottom <= innerHeight &&
            el.contains(
              document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
            )
          );
        }),
        "Apply is clipped or covered by the lane",
      );
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden", timeout: 3000 });
      assert.equal(await trigger.getAttribute("aria-expanded"), "false");
      assert(await trigger.evaluate((el) => document.activeElement === el));
      assert(!(await trigger.innerText()).includes("test-model-59"));

      await page.locator(".lane-viewport").evaluate((el) => {
        Object.assign((el as HTMLElement).style, {
          position: "fixed",
          left: "735px",
          top: "358px",
        });
      });
      await trigger.click();
      await dialog.waitFor({ timeout: 3000 });
      const lowerPill = (await trigger.boundingBox())!;
      const upperMenu = (await dialog.boundingBox())!;
      assert(
        upperMenu.y >= 0 &&
          upperMenu.y + upperMenu.height <= lowerPill.y &&
          lowerPill.y - (upperMenu.y + upperMenu.height) < 12,
        "The picker should open above a pill near the bottom edge",
      );
      assert(
        Math.abs(
          upperMenu.x + upperMenu.width - (lowerPill.x + lowerPill.width),
        ) < 2,
        "The picker should align its right edge near the right side of the viewport",
      );

      await page.setViewportSize({ width: 820, height: 420 });
      await waitForCondition(
        async () =>
          dialog.evaluate((el) => {
            const bounds = el.getBoundingClientRect();
            return bounds.left >= 7 && bounds.right <= innerWidth - 7;
          }),
        "The picker did not stay inside the resized viewport",
      );
      await lastModel.click();
      const option = (await lastModel.boundingBox())!;
      await page.mouse.move(
        option.x + option.width / 2,
        option.y + option.height / 2,
      );
      await page.mouse.down();
      await page.mouse.move(3, 3);
      await page.mouse.up();
      assert(
        await dialog.isVisible(),
        "Releasing outside the picker should not cancel an inside press",
      );
      await page.mouse.click(3, 3);
      await dialog.waitFor({ state: "hidden", timeout: 3000 });
      assert(!(await trigger.innerText()).includes("test-model-59"));
    } finally {
      await page.close();
    }
  }, 30000);

  test("applying settings keeps the composer draft and attachment in the same session", async () => {
    const nextModel = "gpt-test-replacement";
    const page = await openHarness({
      setup: async (page) => {
        await page.route("**/api/codex-app/models?**", (route) =>
          route.fulfill({
            json: {
              models: [
                { id: "gpt-6.1", supportedReasoningEfforts: ["low", "high"] },
                {
                  id: nextModel,
                  displayName: "Replacement model",
                  supportedReasoningEfforts: ["low", "high"],
                },
              ],
            },
          }),
        );
      },
    });
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    try {
      await completeLatestTurn(page);
      const draft = "Keep this unsent draft";
      const composer = page.locator(".composer-input");
      await composer.fill(draft);
      await composer.evaluate((el) => {
        (el as HTMLElement).dataset.draftProbe = "original";
        const data = new DataTransfer();
        data.setData(
          "application/x-supergit-inline-attachment+json",
          JSON.stringify({
            attachment: {
              kind: "image",
              path: "/tmp/settings-draft.png",
              filename: "settings-draft.png",
            },
          }),
        );
        el.dispatchEvent(
          new DragEvent("drop", {
            bubbles: true,
            cancelable: true,
            dataTransfer: data,
          }),
        );
      });
      const attachment = page.getByRole("button", {
        name: "Open settings-draft.png",
        exact: true,
      });
      await attachment.waitFor({ timeout: 3000 });
      const settings = page.getByTitle("codex settings — model & effort", {
        exact: true,
      });
      await settings.click();
      await page
        .getByRole("button", { name: "Replacement model", exact: true })
        .click({ timeout: 3000 });
      await page
        .getByRole("button", { name: /^high$/i })
        .click({ timeout: 3000 });
      await page.getByRole("button", { name: "Apply", exact: true }).click();
      await waitForCondition(
        async () => (await settings.innerText()).includes(nextModel),
        "The new model was not applied",
      );
      assert.equal(await composer.inputValue(), draft);
      assert.equal(await composer.getAttribute("data-draft-probe"), "original");
      assert(await attachment.isVisible());
      const request = page.waitForRequest(
        (req) =>
          req.method() === "POST" &&
          new URL(req.url()).pathname === "/api/codex-app/turns",
        { timeout: 3000 },
      );
      await composer.press("Enter");
      const payload = (await request).postDataJSON();
      assert.equal(payload.text, draft);
      assert.equal(payload.model, nextModel);
      assert.equal(payload.effort, "high");
      assert.deepEqual(
        payload.input.filter(
          (item: { type: string }) => item.type === "localImage",
        ),
        [{ type: "localImage", path: "/tmp/settings-draft.png" }],
      );
      assert.deepEqual(pageErrors, []);
    } finally {
      await page.close();
    }
  }, 30000);

  test("applying one setting preserves a model refreshed while the picker is open", async () => {
    const refreshedModel = "gpt-test-history-refresh";
    const page = await openHarness({
      setup: async (page) => {
        await page.route("**/api/codex-app/models?**", (route) =>
          route.fulfill({
            json: {
              models: [
                { id: "gpt-6.1", supportedReasoningEfforts: ["low", "high"] },
                {
                  id: refreshedModel,
                  supportedReasoningEfforts: ["low", "high"],
                },
              ],
            },
          }),
        );
      },
    });
    try {
      const settings = page.getByTitle("codex settings — model & effort", {
        exact: true,
      });
      await settings.click();
      const dialog = page.getByRole("dialog", { name: "Codex settings" });
      const apply = dialog.getByRole("button", { name: "Apply", exact: true });
      assert(await apply.isDisabled());
      await dialog.getByRole("button", { name: /^high$/i }).click();
      assert(await apply.isEnabled());

      sessionModel = refreshedModel;
      await completeLatestTurn(page);
      await waitForCondition(
        async () => (await settings.innerText()).includes(refreshedModel),
        "The header did not receive the refreshed model",
      );
      await apply.click();
      const composer = page.locator(".composer-input");
      await composer.fill("Continue with the refreshed model");
      const request = page.waitForRequest(
        (req) =>
          req.method() === "POST" &&
          new URL(req.url()).pathname === "/api/codex-app/turns",
        { timeout: 3000 },
      );
      await composer.press("Enter");
      const payload = (await request).postDataJSON();
      assert.equal(payload.model, refreshedModel);
      assert.equal(payload.effort, "high");
    } finally {
      sessionModel = "gpt-6.1";
      await page.close();
    }
  }, 30000);

  for (const terminalMode of ["spawn", "new"]) {
    test(`applying terminal settings replaces the attached process in a ${terminalMode === "spawn" ? "resumed" : "new"} column`, async () => {
      const page = await browser.newPage();
      const commands: string[][] = [];
      const stopped: string[] = [];
      let originalSocket: WebSocketRoute | undefined;
      let rejectStop = true;
      const nextModel = "gpt-test-terminal";
      try {
        await page.route("**/api/terminals", async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          commands.push(route.request().postDataJSON().cmd);
          await route.fulfill({
            json: { id: `settings-terminal-${commands.length}`, pid: 123 },
          });
        });
        await page.routeWebSocket(
          "**/api/terminals/settings-terminal-*/io",
          (socket) => {
            if (socket.url().endsWith("/settings-terminal-1/io"))
              originalSocket = socket;
            socket.send(Buffer.from("Terminal ready\r\n"));
          },
        );
        await page.route(
          "**/api/terminals/settings-terminal-1",
          async (route) => {
            assert.equal(route.request().method(), "DELETE");
            stopped.push("settings-terminal-1");
            await route.fulfill(
              rejectStop
                ? { status: 502, json: { error: "Terminal stop rejected" } }
                : { json: { ok: true } },
            );
          },
        );
        await page.route("**/api/codex-app/models?**", (route) =>
          route.fulfill({
            json: {
              models: [
                {
                  id: "gpt-6.1",
                  isDefault: true,
                  supportedReasoningEfforts: ["high"],
                },
                {
                  id: nextModel,
                  displayName: "Terminal replacement model",
                  supportedReasoningEfforts: ["high"],
                },
              ],
            },
          }),
        );
        await page.goto(
          `${origin}/test/browser/session-view-lifecycle.html?terminal=${terminalMode}&recovery`,
          { waitUntil: "networkidle" },
        );
        const trigger = page.getByTitle("codex settings — model & effort", {
          exact: true,
        });
        await trigger.evaluate((el) => {
          (el as HTMLElement).dataset.headerProbe = "original";
        });
        await waitForCondition(
          async () => commands.length === 1,
          "The original terminal did not spawn",
        );
        await waitForCondition(
          async () => Boolean(originalSocket),
          "The original terminal did not connect",
        );
        await trigger.click();
        await page
          .getByRole("button", {
            name: "Terminal replacement model",
            exact: true,
          })
          .click({ timeout: 3000 });
        await page
          .getByRole("button", { name: "high", exact: true })
          .click({ timeout: 3000 });
        const apply = page.getByRole("button", {
          name: /^(Apply|Restart terminal)$/,
        });
        originalSocket!.send(
          JSON.stringify({ type: "state", awaitingInput: true }),
        );
        await page.locator(".session.awaiting-input").waitFor({ timeout: 3000 });
        await apply.click();
        await page
          .getByRole("alert")
          .filter({ hasText: "Wait for the current terminal turn or prompt" })
          .waitFor({ timeout: 3000 });
        assert.deepEqual(stopped, []);
        originalSocket!.send(
          JSON.stringify({ type: "state", awaitingInput: false }),
        );
        await page
          .locator(".session.awaiting-input")
          .waitFor({ state: "hidden", timeout: 3000 });
        await apply.click();
        await page
          .getByRole("alert")
          .filter({ hasText: "Terminal stop rejected" })
          .waitFor({ timeout: 5000 });
        assert.equal(commands.length, 1);
        assert(!(await trigger.innerText()).includes(nextModel));
        rejectStop = false;
        const accepted = page.waitForResponse(
          (response) =>
            response.url().endsWith("/api/terminals/settings-terminal-1") &&
            response.request().method() === "DELETE" &&
            response.ok(),
        );
        await apply.click();
        await accepted;
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ),
        );
        assert.equal(
          commands.length,
          1,
          "The replacement started before the old terminal exited",
        );
        assert(
          await page
            .getByRole("button", { name: "Stopping terminal…" })
            .isDisabled(),
        );
        assert(!(await trigger.innerText()).includes(nextModel));
        originalSocket!.send(JSON.stringify({ type: "exit", code: 0 }));
        await waitForCondition(
          async () => commands.length === 2,
          "Applying the model did not refresh the terminal",
        );
        assert(commands[1]?.includes(nextModel));
        assert(commands[1]?.includes('model_reasoning_effort="high"'));
        assert(commands[1]?.includes(threadId));
        assert.deepEqual(stopped, ["settings-terminal-1", "settings-terminal-1"]);
        if (terminalMode === "spawn") {
          assert.equal(
            await trigger.getAttribute("data-header-probe"),
            "original",
          );
          await waitForCondition(
            async () => (await trigger.innerText()).includes(nextModel),
            "The picker still reports the old model after resuming",
          );
        }
      } finally {
        await page.close();
      }
    }, 30000);
  }

  test("stalled CLI resume offers an explicit standalone retry and remembers it", async () => {
    const page = await browser.newPage();
    const commands: string[][] = [];
    const actions: string[] = [];
    const prefs: Record<string,string> = {};
    let rejectStop = true;
    try {
      await page.route(url => url.pathname === "/api/prefs", async route => {
        if (route.request().method() === "PATCH") Object.assign(prefs,route.request().postDataJSON());
        await route.fulfill({json:prefs});
      });
      await page.route("**/api/terminals", async route => {
        if (route.request().method() !== "POST") return route.fulfill({json:[]});
        commands.push(route.request().postDataJSON().cmd);
        actions.push("spawn");
        await route.fulfill({json:{id:"replacement-terminal",pid:123}});
      });
      await page.route("**/api/terminals/test-terminal", async route => {
        actions.push("stop");
        await route.fulfill(rejectStop ? {status:409,json:{error:"Stop could not be confirmed"}} : {json:{ok:true}});
      });
      await page.routeWebSocket("**/api/terminals/*/io", socket => {
        socket.send(Buffer.from(socket.url().includes("test-terminal") ? "Resuming session…\r\n" : "› Ask Codex to do anything\r\n"));
      });
      await page.goto(`${origin}/test/browser/session-view-lifecycle.html?terminal&recovery`,{waitUntil:"networkidle"});
      await page.locator(".xterm-screen").waitFor();
      await page.waitForTimeout(800);
      await page.clock.install();
      await page.clock.runFor(21_000);
      await page.getByText("Resume is taking longer than expected.",{exact:true}).waitFor();
      assert.equal(commands.length,0,"warning must not automatically retry");
      await page.getByRole("button",{name:"Session menu",exact:true}).click();
      await page.getByRole("button",{name:"Resume without shared server",exact:true}).waitFor();
      await page.getByRole("button",{name:"Session menu",exact:true}).click();
      await page.getByRole("button",{name:"Retry without shared server",exact:true}).click();
      await page.getByText("Stop could not be confirmed",{exact:true}).waitFor();
      assert.equal(commands.length,0,"failed Stop must retain the existing attempt");
      rejectStop = false;
      await page.getByRole("button",{name:"Session menu",exact:true}).click();
      await page.getByRole("button",{name:"Resume without shared server",exact:true}).click();
      await waitForCondition(async()=>commands.length===1,"replacement did not spawn");
      assert.deepEqual(actions,["stop","stop","spawn"]);
      assert.ok(commands[0].includes("--no-daemon"));
      assert.ok(commands[0].includes(threadId));
      await page.clock.runFor(1000);
      await waitForCondition(async()=>Object.keys(prefs).some(key=>key.startsWith("supergit:codexStandalone:")),"session preference was not persisted");
      await page.reload({waitUntil:"networkidle"});
      await page.locator(".xterm-screen").waitFor();
      // Reload reattaches the fixture's original ID; preference still applies
      // to the next ordinary Resume command, without a global setting change.
      const remembered = await page.evaluate(async () => {
        const {codexResumeCommand} = await import("/src/terminal-reconnect.ts");
        const {getDaemonKV} = await import("/src/daemon-kv.ts");
        return codexResumeCommand(["codex","resume","lifecycle-thread"],getDaemonKV(),"lifecycle-thread");
      });
      assert.ok(remembered.includes("--no-daemon"));
    } finally {await page.close();}
  },60_000);

  test("shows Computer Use actions and batched tool calls in the session timeline", async () => {
    let page: Page | undefined;
    try {
      usageHistoryItems = [
        { id: "cua-action", type: "mcpToolCall", server: "cua_repl", tool: "js",
          arguments: { title: "Saving the report", code: [
            "await app.click(23);",
            "await app.pressKey('super+s');",
            "await app.getAXState();",
            "await app.getScreenshot();",
          ].join("\n") },
          status: "completed", result: { content: [{ type: "text", text: "Report saved" }] } },
        { id: "batch-actions", call_id: "batch-actions", type: "custom_tool_call", name: "exec", input: [
          'await tools.exec_command({ cmd: "git status --short" });',
          'await tools.exec_command({ cmd: "head -20 src/report.ts" });',
        ].join("\n") },
        { id: "cua-reply", type: "agentMessage", text: "The report is saved." },
      ];
      page = await openHarness();
      await page.getByText("The report is saved.", { exact: true }).waitFor({ timeout: 5000 });
      const viewport = (await page.locator(".messages").boundingBox())!;
      await page.mouse.move(viewport.x + 4, viewport.y + 4);
      await page.mouse.wheel(0, -100);
      await page.getByRole("button", { name: "Jump to latest transcript message", exact: true }).waitFor({ timeout: 5000 });
      const round = page.locator(".work-foldout").last();
      async function openDetails(details: ReturnType<Page["locator"]>) {
        if (await details.evaluate(el => (el as HTMLDetailsElement).open)) return;
        await details.locator(":scope > summary").click({ position: { x: 4, y: 4 }, timeout: 5000 });
      }
      await openDetails(round);
      const steps = round.locator(".work-detail-toggle");
      if (await steps.getAttribute("aria-expanded") !== "true") await steps.click({ timeout: 5000 });
      const group = round.locator(".work-action-group").filter({ has: page.locator('[title="1 computer use action"]') });
      await group.waitFor({ timeout: 5000 });
      await openDetails(group);
      const entry = group.locator('details.work-entry[data-visual-scroll-anchor*="cua-action"]');
      const summary = entry.locator(":scope > summary");
      await summary.getByText("Computer Use", { exact: true }).waitFor({ timeout: 5000 });
      await summary.getByText("Saving the report · Click element #23 · Press super+s · Inspect app · +1 more", { exact: true }).waitFor({ timeout: 5000 });
      assert.equal(await summary.locator("svg use").first().getAttribute("href"), "#supergit-tool-icon-computer_use");
      await openDetails(entry);
      await entry.getByRole("listitem").filter({ hasText: "Capture screenshot" }).waitFor({ timeout: 5000 });
      await entry.getByText("Report saved", { exact: true }).waitFor({ timeout: 5000 });
      const batch = group.locator('details.work-entry[data-visual-scroll-anchor*="batch-actions"]');
      await batch.locator(":scope > summary").getByText("+1 call", { exact: true }).waitFor({ timeout: 5000 });
      await openDetails(batch);
      const calls = batch.getByRole("listitem");
      await calls.filter({ hasText: "Read report.ts:1-20" }).waitFor({ timeout: 5000 });
      assert.deepEqual(await calls.allTextContents(), ["Check git status", "Read report.ts:1-20"]);
    } finally {
      usageHistoryItems = [];
      await page?.close();
    }
  }, 30000);

  test("keeps offscreen image subscriptions stable through text updates and loads on entry", async () => {
    let currentPage: Page | undefined;
    let requests = 0;
    try {
      usageHistoryItems = [
        { id: "observed-image", type: "imageView", path: "/tmp/observed-image.svg" },
        { id: "observer-reply", type: "agentMessage", text: "Observer base" },
      ];
      currentPage = await openHarness({ setup: async page => {
        await page.addInitScript(() => {
          (window as any).imageObservations = 0;
          const observe = IntersectionObserver.prototype.observe;
          IntersectionObserver.prototype.observe = function (target) {
            if (target.matches(".work-tool-summary-media-strip img")) (window as any).imageObservations++;
            return observe.call(this, target);
          };
        });
        await page.route("**/api/image?**", route => {
          requests++;
          return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="teal"/></svg>' });
        });
      } });
      const hidden = await currentPage.addStyleTag({ content: ".work-tool-summary-media-strip img { transform:translateX(-10000px) }" });
      const viewport = (await currentPage.locator(".messages").boundingBox())!;
      await currentPage.mouse.move(viewport.x + 4, viewport.y + 4);
      await currentPage.mouse.wheel(0, -100);
      await waitForCondition(async () => await currentPage!.locator(".session-tail-follow").getAttribute("aria-label") === "Jump to latest transcript message", "Reader scroll did not pause the live tail");
      const round = currentPage.locator(".work-foldout").last();
      if (!await round.evaluate(el => (el as HTMLDetailsElement).open)) {
        await round.locator(":scope > summary").focus();
        await currentPage.keyboard.press("Enter");
      }
      const steps = round.locator(".work-detail-toggle");
      if (!(await steps.innerText()).includes("Showing")) await steps.click();
      await round.locator(".work-action-group").first().waitFor();
      for (const group of await round.locator(".work-action-group").all()) {
        if (!await group.evaluate(el => (el as HTMLDetailsElement).open)) {
          await group.locator(":scope > summary").focus();
          await currentPage.keyboard.press("Enter");
        }
        await group.locator(":scope > .work-action-group-entries").waitFor();
      }
      const thumbnail = round.locator('[data-visual-scroll-anchor*="observed-image"] > summary img');
      await thumbnail.waitFor({ state: "attached" });
      emitCodexEvents([{ kind: "notification", method: "turn/started", threadId, turnId: latestTurnId, receivedAt: new Date().toISOString(), params: { turn: { id: latestTurnId } } }]);
      await currentPage.getByRole("button", { name: "Stop Codex", exact: true }).waitFor();
      const baseline = await currentPage.evaluate(() => (window as any).imageObservations);
      for (let i = 0; i < 4; i++) {
        emitCodexEvents([{ kind: "notification", method: "item/agentMessage/delta", threadId, turnId: latestTurnId, receivedAt: new Date().toISOString(), params: { itemId: "observer-reply", delta: ` update-${i}` } }]);
        await currentPage.getByText(`update-${i}`, { exact: false }).waitFor();
      }
      assert.equal(await currentPage.evaluate(() => (window as any).imageObservations), baseline, "Text-only updates rebuilt pending image observers");
      assert.equal(requests, 0, "Offscreen images should remain lazy");
      await hidden.evaluate(el => el.remove());
      await thumbnail.scrollIntoViewIfNeeded();
      await waitForCondition(async () => await thumbnail.evaluate(el => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 0), "Retained observer did not load the image when it entered view");
      assert.equal(requests, 1);
    } finally {
      usageHistoryItems = [];
      await currentPage?.close();
    }
  }, 30000);

  test("uses recoverable image sources and retains distinct snapshots of the same file", async () => {
    const svg = (color: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="${color}"/></svg>`;
    const data = (color: string) => Buffer.from(svg(color)).toString("base64");
    const urlOnly = pathToFileURL("/tmp/url-only-image.svg").href;
    const cachedUrl = "/api/session/media?source=image-fixture&hash=cached";
    const requests: string[] = [];
    let currentPage: Page | undefined;
    try {
      usageHistoryItems = [
        { id: "source-images", type: "mcpToolCall", tool: "capture_screenshot", arguments: {}, result: { content: [
          { type: "image", path: "/missing/cached.svg", url: cachedUrl, title: "Cached image" },
          { type: "image", path: "/tmp/reused.svg", url: `data:image/svg+xml;base64,${data("red")}`, title: "First snapshot" },
          { type: "image", path: "/tmp/reused.svg", url: `data:image/svg+xml;base64,${data("blue")}`, title: "Second snapshot" },
          { type: "image", url: urlOnly, title: "File URL image" },
          { type: "image", mimeType: "image/svg+xml", data: data("green"), title: "MCP image" },
        ] } },
        { id: "source-images-reply", type: "agentMessage", text: "Images captured." },
      ];
      currentPage = await openHarness({ setup: async page => {
        await page.route("**/api/image?**", route => {
          const path = new URL(route.request().url()).searchParams.get("path") ?? "";
          requests.push(path);
          return path === urlOnly
            ? route.fulfill({ contentType: "image/svg+xml", body: svg("orange") })
            : route.fulfill({ status: 404, json: { error: "not found" } });
        });
        await page.route("**/api/session/media?**", route => route.fulfill({ contentType: "image/svg+xml", body: svg("purple") }));
      } });
      await currentPage.getByText("Images captured.", { exact: true }).waitFor({ timeout: 5000 });
      const viewport = (await currentPage.locator(".messages").boundingBox())!;
      await currentPage.mouse.move(viewport.x + 4, viewport.y + 4);
      await currentPage.mouse.wheel(0, -100);
      await waitForCondition(async () => await currentPage!.locator(".session-tail-follow").getAttribute("aria-label") === "Jump to latest transcript message", "Reader scroll did not pause the live tail");
      const round = currentPage.locator(".work-foldout").last();
      if (!await round.evaluate(el => (el as HTMLDetailsElement).open)) await round.locator(":scope > summary").press("Enter");
      const steps = round.locator(".work-detail-toggle");
      if (!(await steps.innerText()).includes("Showing")) await steps.click();
      await round.locator(".work-action-group").first().waitFor();
      for (const group of await round.locator(".work-action-group").all()) {
        if (!await group.evaluate(el => (el as HTMLDetailsElement).open)) {
          await group.locator(":scope > summary").focus();
          await currentPage.keyboard.press("Enter");
        }
        await group.locator(":scope > .work-action-group-entries").waitFor();
      }
      const thumbnails = round.locator('[data-visual-scroll-anchor*="source-images"] > summary img');
      await waitForCondition(async () => await thumbnails.count() === 5, "Distinct inline snapshots were collapsed into one image");
      for (const image of await thumbnails.all()) {
        await image.scrollIntoViewIfNeeded();
        await waitForCondition(async () => await image.evaluate(el => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 0), `Image source failed: ${await image.getAttribute("alt")}`);
      }
      assert.deepEqual(requests, [urlOnly], "A persisted image URL must avoid reading a stale local path");
      await thumbnails.first().click();
      const image = currentPage.locator(".transcript-media-scrim img");
      const firstSource = await image.getAttribute("src");
      assert(firstSource?.startsWith(cachedUrl));
      await currentPage.getByRole("button", { name: "Next image", exact: true }).click();
      await waitForCondition(async () => (await image.getAttribute("src")) !== firstSource, "Next image did not advance the viewer");
      await currentPage.getByRole("button", { name: "Previous image", exact: true }).click();
      assert.equal(await image.getAttribute("src"), firstSource);
    } finally {
      usageHistoryItems = [];
      await currentPage?.close();
    }
  }, 30000);

  test("shows saved fetch thumbnails and a fallback for deleted files", async () => {
    const saved = "/tmp/work tree/image-downloads/still-here.jpg";
    const missing = "/tmp/work tree/image-downloads/deleted.jpg";
    let page: Page | undefined;
    const paths: (string | null)[] = [];
    try {
      usageHistoryItems = [
        { id: "download-images", type: "commandExecution", cwd: "file:///tmp/work%20tree",
          command: `/bin/zsh -lc 'output=image-downloads\ncurl -fsSLo "$output/still-here.jpg" https://example.test/one.jpg\nwget -qO "$output/deleted.jpg" https://example.test/two.jpg'`,
          status: "completed", aggregatedOutput: "" },
        { id: "download-reply", type: "agentMessage", text: "Downloads finished." },
      ];
      page = await openHarness({ setup: async page => {
        page.setDefaultTimeout(5000);
        await page.route("**/api/image?**", route => {
          const path = new URL(route.request().url()).searchParams.get("path");
          paths.push(path);
          return path === saved
            ? route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"/>' })
            : route.fulfill({ status: 404 });
        });
      } });
      await page.getByText("Downloads finished.", { exact: true }).waitFor();
      const round = page.locator(".work-foldout").last();
      if (!await round.evaluate(el => (el as HTMLDetailsElement).open)) await round.locator(":scope > summary").press("Enter");
      const steps = round.locator(".work-detail-toggle");
      if (!(await steps.innerText()).includes("Showing")) await steps.click();
      const group = round.locator(".work-action-group").last();
      if (!await group.evaluate(el => (el as HTMLDetailsElement).open)) {
        await group.locator(":scope > summary").press("Enter");
      }
      await group.locator(":scope > .work-action-group-entries").waitFor();
      const images = round.locator(".work-entry > summary .work-tool-summary-media-strip");
      const available = images.locator(`[data-supergit-image-path="${saved}"]`);
      const good = available.locator("img");
      const gone = images.locator(`[data-supergit-image-path="${missing}"]`);
      await good.scrollIntoViewIfNeeded();
      await waitForCondition(async () => await good.evaluate(el => (el as HTMLImageElement).naturalWidth === 64), "Saved image did not decode");
      await gone.scrollIntoViewIfNeeded();
      await waitForCondition(() => paths.includes(missing), "Missing image was not requested");
      await waitForCondition(() => gone.isDisabled(), "Failed image still opens the viewer");
      await gone.getByText("Image unavailable").waitFor({ timeout: 5000 });
      assert.deepEqual(new Set(paths), new Set([saved, missing]));
      await available.click({ timeout: 5000 });
      const viewer = page.locator(".transcript-media-scrim");
      await viewer.getByRole("button", { name: "Next image" }).click({ timeout: 5000 });
      await viewer.getByText("Image unavailable").waitFor({ timeout: 5000 });
      await viewer.getByRole("button", { name: "Previous image" }).click({ timeout: 5000 });
      await waitForCondition(async () => await viewer.locator("img").evaluate(el => (el as HTMLImageElement).naturalWidth === 64), "Viewer did not recover when navigating to an available image");
    } finally {
      usageHistoryItems = [];
      await page?.close();
    }
  }, 30000);

  for (const delivery of ["history", "live"] as const) {
    test(`shows ${delivery} Markdown images from the session filesystem`, async () => {
      const localImages = [
        { alt: "Absolute image", href: "/tmp/collection.jpg", path: "/tmp/collection.jpg" },
        { alt: "Relative image", href: "./results/second%20%23.png", path: "/tmp/treetop-session-lifecycle/results/second #.png" },
        { alt: "File URL image", href: "file:///tmp/third%20image.png", path: "/tmp/third image.png" },
        { alt: "Stored image", href: "/api/image?path=%2Ftmp%2Fstored.png", path: "/tmp/stored.png" },
      ];
      const webUrl = "https://example.test/cover.svg";
      const missingPath = "/tmp/missing.jpg";
      const item = {
        id: "markdown-images",
        type: "agentMessage",
        text: [
          "Here are the image results.",
          ...localImages.map(({ alt, href }) => `![${alt}](${href})`),
          `![Web image](${webUrl})`,
          "![Missing example][missing]",
          "`![Literal Markdown](/tmp/example.jpg)`",
          `[missing]: ${missingPath}`,
        ].join("\n\n"),
      };
      const image = { contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"/>' };
      let page: Page | undefined;
      try {
        usageHistoryItems = delivery === "history" ? [item] : [];
        page = await openHarness({ setup: async page => {
          await page.route(webUrl, route => route.fulfill(image));
          await page.route("**/api/image?**", route => {
            const path = new URL(route.request().url()).searchParams.get("path");
            return route.fulfill(localImages.some(candidate => candidate.path === path) ? image : { status: 404 });
          });
        } });
        const event = { kind: "notification", threadId, turnId: latestTurnId, receivedAt: new Date().toISOString() };
        if (delivery === "live") {
          emitCodexEvents([
            { ...event, method: "turn/started", params: { turn: { id: latestTurnId } } },
            { ...event, method: "item/started", params: { item: { ...item, text: "" } } },
            { ...event, method: "item/agentMessage/delta", params: { itemId: item.id, delta: item.text } },
          ]);
        }
        const reply = page.locator(".md").filter({ hasText: "Here are the image results." });
        for (const { alt, path } of localImages) {
          const img = reply.getByRole("img", { name: alt, exact: true });
          const src = new URL((await img.getAttribute("src"))!, origin);
          assert.equal(src.pathname, "/api/image", `${alt} should load through the daemon`);
          assert.equal(src.searchParams.get("path"), path);
          await waitForCondition(async () => await img.evaluate(el => (el as HTMLImageElement).naturalWidth === 64), `${alt} did not decode`);
        }
        const external = reply.getByRole("img", { name: "Web image", exact: true });
        assert.equal(await external.getAttribute("src"), webUrl);
        await waitForCondition(async () => await external.evaluate(el => (el as HTMLImageElement).naturalWidth === 64), "Web image did not decode");
        await reply.getByText("Image unavailable · Missing example", { exact: true }).waitFor();
        await reply.getByText("![Literal Markdown](/tmp/example.jpg)", { exact: true }).waitFor();
        if (delivery === "live") {
          emitCodexEvents([{ ...event, method: "item/completed", params: { item: {
            ...item, text: `${item.text}\n\nImage results complete.`,
          } } }]);
          await reply.getByText("Image results complete.", { exact: true }).waitFor();
          await reply.getByText("Image unavailable · Missing example", { exact: true }).waitFor();
          assert.equal(await reply.getByText("Image unavailable · Missing example", { exact: true }).count(), 1);
        }
      } finally {
        usageHistoryItems = [];
        await page?.close();
      }
    }, 30000);
  }

  test("loads a fetch thumbnail when the live command finishes writing it", async () => {
    let saved = false;
    const page = await openHarness({ setup: async page => {
      await page.route("**/api/image?**", route => saved
        ? route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"/>' })
        : route.fulfill({ status: 404 }));
    } });
    try {
      const event = { kind: "notification", threadId, turnId: latestTurnId, receivedAt: new Date().toISOString() };
      const command = {
        id: "live-download",
        type: "commandExecution",
        command: "curl -fsSL https://example.test/preview.jpg -o /tmp/live-download.jpg",
      };
      emitCodexEvents([
        { ...event, method: "turn/started", params: { turn: { id: latestTurnId } } },
        { ...event, method: "item/started", params: { item: { ...command, status: "inProgress" } } },
      ]);
      const thumbnail = page.locator('[data-supergit-image-path="/tmp/live-download.jpg"]');
      await thumbnail.scrollIntoViewIfNeeded();
      await thumbnail.getByText("Image unavailable").waitFor({ timeout: 5000 });
      saved = true;
      emitCodexEvents([
        { ...event, method: "item/completed", params: { item: { ...command, status: "completed", aggregatedOutput: "" } } },
      ]);
      await waitForCondition(async () => await thumbnail.locator("img").evaluate(el => (el as HTMLImageElement).naturalWidth === 64), "The file became available at completion but its thumbnail did not reload");
      assert.equal(await thumbnail.isEnabled(), true);
    } finally {
      await page.close();
    }
  }, 30000);

  for (const delivery of ["history", "live"] as const) {
    test(`shows standalone ${delivery} image views in collapsed timeline rows without a click`, async () => {
      const viewedPaths = ["/tmp/viewed image #1 値.svg", "/tmp/viewed-image-2.svg", "/tmp/viewed-image-3.svg"].map(path => pathToFileURL(path).href);
      const paths = [...viewedPaths, "/tmp/tool-viewed-image.svg"];
      const items: Record<string, unknown>[] = [
        ...viewedPaths.map((path, index) => ({ id: `image-view-${index}`, type: "imageView", path })),
        // Embedded media and the synthesized tool preview describe one image.
        { id: "image-tool", type: "dynamicToolCall", tool: "view_image", arguments: { path: paths[3] } },
        { id: "after-images", type: "reasoning", summary: [{ type: "summary_text", text: "Checking the next step" }] },
        { id: "after-images-reply", type: "agentMessage", text: "Continuing the check." },
      ];
      const requests: { path: string | null; max: string | null }[] = [];
      let currentPage: Page | undefined;
      try {
        usageHistoryItems = delivery === "history" ? items : [];
        currentPage = await openHarness({ setup: async page => {
          await page.route("**/api/image?**", route => {
            const url = new URL(route.request().url());
            requests.push({ path: url.searchParams.get("path"), max: url.searchParams.get("max") });
            return route.fulfill({ status: paths.includes(url.searchParams.get("path") ?? "") ? 200 : 404,
              contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#639"/></svg>' });
          });
        } });
        if (delivery === "live") {
          emitCodexEvents([
            { kind: "notification", method: "turn/started", threadId, turnId: latestTurnId, receivedAt: new Date().toISOString(), params: { turn: { id: latestTurnId } } },
            ...items.map(item => ({ kind: "notification", method: "item/completed", threadId, turnId: latestTurnId, receivedAt: new Date().toISOString(), params: { threadId, turnId: latestTurnId, item } })),
          ]);
        }
        await currentPage.getByText("Continuing the check.", { exact: true }).waitFor({ timeout: 5000 });
        // Read earlier image rows using real scroll intent, so a live pane
        // does not keep following its tail over the inspection below.
        const viewport = (await currentPage.locator(".messages").boundingBox())!;
        await currentPage.mouse.move(viewport.x + 4, viewport.y + 4);
        await currentPage.mouse.wheel(0, -100);
        await waitForCondition(async () => await currentPage!.locator(".session-tail-follow").getAttribute("aria-label") === "Jump to latest transcript message", "Reader scroll did not pause the live tail");
        const round = currentPage.locator(".work-foldout").last();
        if (!await round.evaluate(el => (el as HTMLDetailsElement).open)) {
          await round.locator(":scope > summary").focus();
          await currentPage.keyboard.press("Enter");
        }
        const steps = round.locator(".work-detail-toggle");
        if (!(await steps.innerText()).includes("Showing")) await steps.click();
        await round.locator(".work-detail-entries").waitFor();
        await round.locator(".work-action-group").first().waitFor();
        for (const group of await round.locator(".work-action-group").all()) {
          if (!await group.evaluate(el => (el as HTMLDetailsElement).open)) {
            await group.locator(":scope > summary").focus();
            await currentPage.keyboard.press("Enter");
          }
          await group.locator(":scope > .work-action-group-entries").waitFor();
        }
        const thumbnails = round.locator(".work-entry > summary .work-tool-summary-media-strip img");
        await waitForCondition(async () => await thumbnails.count() === paths.length, "Image views have labels but no inline previews");
        for (const thumbnail of await thumbnails.all()) {
          await thumbnail.scrollIntoViewIfNeeded();
          await waitForCondition(async () => await thumbnail.evaluate(el => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 0), "Visible thumbnail did not decode without opening its entry");
          const geometry = await thumbnail.evaluate(el => {
            const row = el.closest("summary")!.getBoundingClientRect();
            const image = el.getBoundingClientRect();
            return { open: (el.closest("details") as HTMLDetailsElement).open, width: image.width, height: image.height, left: image.left, right: image.right, rowLeft: row.left, rowRight: row.right };
          });
          assert.equal(geometry.open, false, "Preview must be available while its timeline entry is collapsed");
          assert(geometry.width > 0 && geometry.height > 0 && geometry.left >= (geometry.rowLeft + geometry.rowRight) / 2 && geometry.right <= geometry.rowRight + 1);
        }
        assert.equal(new Set(requests.map(request => request.path)).size, paths.length);
        assert(requests.every(request => request.max === "320"), "Inline rows retain the existing thumbnail request size");
        await thumbnails.last().click();
        await currentPage.locator(".transcript-media-scrim img").waitFor();
        assert.equal(await round.locator("details.work-entry[open]").count(), 0, "Zooming a thumbnail must not toggle its timeline entry");
      } finally {
        usageHistoryItems = [];
        await currentPage?.close();
      }
    }, 30000);
  }

  for (const surface of ["live", "transcript"] as const) {
    test(`shows tool-time percentages in ${surface} action-group summaries`, async () => {
      const currentPage = await openHarness({ query: surface === "transcript" ? "tool-percent-transcript" : undefined });
      try {
        if (surface === "live") {
          emitCodexEvents([
            { kind: "notification", method: "turn/started", threadId, turnId: "percent-turn", receivedAt: "2026-10-14T12:00:00Z", params: { turn: { id: "percent-turn" } } },
            ...[
              ["2026-10-14T12:00:00Z", "item/completed", { id: "percent-user", type: "userMessage", content: [{ type: "text", text: "Check the directory" }] }],
              ["2026-10-14T12:00:01Z", "item/completed", { id: "percent-thinking", type: "reasoning", summary: [{ type: "summary_text", text: "Checking the directory" }] }],
              ["2026-10-14T12:00:02Z", "item/started", { id: "percent-command", type: "commandExecution", command: "cat src/example.ts", status: "inProgress" }],
              ["2026-10-14T12:00:04Z", "item/completed", { id: "percent-command", type: "commandExecution", command: "cat src/example.ts", status: "completed", durationMs: 2000, aggregatedOutput: "export const ready = true;" }],
            ].map(([receivedAt, method, item]) => ({ kind: "notification", method, receivedAt, threadId, turnId: "percent-turn", params: { threadId, turnId: "percent-turn", item } })),
          ]);
        }
        const root = surface === "transcript" ? currentPage.locator(".tool-percent-transcript-probe") : currentPage.locator(".session-lifecycle-stage");
        await root.getByText("Check the directory", { exact: true }).first().waitFor();
        const round = root.locator(".work-foldout").last();
        await round.waitFor();
        if (!await round.evaluate(el => (el as HTMLDetailsElement).open)) await round.locator(":scope > summary").click();
        const steps = round.locator(".work-detail-toggle");
        if (!(await steps.innerText()).includes("Showing all")) await steps.click();
        const summary = round.locator(".work-action-group > summary").last();
        await summary.waitFor();
        const percent = summary.locator('[title*="% tool wait"]');
        assert.equal(await percent.count(), 1, `Tool percentage must be visible alongside the group category counts: ${await round.innerText()}`);
        assert.equal((await percent.innerText()).replace(/\s+/g, " ").trim(), "100% tools");
        assert.equal(await percent.getAttribute("title"), "100% tool wait · 0% agent");
        const group = round.locator(".work-action-group").last();
        if (await group.evaluate(el => (el as HTMLDetailsElement).open)) await summary.click();
        await root.evaluate(el => { (el as HTMLElement).style.width = "360px"; });
        const fits = await summary.evaluate(el => {
          const box = el.getBoundingClientRect();
          const badge = el.querySelector('[title*="% tool wait"]')!.getBoundingClientRect();
          return badge.width > 0 && badge.left >= box.left - 1 && badge.right <= box.right + 1 && el.scrollWidth <= el.clientWidth + 1;
        });
        assert(fits, "Percentage stays visible in the collapsed group at a narrow session width");
      } finally { await currentPage.close(); }
    }, 30000);
  }

  test("diff row backgrounds cover long and short lines across horizontal scrolling", async () => {
    const currentPage = await openHarness({ query: "diff-probe" });
    try {
      assert.equal(await currentPage.locator(".diff-sizing-probe .diff").count(), 2);
      for (const scroller of await currentPage.locator(".diff-sizing-probe .diff").all()) {
        const geometry = await scroller.evaluate(el => ({ width: el.clientWidth, extent: el.scrollWidth }));
        assert(geometry.width <= 440 && geometry.extent > geometry.width * 2, `Diff must keep its bounded horizontal scroller: ${JSON.stringify(geometry)}`);
        for (const offset of [0, geometry.extent - geometry.width]) {
          const rows = await scroller.evaluate((el, offset) => {
            el.scrollLeft = offset;
            return Array.from(el.querySelectorAll<HTMLElement>(".line")).map(row => {
              const text = document.createRange(); text.selectNodeContents(row.querySelector(".text")!);
              const box = row.getBoundingClientRect(); const textBox = text.getBoundingClientRect();
              return { kind: row.className, width: box.width, extent: el.scrollWidth, background: getComputedStyle(row).backgroundColor,
                containsText: box.left <= textBox.left && box.right >= textBox.right - 1 };
            });
          }, offset);
          for (const row of rows) {
            assert(row.width >= row.extent - 1 && row.containsText, `Highlight stops before the scrollable line ends: ${JSON.stringify(row)}`);
            if (/\b(add|remove|hunk|file)\b/.test(row.kind)) assert.notEqual(row.background, "rgba(0, 0, 0, 0)");
          }
        }
      }
    } finally { await currentPage.close(); }
  }, 30000);

  test("starts Artifacts collapsed and uses the timeline disclosure indicator", async () => {
    usageHistoryItems = [
      {
        id: "disclosure-artifact",
        type: "commandExecution",
        command: "cat docs/guide.md",
        status: "completed",
        aggregatedOutput: "Guide contents",
      },
    ];
    let page: Page | undefined;
    try {
      page = await openHarness();
      const round = page.locator(".work-foldout").last();
      if ((await round.getAttribute("open")) === null) {
        await round.locator(":scope > summary").press("Enter");
      }
      const artifacts = round.locator(".work-artifacts");
      const summary = artifacts.locator(":scope > summary");
      const tree = artifacts.locator(".sparse-artifact-tree");
      const timeline = round.locator(".work-detail-toggle");
      await summary.waitFor({ timeout: 3000 });
      assert.equal(await summary.innerText(), "Artifacts 1");
      assert.equal(await artifacts.getAttribute("open"), null);
      assert.equal(await tree.count(), 0);
      const indicator = (control: typeof summary) =>
        control.locator(":scope > [aria-hidden=true]").evaluate((el) => {
          const style = getComputedStyle(el);
          return {
            icon: el instanceof SVGSVGElement,
            width: style.width,
            height: style.height,
            transform: style.transform,
          };
        });
      const collapsed = await indicator(timeline);
      assert.equal(collapsed.icon, true, "The disclosure should render a vector icon");
      assert.equal(collapsed.width, "16px");
      assert.equal(collapsed.height, "16px");
      assert.deepEqual(await indicator(summary), collapsed);
      await summary.press("Enter");
      await tree
        .getByText("guide.md", { exact: true })
        .waitFor({ timeout: 3000 });
      await timeline.press("Enter");
      await waitForCondition(
        async () => (await indicator(timeline)).transform === "matrix(0, 1, -1, 0, 0, 0)",
        "The expanded disclosure did not rotate",
      );
      assert.notDeepEqual(await indicator(timeline), collapsed);
      assert.deepEqual(await indicator(summary), await indicator(timeline));
      await summary.press("Enter");
      await tree.waitFor({ state: "detached", timeout: 3000 });
      assert.equal(await artifacts.getAttribute("open"), null);
      await waitForCondition(
        async () => (await indicator(summary)).transform === collapsed.transform,
        "The collapsed Artifacts disclosure did not reset",
      );
      assert.deepEqual(await indicator(summary), collapsed);
    } finally {
      usageHistoryItems = [];
      await page?.close();
    }
  }, 30000);

  test("live tool rows show an extensionless Python script and all its environment operations", async () => {
    const page = await openHarness();
    try {
      const command = [
        'native="$HOME/local"',
        'env -u PXR_PLUGINPATH_NAME PYTHONPATH="$native/lib/python" python3 "$native/bin/usdrecord" scene.usda -c render.ini > storm.log 2>&1',
      ].join("\n");
      const receivedAt = new Date().toISOString();
      emitCodexEvents([
        {
          kind: "notification",
          method: "turn/started",
          threadId,
          turnId: latestTurnId,
          receivedAt,
          params: { turn: { id: latestTurnId } },
        },
        {
          kind: "notification",
          method: "item/completed",
          threadId,
          turnId: latestTurnId,
          receivedAt,
          params: {
            item: {
              id: "nested-environment-render",
              type: "commandExecution",
              command: `/bin/zsh -lc '${command}'`,
              status: "completed",
              aggregatedOutput: "",
            },
          },
        },
      ]);
      const script = page.locator(".work-tool-preview").filter({
        hasText: "Run Python script $native/bin/usdrecord scene.usda -c render.ini",
      });
      await script.waitFor({ timeout: 3000 });
      const env = page.getByRole("button", {
        name: /Environment adjustments:.*PXR_PLUGINPATH_NAME/s,
      });
      await env.focus();
      const popover = page
        .getByRole("tooltip")
        .filter({ hasText: "PXR_PLUGINPATH_NAME" });
      await popover
        .getByTitle("unset PXR_PLUGINPATH_NAME")
        .getByText("Unset", { exact: true })
        .waitFor({ timeout: 3000 });
      await popover
        .getByTitle("PYTHONPATH=$native/lib/python")
        .waitFor({ timeout: 3000 });
    } finally {
      await page.close();
    }
  }, 30000);

  test("live package script rows show the same runner in badges and previews", async () => {
    const page = await openHarness();
    try {
      const event = {
        kind: "notification",
        threadId,
        turnId: latestTurnId,
        receivedAt: new Date().toISOString(),
      };
      const managers = ["npm", "pnpm", "yarn"];
      emitCodexEvents([
        {
          ...event,
          method: "turn/started",
          params: { turn: { id: latestTurnId } },
        },
        ...managers.map((manager) => ({
          ...event,
          method: "item/completed",
          params: {
            item: {
              id: `${manager}-package-test`,
              type: "commandExecution",
              command: `/bin/zsh -lc 'cd project; CI=1 ${manager} run test:package > package.log 2>&1 || { tail -100 package.log; exit 1; }'`,
              status: "completed",
            },
          },
        })),
      ]);
      for (const manager of managers) {
        const row = page.locator(".work-entry").filter({
          hasText: `Run ${manager} tests test:package`,
        });
        const badges = row.locator(".work-code-language-badge");
        await row.getByTitle(`Package runner ${manager}`).waitFor({ timeout: 3000 });
        assert.deepEqual(await badges.allInnerTexts(), ["Zsh", manager]);
      }
    } finally {
      await page.close();
    }
  }, 30000);

  test("Markdown web links expose their destination and retain link actions alongside selected text", async () => {
    const currentPage = await openHarness();
    try {
      const opened: { endpoint: string; path: string }[] = [];
      await currentPage.route("**/api/**", async (route) => {
        const endpoint = new URL(route.request().url()).pathname;
        if (!endpoint.endsWith("/open-default")) return route.continue();
        opened.push({ endpoint, path: route.request().postDataJSON().path });
        await route.fulfill({ json: { ok: true } });
      });
      await currentPage.evaluate(async () => {
        const { installMarkdownSelectionContextMenu } =
          await import("/src/selection-markdown.ts");
        const { installLinkInteractions } = await import("/src/open-url.ts");
        installLinkInteractions();
        installMarkdownSelectionContextMenu();
        document.execCommand = (command) => {
          if (command !== "copy") return false;
          (window as any).copiedLink = (
            document.querySelector("textarea[readonly]") as HTMLTextAreaElement
          )?.value;
          return true;
        };
      });
      const url = "https://example.test/team/runbook?view=release#pins";
      emitCodexEvents([
        {
          kind: "notification",
          method: "turn/started",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: { turn: { id: latestTurnId } },
        },
        {
          kind: "notification",
          method: "item/completed",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: {
            item: {
              id: "markdown-link-destination",
              type: "agentMessage",
              text: `See the [team runbook](${url}) for release notes.`,
            },
          },
        },
      ]);
      const link = currentPage.getByRole("link", {
        name: "team runbook",
        exact: true,
      });
      await link.waitFor();
      assert(
        (await link.getAttribute("title"))?.includes(url),
        "The destination is missing from the link tooltip",
      );
      await link.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = document.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
      });
      await link.click({ button: "right" });
      const menu = currentPage.locator(".selection-context-menu");
      await menu.waitFor({ timeout: 2000 });
      assert.equal(
        await menu
          .getByRole("menuitem", { name: "Open Link", exact: true })
          .count(),
        1,
      );
      assert.equal(
        await menu
          .getByRole("menuitem", { name: "Copy Link", exact: true })
          .count(),
        1,
      );
      assert.equal(
        await menu
          .getByRole("menuitem", { name: "Copy Markdown", exact: true })
          .count(),
        1,
      );
      await menu.getByRole("menuitem", { name: "Copy Link", exact: true }).click();
      assert.equal(
        await currentPage.evaluate(() => (window as any).copiedLink),
        url,
      );
      await link.click({ button: "right" });
      await menu.getByRole("menuitem", { name: "Open Link", exact: true }).click();
      await waitForCondition(
        async () => opened.length === 1,
        "Open Link did not open the displayed destination",
      );
      assert.deepEqual(opened, [{ endpoint: "/api/open-default", path: url }]);
      await link.evaluate((el) =>
        el.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: innerWidth - 2,
            clientY: innerHeight - 2,
          }),
        ),
      );
      const bounds = await menu.evaluate((el) => ({
        right: el.getBoundingClientRect().right,
        bottom: el.getBoundingClientRect().bottom,
        width: innerWidth,
        height: innerHeight,
      }));
      assert(
        bounds.right <= bounds.width && bounds.bottom <= bounds.height,
        "Link actions overflow the viewport",
      );
      const resourceUrl = "http://localhost:5173/";
      emitCodexEvents([
        {
          kind: "notification",
          method: "item/completed",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: {
            item: {
              id: "tool-url-destination",
              type: "commandExecution",
              command: `curl -fsS ${resourceUrl}`,
              status: "completed",
              aggregatedOutput: "{}",
            },
          },
        },
      ]);
      const resourceLink = currentPage.locator(
        `.work-tool-preview a[href="${resourceUrl}"]`,
      );
      await resourceLink.waitFor({ timeout: 3000 });
      assert.equal(await resourceLink.getAttribute("title"), resourceUrl);
      const previewColors = await resourceLink.evaluate((el) => ({
        link: getComputedStyle(el).color,
        text: getComputedStyle(el.parentElement!).color,
      }));
      assert.equal(
        previewColors.link,
        previewColors.text,
        "Tool links should use the tool summary's text color",
      );
      await resourceLink.click({ button: "right" });
      await menu.getByRole("menuitem", { name: "Copy Link", exact: true }).click();
      assert.equal(
        await currentPage.evaluate(() => (window as any).copiedLink),
        resourceUrl,
      );
      await resourceLink.click();
      await waitForCondition(
        async () => opened.length === 2,
        "Tool resource link did not open its destination",
      );
      assert.deepEqual(opened.at(-1), {
        endpoint: "/api/open-default",
        path: resourceUrl,
      });
    } finally {
      await currentPage.close();
    }
  }, 30000);

  test("file-link tooltips, clicks and context actions resolve the same target and owning daemon", async () => {
    const currentPage = await openHarness();
    try {
      const opened: {
        endpoint: string;
        path: string;
        line?: number;
        column?: number;
        app?: string;
      }[] = [];
      let editorDiscovery: Promise<void> | undefined;
      await currentPage.route(
        "**/api/daemons/remote-probe/editors",
        async (route) => {
          await editorDiscovery;
          await route.fulfill({
            json: [
              { name: "Rider", cmd: "rider", supportsLocation: true },
              { name: "Neovim", cmd: "nvim" },
            ],
          });
        },
      );
      await currentPage.route("**/api/**", async (route) => {
        const endpoint = new URL(route.request().url()).pathname;
        if (!/\/open(?:-default)?$/.test(endpoint)) return route.fallback();
        opened.push({ endpoint, ...route.request().postDataJSON() });
        await route.fulfill({ json: { ok: true } });
      });
      await currentPage.evaluate(async () => {
        const { installMarkdownSelectionContextMenu } =
          await import("/src/selection-markdown.ts");
        const { installLinkInteractions } = await import("/src/open-url.ts");
        installLinkInteractions();
        installMarkdownSelectionContextMenu();
        document.execCommand = (command) => {
          if (command !== "copy") return false;
          (window as any).copiedLink = (
            document.querySelector("textarea[readonly]") as HTMLTextAreaElement
          )?.value;
          return true;
        };
      });
      emitCodexEvents([
        {
          kind: "notification",
          method: "turn/started",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: { turn: { id: latestTurnId } },
        },
        {
          kind: "notification",
          method: "item/completed",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: {
            item: {
              id: "markdown-file-destinations",
              type: "agentMessage",
              text: [
                "[Relative file](../shared/guide.md#intro)",
                "[Absolute file](/tmp/absolute%20file.md)",
                "[Windows file](C:/repo/source.ts:4:2)",
                "| Config |\n| --- |\n| [Saved setting](/tmp/settings.json:5) |",
                "[Line and column](config.json:12:3)",
                "[Line range](file:///tmp/guide.md#L7-L10)",
                "[Literal colon](report%3A5)",
                '::code-comment{title="Review" body="Check the example." file="/tmp/review.ts" start=10 end=11}',
              ].join("\n\n"),
            },
          },
        },
      ]);
      await currentPage.getByText("Relative file", { exact: true }).waitFor();
      await currentPage.locator(".messages").evaluate((el) => {
        (el as HTMLElement).dataset.supergitDaemonId = "remote-probe";
      });
      for (const [label, path, suffix, position] of [
        ["Relative file", "/tmp/shared/guide.md", "", {}],
        ["Absolute file", "/tmp/absolute file.md", "", {}],
        ["Windows file", "C:\\repo\\source.ts", ":4:2", { line: 4, column: 2 }],
        ["Saved setting", "/tmp/settings.json", ":5", { line: 5 }],
        [
          "Line and column",
          "/tmp/treetop-session-lifecycle/config.json",
          ":12:3",
          { line: 12, column: 3 },
        ],
        ["Line range", "/tmp/guide.md", "#L7-L10", { line: 7 }],
        ["Literal colon", "/tmp/treetop-session-lifecycle/report:5", "", {}],
        ["review.ts:10–11", "/tmp/review.ts", ":10–11", { line: 10 }],
      ] as const) {
        const target = path + suffix;
        const link = currentPage.getByText(label!, { exact: true });
        await link.hover();
        assert(
          (await link.getAttribute("title"))?.includes(target!),
          `Tooltip did not show ${target}`,
        );
        const count = opened.length;
        await link.click();
        await waitForCondition(
          async () => opened.length === count + 1,
          "Primary file click did not open its target",
        );
        assert.deepEqual(opened.at(-1), {
          endpoint: "/api/daemons/remote-probe/open-default",
          path,
          ...position,
        });
        await link.click({ button: "right" });
        const menu = currentPage.locator(".selection-context-menu");
        assert.equal(
          await menu
            .getByRole("menuitem", { name: "Open in File Manager", exact: true })
            .count(),
          1,
        );
        await menu
          .getByRole("menuitem", { name: "Copy Link", exact: true })
          .click();
        assert.equal(
          await currentPage.evaluate(() => (window as any).copiedLink),
          target,
        );
        await link.click({ button: "right" });
        await menu
          .getByRole("menuitem", { name: "Open Link", exact: true })
          .click();
        await waitForCondition(
          async () => opened.length === count + 2,
          "Context file action did not open its target",
        );
        assert.deepEqual(opened.at(-1), opened.at(-2));
        await link.click({ button: "right" });
        await menu
          .getByRole("menuitem", { name: "Open in File Manager", exact: true })
          .click();
        await waitForCondition(
          async () => opened.length === count + 3,
          "File manager did not receive a reveal request",
        );
        assert.deepEqual(opened.at(-1), {
          endpoint: "/api/daemons/remote-probe/open",
          path,
          app: "files",
        });
        if ("line" in position) {
          await link.click({ button: "right" });
          const rider = menu.getByRole("menuitem", {
            name: "Open in Rider",
            exact: true,
          });
          await rider.waitFor({ timeout: 3000 });
          assert.equal(
            await menu
              .getByRole("menuitem", { name: "Open in Neovim", exact: true })
              .count(),
            0,
          );
          await rider.click();
          await waitForCondition(
            async () => opened.length === count + 4,
            "The selected editor did not open the file",
          );
          assert.deepEqual(opened.at(-1), {
            endpoint: "/api/daemons/remote-probe/open",
            path,
            app: "rider",
            ...position,
          });
        }
      }
      const menu = currentPage.locator(".selection-context-menu");
      const locationLink = currentPage.locator(
        'a[data-supergit-file-href="/tmp/settings.json:5"]',
      );
      await locationLink.scrollIntoViewIfNeeded();
      const discovery = Promise.withResolvers<void>();
      editorDiscovery = discovery.promise;
      await locationLink.evaluate(
        (el) =>
          el.dispatchEvent(
            new MouseEvent("contextmenu", {
              bubbles: true,
              cancelable: true,
              clientX: innerWidth - 10,
              clientY: innerHeight - 10,
            }),
          ),
        undefined,
        { timeout: 3000 },
      );
      const openAction = menu.getByRole("menuitem", {
        name: "Open Link",
        exact: true,
      });
      const initialActionBounds = await openAction.boundingBox({ timeout: 3000 });
      discovery.resolve();
      await menu
        .getByRole("menuitem", { name: "Open in Rider", exact: true })
        .waitFor({ state: "attached", timeout: 3000 });
      const updatedActionBounds = await openAction.boundingBox({ timeout: 3000 });
      assert(initialActionBounds && updatedActionBounds);
      assert.equal(updatedActionBounds.x, initialActionBounds.x);
      assert.equal(updatedActionBounds.y, initialActionBounds.y);
      await currentPage.keyboard.press("Escape");
      await currentPage.evaluate(async () => {
        document
          .querySelector(".messages")
          ?.removeAttribute("data-supergit-daemon-id");
        const { setSetting } = await import("/src/settings-registry.ts");
        setSetting("fileLinks.editor", "rider");
      });
      await currentPage.getByText("Saved setting", { exact: true }).click();
      await waitForCondition(
        async () =>
          opened.at(-1)?.endpoint === "/api/open" &&
          opened.at(-1)?.app === "rider",
        "The preferred editor did not open the link",
      );
      assert.deepEqual(opened.at(-1), {
        endpoint: "/api/open",
        path: "/tmp/settings.json",
        app: "rider",
        line: 5,
      });
    } finally {
      await currentPage.close();
    }
  }, 30000);

  test("delegated link hints stay current and preserve custom path actions", async () => {
    const currentPage = await openHarness();
    try {
      const result = await currentPage.evaluate(async () => {
        const { installMarkdownSelectionContextMenu } =
          await import("/src/selection-markdown.ts");
        const { installLinkInteractions, linkDestinationForElement } =
          await import("/src/open-url.ts");
        const stopLinks = installLinkInteractions();
        const stopMenu = installMarkdownSelectionContextMenu();
        const fixture = document.createElement("div");
        fixture.dataset.supergitSessionCwd = "/repo/project";
        fixture.innerHTML = `<a href="https://example.test/first" title="Release guide">Guide</a>
          <button data-supergit-file-path="../notes.md" title="Open notes">Notes</button>
          <button data-supergit-link-target="build-host:/srv/report.txt">Remote report</button>
          <a data-download href="/api/sessions/image?path=chart.png">Download image</a>
          <a href="https://example.test/image.png"><img alt="Linked image" /></a>`;
        document.body.append(fixture);
        try {
          const download = linkDestinationForElement(
            fixture.querySelector("[data-download]"),
            location.href,
          )!;
          const imageContext = new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
          });
          fixture.querySelector("img")!.dispatchEvent(imageContext);
          const imageMenuReplaced = imageContext.defaultPrevented;
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
          const orphanLink = document.createElement("a");
          orphanLink.setAttribute("href", "../guide.md");
          orphanLink.dataset.supergitFileHref = "../guide.md";
          const orphan = linkDestinationForElement(orphanLink, location.href);
          const anchor = fixture.querySelector("a")!;
          anchor.focus();
          const focusedTitle = anchor.title;
          anchor.href = "https://example.test/second";
          anchor.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
          const updatedTitle = anchor.title;
          anchor.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
          const repeatedTitle = anchor.title;
          const buttons = fixture.querySelectorAll("button");
          let pathClicks = 0,
            remoteClicks = 0;
          buttons[0].addEventListener("click", () => {
            pathClicks++;
          });
          buttons[1].addEventListener("click", () => {
            remoteClicks++;
          });
          buttons[0].dispatchEvent(
            new MouseEvent("mouseover", { bubbles: true }),
          );
          const pathTitle = buttons[0].title;
          buttons[0].click();
          buttons[1].dispatchEvent(
            new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
          );
          const menu = document.querySelector(".selection-context-menu")!;
          const actions = Array.from(menu.querySelectorAll("button"));
          const remoteActions = actions.map((button) => button.textContent);
          actions.find((button) => button.textContent === "Open Link")!.click();
          stopLinks();
          anchor.href = "https://example.test/third";
          anchor.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
          return {
            orphanKind: orphan?.kind,
            orphanTarget: orphan?.target,
            imageMenuReplaced,
            downloadKind: download.kind,
            downloadTarget: download.target,
            focusedTitle,
            updatedTitle,
            repeatedTitle,
            pathTitle,
            pathClicks,
            remoteClicks,
            remoteActions,
            stoppedTitle: anchor.title,
          };
        } finally {
          stopLinks();
          stopMenu();
          fixture.remove();
        }
      });
      assert.equal(
        result.focusedTitle,
        "Release guide\nhttps://example.test/first",
      );
      assert.equal(
        result.updatedTitle,
        "Release guide\nhttps://example.test/second",
      );
      assert.equal(
        result.imageMenuReplaced,
        false,
        "Native image actions must remain available",
      );
      assert.equal(
        result.orphanKind,
        "link",
        "Missing session cwd must preserve anchor navigation outside the app",
      );
      assert.equal(
        result.orphanTarget,
        new URL(
          "../guide.md",
          `${origin}/test/browser/session-view-lifecycle.html`,
        ).href,
      );
      assert.equal(result.downloadKind, "link");
      assert.equal(
        result.downloadTarget,
        `${origin}/api/sessions/image?path=chart.png`,
      );
      assert.equal(result.repeatedTitle, result.updatedTitle);
      assert.equal(result.pathTitle, "Open notes\n/repo/notes.md");
      assert.equal(result.pathClicks, 1);
      assert.equal(result.remoteClicks, 1);
      assert.deepEqual(result.remoteActions, ["Open Link", "Copy Link"]);
      assert.equal(result.stoppedTitle, result.updatedTitle);
    } finally {
      await currentPage.close();
    }
  }, 30000);

  test("raw tool paths and citations preserve reserved filename characters in every link action", async () => {
    const currentPage = await openHarness();
    try {
      const opened: { endpoint: string; path: string }[] = [];
      await currentPage.route("**/api/**", async (route) => {
        const endpoint = new URL(route.request().url()).pathname;
        if (!/\/open(?:-default)?$/.test(endpoint)) return route.continue();
        opened.push({ endpoint, path: route.request().postDataJSON().path });
        await route.fulfill({ json: { ok: true } });
      });
      await currentPage.evaluate(async () => {
        const { installLinkInteractions } = await import("/src/open-url.ts");
        const { installMarkdownSelectionContextMenu } =
          await import("/src/selection-markdown.ts");
        installLinkInteractions();
        installMarkdownSelectionContextMenu();
        document.execCommand = (command) => {
          if (command !== "copy") return false;
          (window as any).copiedLink = (
            document.querySelector("textarea[readonly]") as HTMLTextAreaElement
          )?.value;
          return true;
        };
      });
      emitCodexEvents([
        {
          kind: "notification",
          method: "item/completed",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: {
            item: {
              id: "reserved-file-citation",
              type: "agentMessage",
              text: ':codex-file-citation{path="/tmp/citation #1 %20?.md" purpose="source"}',
            },
          },
        },
        {
          kind: "notification",
          method: "item/completed",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: {
            item: {
              id: "reserved-file-read",
              type: "commandExecution",
              command: "cat '/tmp/report #1 %20?.txt'",
              status: "completed",
              aggregatedOutput: "Content",
            },
          },
        },
      ]);
      await currentPage
        .getByText("citation #1 %20?.md", { exact: true })
        .waitFor({ timeout: 3000 });
      // Inspect earlier file targets with actual reader intent, so live-tail
      // following does not compete with the subsequent browser interactions.
      const viewport = (await currentPage.locator(".messages").boundingBox())!;
      await currentPage.mouse.move(viewport.x + 4, viewport.y + 4);
      await currentPage.mouse.wheel(0, -100);
      await waitForCondition(
        async () =>
          (await currentPage
            .locator(".session-tail-follow")
            .getAttribute("aria-label")) === "Jump to latest transcript message",
        "Reader scroll did not pause following",
      );
      const round = currentPage.locator(".work-foldout").last();
      if (!(await round.evaluate((el) => (el as HTMLDetailsElement).open))) {
        await round.locator(":scope > summary").focus();
        await currentPage.keyboard.press("Enter");
      }
      const steps = round.locator(".work-detail-toggle");
      if (!(await steps.innerText()).includes("Showing"))
        await steps.click({ timeout: 3000 });
      await round.locator(".work-detail-entries").waitFor({ timeout: 3000 });
      await round
        .locator(".work-action-group")
        .first()
        .waitFor({ timeout: 3000 });
      for (const group of await round.locator(".work-action-group").all()) {
        if (!(await group.evaluate((el) => (el as HTMLDetailsElement).open))) {
          await group.locator(":scope > summary").focus();
          await currentPage.keyboard.press("Enter");
        }
        await group
          .locator(":scope > .work-action-group-entries")
          .waitFor({ timeout: 3000 });
      }
      for (const [name, path] of [
        ["citation #1 %20?.md", "/tmp/citation #1 %20?.md"],
        ["report #1 %20?.txt", "/tmp/report #1 %20?.txt"],
      ]) {
        const link = currentPage
          .locator(".work-preview-path")
          .filter({ hasText: name! })
          .first();
        await link.hover({ timeout: 3000 });
        await link.click({ button: "right", timeout: 3000 });
        const menu = currentPage.locator(".selection-context-menu");
        await menu
          .getByText("Copy Link", { exact: true })
          .click({ timeout: 3000 });
        assert.equal(
          await currentPage.evaluate(() => (window as any).copiedLink),
          path,
        );
        await link.click({ button: "right", timeout: 3000 });
        await menu
          .getByText("Open Link", { exact: true })
          .click({ timeout: 3000 });
        await waitForCondition(
          async () => opened.at(-1)?.path === path,
          "Context action changed the filename",
        );
        const before = opened.length;
        await link.click({ timeout: 3000 });
        await waitForCondition(
          async () => opened.length === before + 1,
          "Primary action did not open the file",
        );
        assert.equal(opened.at(-1)?.path, path);
      }
    } finally {
      await currentPage.close();
    }
  }, 30000);

  test("link context menus and sanitized file anchors support keyboard navigation without scrolling", async () => {
    const currentPage = await openHarness();
    try {
      const opened: string[] = [];
      await currentPage.route("**/api/open-default", async (route) => {
        opened.push(route.request().postDataJSON().path);
        await route.fulfill({ json: { ok: true } });
      });
      await currentPage.evaluate(async () => {
        const { installLinkInteractions } = await import("/src/open-url.ts");
        const { installMarkdownSelectionContextMenu } =
          await import("/src/selection-markdown.ts");
        installLinkInteractions();
        installMarkdownSelectionContextMenu();
        document.execCommand = (command) => {
          if (command !== "copy") return false;
          (window as any).copiedLink = (
            document.querySelector("textarea[readonly]") as HTMLTextAreaElement
          )?.value;
          return true;
        };
      });
      emitCodexEvents([
        {
          kind: "notification",
          method: "item/completed",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: {
            item: {
              id: "keyboard-link",
              type: "agentMessage",
              text: "[Windows keyboard file](C:/repo/file.ts)\n\n[Guide](https://example.test/guide)",
            },
          },
        },
      ]);
      const windows = currentPage.getByText("Windows keyboard file", {
        exact: true,
      });
      await windows.focus();
      assert(
        await windows.evaluate((el) => document.activeElement === el),
        "Sanitized file anchor cannot receive focus",
      );
      await currentPage.keyboard.press("Enter");
      await waitForCondition(
        async () => opened.length === 1,
        "Enter did not activate the file link",
      );
      assert.equal(opened[0], "C:\\repo\\file.ts");
      const guide = currentPage.getByRole("link", { name: "Guide", exact: true });
      await guide.focus();
      const before = await currentPage
        .locator(".messages")
        .evaluate((el) => el.scrollTop);
      await guide.dispatchEvent("contextmenu", {
        button: 0,
        clientX: 0,
        clientY: 0,
      });
      const menu = currentPage.locator(".selection-context-menu");
      assert.equal(await menu.getAttribute("role"), "menu");
      assert.equal(
        await currentPage.evaluate(() => document.activeElement?.textContent),
        "Open Link",
      );
      await currentPage.keyboard.press("End");
      assert.equal(
        await currentPage.evaluate(() => document.activeElement?.textContent),
        "Copy Link",
      );
      await currentPage.keyboard.press("Home");
      await currentPage.keyboard.press("ArrowDown");
      await currentPage.keyboard.press("Enter");
      assert.equal(
        await currentPage.evaluate(() => (window as any).copiedLink),
        "https://example.test/guide",
      );
      assert(
        await guide.evaluate((el) => document.activeElement === el),
        "Closing the menu lost keyboard focus",
      );
      assert.equal(
        await currentPage.locator(".messages").evaluate((el) => el.scrollTop),
        before,
      );
      await guide.dispatchEvent("contextmenu", { button: 0 });
      await currentPage.keyboard.press("Escape");
      assert.equal(await menu.count(), 0);
      assert(await guide.evaluate((el) => document.activeElement === el));
    } finally {
      await currentPage.close();
    }
  }, 30000);

  test("primary and context link opens share HTTP-error fallback without browser-opening file paths", async () => {
    const currentPage = await openHarness();
    try {
      const requests: string[] = [];
      await currentPage.route("**/api/**/open-default", async (route) => {
        requests.push(route.request().postDataJSON().path);
        await route.fulfill({
          status: 503,
          json: { error: "Opener unavailable" },
        });
      });
      await currentPage.route("**/api/open-default", async (route) => {
        requests.push(route.request().postDataJSON().path);
        await route.fulfill({
          status: 503,
          json: { error: "Opener unavailable" },
        });
      });
      await currentPage.evaluate(async () => {
        const { installLinkInteractions } = await import("/src/open-url.ts");
        const { installMarkdownSelectionContextMenu } =
          await import("/src/selection-markdown.ts");
        installLinkInteractions();
        installMarkdownSelectionContextMenu();
        (window as any).fallbackLinks = [];
        window.open = (url) => {
          (window as any).fallbackLinks.push(url);
          return null;
        };
      });
      emitCodexEvents([
        {
          kind: "notification",
          method: "item/completed",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: {
            item: {
              id: "failing-links",
              type: "agentMessage",
              text: "[Website](https://example.test/fallback)\n\n[Local file](/tmp/report.md)",
            },
          },
        },
      ]);
      const website = currentPage.getByRole("link", {
        name: "Website",
        exact: true,
      });
      await website.click();
      await waitForCondition(
        async () =>
          await currentPage.evaluate(
            () => (window as any).fallbackLinks.length === 1,
          ),
        "HTTP errors silently swallowed primary link opens",
      );
      await website.click({ button: "right" });
      await currentPage
        .locator(".selection-context-menu")
        .getByText("Open Link", { exact: true })
        .click();
      await waitForCondition(
        async () =>
          await currentPage.evaluate(
            () => (window as any).fallbackLinks.length === 2,
          ),
        "Context action did not use the same fallback",
      );
      const file = currentPage.getByRole("link", {
        name: "Local file",
        exact: true,
      });
      await file.click();
      await file.click({ button: "right" });
      await currentPage
        .locator(".selection-context-menu")
        .getByText("Open Link", { exact: true })
        .click();
      await waitForCondition(
        async () => requests.length === 4,
        "File open requests did not complete",
      );
      await currentPage.waitForTimeout(100);
      assert.deepEqual(
        await currentPage.evaluate(() => (window as any).fallbackLinks),
        ["https://example.test/fallback", "https://example.test/fallback"],
      );
      assert.deepEqual(requests, [
        "https://example.test/fallback",
        "https://example.test/fallback",
        "/tmp/report.md",
        "/tmp/report.md",
      ]);
    } finally {
      await currentPage.close();
    }
  }, 30000);

  test("overflowing link menus scroll internally and keep keyboard actions visible", async () => {
    const currentPage = await openHarness();
    try {
      await currentPage.evaluate(async () => {
        const { installMarkdownSelectionContextMenu } =
          await import("/src/selection-markdown.ts");
        installMarkdownSelectionContextMenu();
        const fixture = document.createElement("div");
        fixture.dataset.supergitSessionCwd = "/repo";
        fixture.innerHTML =
          '<a href="/repo/report.md" data-supergit-file-path="/repo/report.md">Report</a>';
        document.body.append(fixture);
        const anchor = fixture.querySelector("a")!;
        anchor.focus({ preventScroll: true });
        const range = document.createRange();
        range.selectNodeContents(anchor);
        const selection = document.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        anchor.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
        );
        const menu = document.querySelector<HTMLElement>(
          ".selection-context-menu",
        )!;
        menu.style.maxHeight = "80px";
        menu.scrollTop = menu.scrollHeight;
      });
      const menu = currentPage.locator(".selection-context-menu");
      await currentPage.waitForTimeout(100);
      assert.equal(await menu.count(), 1, "Scrolling the menu dismissed it");
      assert(await menu.evaluate((el) => el.scrollTop > 0));
      await currentPage.keyboard.press("Home");
      await currentPage.keyboard.press("End");
      assert(
        await menu.evaluate((el) => {
          const menuBox = el.getBoundingClientRect();
          const actionBox = document.activeElement!.getBoundingClientRect();
          return (
            el.contains(document.activeElement) &&
            actionBox.top >= menuBox.top &&
            actionBox.bottom <= menuBox.bottom
          );
        }),
        "Keyboard navigation focused an action outside the visible menu",
      );
      await currentPage
        .locator(".messages")
        .evaluate((el) => el.dispatchEvent(new Event("scroll")));
      assert.equal(
        await menu.count(),
        0,
        "Transcript scrolling must still dismiss its menu",
      );
    } finally {
      await currentPage.close();
    }
  }, 30000);

  test("shows encoded remote PowerShell as a readable script with its execution badge", async () => {
    const currentPage = await openHarness();
    try {
      const script =
        "$message = '<tag>Grüße 🌲; still one string</tag>'\nWrite-Output $message\nGet-Date -Format o";
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      emitCodexEvents([
        {
          kind: "notification",
          method: "turn/started",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: { turn: { id: latestTurnId } },
        },
        {
          kind: "notification",
          method: "item/completed",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: {
            item: {
              id: "remote-powershell-script",
              type: "commandExecution",
              command: `ssh build-host 'powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encoded}'`,
              status: "completed",
              aggregatedOutput: "Done",
              durationMs: 1000,
            },
          },
        },
      ]);
      const row = currentPage
        .locator("details.work-entry")
        .filter({ hasText: "$message = '<tag>Grüße" });
      await row.waitFor({ state: "attached" });
      assert.equal(await row.getByText("PowerShell", { exact: true }).count(), 1);
      assert.equal(await row.getByText("build-host", { exact: true }).count(), 1);
      assert(
        !(await row.locator("summary").first().innerText()).includes(encoded),
      );
      await row.locator("summary").first().click();
      const code = row.locator(".work-tool-script code.language-powershell");
      await code.waitFor();
      assert.equal(await code.textContent(), script);
      assert.equal(await code.locator("tag").count(), 0);
      assert(
        (await row.locator(".work-tool-code").first().textContent())?.includes(
          encoded,
        ),
        "Expanded raw input must retain the original encoded command",
      );
    } finally {
      await currentPage.close();
    }
  }, 30000);

  test("restores real nested-entry anchors across reflow and remount", async () => {
    const currentPage = await openHarness();
    try {
      emitCodexEvents([
        {
          kind: "notification",
          method: "turn/started",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: { turn: { id: latestTurnId } },
        },
      ]);
      const row = currentPage
        .locator(".work-entry[data-visual-scroll-anchor]")
        .first();
      await row.waitFor({ state: "attached" });
      const key = await row.getAttribute("data-visual-scroll-anchor");
      assert(key);
      const result = await currentPage.evaluate(async (key) => {
        const { createSessionScrollController } =
          await import("/src/session-scroll-controller.ts");
        const tasks: Array<() => void> = [];
        const controller = createSessionScrollController({
          scheduler: {
            afterRender: (task) => tasks.push(task),
            nextFrame: (task) => tasks.push(task),
          },
        });
        const flush = () => {
          while (tasks.length) tasks.shift()!();
        };
        const create = (headHeight: number) => {
          const el = document.createElement("div");
          el.style.cssText =
            "position:fixed;inset:20px;width:500px;height:300px;overflow:auto;overflow-anchor:none;z-index:999999";
          const head = document.createElement("div");
          head.style.height = `${headHeight}px`;
          const target = document.createElement("div");
          target.dataset.visualScrollAnchor = key;
          target.style.height = "100px";
          target.textContent = "Reader's current tool entry";
          const tail = document.createElement("div");
          tail.style.height = "1500px";
          el.append(head, target, tail);
          document.body.append(el);
          return { el, head, target };
        };
        const first = create(400);
        let replacement: ReturnType<typeof create> | undefined;
        try {
          controller.setMemoryKey("nested-anchor-round-trip");
          controller.setElement(first.el);
          controller.updateTail("initial");
          flush();
          first.el.scrollTop = 400;
          controller.recordProgrammaticScroll();
          controller.setPaused(true);
          const offset = () =>
            first.target.getBoundingClientRect().top -
            first.el.getBoundingClientRect().top;
          const before = offset();
          const anchor = controller.capturePausedReaderAnchor();
          if (!anchor) throw new Error("No nested anchor captured");
          first.head.style.height = "500px";
          controller.restorePausedReaderAnchor(anchor);
          flush();
          const afterReflow = offset();
          controller.setElement(null);
          first.el.remove();
          replacement = create(600);
          controller.setElement(replacement.el);
          flush();
          const afterRemount =
            replacement.target.getBoundingClientRect().top -
            replacement.el.getBoundingClientRect().top;
          return { before, afterReflow, afterRemount };
        } finally {
          controller.dispose();
          first.el.remove();
          replacement?.el.remove();
        }
      }, key);
      assert(
        Math.abs(result.afterReflow - result.before) < 1,
        `Reflow lost the nested reader anchor: ${JSON.stringify(result)}`,
      );
      assert(
        Math.abs(result.afterRemount - result.before) < 1,
        `Remount lost the nested reader anchor: ${JSON.stringify(result)}`,
      );
    } finally {
      await currentPage.close();
    }
  }, 30000);

  test("keeps a read row open and its preview fresh through delayed output and completion", async () => {
    const currentPage = await openHarness();
    try {
      const command = {
        id: "pending-anchor",
        type: "commandExecution",
        command: "cat src/pending-anchor.ts",
      };
      const event = (
        method: string,
        item: Record<string, unknown>,
        receivedAt = new Date().toISOString(),
      ) => ({
        kind: "notification",
        method,
        threadId,
        turnId: latestTurnId,
        receivedAt,
        params: { item },
      });
      const startedAt = new Date(Date.now() - 3_000).toISOString();
      emitCodexEvents([
        {
          kind: "notification",
          method: "turn/started",
          threadId,
          turnId: latestTurnId,
          receivedAt: startedAt,
          params: { turn: { id: latestTurnId } },
        },
        event("item/started", { ...command, status: "inProgress" }, startedAt),
      ]);
      const row = currentPage
        .locator("details.work-entry")
        .filter({ hasText: "pending-anchor.ts" });
      await row.waitFor({ state: "attached" });
      await row.locator("summary").first().click();
      assert(await row.evaluate((el) => (el as HTMLDetailsElement).open));
      const original = await row.elementHandle();
      assert(original);
      const path = row.locator(".work-tool-preview .work-preview-path");
      const preview = currentPage.locator(".visual-preview-diff-tooltip");
      const composer = currentPage.locator("textarea.composer-input");
      await composer.fill("Continue checking");
      const emitOutput = (delta: string) => emitCodexEvents([
        {
          kind: "notification",
          method: "item/commandExecution/outputDelta",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: { itemId: command.id, delta },
        },
      ]);

      emitOutput("STREAMED_READ_PREFIX\n");
      await path.hover();
      await preview.getByText("STREAMED_READ_PREFIX", { exact: true }).waitFor();
      assert.equal(await row.count(), 1);
      emitOutput("STREAMED_READ_SUFFIX\n");
      await preview.getByText("STREAMED_READ_SUFFIX", { exact: true }).waitFor();
      assert(await composer.evaluate((el) => el === document.activeElement));
      await composer.press("End");
      await currentPage.keyboard.type(" the result");

      emitCodexEvents([
        event("item/completed", {
          ...command,
          status: "completed",
          aggregatedOutput: "RESULT_FOR_EXPANDED_ROW",
          durationMs: 1000,
        }),
      ]);
      await preview.getByText("RESULT_FOR_EXPANDED_ROW", { exact: true }).waitFor();
      assert.equal(await preview.getByText("STREAMED_READ_PREFIX", { exact: true }).count(), 0);
      assert.equal(await preview.getByText("STREAMED_READ_SUFFIX", { exact: true }).count(), 0);
      await row.getByText("RESULT_FOR_EXPANDED_ROW", { exact: true }).first()
        .waitFor({ state: "attached" });
      assert.equal(await row.count(), 1);
      assert.equal(await composer.inputValue(), "Continue checking the result");
      assert(await composer.evaluate((el) => el === document.activeElement));
      assert(
        await original.evaluate((el) => el.isConnected),
        "The tool result replaced the open row",
      );
      assert(
        await row.evaluate((el) => (el as HTMLDetailsElement).open),
        "The tool result discarded the expanded state",
      );
    } finally {
      await currentPage.close();
    }
  }, 30000);

  test("replacing nested Markdown keeps live follow without overriding reader scrolls", async () => {
    const currentPage = await openHarness();
    try {
      const result = await currentPage.evaluate(async () => {
        const { createSessionScrollController } = await import("/src/session-scroll-controller.ts");
        const el = document.createElement("div");
        el.style.cssText = "position:fixed;inset:20px;width:500px;height:400px;overflow:auto";
        el.innerHTML = '<div class="work-foldout-live"><div class="work-foldout-body" data-work-key="work" style="height:200px;overflow:auto"><div class="md"><p style="height:800px">Streaming</p></div></div></div>';
        document.body.append(el);
        const body = el.querySelector<HTMLElement>(".work-foldout-body")!;
        const md = body.querySelector<HTMLElement>(".md")!;
        const controller = createSessionScrollController();
        const settle = async () => {
          for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
        };
        controller.setElement(el);
        body.addEventListener("scroll", () => controller.onLiveWorkBodyScroll("work", body));
        controller.updateTail("first");
        await settle();
        const end = body.scrollTop;
        // Force layout between removal and insertion. Native scroll events
        // arrive later, after the body has recovered its original height.
        const content = md.firstElementChild!;
        content.remove();
        const clamped = body.scrollTop;
        md.append(content);
        await settle();
        const restored = body.scrollTop;
        body.scrollTop -= 120;
        await settle();
        controller.updateTail("second");
        await settle();
        const paused = body.scrollTop;
        controller.dispose();
        el.remove();
        return { end, clamped, restored, paused };
      });
      assert(result.end > 120);
      assert(result.clamped < result.end);
      assert.equal(result.restored, result.end);
      assert.equal(result.paused, result.end - 120);
    } finally { await currentPage.close(); }
  }, 30000);

  test("native downward wheel movement wins over a paused render correction", async () => {
    const currentPage = await openHarness();
    try {
      await currentPage.evaluate(async () => {
        const { createSessionScrollController } = await import("/src/session-scroll-controller.ts");
        const el = document.createElement("div");
        el.id = "reader-wheel-probe";
        el.style.cssText = "position:fixed;inset:20px;width:500px;height:400px;overflow:auto;background:black;z-index:999999";
        el.innerHTML = Array.from({ length: 30 }, (_, i) => `<div data-visual-scroll-anchor="row:${i}" style="height:100px">Row ${i}</div>`).join("");
        document.body.append(el);
        const controller = createSessionScrollController();
        controller.setElement(el);
        el.scrollTop = 400;
        controller.recordProgrammaticScroll();
        controller.setPaused(true);
        el.addEventListener("wheel", event => {
          controller.onWheel(event);
          const anchor = controller.capturePausedReaderAnchor();
          if (anchor) controller.restorePausedReaderAnchor(anchor);
        });
        el.addEventListener("scroll", () => controller.onScroll());
        (window as any).readerWheelController = controller;
      });
      await currentPage.locator("#reader-wheel-probe").hover();
      await currentPage.mouse.wheel(0, 120);
      await currentPage.waitForTimeout(200);
      const top = await currentPage.locator("#reader-wheel-probe").evaluate(el => el.scrollTop);
      assert(top >= 500, `Queued correction undid native downward scrolling: ${top}`);
      await currentPage.evaluate(() => (window as any).readerWheelController.dispose());
    } finally { await currentPage.close(); }
  }, 30000);

  test("native PageUp interrupts follow during same-height transcript row replacement", async () => {
    const currentPage = await openHarness();
    try {
      await currentPage.evaluate(async () => {
        const { createSessionScrollController } = await import("/src/session-scroll-controller.ts");
        const el = document.createElement("div");
        el.id = "reader-keyboard-probe";
        el.tabIndex = 0;
        el.style.cssText = "position:fixed;inset:20px;width:500px;height:300px;overflow:auto;background:black;z-index:999999";
        el.innerHTML = '<div style="height:1000px">History</div><div style="height:500px">New user message</div>';
        document.body.append(el);
        // Hold only the controller's scheduled corrections; native keyboard
        // input and browser layout still run normally between them.
        const tasks: Array<() => void> = [];
        const controller = createSessionScrollController({
          scheduler: { afterRender: task => tasks.push(task), nextFrame: task => tasks.push(task) },
        });
        const flush = () => { while (tasks.length) tasks.shift()!(); };
        el.addEventListener("scroll", () => controller.onScroll());
        el.addEventListener("keydown", event => controller.onKeyDown(event));
        controller.setElement(el);
        controller.updateTail("initial");
        flush();
        (window as any).readerKeyboardProbe = { controller, flush };
      });
      const probe = currentPage.locator("#reader-keyboard-probe");
      await probe.click();
      await currentPage.waitForTimeout(100);
      const tail = await probe.evaluate(el => el.scrollTop);
      await probe.evaluate(el => el.lastElementChild!.replaceWith(el.lastElementChild!.cloneNode(true)));
      await currentPage.keyboard.press("PageUp");
      await waitForCondition(async () => await probe.evaluate(el => el.scrollTop) < tail - 1, "Native PageUp did not move the transcript");
      await currentPage.evaluate(() => (window as any).readerKeyboardProbe.flush());
      assert(await probe.evaluate(el => el.scrollTop) < tail - 1, "Pending row-layout correction undid PageUp");
      await currentPage.waitForTimeout(180);
      assert(await probe.evaluate(el => el.scrollTop) < tail - 1, "Follow resumed over keyboard reader intent");
      assert.equal(await currentPage.evaluate(() => (window as any).readerKeyboardProbe.controller.isPaused), true);
      await currentPage.evaluate(() => (window as any).readerKeyboardProbe.controller.dispose());
    } finally {
      await currentPage.close();
    }
  }, 30000);

  test("dense terminal replay reaches its final screen without painting dozens of historical frames", async () => {
    const currentPage = await openHarness();
    try {
      const result = await currentPage.evaluate(async xtermUrl => {
        const { Terminal } = await import(xtermUrl);
        const { createTerminalWriteQueue } = await import("/src/terminal-write-buffer.ts");
        const host = document.createElement("div");
        host.style.cssText = "position:fixed;inset:0;background:black;z-index:999999";
        document.body.append(host);
        const term = new Terminal({ cols: 100, rows: 24 });
        term.open(host);
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        const screen = Array.from({ length: 24 }, (_, i) => `\x1b[${i + 1};1H\x1b[3${i % 7}m${(`Terminal rendering row ${i} `).repeat(3)}`).join("");
        const data = new TextEncoder().encode(screen.repeat(160) + "\x1b[HREPLAY_COMPLETE");
        const queue = createTerminalWriteQueue({ write: (bytes, done) => term.write(bytes, done) });
        let renders = 0;
        const startedAt = performance.now();
        try {
          await new Promise<void>(resolve => {
            term.onRender(() => {
              renders++;
              if (term.buffer.active.getLine(term.buffer.active.baseY)?.translateToString(true).startsWith("REPLAY_COMPLETE")) resolve();
            });
            queue.push(data);
          });
        } finally { queue.dispose(); term.dispose(); host.remove(); }
        return { renders, elapsedMs: performance.now() - startedAt, bytes: data.length };
      }, `/@fs/${resolve(uiRoot, "../../node_modules/@xterm/xterm/lib/xterm.mjs").replace(/\\/g, "/")}`);
      assert(result.renders <= 7, `Replay exposed intermediate screens: ${JSON.stringify(result)}`);
    } finally { await currentPage.close(); }
  }, 30000);

  test("ANSI-heavy replay keeps input tasks responsive and paints the queued caret echo", async () => {
    const currentPage = await openHarness();
    try {
      await currentPage.evaluate(async xtermUrl => {
        const { Terminal } = await import(xtermUrl);
        const { createTerminalWriteQueue } = await import("/src/terminal-write-buffer.ts");
        const host = document.createElement("div");
        host.style.cssText = "position:fixed;inset:0;background:black;z-index:999999";
        document.body.append(host);
        const term = new Terminal({ cols: 100, rows: 24 });
        term.open(host);
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        const encoder = new TextEncoder();
        const payload = encoder.encode("\x1b[31mA\x1b[32mB\x1b[0m".repeat(65536) + "\r\nREPLAY_COMPLETE");
        const input: Array<{ data: string; buffered: number }> = [];
        let maxTaskGapMs = 0, inputTasksDuringReplay = 0, lastTaskAt = performance.now();
        let echoAt: number | undefined;
        const startedAt = performance.now();
        const queue = createTerminalWriteQueue({ write: (bytes, done) => term.write(bytes, done) });
        const inputTaskTimer = setInterval(() => {
          const now = performance.now();
          maxTaskGapMs = Math.max(maxTaskGapMs, now - lastTaskAt); lastTaskAt = now;
          if (queue.queuedBytes() > 0) inputTasksDuringReplay++;
        }, 0);
        term.onData(data => { input.push({ data, buffered: queue.queuedBytes() }); queue.push(encoder.encode(data)); });
        term.onRender(() => {
          const line = term.buffer.active.getLine(term.buffer.active.baseY + term.buffer.active.cursorY);
          if (line?.translateToString(true).includes("REPLAY_COMPLETEZ")) {
            echoAt ??= performance.now(); host.dataset.echoPainted = "true";
          }
        });
        term.focus();
        (window as any).heavyReplayProbe = {
          host, result: () => ({ input, maxTaskGapMs, inputTasksDuringReplay, echoMs: echoAt === undefined ? null : echoAt - startedAt }),
          dispose: () => { clearInterval(inputTaskTimer); queue.dispose(); term.dispose(); host.remove(); },
        };
        queue.push(payload);
      }, `/@fs/${resolve(uiRoot, "../../node_modules/@xterm/xterm/lib/xterm.mjs").replace(/\\/g, "/")}`);
      await currentPage.keyboard.type("Z");
      await currentPage.waitForFunction(() => (window as any).heavyReplayProbe.host.dataset.echoPainted === "true", undefined, { timeout: 2000 });
      const result = await currentPage.evaluate(() => (window as any).heavyReplayProbe.result());
      console.log("ANSI replay input responsiveness", JSON.stringify(result));
      assert(result.input.some((sample: { data: string; buffered: number }) => sample.data === "Z" && sample.buffered > 0), `Caret input must be delivered before catch-up ends: ${JSON.stringify(result)}`);
      assert(result.inputTasksDuringReplay > 0, `Replay must yield to other tasks: ${JSON.stringify(result)}`);
      assert(result.maxTaskGapMs < 100, `Replay blocked input tasks for a long frame: ${JSON.stringify(result)}`);
    } finally {
      await currentPage.evaluate(() => (window as any).heavyReplayProbe?.dispose());
      await currentPage.close();
    }
  }, 30000);

  test("typed terminal echo catches up through fragmented output at low display FPS", async () => {
    const currentPage = await browser.newPage();
    try {
      await currentPage.goto(`${origin}/test/browser/session-view-lifecycle.html`, { waitUntil: "networkidle" });
      await currentPage.evaluate(async (xtermUrl) => {
        const { Terminal } = await import(xtermUrl);
        const { createTerminalWriteQueue } = await import("/src/terminal-write-buffer.ts");
        // Simulate the measured low-FPS renderer without slowing input tasks.
        window.requestAnimationFrame = callback => window.setTimeout(() => callback(performance.now()), 80);
        window.cancelAnimationFrame = handle => clearTimeout(handle);
        const host = document.createElement("div");
        host.style.cssText = "position:fixed;inset:0;background:black;z-index:999999";
        document.body.append(host);
        const terminal = new Terminal({ cols: 80, rows: 24 });
        terminal.open(host);
        const queue = createTerminalWriteQueue({ write: (bytes, done) => terminal.write(bytes, done) });
        const encoder = new TextEncoder();
        terminal.onData(data => queue.push(encoder.encode(data)));
        terminal.onRender(() => {
          const line = terminal.buffer.active.getLine(terminal.buffer.active.cursorY);
          if (line?.translateToString(true).includes("Z")) host.dataset.echoPainted = "true";
        });
        for (let index = 0; index < 400; index++) queue.push(encoder.encode("x"));
        terminal.focus();
        (window as any).typingTerminalHost = host;
      }, `/@fs/${resolve(uiRoot, "../../node_modules/@xterm/xterm/lib/xterm.mjs").replace(/\\/g, "/")}`);
      await currentPage.keyboard.type("Z");
      await currentPage.waitForFunction(() => (window as any).typingTerminalHost.dataset.echoPainted === "true", undefined, { timeout: 1500 });
    } finally { await currentPage.close(); }
  }, 30000);
  test("keeps queued work owned by its session when the view switches sessions", async () => {
    const currentPage = await openHarness();
    const requestsBefore = turnRequestInputs.length;
    try {
      emitCodexEvents([{
        kind: "notification", method: "turn/started", threadId,
        turnId: latestTurnId, receivedAt: "2026-10-01T10:00:10.000Z",
        params: { turn: { id: latestTurnId } },
      }]);
      await currentPage.getByRole("button", { name: "Stop Codex", exact: true }).waitFor();
      const composer = currentPage.locator("textarea.composer-input");
      await composer.fill("QUEUED_FOR_ORIGINAL_SESSION");
      await composer.press("Enter");
      await currentPage.getByRole("button", { name: "Show queued messages", exact: true }).waitFor();
      assert.deepEqual(turnRequestInputs.slice(requestsBefore), []);

      await currentPage.getByRole("button", { name: "Switch session", exact: true }).click();
      await currentPage.locator(".messages").getByText("OTHER_SESSION_ANSWER", { exact: true }).waitFor();
      await currentPage.waitForTimeout(250);
      assert.deepEqual(turnRequestInputs.slice(requestsBefore), []);
      assert.equal(await currentPage.getByRole("button", { name: "Show queued messages", exact: true }).count(), 0);
      assert(!(await currentPage.locator(".messages").innerText()).includes("QUEUED_FOR_ORIGINAL_SESSION"));

      await currentPage.getByRole("button", { name: "Switch session", exact: true }).click();
      await waitForCondition(async () => turnRequestInputs.length > requestsBefore, "Original queue was not restored");
      assert.deepEqual(turnRequestInputs.slice(requestsBefore), [
        { threadId, text: "QUEUED_FOR_ORIGINAL_SESSION" },
      ]);
    } finally {
      await currentPage.close();
    }
  }, 30_000);

  test("isolates a pending send from a different session and its late HTTP response", async () => {
    const currentPage = await openHarness();
    turnRequestDelayMs = 750;
    try {
      const requestsBefore = turnRequestCount;
      await currentPage.locator("textarea.composer-input").fill("OLD_SESSION_PENDING");
      await currentPage.locator("textarea.composer-input").press("Enter");
      await waitForCondition(async () => turnRequestCount > requestsBefore, "Send did not reach server");
      await currentPage.getByRole("button", { name: "Switch session", exact: true }).click();
      await currentPage.locator(".messages").getByText("OTHER_SESSION_ANSWER", { exact: true }).waitFor();
      assert.equal(await currentPage.locator(".messages").getByText("OLD_SESSION_PENDING", { exact: true }).count(), 0);
      assert.equal(await currentPage.getByRole("button", { name: "Stop Codex", exact: true }).count(), 0);
      await currentPage.waitForTimeout(900);
      assert.equal(await currentPage.locator(".messages").getByText("OLD_SESSION_PENDING", { exact: true }).count(), 0);
      assert.equal(await currentPage.getByRole("button", { name: "Stop Codex", exact: true }).count(), 0);
    } finally {
      turnRequestDelayMs = 120;
      await currentPage.close();
    }
  }, 30_000);

  test("ignores an old send failure after switching away and back to the same source", async () => {
    const currentPage = await openHarness();
    turnRequestDelayMs = 1500;
    turnResponseStatus = 502;
    try {
      const requestsBefore = turnRequestCount;
      const composer = currentPage.locator("textarea.composer-input");
      await composer.fill("OLD_SOURCE_REQUEST");
      await composer.press("Enter");
      await waitForCondition(async () => turnRequestCount > requestsBefore, "Send did not reach server");
      await currentPage.getByRole("button", { name: "Switch session", exact: true }).click();
      await currentPage.locator(".messages").getByText("OTHER_SESSION_ANSWER", { exact: true }).waitFor();
      await currentPage.getByRole("button", { name: "Switch session", exact: true }).click();
      await currentPage.waitForTimeout(1600);
      assert.equal(await composer.inputValue(), "");
      assert.equal(await currentPage.getByText("HTTP 502", { exact: true }).count(), 0);
    } finally {
      turnRequestDelayMs = 120;
      turnResponseStatus = 200;
      await currentPage.close();
    }
  }, 30_000);

  test("keeps an SSE-confirmed completed send accepted after a late HTTP failure", async () => {
    const currentPage = await openHarness();
    turnRequestDelayMs = 750;
    turnResponseStatus = 502;
    const initialRequests = turnRequestCount;
    try {
      const composer = currentPage.locator("textarea.composer-input");
      await composer.fill("CONFIRMED_REQUEST");
      await composer.press("Enter");
      await waitForCondition(async () => turnRequestCount > initialRequests, "Send was not received");
      emitCodexEvents([
        { kind: "notification", method: "turn/started", threadId, turnId: "turn-next", receivedAt: "2026-10-01T10:00:10.000Z", params: { turn: { id: "turn-next" } } },
        { kind: "notification", method: "item/completed", threadId, turnId: "turn-next", receivedAt: "2026-10-01T10:00:11.000Z", params: { item: { id: "confirmed-user", type: "userMessage", content: [{ type: "text", text: "CONFIRMED_REQUEST" }] } } },
        { kind: "notification", method: "item/completed", threadId, turnId: "turn-next", receivedAt: "2026-10-01T10:00:12.000Z", params: { item: { id: "confirmed-answer", type: "agentMessage", text: "CONFIRMED_ANSWER" } } },
        { kind: "notification", method: "turn/completed", threadId, turnId: "turn-next", receivedAt: "2026-10-01T10:00:13.000Z", params: { turnId: "turn-next" } },
      ]);
      await currentPage.locator(".messages").getByText("CONFIRMED_ANSWER", { exact: true }).waitFor();
      await currentPage.waitForTimeout(900);
      assert.equal(await composer.inputValue(), "");
      assert((await currentPage.locator(".messages").innerText()).includes("CONFIRMED_REQUEST"));
      assert.equal(await currentPage.getByText("HTTP 502", { exact: true }).count(), 0);
    } finally {
      turnRequestDelayMs = 120;
      turnResponseStatus = 200;
      await currentPage.close();
    }
  }, 30_000);

  test("accepts only the acknowledged steer when identical sends receive late HTTP failures", async () => {
    const currentPage = await openHarness();
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    turnResponseGates = [
      new Promise<void>(resolve => { releaseFirst = resolve; }),
      new Promise<void>(resolve => { releaseSecond = resolve; }),
    ];
    turnResponseStatus = 502;
    const requestsBefore = turnRequestCount;
    try {
      emitCodexEvents([{ kind: "notification", method: "turn/started", threadId, turnId: latestTurnId, receivedAt: "2026-10-01T10:00:10.000Z", params: { turn: { id: latestTurnId } } }]);
      const composer = currentPage.locator("textarea.composer-input");
      await composer.fill("REPEATED_STEER");
      await currentPage.locator(".composer-steer").click();
      await waitForCondition(async () => turnRequestCount === requestsBefore + 1, "First steer did not reach server");
      await composer.fill("REPEATED_STEER");
      await currentPage.locator(".composer-steer").click();
      await waitForCondition(async () => turnRequestCount === requestsBefore + 2, "Second steer did not reach server");
      const sequence = async () => (await currentPage.locator(".messages").innerText()).match(/REPEATED_STEER/g) ?? [];
      assert.deepEqual(await sequence(), ["REPEATED_STEER", "REPEATED_STEER"]);
      emitCodexEvents([{ kind: "notification", method: "item/completed", threadId, turnId: latestTurnId, receivedAt: "2026-10-01T10:00:11.000Z", params: { item: { id: "accepted-first-steer", type: "userMessage", content: [{ type: "text", text: "REPEATED_STEER" }] } } }]);
      await currentPage.locator('[data-visual-scroll-anchor*="accepted-first-steer"]').waitFor();
      releaseFirst();
      await currentPage.waitForTimeout(900);
      assert.equal(await composer.inputValue(), "");
      assert.deepEqual(await sequence(), ["REPEATED_STEER", "REPEATED_STEER"]);
      releaseSecond();
      await waitForCondition(async () => await composer.inputValue() === "REPEATED_STEER", "Rejected second steer did not restore its draft");
      assert.deepEqual(await sequence(), ["REPEATED_STEER"]);
    } finally {
      releaseFirst();
      releaseSecond();
      turnResponseGates = [];
      turnRequestDelayMs = 120;
      turnResponseStatus = 200;
      await currentPage.close();
    }
  }, 30_000);

  test("preserves each promoted queued request through fast completion, late user items, and remount", async () => {
    const currentPage = await openHarness();
    turnRequestDelayMs = 500;
    turnResponseIds = ["queued-turn-1", "queued-turn-2"];
    const initialRequests = turnRequestCount;
    const item = (turnId: string, id: string, type: string, text: string) => ({
      kind: "notification", method: "item/completed", threadId, turnId, receivedAt: "2026-10-01T10:00:11.000Z",
      params: { item: { id, type, ...(type === "userMessage" ? { content: [{ type: "text", text }] } : { text }) } },
    });
    const lifecycle = (turnId: string, method: string) => ({
      kind: "notification", method, threadId, turnId, receivedAt: "2026-10-01T10:00:12.000Z", params: { turnId, turn: { id: turnId } },
    });
    const sequence = async () => (await currentPage.locator(".messages").innerText()).match(/QUEUED_ONE|QUEUED_TWO|ANSWER_ONE|ANSWER_TWO/g) ?? [];
    try {
      emitCodexEvents([lifecycle(latestTurnId, "turn/started")]);
      await currentPage.getByRole("button", { name: "Stop Codex", exact: true }).waitFor();
      const composer = currentPage.locator("textarea.composer-input");
      await composer.fill("QUEUED_ONE");
      await composer.press("Enter");
      await composer.fill("QUEUED_TWO");
      await composer.press("Enter");
      assert.deepEqual(await sequence(), []);
      await completeLatestTurn(currentPage);
      await waitForCondition(async () => turnRequestCount === initialRequests + 1, "First queued request was not promoted");
      assert.deepEqual(await sequence(), ["QUEUED_ONE"]);
      emitCodexEvents([
        lifecycle("queued-turn-1", "turn/started"),
        item("queued-turn-1", "queued-user-1", "userMessage", "QUEUED_ONE"),
        item("queued-turn-1", "queued-answer-1", "agentMessage", "ANSWER_ONE"),
        lifecycle("queued-turn-1", "turn/completed"),
      ]);
      await waitForCondition(async () => turnRequestCount === initialRequests + 2, "Second queued request was blocked by a stale start response");
      assert.deepEqual(await sequence(), ["QUEUED_ONE", "ANSWER_ONE", "QUEUED_TWO"]);
      emitCodexEvents([
        lifecycle("queued-turn-2", "turn/started"),
        item("queued-turn-2", "queued-answer-2", "agentMessage", "ANSWER_TWO"),
      ]);
      await waitForCondition(async () => (await sequence()).includes("ANSWER_TWO"), "Second queued response was not shown");
      assert.deepEqual(await sequence(), ["QUEUED_ONE", "ANSWER_ONE", "QUEUED_TWO", "ANSWER_TWO"]);
      emitCodexEvents([
        item("queued-turn-2", "queued-user-2", "userMessage", "QUEUED_TWO"),
        lifecycle("queued-turn-2", "turn/completed"),
      ]);
      await currentPage.waitForTimeout(650);
      assert.deepEqual(await sequence(), ["QUEUED_ONE", "ANSWER_ONE", "QUEUED_TWO", "ANSWER_TWO"]);
      const stage = currentPage.locator(".session-lifecycle-stage");
      await stage.evaluate(element => { (element as HTMLElement).style.transform = "translateX(2000px)"; });
      await waitForCondition(async () => (await currentPage.locator(".messages").count()) === 0, "Lane did not unmount");
      await stage.evaluate(element => { (element as HTMLElement).style.transform = ""; });
      await currentPage.locator(".messages").waitFor();
      assert.deepEqual(await sequence(), ["QUEUED_ONE", "ANSWER_ONE", "QUEUED_TWO", "ANSWER_TWO"]);
    } finally {
      turnRequestDelayMs = 120;
      turnResponseIds = [];
      await currentPage.close();
    }
  }, 30_000);

  test("does not reopen a completed turn when its start response arrives late", async () => {
    const currentPage = await openHarness();
    turnRequestDelayMs = 750;
    const initialRequests = turnRequestCount;
    try {
      await currentPage.locator("textarea.composer-input").fill("FAST_REQUEST");
      await currentPage.locator("textarea.composer-input").press("Enter");
      await waitForCondition(async () => turnRequestCount > initialRequests, "Turn start did not reach server");
      emitCodexEvents([
        { kind: "notification", method: "turn/started", threadId, turnId: "turn-next", receivedAt: "2026-10-01T10:00:10.000Z", params: { turn: { id: "turn-next" } } },
        { kind: "notification", method: "item/completed", threadId, turnId: "turn-next", receivedAt: "2026-10-01T10:00:11.000Z", params: { item: { id: "fast-user", type: "userMessage", content: [{ type: "text", text: "FAST_REQUEST" }] } } },
        { kind: "notification", method: "item/completed", threadId, turnId: "turn-next", receivedAt: "2026-10-01T10:00:12.000Z", params: { item: { id: "fast-answer", type: "agentMessage", text: "FAST_ANSWER" } } },
        { kind: "notification", method: "turn/completed", threadId, turnId: "turn-next", receivedAt: "2026-10-01T10:00:13.000Z", params: { turnId: "turn-next" } },
      ]);
      await currentPage.locator(".messages").getByText("FAST_ANSWER", { exact: true }).waitFor();
      const sequence = async () => (await currentPage.locator(".messages").innerText()).match(/FAST_REQUEST|FAST_ANSWER/g) ?? [];
      assert.deepEqual(await sequence(), ["FAST_REQUEST", "FAST_ANSWER"]);
      await currentPage.waitForTimeout(900);
      assert.equal(await currentPage.getByRole("button", { name: "Stop Codex", exact: true }).count(), 0);
      assert.deepEqual(await sequence(), ["FAST_REQUEST", "FAST_ANSWER"]);
    } finally {
      turnRequestDelayMs = 120;
      await currentPage.close();
    }
  }, 30_000);

  test("keeps a canonical steer at its visible position when output arrives before acknowledgment", async () => {
    const currentPage = await openHarness();
    try {
      emitCodexEvents([{ kind: "notification", method: "turn/started", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-01T10:00:01.000Z", params: { threadId, turn: { id: latestTurnId } } }]);
      const originalWork = await currentPage.locator(".work-foldout-live").locator("..").elementHandle();
      assert(originalWork);
      await currentPage.locator("textarea.composer-input").fill("STEER_KEEP_THIS_MESSAGE");
      await currentPage.locator(".composer-steer").waitFor();
      await currentPage.locator(".composer-steer").click();
      const textSequence = async () => (await currentPage.locator(".messages").innerText()).match(/STEER_KEEP_THIS_MESSAGE|OUTPUT_AFTER_STEER/g) ?? [];
      await waitForCondition(async () => (await textSequence()).length === 1, "Optimistic steer did not render");
      assert.deepEqual(await textSequence(), ["STEER_KEEP_THIS_MESSAGE"]);
      emitCodexEvents([{ kind: "notification", method: "item/completed", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-01T10:00:03.000Z", params: { item: { id: "after-steer", type: "agentMessage", text: "OUTPUT_AFTER_STEER" } } }]);
      await waitForCondition(async () => (await textSequence()).length === 2, "Output after steer did not render");
      assert.deepEqual(await textSequence(), ["STEER_KEEP_THIS_MESSAGE", "OUTPUT_AFTER_STEER"]);
      emitCodexEvents([{ kind: "notification", method: "item/completed", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-01T10:00:04.000Z", params: { item: { id: "confirmed-steer", type: "userMessage", content: [{ type: "text", text: "STEER_KEEP_THIS_MESSAGE" }] } } }]);
      await currentPage.waitForTimeout(250);
      assert.deepEqual(await textSequence(), ["STEER_KEEP_THIS_MESSAGE", "OUTPUT_AFTER_STEER"]);
      emitCodexEvents([{ kind: "notification", method: "item/completed", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-01T10:00:05.000Z", params: { item: { id: "continued-command", type: "commandExecution",
          command: "/bin/zsh -lc 'pwd'", cwd: "/tmp/treetop-session-lifecycle", status: "completed",
          aggregatedOutput: "/tmp/treetop-session-lifecycle\n" } } }]);
      await waitForCondition(async () => await currentPage.locator('.work-action-group[open]').count() > 0,
        "Next action group did not open");
      assert.deepEqual(await textSequence(), ["STEER_KEEP_THIS_MESSAGE", "OUTPUT_AFTER_STEER"]);
      assert.equal(await currentPage.locator(".work-steering-user-message").isVisible(), true);
      assert.equal(await currentPage.locator(".work-steering-user-message").evaluate(element =>
        element.closest(".work-action-group") === null), true);
      assert(await originalWork.evaluate(el => el.isConnected), "Post-steer output replaced the original work round and lost its earlier entries");
    } finally {
      await currentPage.close();
    }
  }, 30_000);

  test("Replay Lab simulates the last local turn through live work, then restores the transcript", async () => {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const unexpected: string[] = [];
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      if (path.startsWith("/api/codex-app/") && !path.includes("recordings")) unexpected.push(path);
      return route.fulfill({ json: { ok: true, sessions: [], recordings: [] } });
    });
    try {
      await page.goto(`${origin}/replay-lab.html`);
      const prompt = (text: string) => ({ type: "response_item", payload: {
        type: "message", role: "user", content: [{ type: "input_text", text }],
      } });
      const lines = [
        { type: "session_meta", payload: { id: "local-thread", cwd: "/example" } },
        prompt("PREVIOUS_PROMPT"),
        { type: "event_msg", payload: { type: "task_complete" } },
        { type: "event_msg", payload: { type: "task_started" } },
        prompt("ACTIVE_PROMPT"),
        { type: "response_item", payload: { type: "function_call", call_id: "cmd", name: "exec_command", arguments: '{"cmd":"git status"}' } },
        { type: "response_item", payload: { type: "function_call_output", call_id: "cmd", output: "clean" } },
        { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "FINAL_RESPONSE" }] } },
        { type: "event_msg", payload: { type: "task_complete" } },
      ];
      await page.locator("input[type=file]").first().setInputFiles({
        name: "test.jsonl", mimeType: "application/x-ndjson",
        buffer: Buffer.from(lines.map((row, i) => JSON.stringify({ ...row, timestamp: new Date(i * 1000).toISOString() })).join("\n")),
      });
      const messages = page.locator(".messages");
      await messages.getByText("FINAL_RESPONSE").first().waitFor();
      await page.getByRole("button", { name: "−1", exact: true }).click();
      const position = await page.getByRole("slider", { name: "Replay time" }).inputValue();
      await page.getByRole("button", { name: "Simulate live" }).click();
      assert.match(await page.locator(".replay-lab-header").innerText(), /Approximate simulation.*0 unsupported blocks omitted/s);
      await messages.getByText("PREVIOUS_PROMPT").first().waitFor();
      assert.equal(await messages.getByText("FINAL_RESPONSE").count(), 0);
      for (let i = 0; i < 4; i++) await page.getByRole("button", { name: "+1 step" }).click();
      await messages.locator(".work-foldout-live").waitFor();
      await page.getByRole("button", { name: "Go to end" }).click();
      await messages.getByText("FINAL_RESPONSE").first().waitFor();
      assert.equal(await messages.locator(".work-foldout-live").count(), 0);
      await page.getByRole("button", { name: "Back to transcript" }).click();
      await messages.getByText("ACTIVE_PROMPT").first().waitFor();
      assert.equal(await page.getByRole("slider", { name: "Replay time" }).inputValue(), position);
      assert.deepEqual(unexpected, []);
    } finally {
      await page.close();
    }
  }, 30_000);

  test(
    "promotes only the live top summary after a long lane remount",
    async () => {
      historicalWorkGroupCount = 15;
      let currentPage: Page | undefined;
      try {
        currentPage = await openHarness();
        emitCodexEvents([
          {
            kind: "notification",
            method: "turn/started",
            params: { threadId, turn: { id: latestTurnId } },
            threadId,
            turnId: latestTurnId,
            receivedAt: "2026-10-11T17:00:00.000Z",
          },
        ]);
        await currentPage.locator(".work-foldout-live").waitFor();
        const stage = currentPage.locator(".session-lifecycle-stage");
        await stage.evaluate((element) => {
          (element as HTMLElement).style.transform = "translateX(2000px)";
        });
        await waitForCondition(
          async () => (await currentPage!.locator(".messages").count()) === 0,
          "Offscreen long-work lane did not release its transcript body",
        );
        await stage.evaluate((element) => {
          (element as HTMLElement).style.transform = "";
        });
        await currentPage.locator(".messages").waitFor();
        await currentPage.waitForTimeout(250);
        const summaryPillCount = await currentPage
          .locator(".work-summary-pill-shell")
          .count();
        assert((summaryPillCount) > 10);
        const liveSummaryPill = currentPage.locator(
          ".work-foldout-live > summary .work-summary-pill-shell",
        ).first();
        const groupedSummaryPill = currentPage.locator(
          ".work-foldout-live .work-action-group .work-summary-pill-shell",
        ).first();
        await liveSummaryPill.waitFor();
        await groupedSummaryPill.waitFor();
        assert.equal(await liveSummaryPill.evaluate(
            (element) => getComputedStyle(element).willChange,
          ), "transform");
        assert.equal(await groupedSummaryPill.evaluate(
            (element) => getComputedStyle(element).willChange,
          ), "auto");

        const append = async (delta: string) => {
          emitCodexEvents([{
            kind: "notification", method: "item/agentMessage/delta",
            threadId, turnId: latestTurnId, receivedAt: new Date().toISOString(),
            params: { itemId: "pill-reply", delta },
          }]);
          await currentPage!.getByText(delta.trim(), { exact: false }).waitFor();
        };
        await append("first-fragment");
        await currentPage.waitForTimeout(300);
        const measurements = await liveSummaryPill.evaluateHandle((pill) => {
          const counter = { reads: 0 };
          const measure = pill.getBoundingClientRect.bind(pill);
          pill.getBoundingClientRect = () => {
            counter.reads++;
            return measure();
          };
          return counter;
        });
        await append(" second-fragment");
        await append(" third-fragment");
        assert.equal(await measurements.evaluate(counter => counter.reads), 0,
          "Text deltas measured an unchanged animated pill");
        assert.equal(await liveSummaryPill.isVisible(), true);
      } finally {
        historicalWorkGroupCount = 0;
        await currentPage?.close();
      }
    },
    30_000,
  );

  for (const surface of ["attached", "new"]) {
    test(`shows explicit program status in a ${surface} terminal without relying on output activity`, async () => {
      const page = await browser.newPage();
      let terminalSocket: WebSocketRoute | undefined;
      try {
        await page.route("**/api/terminals", async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          await route.fulfill({ json: { id: "program-status-terminal", pid: 123 } });
        });
        await page.routeWebSocket("**/api/terminals/*/io", (socket) => {
          terminalSocket = socket;
          socket.send(Buffer.from("Ready\r\n"));
        });
        await page.goto(`${origin}/test/browser/session-view-lifecycle.html?terminal=${surface}&recovery`, { waitUntil: "networkidle" });
        await waitForCondition(async () => !!terminalSocket, "The terminal did not connect");
        const status = (state: string, fields: Record<string, unknown> = {}) =>
          terminalSocket!.send(JSON.stringify({ type: "state", awaitingInput: state === "blocked", working: state === "working",
            programStatus: { id: "build", app: "sample-tool", state, ...fields } }));
        const chip = page.locator(".terminal-program-status");
        const stage = page.locator(".session-lifecycle-stage");

        status("working", { progress: 42 });
        await waitForCondition(async () => await stage.getAttribute("data-working") === "true", "The protocol working state did not reach the status bubble");
        await chip.getByText("Working · 42%", { exact: true }).waitFor();
        status("blocked", { kind: "question", msg: "Which build?" });
        await chip.getByText("Answer needed", { exact: true }).waitFor();
        assert.equal(await chip.getAttribute("title"), "Which build?");
        assert.equal(await stage.getAttribute("data-working"), "false");

        status("idle");
        await chip.getByText("Idle", { exact: true }).waitFor();
        terminalSocket!.send(Buffer.from("Unrelated repaint\r\n"));
        await page.locator(".xterm").waitFor();
        assert.equal(await stage.getAttribute("data-working"), "false");
        status("done");
        await chip.getByText("Done", { exact: true }).waitFor();
        status("error");
        await chip.getByText("Failed", { exact: true }).waitFor();
        terminalSocket!.send(JSON.stringify({ type: "state", programStatus: null, working: false, awaitingInput: false }));
        await chip.waitFor({ state: "detached" });
      } finally {
        await page.close();
      }
    }, 30_000);
  }

  test("clearing program status in a shell leaves activity on the daemon's state channel", async () => {
    const page = await browser.newPage();
    let terminalSocket: WebSocketRoute | undefined;
    try {
      await page.route("**/api/terminals", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        await route.fulfill({ json: { id: "program-status-shell", pid: 123 } });
      });
      await page.routeWebSocket("**/api/terminals/program-status-shell/io", (socket) => {
        terminalSocket = socket;
        socket.send(JSON.stringify({ type: "state", programStatus: { id: "", state: "idle" }, working: false, awaitingInput: false }));
      });
      await page.goto(`${origin}/test/browser/session-view-lifecycle.html?terminal=new-shell&recovery`, { waitUntil: "networkidle" });
      const chip = page.locator(".terminal-program-status", { hasText: "Idle" });
      const stage = page.locator(".session-lifecycle-stage");
      await chip.waitFor();
      await stage.evaluate((el) => {
        el.setAttribute("data-working-observed", "false");
        new MutationObserver(() => {
          if (el.getAttribute("data-working") === "true") el.setAttribute("data-working-observed", "true");
        }).observe(el, { attributes: true, attributeFilter: ["data-working"] });
      });
      terminalSocket!.send(JSON.stringify({ type: "state", programStatus: null, working: false, awaitingInput: false }));
      terminalSocket!.send(Buffer.from("\x1b]7501;state=clear\x07"));
      await chip.waitFor({ state: "detached" });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await stage.getAttribute("data-working-observed"), "false");
      terminalSocket!.send(Buffer.from("Visible output\r\n"));
      terminalSocket!.send(JSON.stringify({ type: "state", programStatus: null, working: true, awaitingInput: false }));
      await waitForCondition(async () => await stage.getAttribute("data-working") === "true", "The shell stopped using daemon activity after a clear");
    } finally {
      await page.close();
    }
  }, 30_000);

  test("scrolling through 50 mixed sessions keeps connections and skips passing terminals", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const pageErrors: string[] = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    const connections = new Set<number>();
    const sockets = new Set<WebSocketRoute>();
    const notes = Array.from({ length: 250 }, (_, i) => {
      const sticker = i >= 35 && i < 73;
      const sheet = i % 10 === 5 ? "Stargaze/glow" : "Jungle/animals";
      return {
        id: "paper-" + i, anchors: ["worktree:/project/" + i % 25], tags: [],
        kind: sticker ? "emoji" : undefined,
        body: sticker
          ? `sticker:${sheet}_4x4/${(i - 35 + 9) % 16}`
          : i < 25
            ? "## Review\n\n" + "- [ ] Check the branch and test the changes\n".repeat(140 + 10 * i)
            : "Review item **" + i + "**\n\n" + "Some longer text. ".repeat(i % 12),
        createdAt: "2026-03-01T10:00:00Z", updatedAt: "2026-03-01T10:00:00Z",
      };
    });
    let tick = 0;
    const timer = setInterval(() => {
      if (!sockets.size) return;
      tick++;
      for (const socket of sockets) socket.send(Buffer.from("\r\x1b[2KOutput " + tick));
      emitCodexEvents(Array.from({ length: 25 }, (_, i) => {
        const id = "mixed-" + i;
        const delta = (method: string, itemId: string, delta: string) => ({
          kind: "notification" as const, method,
          threadId: id, turnId: latestTurnId, receivedAt: new Date().toISOString(),
          params: { threadId: id, turnId: latestTurnId, itemId, delta },
        });
        if (i === 24) return [delta("item/commandExecution/outputDelta", "only-tool", "private output")];
        return [
          delta("item/agentMessage/delta", "progress", " update " + i + "!"),
          delta("item/commandExecution/outputDelta", "parallel", "command output"),
        ];
      }).flat());
    }, 60);
    try {
      const requested = new Set<number>();
      const previews: string[] = [];
      const cold = Promise.withResolvers<void>();
      const refresh = Promise.withResolvers<void>();
      let coldRequested = false;
      await page.route("**/api/session/preview?**", async route => {
        const source = new URL(route.request().url()).searchParams.get("source")!;
        if (source !== "/project/23/claude.jsonl") {
          const index = Number(source.split("/")[2]);
          return route.fulfill({ json: [
            { role: "user", blocks: [{ type: "text", text: "Review project " + index }] },
            { role: "assistant", blocks: [{ type: "text", text: "Recent answer " + index }] },
          ] });
        }
        previews.push(source);
        const revisiting = previews.length > 1;
        if (revisiting) await refresh.promise;
        return route.fulfill({ json: [
          { role: "user", blocks: [{ type: "text", text: "Cold prompt" }] },
          { role: "assistant", blocks: [{ type: "text", text: revisiting ? "Updated reply" : "Cold reply" }] },
        ] });
      });
      let batches = 0;
      await page.route("**/api/sessions/batch", async route => {
        batches++;
        const { sources } = route.request().postDataJSON();
        if (sources.some(({ source }: { source: string }) => source === "/project/23/claude.jsonl")) {
          coldRequested = true;
          await cold.promise;
        }
        const results = sources.map(({ source }: { source: string }) => {
          const index = Number(source.split("/")[2]);
          requested.add(index);
          if (!source.endsWith("/claude.jsonl")) return { source, status: 304 };
          const body = JSON.stringify({
            agent: "claude", sessionId: "mixed-" + index, cwd: "/project/" + index,
            messages: [
              { role: "user", blocks: [{ type: "text", text: "Review project " + index }] },
              { role: "assistant", blocks: [{ type: "text", text: "Complete answer " + index }] },
            ],
          });
          return { source, body, status: 200, etag: "v1" };
        });
        return route.fulfill({ json: { results } });
      });
      await page.route("**/api/notes", route => route.fulfill({ json: notes }));
      await page.route("**/api/codex-app/thread?**", route => {
        const data = threadPage(false);
        data.thread.id = new URL(route.request().url()).searchParams.get("threadId")!;
        return route.fulfill({ json: data });
      });
      await page.routeWebSocket("**/api/terminals/term-*/io", socket => {
        const index = Number(socket.url().match(/term-(\d+)/)![1]);
        connections.add(index);
        sockets.add(socket);
        socket.onClose(() => { sockets.delete(socket); });
        socket.onMessage(() => {});
        socket.send(Buffer.from("Completed step\r\n".repeat(500)));
      });
      // Vite compiles the dynamically imported Svelte graph after navigation.
      // Time that separately from mounting the dashboard and loading notes.
      await page.goto(origin + "/test/browser/session-view-lifecycle.html?mixed&recovery", { timeout: 90000 });
      try {
        await page.waitForFunction(() => performance.getEntriesByName("mixed-modules-loaded").length > 0,
          undefined, { timeout: 150000 });
        await page.waitForFunction(() => document.querySelectorAll(".sticky").length === 250);
      } finally {
        const setup = await page.evaluate(() => {
          const ready = performance.getEntriesByName("mixed-modules-loaded")[0];
          return {
            modulesMs: ready && Math.round(ready.startTime),
            mountToNotesMs: ready && Math.round(performance.now() - ready.startTime),
            notes: document.querySelectorAll(".sticky").length,
          };
        });
        console.info("Mixed setup", { ...setup, connections: connections.size, pageErrors });
      }
      const rows = page.locator("main > [data-wt-row]");
      const ready = async (index: number) => {
        const row = rows.nth(index);
        await row.locator(".xterm").waitFor();
        await row.locator(".messages .msg").first().waitFor();
      };
      await ready(0);
      // A remount must release the old view even while the session's
      // data and terminal subscriptions are deliberately kept alive.
      const views = await page.evaluateHandle(() => [] as WeakRef<Element>[]);
      const rememberView = (index: number) => rows.nth(index).evaluate((row, refs) => {
        refs.push(new WeakRef(row.querySelector(".messages")!));
      }, views);
      await rememberView(0);
      await waitForCondition(() => connections.size === 25, "Missing terminal subscriptions");
      // No prompt, history or assistant delta exists here. A real turn
      // transition should update the placeholder without exposing tool text.
      const toolOnly = rows.nth(24).locator(".session-col").first().locator(".session-body-deferred");
      const status = (active: boolean) => emitCodexEvents([{
        kind: "notification", method: "turn/status", threadId: "mixed-24", turnId: latestTurnId,
        receivedAt: new Date().toISOString(), params: { threadId: "mixed-24", turnId: latestTurnId, active },
      }]);
      status(true);
      await toolOnly.getByText("Working…", { exact: true }).waitFor({ timeout: 3000 });
      status(false);
      await toolOnly.getByText("No preview yet", { exact: true }).waitFor({ timeout: 3000 });
      assert(!(await toolOnly.innerText()).includes("private output"));
      // Row positions are provisional until the notes reserve space.
      // Every fixture row carries a full-height checklist.
      await page.waitForFunction(() => {
        const rows = document.querySelectorAll<HTMLElement>("main > [data-wt-row]");
        return rows.length === 25 && [...rows].every(row => parseFloat(row.style.marginBottom) > 0);
      });
      // A sticker passing its destination during a spring transition
      // must not push the next row away. Resize it mid-flight to force
      // the layer to remeasure while its painted top is far from home.
      const stickerDrift = await rows.nth(11).evaluate(async row => {
        const sticker = document.querySelector<HTMLElement>('[data-note-id="paper-35"]')!;
        const top = () => row.getBoundingClientRect().top + scrollY;
        const before = top();
        const motion = sticker.animate(
          [{ top: "18000px", height: "170px" }, { top: "18000px", height: "170px" }],
          { duration: 10000, fill: "both" },
        );
        try {
          await motion.ready;
          for (let frame = 0; frame < 4; frame++) {
            await new Promise(resolve => requestAnimationFrame(resolve));
          }
          return top() - before;
        } finally {
          motion.cancel();
        }
      });
      assert(Math.abs(stickerDrift) < 1, "Sticker motion moved a row by " + stickerDrift + "px");
      const scroll = (i: number) => rows.nth(i).evaluate(async el => {
        const path = "/src/session-poll.ts";
        const { requestSessionPollNow } = await import(/* @vite-ignore */path);
        const frame = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
        const start = scrollY, end = el.getBoundingClientRect().top + start;
        const rows = [...document.querySelectorAll("main > [data-wt-row]")].map((row, i) => ({
          i, row, center: row.getBoundingClientRect().top + start + 280,
        }));
        let sampled = 0, populated = 0, transcriptSamples = 0, replies = 0;
        const gaps: number[] = [];
        let last = await frame();
        for (let step = 1; step <= 64; step++) {
          window.scrollTo(0, start + (end - start) * step / 64);
          // Exercise the same shared refresh as a timer or app resume
          // on the way down. Return without any forced refreshes.
          if (end > start && step % 8 === 0) void requestSessionPollNow();
          const next = await frame();
          gaps.push(next - last);
          last = next;
          const viewportCenter = scrollY + innerHeight / 2;
          for (const { i, row, center } of rows) {
            if (i < 2 || i > 20 || Math.abs(center - viewportCenter) > 240) continue;
            const cells = row.querySelectorAll(".session-col");
            sampled++;
            // Keep prompt-only coverage separate. A lone indexed bubble
            // cannot prove that the reader can see the assistant response.
            if (i % 2) {
              transcriptSamples++;
              const answer = cells[0]?.querySelector(".session-body-deferred p:last-child, .messages .msg:last-child");
              const rect = answer?.getBoundingClientRect();
              if (rect && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight &&
                  ["Recent answer " + i, "Complete answer " + i].includes(answer?.textContent?.trim() ?? "")) replies++;
            }
            if (cells.length === 2 && Array.from(cells).every((cell, j) => {
              // Every other live Codex row lacks a prompt. It must
              // show its own streamed reply without opening a file.
              const prompt = !j && i % 4 === 0 ? "update " + i + "!"
                : (j ? "Terminal" : "Review") + " project " + i;
              const preview = cell.querySelector(".session-body-deferred");
              if (!preview) return !!cell.querySelector(j ? ".xterm" : ".messages .msg");
              return preview.textContent?.includes(prompt) && !preview.textContent.includes("command output")
                && preview.clientHeight > 0;
            })) populated++;
          }
        }
        return { gaps, sampled, populated, transcriptSamples, replies };
      });
      const checklist = page.locator('[data-note-id="paper-0"] .sticky-body');
      const readingPosition = await checklist.evaluate(async el => {
        el.scrollTop = Math.floor(el.scrollHeight / 2);
        await new Promise(resolve => requestAnimationFrame(resolve));
        return el.scrollTop;
      });
      assert(readingPosition > 400, "The checklist did not scroll inside its paper");
      const down = await scroll(22);
      const landed = await rows.nth(22).evaluate(el => ({
        top: el.getBoundingClientRect().top, y: scrollY, height: innerHeight,
      }));
      assert(Math.abs(landed.top) < landed.height / 2, JSON.stringify(landed));
      await ready(22);
      await rememberView(22);
      // The next unindexed row should have text waiting before we
      // reach it, without mounting xterm or starting a full file read.
      const coldRow = rows.nth(23);
      assert((await coldRow.evaluate(el => el.getBoundingClientRect().top - innerHeight)) > 300);
      await coldRow.getByText("Cold reply").waitFor({ timeout: 3000 });
      assert.equal(coldRequested, false);
      assert.equal(await coldRow.locator(".xterm").count(), 0);
      assert.deepEqual(previews, ["/project/23/claude.jsonl"]);
      // An index entry may be the first prompt from a week-old log.
      // Verify an answer is already present before landing, not just text.
      await rows.nth(19).getByText("Recent answer 19").waitFor({ timeout: 3000 });
      assert(!requested.has(19));
      const up = await scroll(0);
      await ready(0);
      await rememberView(0);
      assert.equal(await checklist.evaluate(el => el.scrollTop), readingPosition,
        "Returning to the first row lost the reading position inside the note");
      // Cell 9 is column 1, row 2 on the 4x4 sheet. Check the actual
      // image crop, including whether the offscreen asset decodes.
      const stickers = page.locator(".sticky-emoji-sticker-img");
      assert.equal(await stickers.count(), 38);
      const sticker = page.locator('[data-note-id="paper-35"] .sticky-emoji-sticker-img');
      const crop = await sticker.evaluate(async el => {
        const image = el.querySelector("img");
        if (!image) return null;
        await image.decode();
        const { clientWidth: w, clientHeight: h } = el;
        return [image.decoding, getComputedStyle(el).overflow,
          image.offsetWidth / w, image.offsetHeight / h,
          image.offsetLeft / w, image.offsetTop / h];
      });
      assert.deepEqual(crop, ["async", "clip", 4, 4, -1, -2]);
      const gaps = [...down.gaps, ...up.gaps].sort((a, b) => a - b);
      const opened = await rows.evaluateAll(rows =>
        rows.flatMap((row, i) => row.querySelector(".xterm") ? [i] : []),
      );
      console.info("Mixed scroll", { sampled: down.sampled + up.sampled, populated: down.populated + up.populated,
        transcriptSamples: down.transcriptSamples + up.transcriptSamples, replies: down.replies + up.replies,
        opened, batches, requested: [...requested], p95: gaps[Math.floor(gaps.length * 0.95)], max: gaps.at(-1) });
      for (const trip of [down, up]) {
        assert(trip.sampled > 0);
        assert(trip.transcriptSamples > 0 && trip.replies > 0, "No assistant reply was visible during motion");
        assert.equal(trip.populated, trip.sampled, "A passing session displayed an empty body");
      }
      assert(tick > 0);
      assert.equal(await rows.count(), 25);
      assert.equal(await page.locator(".session-col").count(), 50);
      // Include the 300px overscan adjacent to the start and the stop.
      assert.deepEqual(opened.filter(i => i > 1 && Math.abs(i - 22) > 1), []);
      const passing = [...requested].filter(i => i > 1 && Math.abs(i - 22) > 1);
      assert.equal(await rows.first().evaluate(el => Math.round(el.getBoundingClientRect().top)), 0);
      await waitForCondition(() => sockets.size === 25, "Lost a terminal while scrolling");

      // Editing a tall checklist should not move the next session by
      // thousands of pixels or open terminals while the caret settles.
      const paper = page.locator('[data-note-id="paper-0"]');
      const rowTop = () => rows.nth(1).evaluate(el => el.getBoundingClientRect().top + scrollY);
      const before = await rowTop();
      await paper.dispatchEvent("dblclick");
      const editor = paper.locator("textarea");
      await editor.waitFor();
      const position = await editor.evaluate((el: HTMLTextAreaElement) => ({
        height: el.clientHeight, remaining: el.scrollHeight - el.scrollTop - el.clientHeight,
        atEnd: el.selectionStart === el.value.length,
      }));
      assert(position.height <= 400 && position.height > 100, JSON.stringify(position));
      assert(position.atEnd && Math.abs(position.remaining) <= 1, JSON.stringify(position));
      await page.keyboard.type("Added detail");
      await page.keyboard.press("Shift+Enter");
      await page.keyboard.type("Keep the last line visible while the draft wraps onto several more lines.");
      await page.keyboard.press("Shift+Enter");
      const remaining = await editor.evaluate(async el => {
        await new Promise(resolve => requestAnimationFrame(resolve));
        return el.scrollHeight - el.scrollTop - el.clientHeight;
      });
      console.info("Distance below the last caret", remaining);
      assert(Math.abs(remaining) <= 1, "The end of the draft scrolled out of view");
      assert(Math.abs(await rowTop() - before) < 150);
      assert.equal(await editor.evaluate(el => document.activeElement === el), true);
      await page.keyboard.press("Escape");
      await editor.waitFor({ state: "detached" });
      assert.equal(await checklist.evaluate(el => el.scrollTop), readingPosition,
        "Cancelling the edit lost the checklist reading position");
      assert.deepEqual(await rows.evaluateAll(items =>
        items.flatMap((row, i) => row.querySelector(".xterm") ? [i] : []),
      ), opened);

      // A jump that lands must hydrate the Claude transcript immediately.
      await rows.nth(11).evaluate(el => el.scrollIntoView({ block: "start" }));
      await ready(11);
      await rememberView(11);
      await rows.nth(11).locator(".messages").getByText("Complete answer 11", { exact: true }).first().waitFor();
      assert(requested.has(11));
      // Keep moving through another row at reading speed. Check the
      // actual transcript before stopping, independently of its preview.
      const duringMotion = await rows.nth(13).evaluate(async row => {
        const y = row.getBoundingClientRect().top + scrollY;
        for (let distance = 1150; distance > 0; distance -= 16) {
          window.scrollTo(0, y - distance);
          await new Promise(resolve => requestAnimationFrame(resolve));
          if (distance < innerHeight - 200 &&
              row.querySelector(".messages")?.textContent?.includes("Complete answer 13")) return distance;
        }
        return 0;
      });
      console.info("Transcript visible with pixels to go", duringMotion);
      assert(duringMotion > 0, "Transcript only hydrated after the reader stopped");
      assert.deepEqual(passing, [], "Fetched transcripts for rows crossed in a fling");
      // Re-enter the preview range several rows ahead of the stop.
      // A cold disk read can take hundreds of milliseconds under load.
      await rows.nth(17).evaluate(el => el.scrollIntoView({ block: "start" }));
      await waitForCondition(() => previews.length === 2, "Preview still cold six rows ahead");
      assert.equal(coldRequested, false);
      assert.equal(await coldRow.locator(".xterm").count(), 0);
      // No index and no retained session. Keep the bounded preview
      // visible through a delayed full read, without inventing history.
      try {
        const landing = await coldRow.evaluate(async el => {
          const start = performance.now();
          el.scrollIntoView({ block: "start" });
          const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
          await frame();
          const answer = el.querySelector(".session-body-deferred p:last-child");
          const rect = answer?.getBoundingClientRect();
          const visible = !!rect && rect.top < innerHeight && rect.bottom > 0 &&
            rect.height > 0 && answer?.textContent === "Cold reply";
          const firstFrame = performance.now() - start;
          await frame();
          return { visible, firstFrame, nextFrame: performance.now() - start };
        });
        console.info("Cold landing in page", landing);
        assert(landing.visible, "Returning to the cold transcript missed the first frame");
        const preview = coldRow.locator(".session-body-deferred").first();
        await preview.getByText("Cold reply").waitFor({ timeout: 3000 });
        await waitForCondition(() => coldRequested, "Missing cold transcript request");
        await coldRow.getByRole("status").filter({ hasText: /loading session/i }).waitFor({ timeout: 2000 });
        assert((await preview.innerText()).includes("Cold prompt"));
        assert.deepEqual(previews, ["/project/23/claude.jsonl", "/project/23/claude.jsonl"],
          "Returning to the row must request a fresh preview");
        refresh.resolve();
        await preview.getByText("Updated reply").waitFor({ timeout: 3000 });
        assert(!(await preview.innerText()).includes("Cold reply"));
        assert.equal(await coldRow.locator(".messages .msg").count(), 0);
      } finally {
        refresh.resolve();
        cold.resolve();
      }
      await ready(23);
      assert.equal(await coldRow.locator(".session-body-deferred").count(), 0);
      assert.equal(await coldRow.getByRole("status").filter({ hasText: /loading session/i }).count(), 0);
      assert((await coldRow.locator(".messages").first().innerText()).includes("Complete answer 23"));
      assert(!(await coldRow.innerText()).includes("Cold reply"));
      assert(!(await coldRow.innerText()).includes("Updated reply"));
      // WebKit can retain the initial list even after repeated collection.
      // Watch for growth across remounts, including returning to row zero.
      await waitForCondition(async () => {
        await page.requestGC();
        return views.evaluate(refs => {
          const retained = refs.filter(ref => ref.deref());
          return refs.length === 4 && retained.length <= 1 && !retained[0]?.deref()?.isConnected;
        });
      }, "Unmounted transcripts accumulated across return trips");
      await views.dispose();
      assert.deepEqual(pageErrors, []);
    } finally {
      clearInterval(timer);
      await page.close();
    }
  }, 360_000);

  test("an offscreen shell receives program status before mounting a renderer", async () => {
    const page = await browser.newPage();
    let holdSocket: WebSocketRoute | undefined;
    const sendStatus = (socket: WebSocketRoute) => socket.send(JSON.stringify({
      type: "state", programStatus: { id: "", state: "blocked", kind: "auth" },
      working: false, awaitingInput: true,
    }));
    try {
      await page.routeWebSocket("**/api/terminals/test-terminal/io", (socket) => {
        if (holdSocket) {
          sendStatus(socket);
          return;
        }
        socket.onMessage(message => {
          if (typeof message !== "string") return;
          const value = JSON.parse(message);
          if (value.type !== "visibility") return;
          assert.deepEqual(value, { type: "visibility", visible: false, drain: true });
          holdSocket = socket;
          holdSocket.send(JSON.stringify({ type: "state", programStatus: { id: "", state: "working" }, working: true, awaitingInput: false }));
        });
      });
      await page.goto(`${origin}/test/browser/session-view-lifecycle.html?terminal=new-shell&offscreen-terminal&recovery`, { waitUntil: "networkidle" });
      const stage = page.locator(".session-lifecycle-stage");
      await waitForCondition(async () => await stage.getAttribute("data-working") === "true", "The offscreen terminal did not publish its working state");
      assert.equal(await page.locator(".xterm").count(), 0);
      sendStatus(holdSocket!);
      const chip = page.getByText("Sign-in needed", { exact: true });
      await chip.waitFor({ state: "attached" });
      assert.equal(await stage.getAttribute("data-working"), "false");
      await stage.evaluate(el => { el.style.transform = ""; });
      await page.locator(".xterm").waitFor();
      await chip.waitFor();
    } finally {
      await page.close();
    }
  }, 30_000);

  for (const terminalType of ["claude", "new-claude"]) {
    test(`returning to a ${terminalType === "claude" ? "resumed" : "new"} Claude terminal preserves its screen and socket`, async () => {
      const page = await browser.newPage({ viewport: { width: 900, height: 680 } });
      const sockets: WebSocketRoute[] = [];
      try {
        await page.addInitScript(() => {
          const getContext = HTMLCanvasElement.prototype.getContext;
          HTMLCanvasElement.prototype.getContext = function (mode: string, ...options: unknown[]) {
            if (mode === "webgl2" || mode === "webgl") return null;
            return Reflect.apply(getContext, this, [mode, ...options]);
          } as typeof getContext;
        });
        await page.routeWebSocket("**/api/terminals/test-terminal/io", socket => {
          sockets.push(socket);
          if (sockets.length === 1) socket.send(Buffer.from("Original terminal line\r\n"));
        });
        await page.goto(`${origin}/test/browser/session-view-lifecycle.html?terminal=${terminalType}&recovery&lanes`);
        const terminal = page.locator(".xterm");
        await terminal.getByText("Original terminal line", { exact: false }).first().waitFor({ timeout: 5000 });
        const originalHost = await terminal.elementHandle();
        const visibility: boolean[] = [];
        sockets[0]!.onMessage(message => {
          if (typeof message !== "string") return;
          const frame = JSON.parse(message);
          if (frame.type === "visibility") visibility.push(frame.visible);
        });
        await page.getByRole("button", { name: "Neighbor lane" }).click();
        await waitForCondition(async () => await page.locator(".sessions-strip").evaluate(el => el.scrollLeft > 800), "Terminal did not leave the viewport");
        await waitForCondition(async () => visibility.includes(false) || sockets.length > 1, "The terminal never transitioned offscreen");
        assert.equal(sockets.length, 1, "A visibility change replaced the terminal subscriber");
        sockets[0]!.send(Buffer.from("Output while offscreen\r\n"));
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await terminal.getByText("Output while offscreen", { exact: false }).count(), 0);
        await page.getByRole("button", { name: "Session lane" }).click();
        await terminal.getByText("Output while offscreen", { exact: false }).first().waitFor({ timeout: 5000 });
        assert.equal(await terminal.evaluate((el, original) => el === original, originalHost), true);
        assert.equal(await terminal.getByText("Original terminal line", { exact: false }).first().isVisible(), true);
        assert.equal(sockets.length, 1, "Reveal replayed the terminal over a new connection");
      } finally { await page.close(); }
    }, 30000);
  }

  test("the dock backdrop covers expanded labels without measuring every row", async () => {
    const page = await browser.newPage({ viewport: { width: 900, height: 440 }, reducedMotion: "no-preference" });
    try {
      await page.goto(`${origin}/test/browser/session-view-lifecycle.html?dock-probe&dense`);
      const dock = page.locator(".dock-scroll");
      const row = dock.locator(".agent-shell").first();
      await row.waitFor();
      const label = row.locator(".dock-label");
      const backdrop = page.locator(".dock-backdrop");
      assert.equal(await backdrop.isVisible(), false);
      await dock.locator("[data-dock-row-offscreen]").first().waitFor({ state: "attached" });
      const dot = await row.locator(".dock-dot-inner").boundingBox();
      assert(dot);
      const point = { x: dot.x + dot.width / 2, y: dot.y + dot.height / 2 };
      const passesThrough = () => page.evaluate(({ x, y }) =>
        !document.elementFromPoint(x + 65, y)?.closest(".session-dock"), point);
      assert(await passesThrough(), "Collapsed labels covered the dashboard");
      const spinners = await dock.locator(".agent-codex .dock-dot-spinner").evaluateAll(nodes =>
        nodes.slice(0, 3).map(node => getComputedStyle(node).animationName !== "none"));
      assert.deepEqual(spinners, [true, true, false], "Only working and terminal-active dots should spin");
      await dock.evaluate(el => {
        let reads = 0, reveals = 0, labelTransitions = 0;
        const widths = new Set([el.clientWidth]);
        const times: Array<{ readable: number; settled: number }> = [];
        const label = el.querySelector<HTMLElement>(".agent-shell .dock-label")!;
        new ResizeObserver(() => widths.add(el.clientWidth)).observe(el);
        el.addEventListener("pointerenter", () => {
          const start = performance.now();
          let readable: number | undefined;
          function sample() {
            const title = label.querySelector(".dock-label-title")!;
            const rect = title.getBoundingClientRect();
            if (getComputedStyle(label).opacity === "1" && rect.width &&
                title.contains(document.elementFromPoint(rect.right - 1, rect.top + rect.height / 2))) {
              readable ??= Math.round(performance.now() - start);
            }
            if (readable !== undefined && !el.getAnimations().some(a => a.playState === "running")) {
              times.push({ readable, settled: Math.round(performance.now() - start) });
            } else requestAnimationFrame(sample);
          }
          requestAnimationFrame(sample);
        });
        for (const dot of el.querySelectorAll(".dock-dot")) {
          const measure = dot.getBoundingClientRect.bind(dot);
          dot.getBoundingClientRect = () => {
            reads++;
            return measure();
          };
        }
        el.addEventListener("animationstart", ev => {
          if (ev.target === el) reveals++;
        });
        el.addEventListener("transitionrun", ev => {
          if (ev.target instanceof Element && ev.target.matches(".dock-label")) labelTransitions++;
        });
        Object.defineProperty(el, "dockStats", { get: () => ({ reads, reveals, labelTransitions, widths: [...widths], times }) });
      });
      for (let i = 0; i < 4; i++) {
        await page.mouse.move(point.x, point.y);
        await page.waitForFunction(count =>
          Reflect.get(document.querySelector(".dock-scroll")!, "dockStats").times.length === count,
          i + 1);
        if (i < 3) {
          await page.mouse.move(890, 400);
          await backdrop.waitFor({ state: "hidden" });
          assert(await passesThrough(), "Invisible rows intercepted a click after closing");
        }
      }
      const { reads, reveals, labelTransitions, widths, times } = await dock.evaluate(el => Reflect.get(el, "dockStats"));
      const surface = await backdrop.boundingBox();
      const box = await label.boundingBox();
      assert(surface && box);
      console.info("Dock expansion", JSON.stringify({ reads, reveals, labelTransitions, times, widths, height: surface.height }));
      assert(surface.height <= 450, "Backdrop should fit the viewport even in a long dock");
      assert(surface.x + surface.width >= box.x + box.width);
      assert(await label.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(rect.right - 2, rect.top + rect.height / 2));
      }), "Expanded label should accept clicks");
      assert.equal(reads, 0, "Opening labels measured a row with no preview");
      assert.equal(reveals, 4, "Expected one reveal per opening");
      assert.equal(labelTransitions, 0, "Opening the dock started a transition per row");
      await page.mouse.move(890, 400);
      await backdrop.waitFor({ state: "hidden" });
      assert(await passesThrough(), "Collapsed dock kept covering the dashboard");
      assert.equal(widths.length, 1, "Hover changed the size of the whole scrollport");
      await row.focus();
      await backdrop.waitFor({ state: "visible" });
      await waitForCondition(() => label.evaluate(el => getComputedStyle(el).opacity === "1"),
        "Keyboard focus did not reveal the label");
      await label.click();
      await backdrop.waitFor({ state: "hidden" });
      assert(await passesThrough(), "Picking a session left an invisible layer over the dashboard");
    } finally { await page.close(); }
  }, 30000);

  test("dock preview measures the settled row and follows focus without a second reveal", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 800 }, reducedMotion: "reduce" });
    try {
      await page.route("**/api/**", route => {
        const url = new URL(route.request().url());
        const text = url.searchParams.get("source");
        return route.fulfill({ json: url.pathname === "/api/session"
          ? { messages: [{ role: "assistant", blocks: [{ type: "text", text }] }] }
          : {} });
      });
      await page.goto(`${origin}/test/browser/session-view-lifecycle.html?dock-probe&dense`);
      const dock = page.locator(".dock-scroll");
      const rows = dock.locator(".agent-codex");
      const target = rows.nth(8);
      await target.waitFor();
      const measured = await target.evaluate((button: HTMLElement) => {
        const scroller = button.closest(".dock-scroll")!;
        const rect = button.getBoundingClientRect.bind(button);
        let reads = 0;
        button.getBoundingClientRect = () => { reads++; return rect(); };
        button.focus();
        scroller.scrollTop = 90;
        return { reads, animations: scroller.getAnimations().length, center: rect().top + rect().height / 2 };
      });
      assert.equal(measured.reads, 0, "Focusing a row forced layout before the preview was due");
      assert.equal(measured.animations, 0, "Reduced motion still animated the reveal");
      const preview = page.locator(".dock-preview");
      await preview.getByText("/project/session-13.jsonl").waitFor();
      await waitForCondition(() => preview.evaluate((el, center) => {
        const r = el.getBoundingClientRect();
        return Math.abs(r.top + r.height / 2 - center) < 2;
      }, measured.center), "Preview did not follow the scrolled row");
      await rows.nth(9).focus();
      await preview.getByText("/project/session-14.jsonl").waitFor();
      await page.keyboard.press("Enter");
      await preview.waitFor({ state: "detached" });
      await page.locator(".dock-backdrop").waitFor({ state: "hidden" });
      const reopened = await target.evaluate(async (button: HTMLElement) => {
        button.focus();
        await new Promise(requestAnimationFrame);
        button.click();
        await Promise.resolve();
        const label = button.querySelector(".dock-label")!;
        const closed = getComputedStyle(label).opacity === "0";
        button.focus();
        await new Promise(requestAnimationFrame);
        return { closed, reopened: getComputedStyle(label).opacity === "1" };
      });
      assert.deepEqual(reopened, { closed: true, reopened: true }, "A new focus must not wait for the pick cooldown");
    } finally { await page.close(); }
  }, 30000);

  test("a long dock keeps the same scroll range and animates the rows in view", async () => {
    const page = await browser.newPage({ viewport: { width: 900, height: 440 } });
    try {
      await page.goto(`${origin}/test/browser/session-view-lifecycle.html?dock-probe`);
      const dock = page.locator(".dock-scroll");
      const read = () => dock.evaluate(el => {
        const box = el.getBoundingClientRect();
        const rows = Array.from(el.querySelectorAll(".dock-dot.agent-shell"));
        const animated = (row: Element) => getComputedStyle(row.querySelector(".dock-dot-inner")!).animationName !== "none";
        const glyphs = Array.from(el.querySelectorAll(".dirty-glyph"));
        const visible = (row: Element) => {
          const rect = row.getBoundingClientRect();
          return rect.bottom > box.top && rect.top < box.bottom;
        };
        return {
          rows: rows.length, height: el.scrollHeight,
          visibleAnimated: rows.filter(row => visible(row) && animated(row)).length,
          offscreenAnimated: rows.filter(row => !visible(row) && animated(row)).length,
          visibleWaves: glyphs.filter(glyph => visible(glyph) && glyph.querySelector("animate")).length,
          offscreenWaves: glyphs.filter(glyph => !visible(glyph) && glyph.querySelector("animate")).length,
          lastAnimated: animated(rows.at(-1)!),
        };
      });
      await dock.locator(".agent-shell").last().waitFor({ state: "attached" });
      await waitForCondition(async () => {
        const before = await read();
        return before.visibleAnimated > 0 && before.visibleWaves > 0 &&
          before.offscreenAnimated === 0 && before.offscreenWaves === 0 && !before.lastAnimated;
      }, "Clipped dock rows continue animating, or visible activity disappeared");
      const initial = await read();
      await dock.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await waitForCondition(async () => (await read()).lastAnimated, "The last row did not resume its activity animation on reveal");
      const scrolled = await read();
      assert.equal(scrolled.height, initial.height);
      assert.equal(scrolled.rows, 60);
      assert(scrolled.visibleWaves > 0);
    } finally { await page.close(); }
  }, 30000);

  test("a terminal shown visually stays attached; failed Stop preserves it and successful Stop clears it", async () => {
    terminalStopCalls = 0;
    terminalStopStatus = 502;
    const currentPage = await browser.newPage();
    try {
      await currentPage.goto(`${origin}/test/browser/session-view-lifecycle.html?terminal=1`, { waitUntil: "networkidle" });
      await currentPage.getByRole("button", { name: "Session menu", exact: true }).click();
      await currentPage.getByText("View as", { exact: true }).hover();
      await currentPage.getByText("Visual", { exact: true }).click();
      assert.equal(await currentPage.locator(".composer").count(), 0);
      const stop = currentPage.getByRole("button", { name: "Stop Session", exact: true });
      await stop.click();
      await waitForCondition(async () => terminalStopCalls === 1, "Stop did not address the attached terminal");
      await stop.waitFor();
      assert.equal(await currentPage.locator("main").getAttribute("data-stopped"), "false");
      terminalStopStatus = 200;
      await stop.click();
      await waitForCondition(async () => await currentPage.locator("main").getAttribute("data-stopped") === "true", "Successful stop retained the terminal attachment");
      assert.equal(terminalStopCalls, 2);
      await currentPage.getByRole("button", { name: "Resume", exact: true }).waitFor();
    } finally { terminalStopStatus = 200; await currentPage.close(); }
  }, 30000);

  test("switching to terminal transcript clears visual activity and switching back reconnects", async () => {
    const currentPage = await openHarness();
    try {
      emitCodexEvents([{ kind: "notification", method: "turn/started", params: { threadId, turn: { id: "turn-switch" } }, threadId, turnId: "turn-switch", receivedAt: "2026-10-08T00:00:00Z" }]);
      await waitForCondition(async () => await currentPage.locator("main").getAttribute("data-working") === "true", "Visual turn did not become active");
      await currentPage.getByRole("button", { name: "Session menu", exact: true }).click();
      await currentPage.getByText("View as", { exact: true }).hover();
      await currentPage.getByText("Terminal", { exact: true }).click();
      await waitForCondition(async () => await currentPage.locator("main").getAttribute("data-working") === "false", "Terminal transcript retained visual activity");
      assert.equal(await currentPage.locator(".composer").count(), 0);
      await currentPage.getByRole("button", { name: "Session menu", exact: true }).click();
      await currentPage.getByText("View as", { exact: true }).hover();
      await currentPage.getByText("Visual", { exact: true }).click();
      await waitForCondition(async () => eventClients.size > 0, "Visual event subscription did not resume");
    } finally { await currentPage.close(); }
  }, 30000);

  test("Stop interrupts a running visual session and leaves it stopped until Resume", async () => {
    const currentPage = await openHarness();
    try {
      emitCodexEvents([{ kind: "notification", method: "turn/started", params: { threadId, turn: { id: "turn-stop" } }, threadId, turnId: "turn-stop", receivedAt: "2026-10-08T00:00:00Z" }]);
      await waitForCondition(async () => await currentPage.locator("main").getAttribute("data-working") === "true", "Visual turn did not start");
      await currentPage.getByRole("button", { name: "Stop", exact: true }).click();
      await waitForCondition(async () => await currentPage.locator("main").getAttribute("data-stopped") === "true", "Stop only interrupted the turn without stopping the session");
      assert.equal(await currentPage.locator("main").getAttribute("data-working"), "false");
      await currentPage.getByRole("button", { name: "Resume", exact: true }).click();
      await waitForCondition(async () => await currentPage.locator("main").getAttribute("data-stopped") === "false", "Resume did not restore the visual session");
    } finally { await currentPage.close(); }
  }, 30000);

  test("surfaces a canonical subagent roster and opens the selected child", async () => {
    const currentPage = await openHarness();
    const badge = currentPage.getByRole("button", {
      name: "Show subagents",
    });
    await badge.waitFor();
    assert((await badge.textContent()).includes("Subagents: 1"));
    await badge.click();
    const pane = currentPage.getByLabel("Codex subagents");
    await pane.getByText("Kierkegaard").waitFor();
    await pane.getByText("gpt-6-astra · high").waitFor();
    await pane
      .getByText("Review the lifecycle layout without changing it.")
      .waitFor();
    emitCodexEvents([{ kind: "notification", method: "item/completed", threadId, turnId: latestTurnId,
      receivedAt: "2026-10-08T00:00:09Z", params: { item: {
        id: "latest-subagent-settings", type: "subAgentActivity", kind: "interacted", agentThreadId: "child-layout-review",
        agentPath: "/root/layout_review", model: "gpt-6.1-sol", reasoningEffort: "medium",
      } } }]);
    await pane.getByText("gpt-6.1-sol · medium").waitFor();
    await pane.locator(".composer-panel-item").click();
    assert.equal(await currentPage.locator("[data-opened-subagent]").textContent(), "child-layout-review");
    assert.partialDeepStrictEqual(JSON.parse((await currentPage.locator("[data-opened-subagent-context]").textContent())!), {
      sourceKind: "app-server",
      subagent: { id: "child-layout-review", task: "Review the lifecycle layout without changing it.", model: "gpt-6.1-sol", effort: "medium" },
    });
    assert.equal(await currentPage.locator(".messages").getByText("child-layout-review").count(), 0);
    emitCodexEvents([{
      kind: "notification",
      method: "item/completed",
      threadId,
      turnId: "latest-turn",
      receivedAt: "2026-10-08T00:00:10Z",
      params: {
        item: {
          id: "latest-subagent-completed",
          type: "subAgentActivity",
          kind: "completed",
          agentThreadId: "child-layout-review",
          agentPath: "/root/layout_review",
        },
      },
    }]);
    await waitForCondition(
      async () => await currentPage.getByRole("button", { name: /subagents/i }).count() === 0,
      "Completed subagent remained in the composer badge",
    );
    emitCodexEvents([{ kind: "notification", method: "item/completed", threadId, turnId: latestTurnId,
      receivedAt: "2026-10-08T00:00:11Z", params: { item: { id: "late-subagent-wait", type: "dynamicToolCall",
        tool: "wait_agent", arguments: { agent_id: "child-layout-review" }, result: { status: {}, timed_out: true },
      } } }, { kind: "notification", method: "item/completed", threadId, turnId: latestTurnId,
      receivedAt: "2026-10-08T00:00:12Z", params: { item: { id: "after-late-wait", type: "agentMessage", text: "Late wait observed." } } }]);
    await currentPage.locator(".messages").getByText("Late wait observed.", { exact: true }).waitFor();
    assert.equal(await currentPage.getByRole("button", { name: /subagents/i }).count(), 0);
    emitCodexEvents([{ kind: "notification", method: "item/completed", threadId, turnId: latestTurnId,
      receivedAt: "2026-10-08T00:00:13Z", params: { item: { id: "subagent-restarted", type: "subAgentActivity", kind: "started",
        agentThreadId: "child-layout-review", agentPath: "/root/layout_review",
      } } }]);
    await currentPage.getByRole("button", { name: "Show subagents" }).waitFor();
    assert((await currentPage.getByRole("button", { name: "Show subagents" }).textContent()).includes("Subagents: 1"));
    assert((await currentPage.locator(".messages .work-subagent-badge").count()) > 0);
    await currentPage.close();
  }, 30_000);

  test("keeps earlier subagents in the roster when their turn is outside the virtual window", async () => {
    historicalSubagentOnly = true;
    historicalTurnCount = 250;
    let currentPage: Page | undefined;
    try {
      currentPage = await openHarness();
      assert.equal(await currentPage.locator(".messages .work-subagent-badge").count(), 0);
      await currentPage.getByRole("button", { name: "Show subagents" }).click();
      const panel = currentPage.getByLabel("Codex subagents");
      await panel.getByText("Review the lifecycle layout without changing it.").waitFor();
      assert.equal(await panel.locator(".composer-panel-item").count(), 1);
    } finally {
      historicalSubagentOnly = false;
      historicalTurnCount = 18;
      await currentPage?.close();
    }
  }, 30_000);

  test("shows the same-source parent task in the child view without inserting a history message", async () => {
    const currentPage = await openHarness({ query: "parent-task" });
    try {
      const context = currentPage.locator(".context-update").filter({ hasText: "Task from parent" });
      await context.waitFor();
      assert.equal(await context.locator("strong").textContent(), "the entire renderer");
      assert((await context.textContent()).includes("Preserve scrolling and subscriptions."));
      await currentPage.getByRole("button", { name: "Switch session" }).click();
      await waitForCondition(async () => await context.count() === 0, "Parent context leaked to another session");
    } finally { await currentPage.close(); }
  }, 30_000);

  test("queue and subagents share the composer panel and item system", async () => {
    const currentPage = await openHarness();
    await currentPage
      .getByRole("button", { name: "Show subagents" })
      .click();
    const subagentPanel = currentPage.getByLabel("Codex subagents");
    await subagentPanel.waitFor();
    assert.equal(await subagentPanel.getAttribute("data-composer-panel"), "subagents");
    const subagentItem = subagentPanel.locator(".composer-panel-item");
    await subagentItem.waitFor();
    const sharedCardStyles = async (locator: typeof subagentItem) =>
      locator.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          borderRadius: style.borderRadius,
          background: style.backgroundColor,
          padding: style.padding,
        };
      });
    const subagentCardStyles = await sharedCardStyles(subagentItem);
    await currentPage
      .getByRole("button", { name: "Collapse subagents" })
      .click();

    emitCodexEvents([
      {
        kind: "notification",
        method: "turn/started",
        params: { threadId, turn: { id: "turn-queue" } },
        threadId,
        turnId: "turn-queue",
        receivedAt: "2026-10-07T10:00:00.000Z",
      },
    ]);
    const composer = currentPage.locator(".composer-input");
    await composer.fill("Run the focused queue regression next");
    await currentPage
      .getByRole("button", { name: "Queue Codex message" })
      .click();
    const queueBadge = currentPage.getByRole("button", {
      name: "Show queued messages",
    });
    await queueBadge.waitFor();
    await queueBadge.click();

    const queuePanel = currentPage.getByLabel("Queued Codex messages");
    assert.equal(await queuePanel.getAttribute("data-composer-panel"), "queue");
    const queueItem = queuePanel.locator(".composer-panel-item");
    await queueItem.waitFor();
    await queueItem.getByText("Next", { exact: true }).waitFor();
    await queueItem
      .getByText("Run the focused queue regression next")
      .waitFor();

    assert.deepEqual(await sharedCardStyles(queueItem), subagentCardStyles);
    await currentPage.close();
  }, 30_000);

  test("clears a transient connection warning after app-server output resumes", async () => {
    const currentPage = await openHarness();
    const reconnecting = "Connection lost; reconnecting to Codex.";
    emitCodexEvents([
      {
        kind: "notification",
        method: "error",
        params: {
          threadId,
          turnId: latestTurnId,
          message: reconnecting,
          willRetry: true,
        },
        threadId,
        turnId: latestTurnId,
        receivedAt: "2026-10-07T10:00:00.000Z",
      },
    ]);

    const warningBadge = currentPage.getByRole("button", {
      name: "Show warnings",
    });
    await warningBadge.waitFor();
    await warningBadge.click();
    await currentPage.getByLabel("Codex warnings").getByText(reconnecting).waitFor();

    emitCodexEvents([
      {
        kind: "notification",
        method: "item/completed",
        params: {
          threadId,
          turnId: latestTurnId,
          item: {
            id: "answer-after-reconnect",
            type: "agentMessage",
            text: "The response continued after reconnecting.",
          },
        },
        threadId,
        turnId: latestTurnId,
        receivedAt: "2026-10-07T10:00:01.000Z",
      },
    ]);

    await currentPage
      .getByText("The response continued after reconnecting.")
      .waitFor();
    await waitForCondition(
      async () =>
        (await currentPage.getByRole("button", { name: "Show warnings" }).count()) === 0 &&
        (await currentPage.getByText(reconnecting).count()) === 0,
      "Recovered app-server warning remained visible",
    );
    await currentPage.close();
  }, 30_000);

  test("native scrolling and the follow handle resume following at the exact bottom", async () => {
    const currentPage = await openHarness();
    await currentPage
      .locator(".session-lifecycle-stage")
      .evaluate((element) => {
        (element as HTMLElement).style.height = "320px";
        (element as HTMLElement).style.setProperty(
          "--session-body-min-height",
          "12rem",
        );
      });
    const messages = currentPage.locator(".messages");
    const followHandle = currentPage.locator(".session-tail-follow");
    emitCodexEvents([
      {
        kind: "notification",
        method: "turn/started",
        params: { threadId, turn: { id: latestTurnId } },
        threadId,
        turnId: latestTurnId,
        receivedAt: "2026-10-07T09:59:59.000Z",
      },
    ]);
    await currentPage.locator(".work-foldout-live").waitFor();
    emitCodexEvents(
      Array.from({ length: 12 }, (_, index) => ({
        kind: "notification",
        method: "item/completed",
        params: {
          threadId,
          turnId: latestTurnId,
          item: {
            id: `follow-command-${index}`,
            type: "commandExecution",
            command: `/bin/zsh -lc 'echo ${index}'`,
            status: "completed",
            aggregatedOutput: `${index}\n`,
          },
        },
        threadId,
        turnId: latestTurnId,
        receivedAt: "2026-10-07T09:59:59.000Z",
      })),
    );
    await currentPage.waitForTimeout(150);
    const actionGroup = currentPage
      .locator(".work-foldout-live .work-action-group")
      .last();
    if ((await actionGroup.getAttribute("open")) === null) {
      await actionGroup.locator(":scope > summary").click();
    }
    await currentPage.waitForTimeout(150);
    const liveBody = currentPage.locator(
      ".work-foldout-live > .work-foldout-body",
    );
    await currentPage.locator(".session").evaluate(el => {
      (el as HTMLElement).style.maxHeight = "none";
    });
    const compactHeight = await liveBody.evaluate(el => el.clientHeight);
    await currentPage.locator(".session-lifecycle-stage").evaluate(el => {
      (el as HTMLElement).style.height = "900px";
    });
    await currentPage.waitForTimeout(150);
    const expandedHeight = await liveBody.evaluate(el => el.clientHeight);
    assert(expandedHeight > compactHeight + 100,
      `Live work should expand when the transcript gains available height (${compactHeight} → ${expandedHeight})`);
    await currentPage.locator(".session-lifecycle-stage").evaluate(el => {
      (el as HTMLElement).style.height = "320px";
    });
    await currentPage.waitForTimeout(150);
    assert((await liveBody.evaluate(
        (element) => element.scrollHeight - element.clientHeight,
      )) > 0);
    const scrollAway = () => messages.evaluate((element) => {
      element.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, deltaY: -100 }),
      );
      element.scrollTop = element.scrollHeight - element.clientHeight - 40;
      element.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    const tailDistance = (scrollport = messages) =>
      scrollport.evaluate(
        (element) =>
          element.scrollHeight - element.clientHeight - element.scrollTop,
      );
    const follows = async () =>
      (await followHandle.getAttribute("aria-label")) === "Following latest transcript messages";
    await scrollAway();
    assert.equal(await follows(), false);
    await followHandle.click();
    await waitForCondition(follows, "The follow handle did not resume following");
    assert((await tailDistance()) <= 1);
    assert((await tailDistance(liveBody)) <= 1);

    await liveBody.hover({ position: { x: 8, y: 20 } });
    await currentPage.mouse.wheel(0, -80);
    await waitForCondition(async () => await tailDistance(liveBody) > 20,
      "Native upward scrolling did not leave the live-work tail");
    assert.equal(await follows(), false);
    assert((await tailDistance()) <= 1, "The live-work wheel moved the outer transcript");
    await currentPage.mouse.wheel(0, 80);
    await waitForCondition(async () => await tailDistance(liveBody) <= 1 && await follows(),
      "Returning to the live-work tail did not resume following");

    await scrollAway();
    assert.equal(await follows(), false);
    await messages.hover({ position: { x: 4, y: 4 } });
    await currentPage.mouse.wheel(0, 200);
    await waitForCondition(async () => await tailDistance() <= 1,
      "Native downward scrolling did not reach the bottom of the transcript");
    await waitForCondition(follows, "Manual scrolling reached the bottom but did not resume following");

    emitCodexEvents([
      {
        kind: "notification",
        method: "turn/started",
        params: { threadId, turn: { id: "turn-follow" } },
        threadId,
        turnId: "turn-follow",
        receivedAt: "2026-10-07T10:00:00.000Z",
      },
      {
        kind: "notification",
        method: "item/completed",
        params: {
          threadId,
          turnId: "turn-follow",
          item: {
            id: "follow-user",
            type: "userMessage",
            content: [
              { type: "text", text: "Continue following this request" },
            ],
          },
        },
        threadId,
        turnId: "turn-follow",
        receivedAt: "2026-10-07T10:00:01.000Z",
      },
      {
        kind: "notification",
        method: "item/completed",
        params: {
          threadId,
          turnId: "turn-follow",
          item: {
            id: "follow-answer",
            type: "agentMessage",
            text: "The next output is visible at the bottom.",
          },
        },
        threadId,
        turnId: "turn-follow",
        receivedAt: "2026-10-07T10:00:02.000Z",
      },
    ]);
    await messages
      .getByText("The next output is visible at the bottom.")
      .waitFor();
    await currentPage.waitForTimeout(150);
    assert((await tailDistance()) <= 1);
    assert((await followHandle.getAttribute("class")).includes("active"));
    await currentPage.close();
  }, 30_000);

  test("keeps the completed tail pinned when the viewport shrinks without new output", async () => {
    const currentPage = await openHarness();
    try {
      await completeLatestTurn(currentPage);
      await currentPage.locator(".session-tail-follow").click();
      const distance = () => currentPage.locator(".messages").evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
      await waitForCondition(async () => await distance() <= 1, "Initial tail not reached");
      await currentPage.waitForTimeout(150);
      const previousHeight = await currentPage.locator(".messages").evaluate(el => el.clientHeight);
      await currentPage.locator(".messages").evaluate(el => {
        const height = el.getBoundingClientRect().height;
        (el as HTMLElement).style.flex = "none";
        (el as HTMLElement).style.boxSizing = "border-box";
        (el as HTMLElement).style.height = `${height - 15}px`;
      });
      await waitForCondition(async () => await currentPage.locator(".messages").evaluate(el => el.clientHeight) < previousHeight, "Viewport did not shrink");
      await currentPage.waitForTimeout(100);
      try {
        await waitForCondition(async () => await distance() <= 1, "Viewport resize left followed tail above the end");
      } catch (error) {
        const state = await currentPage.locator(".messages").evaluate(el => ({ top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight }));
        throw new Error(`${String(error)} ${JSON.stringify(state)} ${await currentPage.locator(".session-tail-follow").getAttribute("title")}`);
      }
      // Reflow can also grow content while the viewport itself stays fixed.
      await currentPage.locator(".messages > li").last().evaluate(el => { (el as HTMLElement).style.paddingBottom = "70px"; });
      await waitForCondition(async () => await distance() <= 1, "Late row resize left followed tail above the end");
    } finally { await currentPage.close(); }
  }, 30_000);

  test("keeps following ordinary live rows that arrive across consecutive frames", async () => {
    const currentPage = await openHarness();
    await currentPage
      .locator(".session-lifecycle-stage")
      .evaluate((element) => {
        (element as HTMLElement).style.height = "320px";
        (element as HTMLElement).style.setProperty(
          "--session-body-min-height",
          "12rem",
        );
      });
    await completeLatestTurn(currentPage);

    const messages = currentPage.locator(".messages");
    const followHandle = currentPage.locator(".session-tail-follow");
    await followHandle.click();
    const tailDistance = () =>
      messages.evaluate(
        (element) =>
          element.scrollHeight - element.clientHeight - element.scrollTop,
      );
    await waitForCondition(
      async () => (await tailDistance()) <= 1,
      "Jump to end did not reach the completed session tail",
    ).catch(async error => {
      console.error("failed-follow-geometry", await messages.evaluate(el => ({ top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight, live: el.querySelectorAll(".work-foldout-live").length })), await followHandle.getAttribute("aria-label"));
      await currentPage.screenshot({ path: "/tmp/treetop-follow-failure.png" });
      throw error;
    });

    for (let index = 0; index < 12; index += 1) {
      emitCodexEvents([
        {
          kind: "notification",
          method: "item/completed",
          params: {
            threadId,
            turnId: "ordinary-live-turn",
            item: {
              id: `ordinary-live-answer-${index}`,
              type: "agentMessage",
              text: `Ordinary live answer ${index} arrived while following.`,
            },
          },
          threadId,
          turnId: "ordinary-live-turn",
          receivedAt: `2026-10-07T10:02:${String(index).padStart(2, "0")}.000Z`,
        },
      ]);
    }

    await messages
      .getByText("Ordinary live answer 11 arrived while following.", {
        exact: true,
      })
      .waitFor();
    await currentPage.waitForTimeout(150);
    assert((await tailDistance()) <= 1);
    await currentPage.close();
  }, 30_000);

  test("parent deliveries do not invent an outbound message direction", async () => {
    const currentPage = await openHarness();
    try {
      emitCodexEvents([{ kind: "notification", method: "turn/started", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-14T11:59:59Z", params: { threadId, turn: { id: latestTurnId } } },
        { kind: "notification", method: "item/completed", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-14T12:00:00Z", params: { item: { id: "parent-delivery", type: "userMessage", content: [{ type: "text", text:
          "Message Type: NEW_TASK\nTask name: /root/reviewer\nSender: /root\nPayload:\nPlease review the result." }] } } }]);
      await waitForCondition(async () => (await currentPage.locator(".messages").innerText()).includes("Please review the result."),
        "Parent delivery did not render");
      assert((await currentPage.locator(".messages").innerText()).includes("Parent root"));
      assert.equal(await currentPage.locator('.messages [title="Message to parent root"]').count(), 0);
      const entry = currentPage.locator(".work-entry").filter({ hasText: "Please review the result." }).last();
      await entry.locator(":scope > summary").click();
      const card = entry.locator(".subagent-detail-card");
      await card.waitFor();
      assert.deepEqual(await card.locator(".subagent-detail-label").allTextContents(), ["Input"]);
      assert((await card.innerText()).includes("Please review the result."));
    } finally {
      await currentPage.close();
    }
  }, 30_000);

  test("a refreshed usage item advances the baseline for subsequent live notifications", async () => {
    const usage = (inputTokens: number) => ({ inputTokens, outputTokens: 0, totalTokens: inputTokens });
    const item = (input: number) => ({ id: "refresh-usage", type: "tokenUsage", tokenUsage: { last: usage(input), total: usage(input) } });
    usageHistoryItems = [item(100)];
    const currentPage = await openHarness();
    try {
      const summary = currentPage.locator(".work-foldout > summary").last();
      await waitForCondition(async () => (await summary.innerText()).includes("100 tok"), "Initial history usage did not load");
      emitCodexEvents([{ kind: "notification", method: "turn/started", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-14T12:00:00Z", params: { turn: { id: latestTurnId } } }]);
      usageHistoryItems = [item(200)];
      latestTurnComplete = true;
      const refreshed = currentPage.waitForResponse(response => new URL(response.url()).pathname === "/api/codex-app/thread");
      emitCodexEvents([{ kind: "notification", method: "turn/completed", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-14T12:00:01Z", params: { turn: { id: latestTurnId } } }]);
      await (await refreshed).finished();
      await waitForCondition(async () => (await summary.innerText()).includes("200 tok"), "Refreshed history usage did not render");
      emitCodexEvents([{ kind: "notification", method: "thread/tokenUsage/updated", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-14T12:00:02Z", params: { tokenUsage: { last: usage(250), total: usage(250) } } }]);
      await waitForCondition(async () => (await summary.innerText()).includes("250 tok"), "Final usage for an observed turn did not render after completion");
      assert((await summary.innerText()).includes("250 tok"));
    } finally {
      usageHistoryItems = [];
      latestTurnComplete = false;
      await currentPage.close();
    }
  }, 30_000);

  test("completion reconciliation does not charge overlapping item and thread usage twice", async () => {
    const currentPage = await openHarness();
    try {
      const usage = (inputTokens: number) => ({ inputTokens, outputTokens: 0, totalTokens: inputTokens });
      emitCodexEvents([{ kind: "notification", method: "turn/started", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-14T12:00:00Z", params: { turn: { id: latestTurnId } } },
        { kind: "notification", method: "item/started", threadId, turnId: latestTurnId, receivedAt: "2026-10-14T12:00:01Z",
          params: { item: { id: "usage-lifecycle", type: "tokenUsage", tokenUsage: { last: usage(100), total: usage(100) } } } },
        { kind: "notification", method: "thread/tokenUsage/updated", threadId, turnId: latestTurnId, receivedAt: "2026-10-14T12:00:02Z",
          params: { tokenUsage: { last: usage(150), total: usage(150) } } },
        { kind: "notification", method: "item/completed", threadId, turnId: latestTurnId, receivedAt: "2026-10-14T12:00:03Z",
          params: { item: { id: "usage-lifecycle", type: "tokenUsage", tokenUsage: { last: usage(150), total: usage(150) } } } }]);
      const summary = currentPage.locator(".work-foldout > summary").last();
      await waitForCondition(async () => (await summary.innerText()).includes("150 tok"), "Live usage did not reach 150 tokens");
      usageHistoryItems = [{ id: "usage-lifecycle", type: "tokenUsage", tokenUsage: { last: usage(150), total: usage(150) } }];
      latestTurnComplete = true;
      const reconciled = currentPage.waitForResponse(response => new URL(response.url()).pathname === "/api/codex-app/thread");
      emitCodexEvents([{ kind: "notification", method: "turn/completed", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-14T12:00:04Z", params: { turn: { id: latestTurnId } } }]);
      await (await reconciled).finished();
      await currentPage.waitForTimeout(100);
      assert((await summary.innerText()).includes("150 tok"));
    } finally {
      usageHistoryItems = [];
      latestTurnComplete = false;
      await currentPage.close();
    }
  }, 30_000);

  test("an idle visible session loads child accounting without starting a turn", async () => {
    usageHistoryItems = [{ id: "parent-idle-usage", type: "tokenUsage", tokenUsage: { last: { inputTokens: 100, outputTokens: 0, totalTokens: 100 } } }];
    childUsageHistoryItems = [{ id: "child-idle-usage", type: "tokenUsage", tokenUsage: { last: { inputTokens: 600, outputTokens: 0, totalTokens: 600 } } }];
    const currentPage = await openHarness();
    try {
      await waitForCondition(async () => (await currentPage.locator(".work-foldout > summary").last().innerText()).includes("700 tok"), "Idle session did not load child usage");
    } finally {
      usageHistoryItems = [];
      childUsageHistoryItems = [];
      await currentPage.close();
    }
  }, 30_000);

  test("round usage includes child work with a parent/child breakdown and full-width activity chips", async () => {
    sessionModel = "gpt-5.6-terra";
    childUsageHistoryItems = [{ id: "child-usage", type: "tokenUsage", tokenUsage: { last: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 100, totalTokens: 1100 } } }];
    const currentPage = await openHarness();
    try {
      emitCodexEvents([{ kind: "notification", method: "turn/started", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-14T12:00:00Z", params: { threadId, turn: { id: latestTurnId } } },
        { kind: "notification", method: "thread/tokenUsage/updated", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-14T12:00:01Z", params: { threadId, turnId: latestTurnId, tokenUsage: {
          last: { inputTokens: 1000, cachedInputTokens: 800, cacheWriteInputTokens: 20, outputTokens: 100, reasoningOutputTokens: 30, totalTokens: 1100 },
          total: { inputTokens: 1000, cachedInputTokens: 800, cacheWriteInputTokens: 20, outputTokens: 100, reasoningOutputTokens: 30, totalTokens: 1100 },
        } } }]);
      const round = currentPage.locator(".work-foldout").last();
      await waitForCondition(async () => (await round.locator(":scope > summary").innerText()).includes("900 tok"),
        "Round did not include child usage");
      assert(!(await round.locator(":scope > summary").innerText()).includes("this agent"));
      const token = round.locator(":scope > summary .work-tool-meta").filter({ hasText: "900 tok" });
      assert((await token.getAttribute("title")).includes("300 parent + 600 children"));
      assert((await token.getAttribute("title")).includes("20 cache write (included in fresh input)"));
      const price = round.locator(":scope > summary .work-tool-meta[title*='estimated token cost']");
      assert((await price.getAttribute("title")).includes("parent +"));
      const originalCost = await price.innerText();
      if (!await round.evaluate(element => (element as HTMLDetailsElement).open)) {
        await round.locator(":scope > summary").click();
      }
      assert((await round.locator(".work-overview-meta").first().innerText()).includes("fresh input 700"));
      const overviewText = await round.locator(".work-overview-meta").first().innerText();
      const cachedTotal = await currentPage.evaluate(() => (1_300).toLocaleString());
      assert(overviewText.includes(`cached ${cachedTotal}`), overviewText);
      assert((await round.locator(".work-overview-meta").first().innerText()).includes("output 200"));
      assert((await round.locator(".work-overview-meta").first().innerText()).includes("cache write 20 (included in fresh input)"));
      assert((await round.locator(".work-overview-meta").first().innerText()).includes("reasoning 30 (included in output)"));
      assert((await round.locator(".work-overview-meta").first().innerText()).includes("300 parent + 600 children"));
      const boxes = await round.locator(":scope > summary").evaluate(element => {
        const summary = element.getBoundingClientRect();
        const chips = element.querySelector(".work-summary-pills")!.getBoundingClientRect();
        const heading = element.querySelector(".work-summary-heading")!.getBoundingClientRect();
        return { width: summary.width, chips: chips.width, inside: chips.right <= summary.right, below: chips.top > heading.top, headingInset: heading.left - summary.left };
      });
      assert((boxes.chips) > boxes.width * 0.8);
      assert.equal(boxes.inside && boxes.below, true);
      assert((boxes.headingInset) < 30);
      await round.locator(":scope > summary").screenshot({ path: "/tmp/treetop-round-total-layout.png" });
      await currentPage.locator(".session-lifecycle-stage").evaluate(element => { (element as HTMLElement).style.width = "360px"; });
      const narrow = await round.locator(":scope > summary").evaluate(element => {
        const box = element.getBoundingClientRect();
        return { width: box.width, overflow: element.scrollWidth > element.clientWidth + 1, chips: element.querySelector(".work-summary-pills")!.getBoundingClientRect().width };
      });
      assert.equal(narrow.overflow, false);
      assert((narrow.chips) > narrow.width * 0.8);
      await currentPage.locator(".session-lifecycle-stage").evaluate(element => { (element as HTMLElement).style.width = ""; });
      // Parent subscription must not mistake child traffic for parent usage.
      emitCodexEvents([{ kind: "notification", method: "thread/tokenUsage/updated", threadId: "child-layout-review", turnId: "child-turn",
        receivedAt: "2026-10-14T12:00:02Z", params: { threadId: "child-layout-review", turnId: "child-turn", tokenUsage: {
          last: { inputTokens: 5000000, outputTokens: 5000, totalTokens: 5005000 },
        } } }]);
      await currentPage.waitForTimeout(100);
      assert((await token.innerText()).includes("900 tok"));
      assert.equal(await price.innerText(), originalCost);
      latestTurnComplete = true;
      emitCodexEvents([{ kind: "notification", method: "turn/completed", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-14T12:00:03Z", params: { threadId, turn: { id: latestTurnId } } }]);
      await waitForCondition(async () => await round.locator(".work-complete-icon").count() > 0,
        "Round did not complete");
      assert((await round.locator(":scope > summary").innerText()).includes("900 tok"));
    } finally {
      sessionModel = "gpt-6.1";
      childUsageHistoryItems = [];
      latestTurnComplete = false;
      await currentPage.close();
    }
  }, 30_000);

  for (const delivery of ["history", "live"] as const) {
    test(`shows ${delivery} browser completion as a Computer Use badge`, async () => {
      const title = "Stopped browser work";
      const item = { id: "browser-complete-status", type: "agentMessage", phase: "commentary",
        text: `::browser-complete{title="${title}"}` };
      usageHistoryItems = delivery === "history" ? [item] : [];
      let page: Page | undefined;
      try {
        page = await openHarness();
        if (delivery === "live") {
          const event = { kind: "notification", threadId, turnId: latestTurnId, receivedAt: new Date().toISOString() };
          emitCodexEvents([
            { ...event, method: "turn/started", params: { turn: { id: latestTurnId } } },
            { ...event, method: "item/completed", params: { item } },
          ]);
        }
        const round = page.locator(".work-foldout").last();
        if (!(await round.evaluate(el => (el as HTMLDetailsElement).open))) {
          await round.locator(":scope > summary").press("Enter");
        }
        const steps = round.locator(".work-detail-toggle");
        if (await steps.getAttribute("aria-expanded") !== "true") await steps.click({ timeout: 5000 });
        const badge = round.locator(".browser-completion").getByText(title, { exact: true });
        await badge.waitFor({ timeout: 5000 });
        const status = round.locator(".browser-completion").filter({ hasText: title });
        assert.equal(await status.locator("svg use").getAttribute("href"), "#supergit-tool-icon-computer_use");
        assert.equal(await status.locator("xpath=ancestor::details[contains(@class, 'work-action-group')]").count(), 0);
        assert(!(await page.locator(".messages").innerText()).includes("::browser-complete"));
        if (delivery === "live") {
          await page.getByRole("button", { name: "Stop Codex", exact: true }).waitFor({ timeout: 5000 });
        }
      } finally {
        usageHistoryItems = [];
        await page?.close();
      }
    }, 30_000);
  }

  test("shows Git activity badges in reply order with the shared Git icon", async () => {
    let page: Page | undefined;
    try {
      usageHistoryItems = [{ id: "git-activity-reply", type: "agentMessage", phase: "final_answer",
        text: [
          "**The changelog is ready.**",
          '::git-create-branch{cwd="/tmp/worktree" branch="work/review"}',
          '::git-commit{cwd="/tmp/worktree"}',
          '::git-push{cwd="/tmp/worktree" branch="work/review"}',
          "Review can start.",
        ].join("\n") }];
      page = await openHarness();
      const reply = page.locator(".assistant-response").filter({ hasText: "The changelog is ready." });
      await reply.getByText("Review can start.", { exact: true }).waitFor({ timeout: 5000 });
      const badges = reply.locator(".git-activity");
      assert.deepEqual((await badges.allTextContents()).map(text => text.trim()),
        ["Created branch work/review", "Committed changes", "Pushed work/review"]);
      assert.deepEqual(await badges.locator("svg use").evaluateAll(icons => icons.map(icon => icon.getAttribute("href"))),
        Array(3).fill("#supergit-tool-icon-git"));
      assert.match(await reply.innerText(), /The changelog is ready\.[\s\S]*Committed changes[\s\S]*Review can start\./);
      assert(!(await page.locator(".messages").innerText()).includes("::git-"));
      const copied = await reply.evaluate(async node => {
        const { installMarkdownSelectionContextMenu } = await import("/src/selection-markdown.ts");
        const uninstall = installMarkdownSelectionContextMenu();
        const selection = document.getSelection()!;
        const range = document.createRange();
        range.selectNodeContents(node);
        selection.removeAllRanges();
        selection.addRange(range);
        try {
          const clipboard = new DataTransfer();
          node.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: clipboard }));
          return clipboard.getData("text/markdown");
        } finally {
          selection.removeAllRanges();
          uninstall();
        }
      });
      assert.equal(copied, [
        "**The changelog is ready.**", "Created branch work/review", "Committed changes",
        "Pushed work/review", "Review can start.",
      ].join("\n\n"));
    } finally {
      usageHistoryItems = [];
      await page?.close();
    }
  }, 30_000);

  test("streams Git badges without exposing the pending directive or duplicating the final badge", async () => {
    const page = await openHarness();
    try {
      const event = { kind: "notification", threadId, turnId: latestTurnId, receivedAt: new Date().toISOString() };
      const itemId = "streamed-git-status";
      const first = "The notes are ready.\n::git-com";
      const remainder = 'mit{cwd="/tmp/worktree"}\nReview can start.';
      emitCodexEvents([
        { ...event, method: "turn/started", params: { turn: { id: latestTurnId } } },
        { ...event, method: "item/agentMessage/delta", params: { itemId, delta: first } },
      ]);
      const round = page.locator(".work-foldout").last();
      if (!(await round.evaluate(el => (el as HTMLDetailsElement).open))) {
        await round.locator(":scope > summary").press("Enter");
      }
      const steps = round.locator(".work-detail-toggle");
      if (await steps.getAttribute("aria-expanded") !== "true") await steps.click({ timeout: 5000 });
      await round.getByText("The notes are ready.", { exact: true }).waitFor({ timeout: 5000 });
      assert(!(await round.innerText()).includes("::git-com"));

      emitCodexEvents([{ ...event, method: "item/agentMessage/delta", params: { itemId, delta: remainder } }]);
      await round.locator(".git-activity").getByText("Committed changes", { exact: true }).waitFor({ timeout: 5000 });
      await round.getByText("Review can start.", { exact: true }).waitFor({ timeout: 5000 });

      emitCodexEvents([{ ...event, method: "item/completed", params: { item: {
        id: itemId, type: "agentMessage", phase: "final_answer", text: first + remainder + " The draft is attached.",
      } } }]);
      await round.getByText("Review can start. The draft is attached.", { exact: true }).waitFor({ timeout: 5000 });
      assert.equal(await round.locator(".git-activity").count(), 1);
    } finally { await page.close(); }
  }, 30_000);

  test("renders shared writing, review, and realtime directives in live messages", async () => {
    const currentPage = await openHarness();
    try {
      // WebKit permits clipboard writes from the real button gesture, but its
      // automation protocol only exposes the read permission.
      await currentPage.context().grantPermissions(browser.browserType().name() === "webkit"
        ? ["clipboard-read"] : ["clipboard-read", "clipboard-write"]);
      emitCodexEvents([{ kind: "notification", method: "item/completed", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-14T12:00:01Z", params: { item: { id: "directive-response", type: "agentMessage", text: [
          "::codex-realtime-inline{}",
          "The draft is ready.",
          "",
          ':::writing{variant="email" id="12345" subject="Review" recipient="team@example.com"}',
          "Hello **team**.",
          ":::" ,
          "",
          '::code-comment{title="[P2] Boundary" body="Use **the final row**." file="/tmp/app.ts" start=10 end=11 priority=2}',
        ].join("\n") } } }]);
      const draft = currentPage.locator(".md-writing-block");
      await draft.waitFor();
      await waitForCondition(async () => await draft.locator("strong").innerText() === "team", "Writing block did not finish rendering its inline markup");
      assert.equal(await draft.locator("strong").innerText(), "team");
      assert((await draft.innerText()).includes("team@example.com"));
      await draft.getByRole("button", { name: "Copy email" }).click();
      await waitForCondition(async () => await currentPage.evaluate(() => navigator.clipboard.readText()) === "Hello **team**.",
        "Writing copy did not preserve the artifact body");
      const review = currentPage.locator(".md-review-comment");
      assert.equal(await review.locator(".work-preview-path").innerText(), "app.ts:10–11");
      assert.equal(await review.locator(".work-preview-path").getAttribute("data-supergit-file-path"), "/tmp/app.ts");
      assert.equal(await review.locator("strong").innerText(), "the final row");
      const text = await currentPage.locator(".messages").innerText();
      assert((text).includes("The draft is ready."));
      assert(!(text).includes("::codex-realtime-inline"));
      assert(!(text).includes(":::writing"));
      assert(!(text).includes("::code-comment"));
    } finally { await currentPage.close(); }
  }, 30_000);

  test("renders live file citations with shared file-chip styling", async () => {
    const currentPage = await openHarness();
    try {
      emitCodexEvents([
        { kind: "notification", method: "item/completed", threadId, turnId: latestTurnId,
          receivedAt: "2026-10-14T11:00:00Z", params: { item: { id: "citation-read", type: "commandExecution",
            command: "cat /tmp/citation-source.pdf", status: "completed", aggregatedOutput: "Source content" } } },
        { kind: "notification", method: "item/completed", threadId, turnId: latestTurnId,
          receivedAt: "2026-10-14T11:00:01Z", params: { item: { id: "citation-response", type: "agentMessage",
            text: 'Verified :codex-file-citation{path="/tmp/citation-source.pdf" purpose="source"}.\n\n:codex-file-citation{path="/tmp/citation-output.pdf" purpose="output"}' } } },
      ]);
      const citation = currentPage.locator('a.work-preview-path[data-supergit-file-path="/tmp/citation-source.pdf"]');
      await citation.waitFor();
      assert.equal(await citation.innerText(), "citation-source.pdf");
      assert.equal(await citation.getAttribute("title"), "source · /tmp/citation-source.pdf");
      assert.equal(await currentPage.locator('a.work-preview-path[data-supergit-file-path="/tmp/citation-output.pdf"]').count(), 1);
      assert(!(await currentPage.locator(".messages").innerText()).includes(":codex-file-citation"));
      assert.equal(await citation.evaluate(el => getComputedStyle(el).borderRadius), "999px");
      assert.equal(await citation.evaluate(el => getComputedStyle(el).cursor), "pointer");
    } finally { await currentPage.close(); }
  }, 30_000);

  test("restored live pane keeps context above the composer and drops a stalled read on departure", async () => {
    const page = await browser.newPage({ viewport: { width: 900, height: 680 } });
    const release = Promise.withResolvers<void>();
    let reads = 0;
    const requests: string[] = [];
    page.on("request", r => requests.push(new URL(r.url()).pathname));
    try {
      await page.route("**/api/codex-app/thread?**", async route => {
        const url = new URL(route.request().url());
        if (url.searchParams.get("threadId") !== threadId || url.searchParams.has("cursor")) return route.continue();
        if (++reads === 1) {
          await release.promise;
          return route.abort();
        }
        return route.fulfill({ json: threadPage(true) });
      });
      await page.goto(origin + "/test/browser/session-view-lifecycle.html?restored-live", {
        waitUntil: "domcontentloaded", timeout: 90000,
      });
      const stage = page.locator(".session-lifecycle-stage");
      await stage.locator(".composer-shell").waitFor({ timeout: 150000 });
      await waitForCondition(async () => reads === 1, "Missing initial history read");
      const loading = stage.getByRole("status").filter({ hasText: /loading conversation/i });
      await loading.waitFor({ timeout: 5000 });
      assert(await loading.evaluate(el => {
        const box = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      }), "Composer obscures the loading state");
      await stage.getByText("Review the changes", { exact: true }).first().waitFor({ timeout: 5000 });
      assert(!/\b0 messages/.test(await stage.locator(".msg-count").innerText()));
      assert(!requests.includes("/api/session/preview"), "Live history used a file preview");
      assert(!requests.includes("/api/session/stats"), "Optional stats competed with cold history");
      await stage.evaluate(el => { el.style.transform = "translateX(2000px)"; });
      await stage.locator(".composer-shell").waitFor({ state: "detached" });
      await stage.evaluate(el => { el.style.transform = ""; });
      await stage.locator(".messages .msg").first().waitFor({ timeout: 5000 });
      assert.equal(reads, 2);
      assert.equal(await loading.count(), 0);
      await waitForCondition(async () => requests.includes("/api/session/stats"), "Missing stats after history");
    } finally {
      release.resolve();
      await page.close();
    }
  }, 300_000);

  test("retains offscreen deltas received during a history refresh", async () => {
    const currentPage = await openHarness();
    try {
      historyRequestDelayMs = 1500;
      const readsBefore = historyRequestCount;
      emitCodexEvents([{ kind: "notification", method: "turn/completed", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-14T10:00:01Z", params: { threadId, turn: { id: latestTurnId, status: "completed" } } }]);
      await waitForCondition(async () => historyRequestCount > readsBefore, "History refresh did not start");
      const stage = currentPage.locator(".session-lifecycle-stage");
      await stage.evaluate(element => { (element as HTMLElement).style.transform = "translateX(2000px)"; });
      await waitForCondition(async () => await currentPage.locator(".messages").count() === 0, "Lane did not leave viewport");
      emitCodexEvents([
        { kind: "notification", method: "turn/started", threadId, turnId: "buffered-turn", receivedAt: "2026-10-14T10:00:02Z",
          params: { threadId, turn: { id: "buffered-turn" } } },
        { kind: "notification", method: "item/started", threadId, turnId: "buffered-turn", receivedAt: "2026-10-14T10:00:03Z",
          params: { item: { id: "buffered-answer", type: "agentMessage", text: "BUFFERED_PREFIX " } } },
        { kind: "notification", method: "item/agentMessage/delta", threadId, turnId: "buffered-turn", receivedAt: "2026-10-14T10:00:04Z",
          params: { itemId: "buffered-answer", delta: "DELTA_SURVIVES_HISTORY" } },
      ]);
      await currentPage.waitForTimeout(1800);
      await stage.evaluate(element => { (element as HTMLElement).style.transform = ""; });
      await currentPage.locator(".messages").waitFor();
      await waitForCondition(async () => (await currentPage.locator(".messages").innerText()).includes("DELTA_SURVIVES_HISTORY"),
        "History refresh discarded the buffered live delta");
    } finally {
      historyRequestDelayMs = 0;
      await currentPage.close();
    }
  }, 30_000);

  test("horizontal trackpad lane navigation does not pause vertical transcript follow", async () => {
    const currentPage = await openHarness({ query: "lanes=horizontal" });
    try {
      const handle = currentPage.locator(".session-tail-follow");
      await handle.click();
      await waitForCondition(
        async () =>
          (await handle.getAttribute("aria-label")) ===
          "Following latest transcript messages",
        "Session did not start following",
      );
      const viewport = await currentPage.locator(".messages").boundingBox();
      if (!viewport) throw new Error("Missing transcript viewport");
      // A physical trackpad's horizontal gesture includes a small vertical
      // component. Start over the outer transcript, outside the work body.
      await currentPage.mouse.move(viewport.x + 4, viewport.y + 4);
      await currentPage.mouse.wheel(1600, -1);
      await waitForCondition(
        async () => (await currentPage.locator(".messages").count()) === 0,
        "Trackpad gesture did not navigate to the neighboring lane",
      );
      emitCodexEvents([
        {
          kind: "notification",
          method: "item/started",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: {
            item: {
              id: "trackpad-away-answer",
              type: "agentMessage",
            },
          },
        },
        {
          kind: "notification",
          method: "item/agentMessage/delta",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: {
            itemId: "trackpad-away-answer",
            delta: "TRACKPAD_AWAY_OUTPUT\n\n" + "New output.\n\n".repeat(80),
          },
        },
      ]);
      await currentPage.waitForTimeout(100);
      await currentPage
        .getByRole("button", { name: "Session lane", exact: true })
        .click();
      await currentPage.locator(".messages").waitFor();
      await waitForCondition(
        async () =>
          (await currentPage.locator(".messages").innerText()).includes(
            "TRACKPAD_AWAY_OUTPUT",
          ),
        "Offscreen output did not render",
      );
      await waitForCondition(
        async () =>
          await currentPage
            .locator(".messages")
            .evaluate(
              (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 3,
            ),
        "Horizontal navigation lost vertical tail follow",
      );
      assert.equal(await handle.getAttribute("aria-label"), "Following latest transcript messages");
      const endTop = await currentPage
        .locator(".messages")
        .evaluate((el) => el.scrollTop);
      await currentPage.mouse.move(viewport.x + 4, viewport.y + 4);
      await currentPage.mouse.wheel(0, -180);
      await waitForCondition(
        async () =>
          (await currentPage
            .locator(".messages")
            .evaluate((el) => el.scrollTop)) <
          endTop - 20,
        "Vertical reader gesture did not scroll history",
      );
      await waitForCondition(
        async () =>
          (await handle.getAttribute("aria-label")) ===
          "Jump to latest transcript message",
        "Vertical reader gesture did not pause follow",
      );
      await currentPage.waitForTimeout(150);
      const readerTop = await currentPage
        .locator(".messages")
        .evaluate((el) => el.scrollTop);
      emitCodexEvents([
        {
          kind: "notification",
          method: "item/agentMessage/delta",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: {
            itemId: "trackpad-away-answer",
            delta: "\n\nOUTPUT_AFTER_VERTICAL_PAUSE",
          },
        },
      ]);
      await waitForCondition(
        async () =>
          (await currentPage.locator(".messages").innerText()).includes(
            "OUTPUT_AFTER_VERTICAL_PAUSE",
          ),
        "Output after reader pause did not render",
      );
      await currentPage.waitForTimeout(100);
      assert((Math.abs(
          (await currentPage
            .locator(".messages")
            .evaluate((el) => el.scrollTop)) - readerTop,
        )) < 3);
      assert.equal(await handle.getAttribute("aria-label"), "Jump to latest transcript message");
    } finally {
      await currentPage.close();
    }
  }, 30_000);

  for (const direction of ["horizontal", "vertical", "horizontal&smooth", "vertical&smooth"]) {
    test(`${direction} lane navigation retains live work follow through offscreen tool output and the next turn`, async () => {
      historicalWorkGroupCount = 25;
      const currentPage = await openHarness({ query: `lanes=${direction}` });
      const handle = currentPage.locator(".session-tail-follow");
      const body = currentPage.locator(
        ".work-foldout-live > .work-foldout-body",
      );
      const command = (id: string, turnId = latestTurnId) => ({
        kind: "notification",
        method: "item/completed",
        threadId,
        turnId,
        receivedAt: new Date().toISOString(),
        params: {
          threadId,
          turnId,
          item: {
            id,
            type: "commandExecution",
            command: `/bin/zsh -lc 'echo ${id}'`,
            status: "completed",
            aggregatedOutput: `${id}\n`,
          },
        },
      });
      // Consecutive commands coalesce into one display group. Interleave real
      // reasoning and checkpoints so offscreen output grows the bounded body.
      const workStep = (id: string, turnId = latestTurnId) => [
        {
          kind: "notification",
          method: "item/completed",
          threadId,
          turnId,
          receivedAt: new Date().toISOString(),
          params: {
            item: {
              id: `reason-${id}`,
              type: "reasoning",
              summary: [{ type: "summary_text", text: `Planning ${id}` }],
            },
          },
        },
        command(id, turnId),
        {
          kind: "notification",
          method: "item/completed",
          threadId,
          turnId,
          receivedAt: new Date().toISOString(),
          params: {
            item: {
              id: `checkpoint-${id}`,
              type: "agentMessage",
              text: `Checkpoint ${id}`,
            },
          },
        },
      ];
      let phase = "initial";
      const following = async () => {
        try {
          await waitForCondition(
            async () =>
              (await handle.getAttribute("aria-label")) ===
              "Following latest transcript messages",
            `Lane lost follow intent: ${phase}`,
          );
          await waitForCondition(
            async () =>
              await body.evaluate(
                (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 3,
              ),
            `Nested body stopped following: ${phase}`,
          );
        } catch (error) {
          console.error(
            "lane-follow-geometry",
            phase,
            await currentPage.locator(".messages").evaluate((el) => ({
              top: el.scrollTop,
              height: el.scrollHeight,
              client: el.clientHeight,
              bodies: [
                ...el.querySelectorAll(
                  ".work-foldout-live > .work-foldout-body",
                ),
              ].map((body) => ({
                key: (body as HTMLElement).dataset.workKey,
                top: body.scrollTop,
                height: body.scrollHeight,
                client: body.clientHeight,
              })),
            })),
          );
          throw error;
        }
      };
      const rendered = (text: string) =>
        waitForCondition(
          async () =>
            (await currentPage.locator(".messages").innerText()).includes(text),
          `Live output was not rendered: ${text}`,
        );
      try {
        emitCodexEvents([
          {
            kind: "notification",
            method: "turn/started",
            threadId,
            turnId: latestTurnId,
            receivedAt: new Date().toISOString(),
            params: { threadId, turn: { id: latestTurnId } },
          },
        ]);
        await body.waitFor();
        emitCodexEvents([command("initial-live-work")]);
        await following();
        for (let visit = 0; visit < 4; visit++) {
          phase = `visit ${visit}`;
          await currentPage
            .getByRole("button", { name: "Neighbor lane", exact: true })
            .click();
          await waitForCondition(
            async () => (await currentPage.locator(".messages").count()) === 0,
            "Scrolled lane did not suspend",
          );
          emitCodexEvents(
            Array.from({ length: 10 }, (_, index) =>
              workStep(`away-${visit}-${index}`),
            ).flat(),
          );
          await currentPage.waitForTimeout(100);
          await currentPage
            .getByRole("button", { name: "Session lane", exact: true })
            .click();
          await body.waitFor();
          await rendered(`Checkpoint away-${visit}-9`);
          await currentPage.waitForTimeout(100);
          await following();
          emitCodexEvents(workStep(`returned-${visit}`));
          await rendered(`Checkpoint returned-${visit}`);
          await currentPage.waitForTimeout(100);
          await following();
        }
        await currentPage
          .getByRole("button", { name: "Neighbor lane", exact: true })
          .click();
        await waitForCondition(
          async () => (await currentPage.locator(".messages").count()) === 0,
          "Lane did not suspend before turn transition",
        );
        const nextTurn = "lane-next-turn";
        phase = "next turn";
        emitCodexEvents([
          {
            kind: "notification",
            method: "turn/completed",
            threadId,
            turnId: latestTurnId,
            receivedAt: new Date().toISOString(),
            params: {
              threadId,
              turn: { id: latestTurnId, status: "completed" },
            },
          },
          {
            kind: "notification",
            method: "turn/started",
            threadId,
            turnId: nextTurn,
            receivedAt: new Date().toISOString(),
            params: { threadId, turn: { id: nextTurn } },
          },
          {
            kind: "notification",
            method: "item/completed",
            threadId,
            turnId: nextTurn,
            receivedAt: new Date().toISOString(),
            params: {
              item: {
                id: "lane-next-user",
                type: "userMessage",
                content: [{ type: "text", text: "Next request while away" }],
              },
            },
          },
          ...Array.from({ length: 12 }, (_, index) =>
            workStep(`next-turn-${index}`, nextTurn),
          ).flat(),
        ]);
        await currentPage.waitForTimeout(150);
        await currentPage
          .getByRole("button", { name: "Session lane", exact: true })
          .click();
        await body.waitFor();
        await rendered("Checkpoint next-turn-11");
        await following();
        emitCodexEvents([command("next-turn-returned", nextTurn)]);
        await rendered("next-turn-returned");
        await currentPage.waitForTimeout(100);
        await following();
        assert((await currentPage.locator(".messages").innerText()).includes("Next request while away"));
      } finally {
        historicalWorkGroupCount = 0;
        await currentPage.close();
      }
    }, 30_000);
  }

  test("lane viewport growth does not turn a native scroll clamp into a remembered reader pause", async () => {
    const currentPage = await openHarness();
    try {
      const stage = currentPage.locator(".session-lifecycle-stage");
      const handle = currentPage.locator(".session-tail-follow");
      await currentPage.locator(".session").evaluate(el => { (el as HTMLElement).style.maxHeight = "none"; });
      await handle.click();
      await waitForCondition(async () => await handle.getAttribute("aria-label") === "Following latest transcript messages", "Session did not attach to latest");
      const before = await currentPage.locator(".messages").evaluate(el => ({ height: el.scrollHeight, client: el.clientHeight, top: el.scrollTop }));
      await stage.evaluate(el => { (el as HTMLElement).style.height = "640px"; });
      await currentPage.waitForTimeout(150);
      const after = await currentPage.locator(".messages").evaluate(el => ({ height: el.scrollHeight, client: el.clientHeight, top: el.scrollTop }));
      assert.equal(after.height, before.height);
      assert((after.client) > before.client);
      assert((after.top) < before.top);
      assert.equal(await handle.getAttribute("aria-label"), "Following latest transcript messages");
      await stage.evaluate(el => { (el as HTMLElement).style.transform = "translateX(2000px)"; });
      await waitForCondition(async () => await currentPage.locator(".messages").count() === 0, "Lane did not suspend");
      emitCodexEvents([{ kind: "notification", method: "item/completed", threadId, turnId: latestTurnId, receivedAt: "2026-10-16T11:00:00Z",
        params: { item: { id: "resized-lane-reply", type: "agentMessage", text: "NEW_WHILE_AWAY\n\n" + "More output.\n\n".repeat(80) } } }]);
      await stage.evaluate(el => { (el as HTMLElement).style.transform = ""; });
      await waitForCondition(async () => await currentPage.locator(".messages").evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight < 3), "Resized returning lane lost follow");
      assert.equal(await handle.getAttribute("aria-label"), "Following latest transcript messages");
    } finally { await currentPage.close(); }
  }, 30_000);

  test("keeps following a live-work lane after it leaves and re-enters the viewport", async () => {
    const currentPage = await openHarness();
    const stage = currentPage.locator(".session-lifecycle-stage");
    const followHandle = currentPage.locator(".session-tail-follow");
    try {
    emitCodexEvents([
      {
        kind: "notification",
        method: "turn/started",
        params: { threadId, turn: { id: latestTurnId } },
        threadId,
        turnId: latestTurnId,
        receivedAt: "2026-10-07T10:01:00.000Z",
      },
      ...Array.from({ length: 16 }, (_, index) => ({
        kind: "notification" as const,
        method: "item/completed",
        params: {
          threadId,
          turnId: latestTurnId,
          item: {
            id: `offscreen-follow-command-${index}`,
            type: "commandExecution",
            command: `/bin/zsh -lc 'echo ${index}'`,
            status: "completed",
            aggregatedOutput: `${index}\n`,
          },
        },
        threadId,
        turnId: latestTurnId,
        receivedAt: "2026-10-07T10:01:01.000Z",
      })),
    ]);
    await currentPage.locator(".work-foldout-live").waitFor();
    await waitForCondition(
      async () => (await followHandle.getAttribute("class"))?.includes("active") === true,
      "Live lane did not begin in tail-follow mode",
    );

    await stage.evaluate((element) => {
      (element as HTMLElement).style.transform = "translateX(2000px)";
    });
    await waitForCondition(
      async () => (await currentPage.locator(".messages").count()) === 0,
      "Offscreen lane did not release its transcript body",
    );
    const awayText = "ANSWER_WHILE_AWAY\n\n" + "New output while another lane is visible.\n\n".repeat(100);
    usageHistoryItems = [{ id: "away-answer", type: "agentMessage", text: awayText }];
    emitCodexEvents([
      { kind: "notification", method: "item/completed", threadId, turnId: latestTurnId,
        receivedAt: "2026-10-07T10:02:00Z", params: { item: { id: "away-answer", type: "agentMessage", text: awayText } } },
    ]);
    await currentPage.waitForTimeout(150);
    await stage.evaluate((element) => { (element as HTMLElement).style.transform = ""; });
    await currentPage.locator(".messages").waitFor();
    await waitForCondition(
      async () => (await followHandle.getAttribute("class"))?.includes("active") === true,
      "Returning lane forgot follow after output while away",
    );
    assert((await currentPage.locator(".messages").innerText()).includes("ANSWER_WHILE_AWAY"));
    const following = await currentPage.locator(".messages").evaluate(el => {
      const body = el.querySelector(".work-foldout-live > .work-foldout-body");
      return body ? body.scrollHeight - body.scrollTop - body.clientHeight < 3 : el.scrollHeight - el.scrollTop - el.clientHeight < 3;
    });
    assert.equal(following, true);
    } finally {
      usageHistoryItems = [];
      latestTurnComplete = false;
      await currentPage.close();
    }
  }, 30_000);

  test("async questions allow custom drafts and submit every answer together", async () => {
    const currentPage = await openHarness();
    currentPage.setDefaultTimeout(3000);
    try {
      const before = turnRequestInputs.length;
      emitCodexEvents([
        {
          kind: "notification",
          method: "item/completed",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: {
            item: {
              id: "batch-questions",
              type: "agentMessage",
              delivery: "async",
              questions: [
                { title: "Which export format?", options: ["GLB", "USD"] },
                { title: "Any extra requirements?" },
                { title: "Which access token?", isSecret: true },
              ],
            },
          },
        },
      ]);
      await currentPage
        .getByRole("button", { name: "Show pending questions" })
        .click();
      const pane = currentPage.getByLabel("Codex questions");
      await pane
        .getByRole("button", { name: "Current file", exact: true })
        .click();
      assert.equal(
        turnRequestInputs.length,
        before,
        "Choosing an option sent a partial answer immediately",
      );
      await pane.getByRole("button", { name: "USD", exact: true }).click();
      const cards = pane.locator(".async-question");
      const scope = cards.filter({ hasText: "Which scope should this use?" });
      const format = cards.filter({ hasText: "Which export format?" });
      const details = cards.filter({ hasText: "Any extra requirements?" });
      await scope.getByRole("textbox").fill("Only the collision mesh");
      assert.equal(
        await scope
          .getByRole("button", { name: "Current file", exact: true })
          .getAttribute("aria-pressed"),
        "false",
      );
      const submit = pane.getByRole("button", {
        name: "Send answers",
        exact: true,
      });
      assert(
        await submit.isDisabled(),
        "A batch with an unanswered question can be sent",
      );
      await details
        .getByRole("textbox")
        .fill("Keep authored shapes.\nUse metres.");
      const secret = cards.filter({ hasText: "Which access token?" });
      await secret.locator('input[type="password"]').fill("fixture token");
      await currentPage
        .getByRole("button", { name: "Collapse pending questions" })
        .click();
      await currentPage
        .getByRole("button", { name: "Show pending questions" })
        .click();
      assert.equal(
        await scope.getByRole("textbox").inputValue(),
        "Only the collision mesh",
      );
      assert.equal(
        await format
          .getByRole("button", { name: "USD", exact: true })
          .getAttribute("aria-pressed"),
        "true",
      );
      const style = await pane.evaluate((el) => {
        const card = getComputedStyle(el.querySelector(".async-question")!);
        return { border: card.borderTopWidth, background: card.backgroundColor };
      });
      assert.deepEqual(
        style,
        { border: "0px", background: "rgba(0, 0, 0, 0)" },
        "Questions still have a nested colored frame",
      );
      await submit.click();
      await waitForCondition(
        async () => turnRequestInputs.length === before + 1,
        "Question batch was not sent",
      );
      const payload = turnRequestInputs.at(-1)!.text;
      for (const value of [
        "Which scope should this use?",
        "Only the collision mesh",
        "Which export format?",
        "USD",
        "Any extra requirements?",
        "Keep authored shapes.\nUse metres.",
      ])
        assert(payload.includes(value));
      await waitForCondition(
        async () =>
          (await currentPage
            .getByRole("button", { name: "Show pending questions" })
            .count()) === 0,
        "Submitted questions remained pending",
      );
    } finally {
      await currentPage.close();
    }
  }, 30000);

  test("failed async question submissions retain drafts without filling the chat composer", async () => {
    const currentPage = await openHarness();
    currentPage.setDefaultTimeout(3000);
    try {
      let sends = 0;
      await currentPage.route("**/api/codex-app/turns", async (route) => {
        sends++;
        await route.fulfill(
          sends === 1
            ? { status: 503, json: { error: "Answer delivery failed" } }
            : { json: { turnId: latestTurnId } },
        );
      });
      await currentPage
        .getByRole("button", { name: "Show pending questions" })
        .click();
      const pane = currentPage.getByLabel("Codex questions");
      await pane.getByRole("textbox").fill("A custom scope");
      const submit = pane.getByRole("button", {
        name: "Send answers",
        exact: true,
      });
      await submit.click();
      await currentPage
        .getByText("Answer delivery failed", { exact: true })
        .waitFor();
      assert.equal(
        await pane.getByRole("textbox").inputValue(),
        "A custom scope",
      );
      assert.equal(
        await currentPage.locator("textarea.composer-input").inputValue(),
        "",
        "Question retry polluted the ordinary chat draft",
      );
      await submit.click();
      await waitForCondition(
        async () => sends === 2,
        "Question retry was not sent",
      );
    } finally {
      await currentPage.close();
    }
  }, 30000);

  test("app-server question forms accept custom answers and retain the entire batch after failure", async () => {
    const currentPage = await openHarness();
    currentPage.setDefaultTimeout(3000);
    try {
      const responses: unknown[] = [];
      let release: (() => void) | undefined;
      await currentPage.route(
        "**/api/codex-app/requests/73/respond",
        async (route) => {
          responses.push(route.request().postDataJSON());
          if (responses.length === 1)
            return route.fulfill({
              status: 503,
              json: { error: "Please retry answering" },
            });
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          await route.fulfill({ json: { ok: true } });
        },
      );
      emitCodexEvents([
        {
          kind: "request",
          method: "item/tool/requestUserInput",
          id: 73,
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: {
            threadId,
            turnId: latestTurnId,
            questions: [
              {
                id: "scope",
                header: "Scope",
                question: "Which files?",
                options: [{ label: "All files", description: "Entire project" }],
              },
              {
                id: "details",
                header: "Details",
                question: "How should this work?",
                isSecret: true,
                options: [{ label: "Defaults" }],
              },
            ],
          },
        },
      ]);
      await currentPage
        .getByRole("button", { name: "Show pending questions" })
        .click();
      const pane = currentPage.getByLabel("Codex questions");
      const scope = pane
        .locator(".async-question")
        .filter({ hasText: "Which files?" });
      const details = pane
        .locator(".async-question")
        .filter({ hasText: "How should this work?" });
      await scope
        .getByRole("button", { name: "All files", exact: false })
        .click({ timeout: 3000 });
      await details
        .locator('input[type="password"]')
        .fill("Preserve the existing colliders");
      assert.equal(responses.length, 0);
      const submit = pane
        .getByRole("button", { name: "Send answers", exact: true })
        .first();
      await submit.click();
      await currentPage
        .getByText("Please retry answering", { exact: true })
        .waitFor({ timeout: 3000 });
      assert.equal(
        await details.locator('input[type="password"]').inputValue(),
        "Preserve the existing colliders",
      );
      assert.equal(
        await scope
          .getByRole("button", { name: "All files", exact: false })
          .getAttribute("aria-pressed"),
        "true",
      );
      await submit.click();
      await waitForCondition(
        async () => responses.length === 2,
        "Retry did not submit the batch",
      );
      assert(
        await submit.isDisabled(),
        "Repeated submissions are possible while waiting for acknowledgment",
      );
      assert.deepEqual(
        responses,
        Array(2).fill({
          result: {
            answers: {
              scope: { answers: ["All files"] },
              details: { answers: ["Preserve the existing colliders"] },
            },
          },
        }),
      );
      release!();
      await waitForCondition(
        async () =>
          (await pane.getByText("Which files?", { exact: true }).count()) === 0,
        "Accepted request remained visible",
      );
    } finally {
      await currentPage.close();
    }
  }, 30000);

  test("inline question drafts stay synchronized with the composer panel", async () => {
    const currentPage = await openHarness();
    currentPage.setDefaultTimeout(3000);
    try {
      const before = turnRequestInputs.length;
      const row = currentPage
        .locator("details.work-entry")
        .filter({ has: currentPage.locator(".work-question-chip") })
        .first();
      await row.locator(":scope > summary").focus();
      await currentPage.keyboard.press("Enter");
      const inline = row.locator(".async-question");
      await inline.getByRole("textbox").fill("A shared question draft");
      assert.equal(turnRequestInputs.length, before);
      await currentPage
        .getByRole("button", { name: "Show pending questions" })
        .click();
      const pane = currentPage.getByLabel("Codex questions");
      assert.equal(
        await pane.getByRole("textbox").inputValue(),
        "A shared question draft",
      );
      await pane.getByRole("textbox").fill("");
      await pane
        .getByRole("textbox")
        .pressSequentially("Current file plus shaders", { delay: 5 });
      assert(
        await pane
          .getByRole("textbox")
          .evaluate((el) => el === document.activeElement),
        "Typing lost question-field focus",
      );
      await currentPage
        .getByRole("button", { name: "Collapse pending questions" })
        .click();
      assert.equal(
        await inline.getByRole("textbox").inputValue(),
        "Current file plus shaders",
      );
      await inline
        .getByRole("button", { name: "Send answer", exact: true })
        .click();
      await waitForCondition(
        async () => turnRequestInputs.length === before + 1,
        "Inline confirmation did not send the shared draft",
      );
      assert(
        turnRequestInputs.at(-1)!.text.includes("Current file plus shaders"),
      );
    } finally {
      await currentPage.close();
    }
  }, 30000);

  test("new questions remain editable while an earlier answer is awaiting acknowledgment", async () => {
    const currentPage = await openHarness();
    currentPage.setDefaultTimeout(3000);
    let release: (() => void) | undefined;
    try {
      let submitted = false;
      await currentPage.route("**/api/codex-app/turns", async (route) => {
        submitted = true;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        await route.fulfill({ json: { turnId: latestTurnId } });
      });
      await currentPage
        .getByRole("button", { name: "Show pending questions" })
        .click();
      const pane = currentPage.getByLabel("Codex questions");
      await pane.getByRole("textbox").fill("Initial answer");
      await pane
        .getByRole("button", { name: "Send answers", exact: true })
        .click();
      await waitForCondition(
        async () => submitted,
        "Initial answer was not submitted",
      );
      emitCodexEvents([
        {
          kind: "notification",
          method: "item/completed",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: {
            item: {
              id: "next-question-before-ack",
              type: "agentMessage",
              delivery: "async",
              questions: [{ title: "Next question before acknowledgment?" }],
            },
          },
        },
      ]);
      if (
        await currentPage
          .getByRole("button", { name: "Show pending questions" })
          .count()
      )
        await currentPage
          .getByRole("button", { name: "Show pending questions" })
          .click();
      const field = pane
        .locator(".async-question")
        .filter({ hasText: "Next question before acknowledgment?" })
        .getByRole("textbox");
      await field.fill("A responsive new draft");
      release!();
      await waitForCondition(
        async () =>
          !(await pane
            .getByRole("button", { name: "Send answers", exact: true })
            .isDisabled()),
        "Acknowledgment left the next batch disabled",
      );
      assert.equal(await field.inputValue(), "A responsive new draft");
    } finally {
      release?.();
      await currentPage.close();
    }
  }, 30000);

  test("late question response failures do not alter another session's answers", async () => {
    const currentPage = await openHarness();
    currentPage.setDefaultTimeout(3000);
    let release: (() => void) | undefined;
    try {
      let responding = false;
      await currentPage.route(
        "**/api/codex-app/requests/91/respond",
        async (route) => {
          responding = true;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          await route.fulfill({
            status: 503,
            json: { error: "Original session response failed" },
          });
        },
      );
      emitCodexEvents([
        {
          kind: "request",
          id: 91,
          method: "item/tool/requestUserInput",
          threadId,
          receivedAt: new Date().toISOString(),
          params: {
            threadId,
            questions: [{ id: "old", question: "Original scope?" }],
          },
        },
      ]);
      await currentPage
        .getByRole("button", { name: "Show pending questions" })
        .click();
      const pane = currentPage.getByLabel("Codex questions");
      const old = pane
        .locator(".async-question")
        .filter({ hasText: "Original scope?" });
      await old.getByRole("textbox").fill("Original answer");
      await pane
        .getByRole("button", { name: "Send answers", exact: true })
        .first()
        .click();
      await waitForCondition(
        async () => responding,
        "Original response was not sent",
      );
      await currentPage
        .getByRole("button", { name: "Switch session", exact: true })
        .click();
      await currentPage
        .getByText("OTHER_SESSION_ANSWER", { exact: true })
        .waitFor();
      const otherThread = "other-lifecycle-thread";
      emitCodexEvents([
        {
          kind: "request",
          id: 92,
          method: "item/tool/requestUserInput",
          threadId: otherThread,
          receivedAt: new Date().toISOString(),
          params: {
            threadId: otherThread,
            questions: [{ id: "new", question: "New scope?" }],
          },
        },
      ]);
      if (
        await currentPage
          .getByRole("button", { name: "Show pending questions" })
          .count()
      )
        await currentPage
          .getByRole("button", { name: "Show pending questions" })
          .click();
      assert.equal(
        await pane.getByText("Original scope?", { exact: true }).count(),
        0,
        "Another session's question leaked into the panel",
      );
      const next = pane
        .locator(".async-question")
        .filter({ hasText: "New scope?" });
      await next.getByRole("textbox").fill("New session draft");
      release!();
      await currentPage.waitForTimeout(150);
      assert.equal(
        await next.getByRole("textbox").inputValue(),
        "New session draft",
      );
      assert.equal(await pane.getByRole("alert").count(), 0);
      assert(
        !(await next
          .locator("xpath=ancestor::form")
          .getByRole("button", { name: "Send answers", exact: true })
          .isDisabled()),
      );
      await currentPage
        .getByRole("button", { name: "Switch session", exact: true })
        .click();
      await currentPage
        .getByText("Original scope?", { exact: true })
        .last()
        .waitFor();
      if (
        await currentPage
          .getByRole("button", { name: "Show pending questions" })
          .count()
      )
        await currentPage
          .getByRole("button", { name: "Show pending questions" })
          .click();
      assert.equal(
        await pane
          .locator(".async-question")
          .filter({ hasText: "Original scope?" })
          .getByRole("textbox")
          .inputValue(),
        "Original answer",
      );
    } finally {
      release?.();
      await currentPage.close();
    }
  }, 30000);

  test(
    "surfaces async transcript questions in the composer and work flow",
    async () => {
      const currentPage = await openHarness();
      const questionBadge = currentPage.getByRole("button", {
        name: "Show pending questions",
      });
      await questionBadge.waitFor();
      const questionChip = currentPage.locator(".work-question-chip");
      await questionChip.waitFor();
      const [questionColor, thinkingColor, questionBackground] =
        await currentPage.evaluate(() => {
          const question = document.querySelector<HTMLElement>(
            ".work-question-chip",
          );
          const thinking = document.querySelector<HTMLElement>(
            ".work-thinking-chip",
          );
          if (!question || !thinking) throw new Error("missing work chips");
          return [
            getComputedStyle(question).color,
            getComputedStyle(thinking).color,
            getComputedStyle(question).backgroundColor,
          ];
        });
      assert.notEqual(questionColor, thinkingColor);
      assert.notEqual(questionBackground, "rgba(0, 0, 0, 0)");

      await questionBadge.click();
      const questionPane = currentPage.getByLabel("Codex questions");
      await questionPane.getByText("Which scope should this use?").waitFor();
      await questionPane.getByRole("button", { name: "Current file" }).waitFor();
      const questionStyles = await questionPane.evaluate((pane) => {
        const style = getComputedStyle(pane);
        const prompt = getComputedStyle(
          pane.querySelector(".async-question-prompt")!,
        );
        const option = getComputedStyle(
          pane.querySelector(".async-question-options button")!,
        );
        const card = getComputedStyle(pane.querySelector(".async-question")!);
        return {
          width: style.width,
          padding: style.padding,
          radius: style.borderRadius,
          font: prompt.fontSize,
          weight: prompt.fontWeight,
          lineHeight: prompt.lineHeight,
          optionFont: option.fontSize,
          optionRadius: option.borderRadius,
          cardRadius: card.borderRadius,
        };
      });
      emitCodexEvents([
        {
          kind: "notification",
          method: "thread/goal/updated",
          params: {
            threadId,
            turnId: latestTurnId,
            goal: {
              threadId,
              objective: "Use the existing composer styles.",
              status: "active",
            },
          },
          threadId,
          turnId: latestTurnId,
          receivedAt: "2026-10-07T11:00:00.000Z",
        },
      ]);
      await currentPage
        .getByRole("button", { name: "Show goal", exact: true })
        .click();
      const goalPane = currentPage.getByLabel("Codex goal", { exact: true });
      await goalPane.waitFor();
      const goalStyles = await goalPane.evaluate((pane) => {
        const style = getComputedStyle(pane);
        const text = getComputedStyle(pane.querySelector(".codex-goal-objective")!);
        const action = getComputedStyle(pane.querySelector(".codex-goal-action")!);
        return {
          width: style.width,
          padding: style.padding,
          radius: style.borderRadius,
          font: text.fontSize,
          weight: text.fontWeight,
          lineHeight: text.lineHeight,
          optionFont: action.fontSize,
          optionRadius: action.borderRadius,
          cardRadius: action.borderRadius,
        };
      });
      assert.deepEqual(questionStyles, goalStyles);
      await currentPage.close();
    },
    30_000,
  );

  test(
    "aligns title-only thinking rows with neighboring work entries",
    async () => {
      const currentPage = await openHarness();
      const thinkingChip = currentPage.locator(
        ".work-entry-static .work-thinking-chip",
      );
      const commandChip = currentPage.locator(
        ".work-entry:not(.work-entry-static) .work-tool-chip",
      );

      await thinkingChip.waitFor();
      await commandChip.first().waitFor();
      const [thinkingBox, commandBox] = await Promise.all([
        thinkingChip.boundingBox(),
        commandChip.first().boundingBox(),
      ]);

      assert.notEqual(thinkingBox, null);
      assert.notEqual(commandBox, null);
      assert(Math.abs(thinkingBox!.x - commandBox!.x) < 1);
      await currentPage.close();
    },
    30_000,
  );

  test(
    "unmounts collapsed work action rows and remounts them on demand",
    async () => {
      const currentPage = await openHarness();
      emitCodexEvents([
        {
          kind: "notification",
          method: "turn/started",
          params: { threadId, turn: { id: latestTurnId } },
          threadId,
          turnId: latestTurnId,
          receivedAt: "2026-10-01T10:00:07.000Z",
        },
      ]);
      const openGroup = currentPage.locator(".work-action-group[open]").first();
      await openGroup.waitFor();
      assert(await openGroup.locator(".work-action-group-entries").count() > 0);

      const groupId = await openGroup.getAttribute("data-work-action-group");
      assert.notEqual(groupId, null);
      await openGroup.locator(":scope > summary").click();
      const stableGroup = currentPage.locator(
        `[data-work-action-group="${groupId}"]`,
      );
      await waitForCondition(
        async () =>
          (await stableGroup.locator(".work-action-group-entries").count()) ===
          0,
        "Collapsed action rows remained mounted",
      );

      await stableGroup.locator(":scope > summary").click();
      await stableGroup
        .locator(".work-action-group-entries")
        .waitFor({ state: "attached" });
      await currentPage.close();
    },
    30_000,
  );

  test(
    "preserves a paused reader through completion layout",
    async () => {
      const currentPage = await openHarness();
      try {
        const messages = currentPage.locator(".messages");
        await messages.evaluate((element) => {
          element.scrollTop = element.scrollHeight;
        });
        await messages.evaluate((element) => {
          element.dispatchEvent(
            new WheelEvent("wheel", { bubbles: true, deltaY: -700 }),
          );
          element.scrollTop -= 700;
          element.dispatchEvent(new Event("scroll", { bubbles: true }));
        });

        const before = await messages.evaluate((element) => ({
          top: element.scrollTop,
          max: element.scrollHeight - element.clientHeight,
        }));
        assert(before.top < before.max - 100);

        await completeLatestTurn(currentPage);
        await currentPage.waitForTimeout(80);

        const after = await messages.evaluate((element) => ({
          top: element.scrollTop,
          max: element.scrollHeight - element.clientHeight,
        }));
        assert(after.top < after.max - 100);
        assert(Math.abs(after.top - before.top) < 80);
      } finally {
        await currentPage.close();
      }
    },
    30_000,
  );

  test(
    "lets an idle reader scroll away from the tail without a wheel prelude",
    async () => {
      const currentPage = await openHarness();
      const messages = currentPage.locator(".messages");
      await completeLatestTurn(currentPage);
      await messages.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      const targetTop = await messages.evaluate((element) => {
        const next = Math.max(0, element.scrollTop - 700);
        element.scrollTop = next;
        element.dispatchEvent(new Event("scroll", { bubbles: true }));
        return next;
      });
      await currentPage.waitForTimeout(80);

      assert.equal(await messages.evaluate((element) => element.scrollTop), targetTop);
      assert(!(await currentPage
          .locator(".session-tail-follow")
          .getAttribute("class")).includes("active"));
      await currentPage.close();
    },
    30_000,
  );

  test(
    "keeps paged app-server history visible and reachable after the cursor ends",
    async () => {
      olderHistoryAvailable = true;
      historicalWorkGroupCount = 40;
      let currentPage: Page | undefined;
      try {
        currentPage = await openHarness();
        const messages = currentPage.locator(".messages");
        const requestsBeforeScroll = historyRequestCount;
        // A page is measured in turns. The render window grows in messages,
        // including completion markers, so one page can take several reveals.
        const scrollBackTo = async (text: string) => {
          const row = messages.getByText(text, { exact: true });
          for (let step = 0; step < 5 && !(await row.count()); step++) {
            const previousHeight = await messages.evaluate(element => {
              const height = element.scrollHeight;
              element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -700 }));
              element.scrollTop = 0;
              element.dispatchEvent(new Event("scroll", { bubbles: true }));
              return height;
            });
            await waitForCondition(async () =>
              (await row.count()) > 0 ||
              (await messages.evaluate(element => element.scrollHeight)) > previousHeight,
              `Scrolling back stopped making progress before ${text}`,
            );
          }
          await row.waitFor({ timeout: 3000 });
          await row.scrollIntoViewIfNeeded();
          assert(await row.evaluate(element => {
            const viewport = element.closest(".messages")!.getBoundingClientRect();
            const rect = element.getBoundingClientRect();
            return rect.bottom > viewport.top && rect.top < viewport.bottom;
          }), `Could not scroll to ${text}`);
        };
        await scrollBackTo("Older paged request that must remain in scrollback");
        assert.equal(await messages.getByText("Loading earlier messages").count(), 0);
        await scrollBackTo("Oldest loaded request must remain reachable without a cursor");
        assert.equal(historyRequestCount, requestsBeforeScroll + 1, "The exhausted cursor must not be fetched again");
      } finally {
        olderHistoryAvailable = false;
        historicalWorkGroupCount = 0;
        await currentPage?.close();
      }
    },
    30_000,
  );

  test(
    "keeps a paused virtual window anchored while live app-server rows append",
    async () => {
      historicalTurnCount = 180;
      let currentPage: Page | undefined;
      try {
        currentPage = await openHarness();
        const messages = currentPage.locator(".messages");
        const anchor = messages.getByText("Historical request 160");
        await anchor.waitFor();
        await anchor.evaluate((element) => {
          element.scrollIntoView({ block: "center" });
        });
        await messages.evaluate((element) => {
          element.dispatchEvent(
            new WheelEvent("wheel", { bubbles: true, deltaY: -40 }),
          );
          element.dispatchEvent(new Event("scroll", { bubbles: true }));
        });
        const offsetBefore = await anchor.evaluate((element) => {
          const scroller = element.closest(".messages") as HTMLElement;
          return (
            element.getBoundingClientRect().top -
            scroller.getBoundingClientRect().top
          );
        });

        emitCodexEvents(
          Array.from({ length: 80 }, (_, index) => ({
            kind: "notification",
            method: "item/completed",
            params: {
              threadId,
              turnId: latestTurnId,
              item: {
                id: `paused-window-live-answer-${index}`,
                type: "agentMessage",
                text: `Live answer appended while reading ${index}`,
              },
            },
            threadId,
            turnId: latestTurnId,
            receivedAt: new Date(1_780_000_300_000 + index * 1_000).toISOString(),
          })),
        );
        await currentPage.waitForTimeout(120);

        await anchor.waitFor();
        const offsetAfter = await anchor.evaluate((element) => {
          const scroller = element.closest(".messages") as HTMLElement;
          return (
            element.getBoundingClientRect().top -
            scroller.getBoundingClientRect().top
          );
        });
        assert((Math.abs(offsetAfter - offsetBefore)) < 20);
      } finally {
        historicalTurnCount = 18;
        await currentPage?.close();
      }
    },
    30_000,
  );

  test("previews captured section writes from the changed-file chip without fetching disk diffs", async () => {
    usageHistoryItems = [{
      id: "section-write", type: "commandExecution", cwd: "/tmp/treetop-session-lifecycle", status: "completed", aggregatedOutput: "",
      command: "python3 - <<'PY'\nfrom pathlib import Path\np=Path('AGENTS.md');s=p.read_text();start=s.index('Old section');end=s.index('Next section',start);s=s[:start]+'''Preview/export parity: complete pipeline only.\n'''+s[end:];p.write_text(s)\nPY",
    }];
    const currentPage = await openHarness();
    let diskDiffs = 0;
    await currentPage.route("**/api/file-diff**", async route => {
      diskDiffs += 1;
      await route.fulfill({ json: { diff: "WRONG_CURRENT_DISK_CONTENT" } });
    });
    try {
      await currentPage.getByText("Changed 1 file", { exact: true }).last().hover();
      const file = currentPage.locator(".work-changed-tooltip .sparse-artifact-name").filter({ hasText: "AGENTS.md" }).last();
      await file.hover();
      await currentPage.getByText("Captured replacement content (partial file)", { exact: true }).waitFor();
      assert((await currentPage.locator(".sparse-artifact-diff").last().innerText()).includes("Preview/export parity: complete pipeline only."));
      assert.equal(diskDiffs, 0);
    } finally {
      usageHistoryItems = [];
      await currentPage.close();
    }
  }, 30_000);

  test("shows reconstructed plus/minus section diffs across action groups", async () => {
    usageHistoryItems = [
      { id: "section-before", type: "commandExecution", cwd: "/tmp/treetop-session-lifecycle", status: "completed", command: "sed -n '10,14p' AGENTS.md", aggregatedOutput: "Old section\nold instructions\n\nNext section\n" },
      { id: "section-commentary", type: "agentMessage", text: "I will replace the old section with the concise rule." },
      { id: "section-after", type: "commandExecution", cwd: "/tmp/treetop-session-lifecycle", status: "completed", aggregatedOutput: "", command: "python3 - <<'PY'\nfrom pathlib import Path\np=Path('AGENTS.md');s=p.read_text();start=s.index('Old section');end=s.index('Next section',start);s=s[:start]+'''Preview/export parity: complete pipeline only.\n'''+s[end:];p.write_text(s)\nPY" },
    ];
    const currentPage = await openHarness();
    let diskDiffs = 0;
    await currentPage.route("**/api/file-diff**", async route => { diskDiffs += 1; await route.fulfill({ json: { diff: "WRONG_CURRENT_DISK_CONTENT" } }); });
    try {
      await currentPage.getByText("Changed 1 file", { exact: true }).last().hover();
      await currentPage.locator(".work-changed-tooltip .sparse-artifact-name").filter({ hasText: "AGENTS.md" }).last().hover();
      const diff = currentPage.locator(".sparse-artifact-diff").last();
      await diff.locator(".line.remove").filter({ hasText: "-old instructions" }).waitFor();
      assert((await diff.locator(".line.add").innerText()).includes("+Preview/export parity: complete pipeline only."));
      assert.equal(await diff.locator(".line.hunk").innerText(), "@@ -10,3 +10,1 @@");
      assert.equal(diskDiffs, 0);
      await currentPage.mouse.move(890, 10);
      await diff.waitFor({ state: "hidden" });
      const round = currentPage.locator(".work-foldout").last();
      if (await round.getAttribute("open") === null) await round.locator(":scope > summary").click();
      const steps = round.locator(".work-detail-toggle");
      if (!(await steps.innerText()).includes("Showing all")) await steps.click();
      await waitForCondition(async () => (await steps.innerText()).includes("Showing all"), "Work steps did not expand");
      const group = currentPage.locator(".work-action-group").last();
      // Showing all steps changes auto-open state. Wait for the native details
      // toggle and Svelte's lazy body to agree before toggling it ourselves.
      await waitForCondition(async () =>
        (await group.getAttribute("open") !== null) ===
        (await group.locator(":scope > .work-action-group-entries").count() > 0),
        "Action group did not settle after expanding work steps");
      if (await group.getAttribute("open") === null) await group.locator(":scope > summary").press("Enter");
      await group.locator(":scope > .work-action-group-entries").waitFor();
      await currentPage.locator(".work-file-edit-preview .work-preview-path").last().hover({ timeout: 5000 });
      await currentPage.locator(".visual-preview-diff-tooltip .line.remove").filter({ hasText: "-old instructions" }).waitFor();
      assert((await currentPage.locator(".visual-preview-diff-tooltip .line.add").innerText()).includes("+Preview/export parity: complete pipeline only."));
      assert.equal(diskDiffs, 0);
    } finally {
      usageHistoryItems = [];
      await currentPage.close();
    }
  }, 30_000);

  test(
    "renders Mermaid fences as diagrams in app-server messages",
    async () => {
      const currentPage = await openHarness();
      const pageErrors: string[] = [];
      currentPage.on("pageerror", (error) => pageErrors.push(error.message));
      await completeLatestTurn(currentPage);
      const diagram = currentPage.locator(".mermaid-diagram");
      await diagram.waitFor({ state: "attached" });
      try {
        await waitForCondition(
          async () =>
            (await diagram.getAttribute("data-mermaid-status")) === "rendered",
          "Mermaid diagram did not render",
        );
      } catch {
        const diagramState = await diagram.evaluateAll((elements) =>
          elements.map((element) => ({
            status: (element as HTMLElement).dataset.mermaidStatus,
            parent: element.parentElement?.className,
            connected: element.isConnected,
            html: element.outerHTML,
          })),
        );
        throw new Error(
          `Mermaid diagram did not render (${JSON.stringify(diagramState)}; errors: ${pageErrors.join(" | ") || "none"})`,
        );
      }
      assert.equal(await diagram.locator("svg").count(), 1);
      assert.equal(await currentPage.locator("code.language-mermaid").count(), 0);
      await currentPage.close();
    },
    30_000,
  );

  test(
    "keeps a late prior reply before an optimistic next request",
    async () => {
      const currentPage = await openHarness();
      const composer = currentPage.locator("textarea.composer-input");
      await composer.fill("Start the next request");
      await composer.press("Enter");
      await currentPage
        .locator(".messages")
        .getByText("Start the next request")
        .waitFor();

      await completeLatestTurn(currentPage);
      const transcriptText = await currentPage.locator(".messages").innerText();
      assert(
        transcriptText.indexOf("The previous answer arrived during completion reconciliation.") <
          transcriptText.indexOf("Start the next request"),
      );

      await waitForCondition(
        async () =>
          (await currentPage.locator(".messages").evaluate((element) =>
            Math.abs(
              element.scrollHeight - element.clientHeight - element.scrollTop,
            ),
          )) < 4,
        "SessionView did not keep following the new turn tail",
      );
    },
    30_000,
  );

  test(
    "keeps the sent request before its response when app-server confirms the user item late",
    async () => {
      const currentPage = await openHarness();
      const composer = currentPage.locator("textarea.composer-input");
      await composer.fill("Start the next request");
      await composer.press("Enter");
      await currentPage
        .locator(".messages")
        .getByText("Start the next request")
        .waitFor();
      await currentPage.waitForTimeout(150);

      emitCodexEvents([
        {
          kind: "notification",
          method: "item/completed",
          params: {
            threadId,
            turnId: "turn-next",
            item: {
              id: "next-answer",
              type: "agentMessage",
              text: "This is the new turn response.",
            },
          },
          threadId,
          turnId: "turn-next",
          receivedAt: "2026-10-01T10:00:10.000Z",
        },
      ]);
      await currentPage.getByText("This is the new turn response.").waitFor();

      emitCodexEvents([
        {
          kind: "notification",
          method: "item/completed",
          params: {
            threadId,
            turnId: "turn-next",
            item: {
              id: "next-user",
              type: "userMessage",
              content: [{ type: "text", text: "Start the next request" }],
            },
          },
          threadId,
          turnId: "turn-next",
          receivedAt: "2026-10-01T10:00:11.000Z",
        },
      ]);

      await waitForCondition(async () => {
        const transcriptText = await currentPage.locator(".messages").innerText();
        return (
          transcriptText.indexOf("Start the next request") >= 0 &&
          transcriptText.indexOf("Start the next request") <
            transcriptText.indexOf("This is the new turn response.")
        );
      }, "The canonical user row moved behind its app-server response");
      await currentPage.close();
    },
    30_000,
  );

  test("keeps a long app-server turn following while its current action group grows", async () => {
    historicalWorkGroupCount = 140;
    const currentPage = await openHarness();
    try {
      emitCodexEvents([
        {
          kind: "notification",
          method: "turn/started",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: { turn: { id: latestTurnId } },
        },
      ]);
      await currentPage.waitForTimeout(200);
      const userRows = await currentPage
        .locator(".messages .user-message")
        .count();
      await currentPage
        .locator(".messages")
        .evaluate((el) => el.dispatchEvent(new Event("scroll")));
      await currentPage.waitForTimeout(100);
      assert.equal(
        await currentPage.locator(".messages .user-message").count(),
        userRows,
        "A no-movement layout notification loaded older history while following",
      );
      const group = await currentPage
        .locator(".work-action-group[open]")
        .last()
        .elementHandle();
      assert(group);
      const liveBody = currentPage.locator(
        ".work-foldout-live > .work-foldout-body",
      );
      await liveBody.evaluate((body) => {
        const el = body as HTMLElement;
        el.dataset.minimumScrollTop = String(el.scrollTop);
        const sample = () => {
          if (!el.isConnected) return;
          el.dataset.minimumScrollTop = String(
            Math.min(Number(el.dataset.minimumScrollTop), el.scrollTop),
          );
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      const values = await currentPage.evaluateHandle(() => {
        const measured = { reads: 0, animated: false };
        const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth")!.get!;
        Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
          configurable: true,
          get() {
            if (this.matches(".work-summary-chip > span")) measured.reads++;
            return width.call(this);
          },
        });
        const sample = () => {
          measured.animated = Array.from(document.querySelectorAll(".work-summary-chip > span"))
            .some((value) => value.getAnimations().length > 0);
          if (!measured.animated) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
        return measured;
      });
      for (let index = 0; index < 25; index++) {
        const beforeTop = await liveBody.evaluate((body) => {
          const el = body as HTMLElement;
          el.dataset.minimumScrollTop = String(el.scrollTop);
          return el.scrollTop;
        });
        const marker = `Planning live action ${index}`;
        emitCodexEvents([
          {
            kind: "notification",
            method: "item/completed",
            threadId,
            turnId: latestTurnId,
            receivedAt: new Date().toISOString(),
            params: {
              item: {
                id: `long-turn-reasoning-${index}`,
                type: "reasoning",
                summary: [{ type: "summary_text", text: marker }],
              },
            },
          },
          {
            kind: "notification",
            method: "item/completed",
            threadId,
            turnId: latestTurnId,
            receivedAt: new Date().toISOString(),
            params: {
              item: {
                id: `long-turn-command-${index}`,
                type: "commandExecution",
                command: `cat src/action-${index}.ts`,
                status: "completed",
                aggregatedOutput: "Done",
                durationMs: 1000,
              },
            },
          },
        ]);
        const latest = currentPage
          .locator(".work-action-group[open]")
          .getByText(`action-${index}.ts`);
        await latest.waitFor({ state: "attached", timeout: 5000 });
        assert(
          await group.evaluate((el) => el.isConnected),
          "Appending an action replaced the open group's DOM",
        );
        await currentPage.waitForTimeout(100);
        const lowestTop = await liveBody.evaluate((body) =>
          Number((body as HTMLElement).dataset.minimumScrollTop),
        );
        assert(
          lowestTop >= beforeTop - 4,
          `Action ${index} flashed back from ${beforeTop}px to ${lowestTop}px`,
        );
        const geometry = await latest.evaluate((el) => {
          const outer = el.closest(".messages")!;
          const body = el.closest(".work-foldout-body")!;
          const viewport = outer.getBoundingClientRect();
          const nested = body.getBoundingClientRect();
          const text = el.getBoundingClientRect();
          return {
            textTop: text.top,
            textBottom: text.bottom,
            top: Math.max(viewport.top, nested.top),
            bottom: Math.min(viewport.bottom, nested.bottom),
            outerTop: outer.scrollTop,
            bodyTop: body.scrollTop,
            bodyHeight: body.scrollHeight,
            bodyClient: body.clientHeight,
          };
        });
        assert(
          geometry.textTop >= geometry.top - 4 &&
            geometry.textBottom <= geometry.bottom + 4,
          `Action ${index} is outside the followed viewport: ${JSON.stringify(geometry)}`,
        );
        assert.equal(
          await currentPage
            .locator(".session-tail-follow")
            .getAttribute("aria-label"),
          "Following latest transcript messages",
        );
      }
      assert.deepEqual(await values.jsonValue(), { reads: 0, animated: true },
        "Updating summary counts should animate without a synchronous width read");
      await liveBody.hover();
      await currentPage.mouse.wheel(0, -40);
      await waitForCondition(
        async () =>
          (await currentPage.locator(".messages .user-message").count()) >
          userRows,
        "Reader scrolling did not load older history",
      );
      await waitForCondition(
        async () =>
          await liveBody.evaluate(
            (el) => el.scrollHeight - el.clientHeight - el.scrollTop > 20,
          ),
        "Reader scrolling did not leave the live-body tail",
      );
      await currentPage.waitForTimeout(100);
      await liveBody.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await waitForCondition(
        async () =>
          (await currentPage
            .locator(".session-tail-follow")
            .getAttribute("aria-label")) ===
          "Following latest transcript messages",
        "History restoration detached the outer viewport after the reader returned to the live-body tail",
      );
    } finally {
      historicalWorkGroupCount = 0;
      await currentPage.close();
    }
  }, 90000);

  test("promotes a completed steered reply from history and follows the next response", async () => {
    const currentPage = await openHarness({
      setup: async (page) => {
        await page.route("**/api/codex-app/thread?**", async (route) => {
          if (
            new URL(route.request().url()).searchParams.get("threadId") !==
            threadId
          )
            return route.continue();
          const body = threadPage(false);
          const older = body.thread.turns[1]!;
          body.thread.turns[1] = {
            ...older,
            items: [
              older.items[0],
              {
                id: "steered-progress",
                type: "agentMessage",
                text: "First progress report.",
              },
              {
                id: "steered-request",
                type: "userMessage",
                content: [{ type: "text", text: "Adjust the approach" }],
              },
              {
                id: "steered-tool",
                type: "commandExecution",
                command: "bun test",
                status: "completed",
              },
              {
                id: "steered-answer",
                type: "agentMessage",
                text: "Completed steered reply",
              },
            ],
          };
          await route.fulfill({ json: body });
        });
      },
    });
    try {
      const reply = currentPage
        .locator(".messages > .msg")
        .getByText("Completed steered reply", { exact: true });
      await reply.waitFor({ timeout: 3000 });
      assert.equal(await reply.count(), 1);
      emitCodexEvents([
        {
          kind: "notification",
          method: "item/completed",
          threadId,
          turnId: latestTurnId,
          receivedAt: new Date().toISOString(),
          params: {
            item: {
              id: "reply-after-steered-history",
              type: "agentMessage",
              text: "Fresh response after reopening",
            },
          },
        },
      ]);
      await waitForCondition(
        async () =>
          currentPage
            .getByText("Fresh response after reopening", { exact: true })
            .evaluate((el) => {
              const rect = el.getBoundingClientRect();
              const nested = el
                .closest(".work-foldout-body")
                ?.getBoundingClientRect();
              const viewport = el.closest(".messages")!.getBoundingClientRect();
              return (
                rect.top >=
                  Math.max(viewport.top, nested?.top ?? viewport.top) - 4 &&
                rect.bottom <=
                  Math.min(viewport.bottom, nested?.bottom ?? viewport.bottom) + 4
              );
            }),
        "Next response was outside the followed viewport",
      );
    } finally {
      await currentPage.close();
    }
  }, 30000);

  for (const nextTurnStarts of [false, true]) {
    test(`completion preserves the position of a reader scrolling a live work timeline${nextTurnStarts ? " when the next turn starts in the same batch" : ""}`, async () => {
      historicalWorkGroupCount = 24;
      const currentPage = await openHarness();
      try {
        emitCodexEvents([
          {
            kind: "notification",
            method: "turn/started",
            threadId,
            turnId: latestTurnId,
            receivedAt: new Date().toISOString(),
            params: { turn: { id: latestTurnId } },
          },
        ]);
        const visibleWork = currentPage.locator(
          ".messages .work-foldout-live > .work-foldout-body",
        );
        await visibleWork.waitFor({ timeout: 3000 });
        // A visible foldout can still be aligning to its last action.
        // Start the reader gesture only once the overflow is scrollable.
        await waitForCondition(
          () => visibleWork.evaluate((body) =>
            body.scrollHeight - body.clientHeight > 240 &&
            body.scrollHeight - body.clientHeight - body.scrollTop < 2,
          ),
          "Live work never reached its initial tail",
        );
        await visibleWork.hover();
        await currentPage.mouse.wheel(0, -240);
        await waitForCondition(
          async () =>
            (await currentPage
              .locator(".session-tail-follow")
              .getAttribute("aria-label")) ===
            "Jump to latest transcript message",
          "Reader did not pause follow",
        );
        const viewport = currentPage.locator(".messages");
        const readPosition = (text?: string | null) =>
          viewport.evaluate((el, text) => {
            const body = el.querySelector(".work-foldout-body");
            if (!body) return null;
            const box = body.getBoundingClientRect();
            const outer = el.getBoundingClientRect();
            for (const paragraph of body.querySelectorAll<HTMLElement>(
              ".work-step-text p, .work-response .md p, .work-agent-message p",
            )) {
              const r = paragraph.getBoundingClientRect();
              if (
                text
                  ? paragraph.textContent === text
                  : r.top >= Math.max(box.top, outer.top) + 8 &&
                    r.bottom <= Math.min(box.bottom, outer.bottom)
              ) {
                return {
                  text: paragraph.textContent,
                  top: r.top,
                  outerScroll: el.scrollTop,
                  bodyScroll: body.scrollTop,
                  bodyTop: box.top,
                  clipTop: outer.top,
                };
              }
            }
            return null;
          }, text);
        await waitForCondition(
          async () => !!(await readPosition()),
          "No progress message inside the reader viewport",
        );
        await currentPage.waitForTimeout(180);
        const before = await readPosition();
        assert(before);
        latestTurnComplete = true;
        const receivedAt = new Date().toISOString();
        emitCodexEvents([
          {
            kind: "notification",
            method: "item/completed",
            threadId,
            turnId: latestTurnId,
            receivedAt,
            params: {
              item: {
                id: "latest-answer",
                type: "agentMessage",
                text:
                  "The previous answer arrived during completion reconciliation.\n\n" +
                  "Final response.\n\n".repeat(12),
              },
            },
          },
          {
            kind: "notification",
            method: "turn/completed",
            threadId,
            turnId: latestTurnId,
            receivedAt,
            params: { turn: { id: latestTurnId, status: "completed" } },
          },
          ...(nextTurnStarts
            ? [
                {
                  kind: "notification" as const,
                  method: "turn/started",
                  threadId,
                  turnId: "next-turn-after-reader-pause",
                  receivedAt,
                  params: { turn: { id: "next-turn-after-reader-pause" } },
                },
              ]
            : []),
        ]);
        await currentPage
          .locator(".messages > .msg")
          .getByText(
            "The previous answer arrived during completion reconciliation.",
            { exact: true },
          )
          .waitFor({ timeout: 3000 });
        await currentPage.waitForTimeout(200);
        const after = await readPosition(before.text);
        assert(after, "Completion removed the paragraph the reader was reading");
        assert(
          Math.abs(after.top - before.top) < 5,
          `Reader position moved: ${JSON.stringify({ before, after })}`,
        );
        await currentPage
          .getByRole("button", { name: "Jump to latest transcript message" })
          .click();
        await currentPage
          .getByRole("button", { name: "Following latest transcript messages" })
          .waitFor();
        assert(
          await viewport.evaluate(
            (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 5,
          ),
        );
      } finally {
        historicalWorkGroupCount = 0;
        latestTurnComplete = false;
        await currentPage.close();
      }
    }, 30000);
  }

  for (const width of [760, 360]) {
    for (const sendRequest of [true, false]) {
      test(`keeps each separate app-server response visible without an explicit end jump at ${width}px (${sendRequest ? "sent" : "resumed"} request)`, async () => {
        const currentPage = await openHarness();
        try {
          await currentPage
            .locator(".session-lifecycle-stage")
            .evaluate((el, width) => {
              (el as HTMLElement).style.width = `${width}px`;
            }, width);
          const turnId = sendRequest ? "turn-next" : latestTurnId;
          if (sendRequest) {
            await completeLatestTurn(currentPage);
            const composer = currentPage.locator("textarea.composer-input");
            await composer.fill("Keep following this request");
            await composer.press("Enter");
            await currentPage
              .locator(".messages .user-message")
              .filter({ hasText: "Keep following this request" })
              .waitFor();
            await currentPage.waitForTimeout(200);
            emitCodexEvents([
              {
                kind: "notification",
                method: "turn/started",
                threadId,
                turnId: "turn-next",
                receivedAt: new Date().toISOString(),
                params: { threadId, turn: { id: "turn-next" } },
              },
              {
                kind: "notification",
                method: "item/completed",
                threadId,
                turnId,
                receivedAt: new Date().toISOString(),
                params: {
                  threadId,
                  turnId,
                  item: {
                    id: "repeated-user",
                    type: "userMessage",
                    content: [
                      { type: "text", text: "Keep following this request" },
                    ],
                  },
                },
              },
            ]);
          }
          const item = (value: Record<string, unknown>) => ({
            kind: "notification",
            method: "item/completed",
            threadId,
            turnId,
            receivedAt: new Date().toISOString(),
            params: { threadId, turnId, item: value },
          });
          for (let index = 0; index < 12; index++) {
            emitCodexEvents([
              item({
                id: `repeated-command-${index}`,
                type: "commandExecution",
                command: [
                  "cat src/example.ts",
                  "rg example src",
                  "python3 -c 'print(1)'",
                  "bun test",
                ][index % 4],
                status: "completed",
                aggregatedOutput: "Done",
                durationMs: 1000,
              }),
              item({
                id: `repeated-answer-${index}`,
                type: "agentMessage",
                text:
                  "Progress for this request.\n\n".repeat([12, 1, 6][index % 3]) +
                  `REPEATED_RESPONSE_${index}`,
              }),
            ]);
            const latest = currentPage.getByText(`REPEATED_RESPONSE_${index}`, {
              exact: true,
            });
            await latest.waitFor({ state: "attached" });
            await currentPage.waitForTimeout(200);
            const geometry = await latest.evaluate((el) => {
              const outer = el.closest(".messages")!;
              const body = el.closest(".work-foldout-body");
              const viewport = outer.getBoundingClientRect();
              const nested = body?.getBoundingClientRect();
              const text = el.getBoundingClientRect();
              return {
                outerTop: outer.scrollTop,
                outerHeight: outer.scrollHeight,
                outerClient: outer.clientHeight,
                bodyTop: body?.scrollTop,
                bodyHeight: body?.scrollHeight,
                bodyClient: body?.clientHeight,
                textTop: text.top,
                textBottom: text.bottom,
                top: Math.max(viewport.top, nested?.top ?? viewport.top),
                bottom: Math.min(
                  viewport.bottom,
                  nested?.bottom ?? viewport.bottom,
                ),
              };
            });
            assert(
              geometry.textTop >= geometry.top - 4 &&
                geometry.textBottom <= geometry.bottom + 4,
              `Response ${index} was pulled out of view: ${JSON.stringify(geometry)}`,
            );
            assert.equal(
              await currentPage
                .locator(".session-tail-follow")
                .getAttribute("aria-label"),
              "Following latest transcript messages",
            );
          }
        } finally {
          await currentPage.close();
        }
      }, 30000);
    }
  }

  for (const scenario of [
    { name: "short request confirmed before response", paragraphs: 0, confirmFirst: true, paused: false },
    { name: "long request confirmed before response", paragraphs: 12, confirmFirst: true, paused: false },
    { name: "long request confirmed after response", paragraphs: 12, confirmFirst: false, paused: false },
    { name: "reader scroll before confirmation", paragraphs: 12, confirmFirst: true, paused: true },
  ]) {
    test(`follows the first app-server response while respecting reader intent: ${scenario.name}`, async () => {
      const currentPage = await openHarness();
      try {
        await completeLatestTurn(currentPage);
        const text = "New request\n\n" + "Please check this part of the implementation.\n\n".repeat(scenario.paragraphs);
        const composer = currentPage.locator("textarea.composer-input");
        await composer.fill(text);
        await composer.press("Enter");
        await currentPage.locator(".messages .user-message").filter({ hasText: "New request" }).waitFor();
        await waitForCondition(async () => await currentPage.locator(".messages").evaluate(el =>
          el.scrollHeight - el.clientHeight - el.scrollTop < 4), "Sending did not follow the new request");
        await currentPage.waitForTimeout(200);
        const handle = currentPage.locator(".session-tail-follow");
        const messages = currentPage.locator(".messages");
        if (scenario.paused) {
          const box = (await messages.boundingBox())!;
          await currentPage.mouse.move(box.x + 4, box.y + 30);
          await currentPage.mouse.wheel(0, -500);
          await waitForCondition(async () => await handle.getAttribute("aria-label") === "Jump to latest transcript message", "Reader wheel did not pause follow");
          await currentPage.waitForTimeout(150);
        }
        const readerTop = await messages.evaluate(el => el.scrollTop);
        const confirmUser = () => emitCodexEvents([
          { kind: "notification", method: "item/completed", threadId, turnId: "turn-next", receivedAt: new Date().toISOString(),
            params: { item: { id: "next-user", type: "userMessage", content: [{ type: "text", text }] } } },
        ]);
        emitCodexEvents([
          { kind: "notification", method: "turn/started", threadId, turnId: "turn-next", receivedAt: new Date().toISOString(),
            params: { threadId, turn: { id: "turn-next" } } },
        ]);
        if (scenario.confirmFirst) {
          confirmUser();
          await currentPage.waitForTimeout(150);
          assert.equal(await handle.getAttribute("aria-label"), scenario.paused ? "Jump to latest transcript message" : "Following latest transcript messages", "Confirming the user row must retain reader intent");
        }
        emitCodexEvents([
          { kind: "notification", method: "item/completed", threadId, turnId: "turn-next", receivedAt: new Date().toISOString(),
            params: { item: { id: "next-first-answer", type: "agentMessage", text: "I will check the implementation.\n\n".repeat(18) + "FIRST_RESPONSE_TAIL" } } },
        ]);
        const response = currentPage.getByText("FIRST_RESPONSE_TAIL", { exact: true });
        await response.waitFor({ state: "attached" });
        if (!scenario.confirmFirst) confirmUser();
        await currentPage.waitForTimeout(250);
        if (scenario.paused) {
          assert.equal(await handle.getAttribute("aria-label"), "Jump to latest transcript message");
          assert(Math.abs(await messages.evaluate(el => el.scrollTop) - readerTop) < 4, "Confirmation or first response moved a paused reader");
        } else {
          const geometry = await response.evaluate(el => {
            const viewport = el.closest(".messages")!.getBoundingClientRect();
            const body = el.closest(".work-foldout-body")?.getBoundingClientRect();
            const text = el.getBoundingClientRect();
            return { textTop: text.top, textBottom: text.bottom,
              top: Math.max(viewport.top, body?.top ?? viewport.top),
              bottom: Math.min(viewport.bottom, body?.bottom ?? viewport.bottom) };
          });
          assert(geometry.textBottom <= geometry.bottom + 4 && geometry.textTop >= geometry.top - 4,
            `First response tail is offscreen: ${JSON.stringify(geometry)}`);
          assert.equal(await handle.getAttribute("aria-label"), "Following latest transcript messages");
        }
      } finally {
        await currentPage.close();
      }
    }, 30_000);
  }
});


test("MCP stages labeled native input, preserves user drafts and queues explicit sends", async () => {
  const page = await openHarness();
  const initialRequests = turnRequestCount;
  try {
    emitCodexEvents([{ kind: "notification", method: "turn/started", threadId, turnId: latestTurnId,
      receivedAt: "2026-10-01T10:00:10.000Z", params: { turn: { id: latestTurnId } } }]);
    await page.getByRole("button", { name: "Stop Codex", exact: true }).waitFor();
    const act = (operation: string, text?: string, draftId?: string) => page.evaluate(async args => {
      const { applySessionInput } = await import("/src/mcp-session-input.ts");
      return applySessionInput({ action: "session_input", source: "__codex_app__:lifecycle-thread", sessionId: "lifecycle-thread", ...args });
    }, { operation, text, draftId });
    const composer = page.locator("textarea.composer-input");
    await composer.fill("User is typing");
    assert.equal((await act("stage", "AI follow-up")).status, "draft_exists");
    assert.equal(await composer.inputValue(), "User is typing");
    await composer.fill("");
    const staged = await act("stage", "AI follow-up");
    assert.equal(staged.status, "staged");
    await page.locator(".ai-filled-label").waitFor();
    assert.equal(turnRequestCount, initialRequests);
    await composer.fill("AI follow-up edited");
    assert.equal((await act("submit", "AI follow-up", staged.draftId as string)).status, "draft_changed");
    assert.match(await page.locator(".ai-filled-label").innerText(), /edited/);
    await composer.fill("AI follow-up");
    assert.equal((await act("submit", "AI follow-up", staged.draftId as string)).status, "queued");
    const input = await act("inspect") as any;
    assert.equal(input.inputState, "empty");
    assert.equal(input.queue[0].text, "AI follow-up");
    assert.equal(input.queue[0].author, "ai");
    await page.getByRole("button", { name: "Show queued messages", exact: true }).click();
    await page.locator(".codex-queue .ai-filled-label").waitFor();
    assert.equal(turnRequestCount, initialRequests);
  } finally { await page.close(); }
}, 30_000);


test("MCP sends idle native input once and reports CLI input as unknown", async () => {
  const page = await openHarness();
  const before = turnRequestCount;
  try {
    const result = await page.evaluate(async () => {
      const { applySessionInput } = await import("/src/mcp-session-input.ts");
      return applySessionInput({ action: "session_input", operation: "send", source: "__codex_app__:lifecycle-thread", sessionId: "lifecycle-thread", text: "Explicit MCP send" });
    });
    assert.equal(result.status, "submitted");
    assert.equal(turnRequestCount, before + 1);
    assert.equal(turnRequestInputs.at(-1)?.text, "Explicit MCP send");
    assert.equal(await page.locator("textarea.composer-input").inputValue(), "");
  } finally { await page.close(); }
  const terminalPage = await browser.newPage();
  try {
    await terminalPage.goto(`${origin}/test/browser/session-view-lifecycle.html?terminal`, { waitUntil: "networkidle" });
    await terminalPage.locator(".session").waitFor();
    const result = await terminalPage.evaluate(async () => {
      const { applySessionInput } = await import("/src/mcp-session-input.ts");
      return applySessionInput({ action: "session_input", operation: "stage", source: "__codex_app__:lifecycle-thread", sessionId: "lifecycle-thread", text: "Do not blindly type" });
    });
    assert.equal(result.status, "input_unknown");
    assert.equal(result.queueState, "unknown");
    assert.equal(turnRequestCount, before + 1);
  } finally { await terminalPage.close(); }
}, 30_000);
