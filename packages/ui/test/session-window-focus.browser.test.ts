import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { chromium, webkit } from "playwright-core";
import { createServer, preview } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

for (const recoveryCase of ["typing", "idle-transcript", "in-flight", "covered", "cancelled", "cancelled-unload"] as const) {
const firstSnapshotInFlight = recoveryCase === "in-flight" || recoveryCase === "cancelled";
const name = {
  "idle-transcript": "a restored indexed transcript recovers from a stalled first read without further input",
  typing: "stream recovery and session data stay fresh during continuous typing",
  "in-flight": "stream recovery refreshes after a pre-connection snapshot already in flight",
  covered: "stream recovery reuses a fresh load started after connection",
  cancelled: "stream recovery cancels a trailing refresh when the app hides",
  "cancelled-unload": "cancelled reloads retain link navigation, hints and context menus",
}[recoveryCase];
test(name, { timeout: recoveryCase === "idle-transcript" ? 150000 : 60000 }, async () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const cacheDir = await mkdtemp(resolve(tmpdir(), "treetop-focus-vite-"));
  // Replay the same stalled read against a packaged UI without contacting
  // its daemon. Normal source runs still compile the current checkout.
  const dist = recoveryCase === "idle-transcript" && process.env.TREETOP_TEST_UI_DIST;
  const server = dist ? await preview({
    root, configFile: false, build: { outDir: resolve(dist) },
    preview: { host: "127.0.0.1", port: 0 }, logLevel: "error",
  }) : await createServer({ root, configFile: false, cacheDir,
    optimizeDeps: { entries: ["src/main.ts"] },
    plugins: [svelte()],
    resolve: { alias: { "@treetop/nicifier": resolve(root, "../nicifier/src/index.ts") } },
    server: { host: "127.0.0.1", port: 0, hmr: false }, logLevel: "error",
  });
  let browser;
  try {
    if ("listen" in server) await server.listen();
    const address = server.httpServer!.address();
    assert(address && typeof address !== "string");
    const engine = process.env.TREETOP_TEST_BROWSER ?? "chromium";
    assert(engine === "chromium" || engine === "webkit");
    browser = engine === "webkit"
      ? await webkit.launch({ headless: true })
      : await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true });
    const page = await browser.newPage();
    const repoRow = page.locator('[data-repo-id="freshness-probe"]');
    let repoRequests = 0;
    let releaseInitialSnapshot = () => {};
    const initialSnapshotGate = new Promise<void>(resolve => { releaseInitialSnapshot = resolve; });
    let repoRevision = 0;
    let sessionRevision = 0;
    const restore = recoveryCase === "idle-transcript";
    const source = "/history/conversation.jsonl";
    const sessionId = "restored";
    const cwd = "/freshness-probe";
    const exchange = [
      { role: "user", blocks: [{ type: "text", text: "Check the change" }] },
      { role: "assistant", blocks: [{ type: "text", text: "Here is the completed review" }] },
    ];
    let reads = 0;
    const errors: string[] = [];
    const openedLinks: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/open-default") {
        openedLinks.push(route.request().postDataJSON().path);
        return route.fulfill({ json: { ok: true } });
      }
      if (restore && path === "/api/prefs" && route.request().method() === "GET") {
        return route.fulfill({ json: {
          "supergit:openSessions": JSON.stringify({
            [cwd]: [{ agent: "claude", source, resumeSessionId: sessionId, surface: "terminal" }],
          }),
        } });
      }
      if (restore && path === "/api/session/preview") return route.fulfill({ json: exchange });
      if (path === "/api/repos") {
        repoRequests++;
        const repo = { id: "freshness-probe", name: `Snapshot ${repoRevision}`, path: "/freshness-probe", addedAt: "2026-01-01", worktrees: restore ? [{
          path: cwd, head: "abcdef", branch: "main",
          fileStatus: { staged: 0, unstaged: 0, untracked: 0 },
          branchStatus: { ahead: 0, behind: 0 },
          agents: [{
            source, agent: "claude", cwd, sessionId, lastActive: "2026-01-02T00:00:00Z",
            lastUserMessage: "Old indexed prompt", messageCount: 900,
          }],
        }] : [], remotes: [] };
        if (firstSnapshotInFlight && repoRequests === 1) await initialSnapshotGate;
        return route.fulfill({ contentType: "application/x-ndjson", body: JSON.stringify({ type: "manifest", repos: [repo] }) + "\n" + JSON.stringify({ type: "repo", repo }) + "\n" });
      }
      if (path === "/api/agent-usage") return route.fulfill({ json: { agents: {} } });
      if (path === "/api/work-time") return route.fulfill({ json: { rows: [], paused: false } });
      if (path === "/api/sessions/batch") {
        const { sources } = route.request().postDataJSON();
        if (restore) {
          if (++reads === 1) {
            await initialSnapshotGate;
            return route.fulfill({ status: 503, json: {} });
          }
          return route.fulfill({ json: { results: [{
            source, status: 200, etag: "current",
            body: JSON.stringify({ agent: "claude", sessionId, cwd, messages: exchange }),
          }] } });
        }
        return route.fulfill({ json: { results: sources.map(({ source }: { source: string }) => ({
          source, status: 200, etag: String(sessionRevision), body: JSON.stringify({ source, revision: sessionRevision }),
        })) } });
      }
      const lists = ["/api/notes", "/api/events", "/api/terminals", "/api/terminals/persisted", "/api/shells", "/api/daemons", "/api/messages", "/api/reminders", "/api/peers", "/api/active-sends", "/api/editors"];
      return route.fulfill({ json: lists.includes(path) ? [] : {} });
    });
    await page.addInitScript(() => {
      // EventSource is the external transport boundary; exercise App's actual
      // reconnect/onopen wiring without connecting to a user's daemon.
      window.EventSource = class extends EventTarget {
        static CONNECTING = 0; static OPEN = 1; static CLOSED = 2;
        readyState = 1;
        onopen: (() => void) | null = null;
        onerror = null;
        onmessage = null;
        constructor() {
          super();
          if (!(window as any).firstStream) (window as any).firstStream = this;
          else setTimeout(() => this.onopen?.(), 0);
        }
        close() { this.readyState = 2; }
      } as unknown as typeof EventSource;
    });
    await page.goto(`http://127.0.0.1:${address.port}/`, {
      waitUntil: firstSnapshotInFlight || restore ? "domcontentloaded" : "networkidle",
      timeout: restore ? 90000 : 30000,
    });
    if (restore) {
      // No forced poll, click, scroll, or focus change after landing.
      try {
        await page.locator(".session-body-deferred").getByText("Here is the completed review").waitFor();
        await page.waitForFunction(() => document.body.classList.contains("ui-idle"));
        assert.equal(reads, 1);
      } finally {
        releaseInitialSnapshot();
      }
      await page.locator(".messages .msg").getByText("Here is the completed review").first().waitFor({ timeout: 5000 });
      assert.equal(await page.locator(".session-body-deferred").count(), 0);
      assert.equal(await page.locator(".messages").count(), 1);
      assert.equal(reads, 2);
      assert.deepEqual(errors, []);
      return;
    }
    if (firstSnapshotInFlight) {
      await page.waitForFunction(() => !!(window as any).firstStream);
      const requestDeadline = Date.now() + 4000;
      while (repoRequests === 0 && Date.now() < requestDeadline) await page.waitForTimeout(10);
      assert(repoRequests > 0, `App did not request its first snapshot: ${errors.join("; ")}`);
    } else {
      await page.waitForTimeout(2200);
      assert(repoRequests > 0, `App did not load: ${errors.join("; ")}`);
      await repoRow.getByText("Snapshot 0").waitFor();
    }
    if (recoveryCase === "cancelled-unload") {
      await page.evaluate(() => {
        window.addEventListener("beforeunload", event => event.preventDefault(), { once: true });
        const cancelled = !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
        if (!cancelled) throw new Error("The simulated reload was not cancelled");
        const anchor = document.createElement("a");
        anchor.id = "cancelled-reload-link";
        anchor.href = "https://example.test/still-active";
        anchor.textContent = "Still active";
        document.body.append(anchor);
        anchor.focus();
      });
      const link = page.locator("#cancelled-reload-link");
      assert.equal(await link.getAttribute("title"), "https://example.test/still-active");
      await link.dispatchEvent("contextmenu", { button: 0 });
      await page.locator(".selection-context-menu").getByText("Open Link", { exact: true }).click({ timeout: 3000 });
      await page.waitForFunction(() => !document.querySelector(".selection-context-menu"));
      await link.click();
      const deadline = Date.now() + 3000;
      while (openedLinks.length < 2 && Date.now() < deadline) await page.waitForTimeout(10);
      assert.deepEqual(openedLinks, ["https://example.test/still-active", "https://example.test/still-active"]);
      assert.deepEqual(errors, []);
      return;
    }
    // A snapshot taken before connection can finish either before or after
    // SSE opens. Neither case may swallow the missed-gap catch-up.
    repoRevision = 1;
    await page.evaluate(covered => {
      const stream = (window as any).firstStream;
      stream.onopen();
      if (covered) stream.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ kind: "rename_repo" }) }));
    }, recoveryCase === "covered");
    if (firstSnapshotInFlight) {
      await page.waitForTimeout(150);
      assert.equal(repoRequests, 1, "Recovery must share the older load until it settles");
      if (recoveryCase === "cancelled") {
        await page.evaluate(() => {
          Object.defineProperty(document, "hidden", { configurable: true, value: true });
          document.dispatchEvent(new Event("visibilitychange"));
        });
      }
      releaseInitialSnapshot();
      if (recoveryCase === "cancelled") {
        await repoRow.getByText("Snapshot 0").waitFor();
        await page.waitForTimeout(200);
        assert.equal(repoRequests, 1, "Hiding must retire the pending trailing catch-up");
        assert.deepEqual(errors, []);
        return;
      }
    }
    await repoRow.getByText("Snapshot 1").waitFor({ timeout: 4000 });
    if (firstSnapshotInFlight || recoveryCase === "covered") {
      await page.waitForTimeout(200);
      assert.equal(repoRequests, 2, "Recovery must be covered by exactly one fresh read after connection");
      assert.deepEqual(errors, []);
      return;
    }
    await page.evaluate(async () => {
      const path = "/src/session-poll.ts";
      const { registerSessionPoll } = await import(/* @vite-ignore */path);
      const revisions = Array<number>(50).fill(-1);
      const unregister = revisions.map((_, index) => {
        const source = `/typing-freshness-${index}.jsonl`;
        return registerSessionPoll({
          source, getSessionId: () => undefined,
          onSession: (body: string) => {
            const response = JSON.parse(body);
            if (response.source !== source) throw new Error("Session response reached the wrong row");
            revisions[index] = response.revision;
          },
          onInflight: () => {},
        });
      });
      (window as any).sessionRevisions = revisions;
      (window as any).unregisterTypingProbe = () => unregister.forEach(off => off());
    });
    const allAtRevision = (revision: number) =>
      (window as any).sessionRevisions.every((value: number) => value === revision);
    await page.waitForFunction(allAtRevision, 0);
    const before = repoRequests;
    sessionRevision = 1;
    await page.evaluate(() => {
      const input = document.createElement("textarea");
      input.id = "typing-probe"; document.body.append(input); input.focus();
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.keyboard.type("a");
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    let typing = true;
    let sent = 1;
    const input = (async () => {
      while (typing) {
        await page.keyboard.type("a", { delay: 50 });
        sent++;
      }
    })();
    try {
      await page.waitForTimeout(1100);
      assert.equal(repoRequests, before + 1, "App return must refresh once even while typing continues");
      assert(await page.evaluate(allAtRevision, 1), "App return left stale sessions while typing");
      sessionRevision = 2;
      await page.evaluate(async () => {
        const path = "/src/session-poll.ts";
        const { requestSessionPollNow } = await import(/* @vite-ignore */path);
        await requestSessionPollNow();
      });
      assert(await page.evaluate(allAtRevision, 2), "Explicit session refresh was suppressed while typing");
      sessionRevision = 3;
      await page.waitForFunction(allAtRevision, 3, { timeout: 3000 });
    } finally {
      typing = false;
      await input;
    }
    assert.equal(await page.locator("#typing-probe").inputValue(), "a".repeat(sent));
    await page.waitForTimeout(200);
    assert.equal(repoRequests, before + 1, "Resume and stream recovery must coalesce into one refresh");
    await page.evaluate(() => (window as any).unregisterTypingProbe());
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close(); await server.close();
    assert.equal(dirname(cacheDir), resolve(tmpdir()));
    await rm(cacheDir, { recursive: true, force: true });
  }
});
}

