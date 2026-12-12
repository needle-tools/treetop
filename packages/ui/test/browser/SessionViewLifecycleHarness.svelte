<script lang="ts">
  import SessionView from "../../src/SessionView.svelte";
  import NewSessionCol from "../../src/NewSessionCol.svelte";
  import SessionDock from "../../src/SessionDock.svelte";
  import Diff from "../../src/Diff.svelte";
  import { createCodexTranscriptNormalizer } from "@treetop/nicifier";
  import { cmdForOpenSession, codexAppSource } from "../../src/storage";
  import type { SubagentParentContext } from "../../src/session-source-routing";

  let threadId = "lifecycle-thread";
  const cwd = "/tmp/treetop-session-lifecycle";
  let working = false;
  let stopped = false;
  const terminalType = new URLSearchParams(location.search).get("terminal");
  const terminal = terminalType !== null;
  const shellTerminal = terminalType === "new-shell";
  const claudeTerminal = terminalType === "claude" || terminalType === "new-claude";
  const dockProbe = new URLSearchParams(location.search).has("dock-probe");
  const offscreenTerminal = new URLSearchParams(location.search).has("offscreen-terminal");
  const newTerminal = shellTerminal || terminalType === "new" || terminalType === "new-claude";
  const probeDockEntries = dockProbe ? Array.from({ length: 60 }, (_, i) => ({
    source: `dock-shell-${i}`, wtPath: cwd, rowKey: cwd, repoId: `${i}`,
    agent: "shell" as const, repoName: `Repo ${i}`, title: `Shell ${i}`,
    working: false, awaiting: false, exited: false, terminalActive: false,
  })) : [];
  const probeDockStatuses = probeDockEntries.map(({ repoId, repoName }) => ({
    repoId, repoName, ahead: 0, behind: 0, staged: 0, unstaged: 1, untracked: 0,
  }));
  const diffProbe = new URLSearchParams(location.search).has("diff-probe");
  const toolPercentProbe = new URLSearchParams(location.search).has("tool-percent-transcript");
  let settingsGeneration = 0;
  let selectedModel: string | undefined;
  let resumeModel: string | undefined;
  let selectedEffort: string | undefined;
  const transcriptNormalizer = createCodexTranscriptNormalizer();
  const toolPercentMessages = [
    { timestamp: "2026-10-14T12:00:00Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Check the directory" }] } },
    { timestamp: "2026-10-14T12:00:01Z", type: "response_item", payload: { type: "reasoning", summary: [{ type: "summary_text", text: "Checking the directory" }] } },
    { timestamp: "2026-10-14T12:00:02Z", type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "percent-command", arguments: JSON.stringify({ cmd: "cat src/example.ts" }) } },
    { timestamp: "2026-10-14T12:00:04Z", type: "response_item", payload: { type: "function_call_output", call_id: "percent-command", output: "Exit code: 0\nWall time: 2.0000 seconds\nOutput:\n/tmp/example" } },
    { timestamp: "2026-10-14T12:00:05Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Directory checked." }] } },
  ].flatMap(record => transcriptNormalizer.ingest(record).messages);
  const longDiff = [
    "diff --git a/example.ts b/example.ts", "--- a/example.ts", "+++ b/example.ts",
    "@@ -1,2 +1,3 @@", "-short old line", `-${"old_variable\t値 ".repeat(50)}`,
    "+short new line", `+${"new_variable\t値 ".repeat(60)}`, " unchanged context",
  ].join("\n");
  let attachTermId: string | undefined = offscreenTerminal || claudeTerminal || (terminal && !newTerminal && terminalType !== "spawn") ? "test-terminal" : undefined;
  let awaitingInput = false;
  let openedSubagentId = "";
  const lanes = new URLSearchParams(location.search).has("lanes");
  const verticalLanes =
    new URLSearchParams(location.search).get("lanes") === "vertical";
  const laneScrollBehavior = new URLSearchParams(location.search).has("smooth")
    ? "smooth"
    : "auto";
  let laneViewport: HTMLDivElement;
  let openedSubagentContext: SubagentParentContext | undefined;
  const parentTaskContext: SubagentParentContext | undefined = new URLSearchParams(location.search).has("parent-task")
    ? { sourceKind: "app-server", subagent: { id: threadId, action: "spawn", status: "running", nickname: "renderer_review", task: "Inspect **the entire renderer**.\n\nPreserve scrolling and subscriptions.", model: "gpt-6-astra", effort: "high" } }
    : undefined;
</script>

