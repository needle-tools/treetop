import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright-core";
import { createServer } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

test("nested reminder dialogs restore focus and hide on Close and Escape", { timeout: 30000 }, async () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const fixture = await mkdtemp(join(root, "test/.nested-dialog-"));
  let server, browser;
  try {
    await writeFile(join(fixture, "index.html"), '<div id="app"></div><script type="module" src="./main.ts"></script>');
    await writeFile(join(fixture, "main.ts"), `
      import { mount } from "svelte";
      import "/src/styles/tokens.css";
      import "/src/styles/overlays.css";
      import Harness from "./Harness.svelte";
      mount(Harness, { target: document.getElementById("app") });
    `);
    await writeFile(join(fixture, "Harness.svelte"), `<script>
      import Reminders from "/src/Reminders.svelte";
      let panel, reminders;
      const reminder = { id: "fixture", title: "Review reminder", status: "scheduled", dueAt: "2026-12-01T10:00:00Z" };
    </script>
    <button on:click={() => panel.showModal()}>Open panel</button>
    <dialog bind:this={panel} class="settings-dialog" aria-label="Reminder panel">
      <button on:click={() => panel.close()}>Close panel</button>
      <button on:click={() => reminders.view(reminder)}>Open reminder</button>
    </dialog>
    <Reminders bind:this={reminders} addToast={() => 0} dismissToast={() => {}} focusReminder={async () => {}} />`);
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
    await page.route("**/api/reminders", route => route.fulfill({ json: [] }));
    await page.goto(`http://127.0.0.1:${address.port}/test/${fixture.split(/[\\/]/).pop()}/index.html`);

    const trigger = page.getByRole("button", { name: "Open panel" });
    const dialog = page.locator('dialog[aria-label="Reminder panel"]');
    await trigger.click();
    await dialog.getByRole("button", { name: "Close panel" }).click();
    assert.equal(await dialog.evaluate(el => (el as HTMLDialogElement).open), false);
    assert.equal(await dialog.isVisible(), false, "A closed dialog must disappear from the dashboard");

    await trigger.focus();
    await page.keyboard.press("Enter");
    const opener = dialog.getByRole("button", { name: "Open reminder" });
    const details = page.getByRole("dialog", { name: "Review reminder" });
    await opener.focus();
    await page.keyboard.press("Enter");
    await details.getByRole("button", { name: "Close", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await details.waitFor({ state: "hidden", timeout: 5000 });
    assert.equal(await dialog.evaluate(el => (el as HTMLDialogElement).open), true);
    assert.equal(await opener.evaluate(el => el === document.activeElement), true);

    await opener.click();
    await details.getByRole("button", { name: "Close reminder details" }).click();
    await details.waitFor({ state: "hidden", timeout: 5000 });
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

test("reminders restore focus and recap continues after close and renders safe Markdown", { timeout: 90000 }, async () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const fixture = await mkdtemp(join(root, "test/.activity-recap-"));
  let server, browser;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  try {
    await writeFile(join(fixture, "index.html"), '<div id="app"></div><script type="module" src="./main.ts"></script>');
    await writeFile(join(fixture, "main.ts"), "import { mount } from 'svelte'; import Harness from './Harness.svelte'; mount(Harness,{target:document.getElementById('app')});");
    await writeFile(join(fixture, "Harness.svelte"), `<script>
      import ActivityRecap from '/src/ActivityRecap.svelte';
      import Reminders from '/src/Reminders.svelte';
      import '/src/styles/overlays.css';
      let recap, reminders, notice, navigation = '';
      const reminder = { id: 'fixture', title: 'Review reminder', message: 'Reminder details', status: 'scheduled', dueAt: '2026-12-01T10:00:00Z' };
      function notify(value) { notice = value; return 1; }
      </script>
      <button on:click={() => reminders.view(reminder)}>Open reminder</button>
      <Reminders bind:this={reminders} addToast={() => 0} dismissToast={() => {}} focusReminder={async () => {}} />
      <button on:click={() => recap.show()}>Open recap</button>
      <ActivityRecap bind:this={recap} {notify} dismissNotification={() => { notice?.onDismiss?.(); notice=null; }} projects={[{id:'cloud',name:'Needle Cloud',path:'/projects/cloud'}]}
        openReference={reference => navigation = reference.type + ':' + reference.value}/>
      <output aria-label="Navigation target">{navigation}</output>
      {#if notice}<button on:click={() => { const n=notice; (n.onClick ?? n.action?.onClick)?.(); }}>{notice.title}</button>
      {#each notice.actions ?? [] as action}<button on:click={() => { action.onClick(); }}>{action.label}</button>{/each}{/if}`);
    server = await createServer({ root, configFile: false, cacheDir: join(fixture, ".vite"),
      resolve: { alias: { "@treetop/nicifier": resolve(root, "../nicifier/src/index.ts") } },
      plugins: [svelte()], server: { host: "127.0.0.1", port: 0 }, logLevel: "error" });
    await server.listen();
    const address = server.httpServer!.address();
    assert(address && typeof address !== "string");
    browser = process.env.TREETOP_TEST_BROWSER === "webkit"
      ? await webkit.launch()
      : await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome", headless: true });
    const page = await browser.newPage({ timezoneId: "Europe/Berlin" });
    let calls = 0;
    let summariesAvailable = false;
    let generatedSince = 0;
    await page.clock.install({time:new Date("2026-11-11T09:40:00+01:00")});
    await page.addInitScript(() => localStorage.setItem("supergit:recapLastActivity", String(Date.now() - 9 * 3600_000)));
    await page.route("**/api/reminders", route => route.fulfill({ json: [] }));
    await page.route("**/api/activity-recap?**", async route => {
      if (route.request().method() === "GET") {
        await route.fulfill({ json: { available: summariesAvailable, recap: null } });
        return;
      }
      calls++;
      generatedSince = Number(new URL(route.request().url()).searchParams.get("since"));
      await ready;
      const latest = { key: "new", title: "A quieter workspace takes root", since: 1700000000000, until: 1700086400000,
        references: [{ href: '#recap-session-known', type: 'session', value: '/sessions/known.jsonl', label: 'Editor checks' }],
        body: '### \u{1F335} Done\n- **Shipped** _updates_ to terminal sharing and recap history. ~~Old approach~~ replaced; <u>ready</u> for review. &#x1f389;\n- <img src=x onerror="window.unsafe=true">**Needle Cloud** thumbnail fixes are committed.\n\n### \u{1F331} In progress\n[Editor checks](#recap-session-known) cover reconnect reliability. [Unknown reference](#recap-session-fake) must not navigate.\n\n### \u{1F3DC}\uFE0F Next\nReview the remaining browser checks and today\'s reminder to inspect disk usage.', model: "codex:small", inputTokens: 120, outputTokens: 30 };
      await route.fulfill({ json: { recap: latest, recaps: [latest, { ...latest, key: "old", since: 1699913600000, until: 1700000000000, body: "- Older highlights", inputTokens: 80 }] } });
    });
    await page.goto(`http://127.0.0.1:${address.port}/test/${fixture.split(/[\\/]/).pop()}/index.html`);
    const reminderTrigger = page.getByRole("button", { name: "Open reminder", exact: true });
    const reminderDialog = page.getByRole("dialog", { name: "Review reminder" });
    await reminderTrigger.click();
    await reminderDialog.waitFor();
    // A native close event is queued. A reopen before that event runs must
    // survive the previous dialog's cleanup.
    await reminderTrigger.evaluate(async trigger => {
      const dialog = document.querySelector("dialog")!;
      const closed = new Promise<void>(resolve => dialog.addEventListener("close", () => resolve(), { once: true }));
      dialog.querySelector<HTMLButtonElement>(".settings-close")!.click();
      trigger.click();
      await closed;
    });
    await reminderDialog.waitFor({ timeout: 3000 });
    await page.keyboard.press("Escape");
    await reminderDialog.waitFor({ state: "hidden" });
    for (const closeButton of ["Close reminder details", "Close", null]) {
      await reminderTrigger.focus();
      await page.keyboard.press("Enter");
      await reminderDialog.waitFor();
      if (closeButton) await reminderDialog.getByRole("button", { name: closeButton, exact: true }).click();
      else await page.keyboard.press("Escape");
      await reminderDialog.waitFor({ state: "hidden" });
      assert.equal(await reminderTrigger.evaluate(el => el === document.activeElement), true, "Focus returns to the reminder opener");
    }
    await page.getByRole("button", { name: "Open recap", exact: true }).waitFor();
    await page.waitForTimeout(150);
    assert.equal(await page.getByRole("button", { name: "Catch up...", exact: true }).count(), 0,
      "Returning after a long break must not offer a recap with no summaries");
    summariesAvailable = true;
    await page.reload();
    await page.getByRole("button", { name: "Catch up...", exact: true }).waitFor();
    assert.equal(calls, 0, "Offering a recap must not start generation");
    await page.getByRole("button", { name: "Remind me in one hour", exact: true }).click();
    assert.equal(calls, 0, "Snoozing must not generate a recap");
    const originalSince = await page.evaluate(() => JSON.parse(localStorage.getItem("supergit:recapCatchUp")!).since);
    assert.equal(originalSince,Date.parse("2026-11-10T00:00:00+01:00"),"Morning catch-up should include yesterday's work, not just the sleeping interval");
    await page.reload();
    await page.getByRole("button", { name: "Open recap", exact: true }).waitFor();
    await page.clock.fastForward(59 * 60_000);
    assert.equal(await page.getByRole("button", { name: "Catch up...", exact: true }).count(), 0);
    await page.clock.fastForward(61_000);
    await page.getByRole("button", { name: "Catch up...", exact: true }).waitFor();
    const generation = page.waitForRequest(request => request.method() === "POST" && request.url().includes("/api/activity-recap?"));
    await page.getByRole("button", { name: "Catch up...", exact: true }).click();
    await generation;
    await page.locator("dialog .loading-spinner").waitFor();
    assert.equal(generatedSince, originalSince, "Snooze must preserve the pre-break recap range");
    assert((await page.locator("dialog").innerText()).includes("Generating highlights"));
    await page.getByRole("button", { name: "Close recap" }).click();
    assert.equal(await page.locator("dialog").isVisible(), false);
    release();
    await page.getByRole("button", { name: "Activity recap ready" }).click();
    await page.locator("dialog ul li").first().waitFor();
    assert.equal(await page.locator("#recap-title").innerText(), "A quieter workspace takes root");
    assert.deepEqual(await page.locator(".recap-text h3").allTextContents(), ["Done", "In progress", "Next"]);
    assert.equal(await page.locator("dialog ul").evaluate(el => getComputedStyle(el).listStyleType), "none");
    await page.evaluate(() => document.fonts.ready);
    assert(await page.evaluate(() => document.fonts.check('14px "Treetop Nunito Sans"')));
    assert(await page.evaluate(() => document.fonts.check('italic 24px "Treetop Plex Serif"')));
    assert.equal(await page.locator("dialog ul li").count(), 2);
    assert.equal(await page.locator("dialog strong").first().innerText(), "Shipped");
    assert.equal(await page.getByRole("link", { name: "Unknown reference" }).count(), 0);
    assert.equal(await page.locator("dialog em").innerText(), "updates");
    assert.equal(await page.locator("dialog del").innerText(), "Old approach");
    assert.equal(await page.locator("dialog u").innerText(), "ready");
    assert((await page.locator("dialog .recap-text").innerText()).includes(String.fromCodePoint(0x1f389)));
    assert.equal(await page.evaluate(() => (window as any).unsafe), undefined);
    assert.equal(await page.locator("dialog [onerror]").count(), 0);
    assert.equal(calls, 1, "Opening the completed notification must reuse its result");
    assert((await page.locator("dialog footer").innerText()).includes("120 input tokens"));
    assert(!(await page.locator("dialog").innerText()).includes("?"));
    const latestFooter = await page.locator("dialog footer").innerText();
    assert(latestFooter.includes("From ") && latestFooter.includes(" to "));
    await page.getByRole("button", { name: "Older recap", exact: true }).click();
    assert.equal(await page.locator("dialog ul li").innerText(), "Older highlights");
    assert((await page.locator("dialog footer").innerText()).includes("80 input tokens"));
    assert.notEqual(await page.locator("dialog footer").innerText(), latestFooter);
    await page.getByRole("button", { name: "Newer recap", exact: true }).click();
    assert.equal(await page.locator("dialog footer").innerText(), latestFooter);
    assert.equal(calls, 1, "History navigation must not regenerate recaps");
    if (process.env.TREETOP_RECAP_SCREENSHOT) await page.locator("dialog").screenshot({ path: process.env.TREETOP_RECAP_SCREENSHOT });
    await page.setViewportSize({ width: 390, height: 844 });
    const bounds = await page.locator("dialog").boundingBox();
    assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390, "Recap must fit the mobile viewport");
    assert.equal(await page.locator(".recap-text").evaluate(el => getComputedStyle(el).columnCount), "1");
    if (process.env.TREETOP_RECAP_SCREENSHOT) await page.locator("dialog").screenshot({ path: process.env.TREETOP_RECAP_SCREENSHOT.replace(/\.png$/, "-mobile.png") });
    await page.getByRole("link", { name: "Needle Cloud", exact: true }).click();
    assert.equal(await page.getByLabel("Navigation target").innerText(), "project:/projects/cloud");
    assert.equal(await page.locator("dialog").isVisible(), false);
    await page.getByRole("button", { name: "Activity recap ready" }).click();
    await page.getByRole("link", { name: "Editor checks", exact: true }).click();
    assert.equal(await page.getByLabel("Navigation target").innerText(), "session:/sessions/known.jsonl");
    assert.equal(calls, 1, "Project/session navigation must use saved references without generation");
  } finally {
    release();
    await browser?.close();
    await server?.close();
    assert.equal(dirname(fixture), join(root, "test"));
    await rm(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});