test("a visible new terminal starts despite stale ancestor animation hints", {timeout:60000}, async () => {
  const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
  const cacheDir=await mkdtemp(resolve(tmpdir(),"treetop-focus-vite-"));
  const server=await createServer({root,configFile:false,
    cacheDir,
    optimizeDeps:{entries:["src/NewSessionCol.svelte"]},
    plugins:[svelte({compilerOptions:{compatibility:{componentApi:4}}})],
    resolve:{alias:{"@treetop/nicifier":resolve(root,"../nicifier/src/index.ts")}},
    server:{host:"127.0.0.1",port:0,hmr:false},logLevel:"error",
  });
  let browser;
  try {
    await server.listen();const address=server.httpServer!.address();assert(address&&typeof address!=="string");
    browser=await chromium.launch({channel:process.platform==="win32"?"msedge":"chrome",headless:true,timeout:20000});
    const page=await browser.newPage();let spawns=0;
    const pageErrors:string[]=[];
    page.on("pageerror",error=>{if(pageErrors.length<2)pageErrors.push(error.stack ?? error.message);});
    await page.route("**/api/**",route=>{
      if(route.request().method()==="POST"&&new URL(route.request().url()).pathname==="/api/terminals") {
        spawns++;return route.fulfill({json:{id:"test-terminal",pid:1}});
      }
      return route.fulfill({json:{}});
    });
    await page.route("**/",route=>route.fulfill({contentType:"text/html",body:'<div class="row row-offscreen"><div class="session-col col-offscreen" style="width:600px;height:500px"><div id="target"></div></div></div>'}));
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await page.evaluate(async()=>{
      const path="/src/NewSessionCol.svelte";
      const {default:Col}=await import(/* @vite-ignore */path);
      (window as any).Col=Col;
    });
    const spawn=page.waitForResponse(response=>new URL(response.url()).pathname==="/api/terminals",{timeout:5000});
    await page.evaluate(()=>{
      (window as any).col=new (window as any).Col({target:document.querySelector("#target"),props:{
        agent:"shell",source:"__new__:shell:visibility-probe",wtPath:"C:/probe",cwd:"C:/probe",cmd:["cmd.exe"],procName:"probe",spawnReady:true,
      }});
    });
    try {await spawn;} catch(error) {
      console.error(JSON.stringify({pageErrors,rect:await page.locator("#target").boundingBox()}));
      throw error;
    }
    assert.equal(spawns,1);
    assert.equal(await page.locator(".col-offscreen").count(),1);
    await page.evaluate(async()=>{
      (window as any).col.$destroy();
      const target=document.querySelector<HTMLElement>("#target")!;
      target.style.marginTop="5000px";
      (window as any).col=new (window as any).Col({target,props:{
        agent:"shell",source:"__new__:shell:offscreen-probe",wtPath:"C:/probe",cwd:"C:/probe",cmd:["cmd.exe"],procName:"probe",spawnReady:true,
      }});
      await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
    });
    assert.equal(spawns,1);
    assert.equal(await page.locator(".session-body-deferred").count(),1);
    const revealed=page.waitForResponse(response=>new URL(response.url()).pathname==="/api/terminals",{timeout:5000});
    await page.locator("#target").scrollIntoViewIfNeeded();
    await revealed;assert.equal(spawns,2);
    await page.evaluate(async()=>{
      (window as any).col.$destroy();
      const target=document.querySelector<HTMLElement>("#target")!;
      target.style.marginTop="0";target.parentElement!.style.display="none";
      (window as any).col=new (window as any).Col({target,props:{
        agent:"shell",source:"__new__:shell:hidden-probe",wtPath:"C:/probe",cwd:"C:/probe",cmd:["cmd.exe"],procName:"probe",spawnReady:true,
      }});
      await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
    });
    assert.equal(spawns,2);
    assert.equal(await page.locator(".session-body-deferred").count(),1);
    await page.evaluate(()=>{(window as any).col.$destroy();});
    await page.evaluate(() => {
      const target = document.querySelector<HTMLElement>("#target")!;
      target.parentElement!.style.display = "";
      (window as any).stopCalls = 0;
      (window as any).col = new (window as any).Col({ target, props: {
        agent: "shell", source: "__new__:shell:stop-probe", wtPath: "C:/probe", cwd: "C:/probe", cmd: ["cmd.exe"], procName: "probe", spawnReady: false,
        onDispose: () => { (window as any).stopCalls++; return new Promise((_resolve, reject) => { (window as any).rejectStop = reject; }); },
      }});
    });
    await page.locator(".dispose-btn").first().click();
    await page.getByText("Stopping…", {exact:true}).waitFor();
    await page.waitForFunction(() => (window as any).stopCalls === 1, undefined, {timeout:3000});
    await page.evaluate(() => (window as any).rejectStop(new Error("Connection lost; retry stop")));
    await page.getByRole("alert").getByText("Connection lost; retry stop").waitFor();
    assert.equal(await page.getByText("Stopping…", {exact:true}).count(), 0);
    await page.locator(".dispose-btn").first().click();
    await page.waitForFunction(() => (window as any).stopCalls === 2, undefined, {timeout:3000});
    await page.evaluate(() => { (window as any).rejectStop(new Error("retry")); });
  } finally {
    await browser?.close();await server.close();
    assert.equal(dirname(cacheDir),resolve(tmpdir()));
    await rm(cacheDir,{recursive:true,force:true});
  }
});