{#if dockProbe}
  <SessionDock entries={probeDockEntries} dockRepoStatuses={probeDockStatuses} />
{/if}

{#if toolPercentProbe}
  <aside class="tool-percent-transcript-probe" style="position:fixed;inset:0 auto auto 0;width:760px;height:560px;z-index:999999">
    <SessionView agent="codex" source="/tool-percent-transcript.jsonl" initialMode="read" renderOnly
      transcriptSessionOverride={{ agent: "codex", sessionId: "percent-transcript", cwd, messages: toolPercentMessages }} />
  </aside>
{/if}

{#if diffProbe}
  <aside aria-label="Long diff sizing probe" style="position:fixed;inset:20px auto auto 20px;width:440px;display:grid;gap:16px;z-index:999999">
    {#each [false, true] as compact}
      <div class="diff-sizing-probe" style="width:440px;min-width:0">
        <Diff text={longDiff} {compact} label="example.ts" copyable />
      </div>
    {/each}
  </aside>
{/if}

<div
  class:lane-viewport={lanes}
  class:sessions-strip={lanes && !verticalLanes}
  class:vertical-lanes={verticalLanes}
  bind:this={laneViewport}
>
  <main class="session-lifecycle-stage" data-working={working} data-stopped={stopped} style:transform={offscreenTerminal ? "translateX(3000px)" : undefined}>
    {#if newTerminal}
      {#key settingsGeneration}
        <NewSessionCol
          agent={shellTerminal ? "shell" : claudeTerminal ? "claude" : "codex"}
          source={claudeTerminal ? "__new__:claude:lifecycle" : "__new__:codex:lifecycle"}
          wtPath={cwd}
          {cwd}
          procName="test-settings-terminal"
          ownerId={threadId}
          resumeSessionId={threadId}
          cmd={shellTerminal ? ["sh"] : claudeTerminal ? ["claude"] : cmdForOpenSession({
            agent: "codex",
            resumeSessionId: threadId,
            codexResumeModel: selectedModel,
            codexEffort: selectedEffort,
          }, "sh")}
          {attachTermId}
          awaiting={awaitingInput}
          {working}
          on:awaitingChange={(event) => { awaitingInput = event.detail.awaiting; }}
          on:workingChange={(event) => { working = event.detail.working; }}
          on:spawn={(event) => { attachTermId = event.detail.id; }}
          on:terminalSettingsStop={(event) => { if (attachTermId === event.detail.id) attachTermId = undefined; }}
          on:setCodexModel={(event) => { selectedModel = event.detail.model; settingsGeneration += 1; }}
          on:setCodexEffort={(event) => { selectedEffort = event.detail.effort; settingsGeneration += 1; }}
        />
      {/key}
    {:else}
      <SessionView
        agent={claudeTerminal ? "claude" : "codex"}
        source={claudeTerminal ? "/test-claude-session.jsonl" : codexAppSource(threadId)}
        resumeSessionId={threadId}
        wtPath={cwd}
        visualAppEnabled={true}
        visualAppStopped={stopped}
        {attachTermId}
        initialMode={terminal ? "terminal" : "read"}
        codexModelOverride={selectedModel}
        model={terminal ? "gpt-6.1" : undefined}
        codexResumeModel={terminal ? resumeModel : undefined}
        codexEffortOverride={selectedEffort}
        terminalSettingsGeneration={settingsGeneration}
        onSetCodexModel={(model) => { selectedModel = model; resumeModel = model; settingsGeneration += 1; }}
        onSetCodexEffort={(effort) => { selectedEffort = effort; settingsGeneration += 1; }}
        onSpawn={(id) => { if (terminal) { attachTermId = id; resumeModel = undefined; } }}
        onTerminalSettingsStop={(id) => { if (attachTermId === id) attachTermId = undefined; }}
        onTerminalStopped={() => { attachTermId = undefined; stopped = true; }}
        onWorkingChange={(value) => (working = value)}
        onStopVisualApp={() => (stopped = true)}
        onVisualResume={() => (stopped = false)}
        spawnReady={new URLSearchParams(location.search).has("recovery")}
        {parentTaskContext}
        onOpenSubagent={(subagentId, _surface, context) => { openedSubagentId = subagentId; openedSubagentContext = context; }}
      />
    {/if}
    <output data-opened-subagent>{openedSubagentId}</output>
    <output data-opened-subagent-context>{JSON.stringify(openedSubagentContext)}</output>
  </main>
  {#if lanes}<aside class="neighbor-lane">Neighboring lane</aside>{/if}
</div>
{#if lanes}
  <nav class="lane-navigation">
    <button
      onclick={() =>
        verticalLanes
          ? window.scrollTo({ top: 0, behavior: laneScrollBehavior })
          : laneViewport.scrollTo({ left: 0, behavior: laneScrollBehavior })}
      >Session lane</button
    >
    <button
      onclick={() =>
        verticalLanes
          ? window.scrollTo({ top: 1600, behavior: laneScrollBehavior })
          : laneViewport.scrollTo({ left: 1600, behavior: laneScrollBehavior })}
      >Neighbor lane</button
    >
  </nav>
{/if}
<button
  onclick={() =>
    (threadId =
      threadId === "lifecycle-thread"
        ? "other-lifecycle-thread"
        : "lifecycle-thread")}>Switch session</button
>

<style>
  :global(html),
  :global(body),
  :global(#app) {
    width: 100%;
    height: 100%;
    margin: 0;
    overflow: hidden;
  }

  .session-lifecycle-stage {
    width: 760px;
    height: 560px;
    padding: 12px;
    box-sizing: border-box;
  }
  .lane-viewport {
    display: flex;
    width: 900px;
    overflow-x: auto;
  }
  .lane-viewport .session-lifecycle-stage {
    flex: 0 0 760px;
  }
  .neighbor-lane {
    flex: 0 0 1600px;
    height: 560px;
  }
  .vertical-lanes {
    display: block;
    overflow: visible;
  }
  .vertical-lanes .neighbor-lane {
    height: 1800px;
  }
  .lane-navigation {
    position: fixed;
    bottom: 0;
    left: 0;
  }
  :global(html:has(.vertical-lanes)),
  :global(body:has(.vertical-lanes)),
  :global(#app:has(.vertical-lanes)) {
    overflow: visible;
    height: auto;
  }
</style>