test("returning to the app restores session input focus without stealing other focus", { timeout: 30000 }, async () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const cacheDir = await mkdtemp(resolve(tmpdir(), "treetop-focus-vite-"));
  const server = await createServer({
    root,
    configFile: false,
    cacheDir,
    optimizeDeps: { entries: ["src/session-window-focus.ts"] },
    resolve: { alias: { "@treetop/nicifier": resolve(root, "../nicifier/src/index.ts") } },
    server: { host: "127.0.0.1", port: 0 },
    logLevel: "error",
  });
  let browser;
  try {
    await server.listen();
    const address = server.httpServer!.address();
    assert(address && typeof address !== "string");
    browser = await chromium.launch({
      channel: process.platform === "win32" ? "msedge" : "chrome",
      headless: true,
    });
    const page = await browser.newPage();
    await page.route("**/", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<html><body></body></html>",
      }),
    );
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await page.setContent(`
      <div class="session-col" data-session-source="chat-session"><textarea id="chat">draft text</textarea></div>
      <div class="session-col"><textarea id="terminal" class="xterm-helper-textarea"></textarea></div>
      <input id="search"><dialog><input id="modal"></dialog>
    `);
    const result = await page.evaluate(async () => {
      // Load the actual helper through Vite, with real DOM focus and events.
      const modulePath = "/src/session-window-focus.ts";
      const { installSessionWindowFocus } = await import(
        /* @vite-ignore */ modulePath
      );
      const dispose = installSessionWindowFocus(document, window);
      const el = (id: string) =>
        document.getElementById(id) as HTMLTextAreaElement;
      const leave = () => {
        window.dispatchEvent(new Event("blur"));
        (document.activeElement as HTMLElement).blur();
      };
      const returnToApp = async () => {
        window.dispatchEvent(new Event("focus"));
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
        return document.activeElement?.id;
      };
      el("chat").focus();
      el("chat").setSelectionRange(2, 5);
      leave();
      const chat = await returnToApp();
      const selection = [el("chat").selectionStart, el("chat").selectionEnd];
      el("terminal").focus();
      leave();
      const terminal = await returnToApp();
      // Packaged WebView2 can emit only native activation notifications,
      // then report document focus a frame later than the host window.
      el("chat").focus();
      window.dispatchEvent(new CustomEvent("treetop:native-window-focus", { detail: { focused: false } }));
      el("chat").blur();
      const originalHasFocus = document.hasFocus.bind(document);
      let focusReady = false;
      document.hasFocus = () => focusReady;
      window.dispatchEvent(new CustomEvent("treetop:native-window-focus", { detail: { focused: true } }));
      await new Promise<void>(resolve => requestAnimationFrame(() => { focusReady = true; resolve(); }));
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const nativeReturn = document.activeElement?.id;
      document.hasFocus = originalHasFocus;
      el("chat").blur();
      // The WebView may have missed deactivation while Windows suspended it.
      window.dispatchEvent(new CustomEvent("treetop:native-window-focus", { detail: { focused: true } }));
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const nativeWithoutBlur = document.activeElement?.id;
      let refocused = 0;
      el("chat").addEventListener("focus", () => refocused++);
      // A delayed native activation duplicates the ordinary focus event. It
      // must not blur/refocus the caret the user has already started using.
      window.dispatchEvent(new CustomEvent("treetop:native-window-focus", { detail: { focused: true } }));
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const nativeSameInput = refocused === 0 && document.activeElement?.id === "chat";
      // A later activation with a missed blur must still repair routing.
      await new Promise(resolve => setTimeout(resolve, 1050));
      window.dispatchEvent(new CustomEvent("treetop:native-window-focus", {detail:{focused:true}}));
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const nativeLaterRepair = refocused > 0 && document.activeElement?.id === "chat";
      leave();
      el("chat").closest(".session-col")!.setAttribute("data-session-source", "chat-session");
      el("chat").outerHTML = '<textarea id="chat">draft text</textarea>';
      const replacedInput = await returnToApp();
      leave();
      el("chat").closest(".session-col")!.outerHTML = '<div class="session-col" data-session-source="chat-session"><textarea id="chat">draft text</textarea></div>';
      const replacedColumn = await returnToApp();
      leave();
      let delayedFocusReady = false;
      document.hasFocus = () => delayedFocusReady;
      window.dispatchEvent(new CustomEvent("treetop:native-window-focus", { detail: { focused: true } }));
      await new Promise(resolve => setTimeout(resolve, 650));
      delayedFocusReady = true;
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const slowNativeReturn = document.activeElement?.id;
      document.hasFocus = originalHasFocus;
      leave();
      el("search").focus();
      const search = await returnToApp();
      el("chat").focus();
      leave();
      document.querySelector("dialog")!.showModal();
      const modal = await returnToApp();
      document.querySelector("dialog")!.close();
      el("terminal").focus();
      leave();
      el("terminal").remove();
      const removed = await returnToApp();
      el("search").focus();
      leave();
      const outside = await returnToApp();
      el("chat").focus();
      leave();
      dispose();
      const disposed = await returnToApp();
      return {
        chat,
        selection,
        terminal,
        nativeReturn,
        nativeWithoutBlur,
        nativeSameInput,
        nativeLaterRepair,
        replacedInput,
        replacedColumn,
        slowNativeReturn,
        search,
        modal,
        removed,
        outside,
        disposed,
      };
    });
    assert.deepEqual(result, {
      chat: "chat",
      selection: [2, 5],
      terminal: "terminal",
      nativeReturn: "chat",
      nativeWithoutBlur: "chat",
      nativeSameInput: true,
      nativeLaterRepair: true,
      replacedInput: "chat",
      replacedColumn: "chat",
      slowNativeReturn: "chat",
      search: "search",
      modal: "modal",
      removed: "",
      outside: "",
      disposed: "",
    });
  } finally {
    await browser?.close();
    await server.close();
    assert.equal(dirname(cacheDir), resolve(tmpdir()));
    await rm(cacheDir, { recursive: true, force: true });
  }
});
