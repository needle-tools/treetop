<script lang="ts">
  import type { TerminalProgramStatus } from "../../daemon/src/terminals/types";
  /**
   * Transient new-session column: the bordered card shown in the
   * sessions strip while a brand-new agent (Claude / Codex) or a plain
   * `$SHELL` terminal is alive, before any JSONL has been written to
   * disk. After the JSONL appears, the parent flips the column to a
   * SessionView (Claude/Codex) or — on dispose — to a ShellView read-
   * mode transcript.
   *
   * This component used to be an inline ~110-line template inside
   * App.svelte's `{#each rows}` loop. Phase 2 of the App.svelte
   * refactor — see plans/PLAN.md "App.svelte refactor
   * (componentization)".
   *
   * All three live-column variants (shell, claude, codex) route through
   * this same component. Per-variant differences:
   *   - the agent-pill text + brand colour come from `agent`
   *   - the subtitle reads "new session — Terminal" for shell,
   *     "— TUI" otherwise
   *   - the Dispose button shows only for shell columns
   */
  import { createEventDispatcher, onDestroy, onMount } from "svelte";
  import TerminalView from "./TerminalView.svelte";
  import {
    codexCliStates,
    isCodexCliWorking,
    resolveTerminalWorking,
  } from "./codex-event-stream";
  import { type SessionMenuItem } from "./SessionMenu.svelte";
  import SessionHeader from "./SessionHeader.svelte";
  import { saveSessionAsLink } from "./save-session-as-link";
  import { claudeModelAlias } from "./storage";
  import {
    claudeSessionMenuItems,
    claudeAgentSettings,
    codexAgentSettings,
    effortIcon,
    shouldLoadCodexModelCatalog,
    type CodexModelInfo,
  } from "./claude-session-menu";
  import type { SshSessionInfo } from "./file-browser-utils";
  import { elementNearViewport, sessionViewportNear } from "./col-visibility";
  import { apiWsUrl } from "./api";
  import {
    codexModelsCacheKey,
    loadSharedCodexModels,
  } from "./codex-model-catalog";
  import { createTerminalHold, type HoldSocket } from "./terminal-hold";
  import {
    shouldHoldOffscreenAttachedTerminal,
    shouldMountNewSessionTerminal,
  } from "./session-source-routing";

  type AgentKind = "claude" | "codex" | "copilot" | "ollama" | "antigravity" | "shell";

  export let agent: AgentKind;
  export let source: string;
  /** Worktree path — only used so the parent can attribute the events
   *  to the right row when they fire. */
  export let wtPath: string;
  export let cmd: string[];
  export let cwd: string;
  export let procName: string;
  /** Durable owner key used by /api/terminals to reattach after refresh.
   *  For detected sessions this is the provider session id; for still-new
   *  agent TUIs it is the synthetic `__new__:` source (or Claude's
   *  preassigned session id). */
  export let ownerId: string | undefined = undefined;
  /** When this column reattached to an existing daemon-side PTY (e.g.
   *  after a UI reload), `attachTermId` carries the existing id and
   *  TerminalView skips the spawn POST. */
  export let attachTermId: string | undefined = undefined;
  /** False during page bootstrap until App.svelte has reconciled the
   *  first /api/terminals snapshot. Without this, a refreshed visible
   *  __new__ agent column can spawn a replacement before it learns the
   *  still-live PTY id. */
  export let spawnReady = true;
  /** When this shell column is a Resume of a past shell, the prior
   *  termId. Forwarded to TerminalView, which sends it in the spawn
   *  POST so the daemon pre-seeds the new shell's JSONL with the prior
   *  cmd history. Shell-only — agent restarts mint fresh transcripts. */
  export let resumeFromTermId: string | undefined = undefined;
  export let prefillCmd: string | undefined = undefined;
  /** The saved manual title for this column (lives in App.svelte's
   *  `newSessionTitles` map, persisted server-side via `/api/session/title`).
   *  Empty / undefined → render the "Name this session…" placeholder. */
  export let manualTitle: string | undefined = undefined;
  /** AI-generated title for this session (from the cached Ollama
   *  summary, surfaced on the detected agent via `/api/repos`). Shown as
   *  the rename input's placeholder when there's no manual title. */
  export let aiTitle: string | undefined = undefined;
  /** Whether the inline TUI is currently paused waiting for user input.
   *  Drives the amber pulse border + "needs input" pill in the header.
   *  Lives in App.svelte (it's also read for poll-cadence tuning), so
   *  we read it as a prop and bubble changes via on:awaitingChange. */
  export let awaiting = false;
  /** Live agent working flag (Codex uses JSONL turn lifecycle).
   *  Drives the rotating-gradient
   *  border on the agent pill (working) vs the slow pulsate (idle).
   *  Same shape as `awaiting`: held in App.svelte and bubbled up via
   *  on:workingChange. */
  export let working = false;
  /** Once the agent's JSONL is detected (App.svelte matches by
   *  resumeSessionId), these mirror the equivalent SessionView props
   *  so the header's ctx chip / activity / message count light up
   *  while the user is still in the TUI. Undefined ⇒ the header shows
   *  the "starting…" / "no messages yet" placeholder instead. */
  export let totalMessageCount: number | undefined = undefined;
  export let fileSizeBytes: number | undefined = undefined;
  export let contextTokens: number | undefined = undefined;
  export let contextTokensExact: boolean | undefined = undefined;
  export let contextWindow: number | undefined = undefined;
  export let model: string | undefined = undefined;
  /** Claude model/effort overrides for this session (persisted in
   *  App.svelte's openSessionsByWt). Drive the agent-pill label and the
   *  ✓ in the header's Model/Effort menus. claude-only. */
  export let claudeModel: string | undefined = undefined;
  export let claudeEffort: string | undefined = undefined;
  export let codexModel: string | undefined = undefined;
  export let codexEffort: string | undefined = undefined;
  export let codexReviewer: string | undefined = undefined;
  export let codexServiceTier: string | undefined = undefined;
  export let lastActivityIso: string | undefined = undefined;
  /** Text of the user's most recent message in this session — fed
   *  through to SessionHeader so the "last activity" chip's hover
   *  tooltip can show it. App.svelte derives this from the daemon's
   *  AgentSession index (same source as `lastActivityIso`). */
  export let lastUserMessage: string | undefined = undefined;
  /** When set, terminal spawn and io WS are routed to this remote daemon. */
  export let daemonId: string | undefined = undefined;
  /** Forwarded to SessionHeader so dragging the live-TUI column's
   *  header registers a drag source with the parent strip — without
   *  this the drop handler in App.svelte never sees a source and the
   *  column snaps back instead of reordering. */
  export let onDragStart: (e: DragEvent) => void = () => {};
  /** Context text to seed into the PTY on first awaiting signal.
   *  Forwarded straight to TerminalView's initialPrompt. */
  export let initialPrompt: string | undefined = undefined;
  export let starred: boolean = false;
  export let onToggleStar: () => void = () => {};

  const dispatch = createEventDispatcher<{
    close: void;
    dispose: void;
    restart: void;
    setModel: { model: string };
    setEffort: { effort: string };
    setCodexModel: { model: string };
    setCodexEffort: { effort: string };
    setCodexServiceTier: { serviceTier: string };
    setCodexReviewer: { reviewer: string };
    spawn: { id: string };
    terminalSettingsStop: { id: string };
    awaitingChange: { awaiting: boolean };
    workingChange: { working: boolean };
    programStatusChange: TerminalProgramStatus | null;
    exit: { code: number; signal?: string };
    titleSave: { title: string };
    titleEditingChange: { editing: boolean };
    sshBrowse: { user: string | undefined; host: string; port: number };
    sshCwd: { cwd: string };
  }>();

  let cliExited = false;
  let programStatus: TerminalProgramStatus | null = null;
  let outputWorking = false;
  let reportedWorking: boolean | undefined;
  $: cliWorking =
    !cliExited && isCodexCliWorking($codexCliStates, source, ownerId, daemonId);
  function reportProgramStatus(status: TerminalProgramStatus | null): void {
    programStatus = status;
    dispatch("programStatusChange", status);
  }
  $: {
    const next = !cliExited && resolveTerminalWorking(agent, outputWorking, cliWorking, awaiting, programStatus);
    if (next !== reportedWorking) {
      reportedWorking = next;
      dispatch("workingChange", { working: next });
    }
  }

  /** Mirrors the Stop Session UX from SessionView's resume-in-terminal
   *  mode (commit 290cef3): clicking End Session enters a 1-second
   *  cancellable grace window — the button shows a "Stopping…" spinner
   *  via SessionHeader's `disposing` prop, and a second click during
   *  the window aborts without touching the PTY. If the window elapses,
   *  the actual `dispose` event fires and the parent issues the SIGTERM.
   *
   *  Without this, brand-new agent columns (Claude, Codex, Ollama)
   *  killed the PTY synchronously with no visible feedback — the user
   *  couldn't tell whether their click registered. */
  const DISPOSE_GRACE_MS = 1000;
  let disposing = false;
  export let onDispose: (() => Promise<void>) | undefined = undefined;
  let disposeError = "";
  let terminalInput: { stopForSettings(): Promise<string> } | null = null;
  export let resumeSessionId: string | undefined = undefined;

  async function prepareTerminalSettings(): Promise<void> {
    if (working || awaiting || disposing) {
      throw new Error("Wait for the current terminal turn or prompt to finish before changing settings.");
    }
    if (!resumeSessionId) {
      throw new Error("Use the terminal’s model picker until this conversation can be resumed.");
    }
    if (!terminalInput) throw new Error("Wait for the terminal to connect before changing settings.");
    const id = await terminalInput.stopForSettings();
    if (!mounted) throw new Error("The session closed while stopping the terminal.");
    dispatch("terminalSettingsStop", { id });
  }

  async function applyClaudeMenuSetting(apply: () => void): Promise<void> {
    disposeError = "";
    try {
      await prepareTerminalSettings();
      apply();
    } catch (error) {
      disposeError = error instanceof Error ? error.message : String(error);
    }
  }
  let disposeGraceTimer: ReturnType<typeof setTimeout> | null = null;
  function handleEndSession(): void {
    if (disposeGraceTimer !== null) {
      // Second click inside the grace window → cancel.
      clearTimeout(disposeGraceTimer);
      disposeGraceTimer = null;
      disposing = false;
      return;
    }
    if (disposing) return;
    disposeError = "";
    disposing = true;
    disposeGraceTimer = setTimeout(async () => {
      disposeGraceTimer = null;
      if (onDispose) {
        try { await onDispose(); }
        catch (error) {
          disposeError = error instanceof Error ? error.message : String(error);
          disposing = false;
        }
        return;
      }
      // Fire the dispose event; the parent will DELETE the terminal.
      // Leave `disposing` true so the spinner stays visible until the
      // column either flips to a transcript view (which unmounts this
      // component) or the user × closes it.
      dispatch("dispose");
    }, DISPOSE_GRACE_MS);
  }

  /** Burger-menu items. Hosts the Restart action (was the inline ↻
   *  button), a Copy command-line option (handy when grabbing the
   *  exact `claude --resume <id>` line for an external terminal),
   *  and Save-as-link for the active TUI — same chip the chat-
   *  session menu produces, so a running shell / Claude TUI can be
   *  pinned to the row before any JSONL exists. The chip's title
   *  picks up the real session name once the agent writes to disk
   *  (StickyNote resolves the label live from repos[].worktrees[].
   *  agents on every render). */
  /** The agent-pill label. For Claude, show the model tier alias the
   *  session is actually running on (the persisted override wins, else
   *  the tier of the detected model) so the user reads "opus" rather
   *  than a generic "claude". Falls back to undefined (⇒ "claude") when
   *  unknown, and stays undefined for non-claude agents. */
  $: pillLabel =
    agent === "antigravity" ? "Antigravity" : agent === "claude" ? claudeModelAlias(claudeModel ?? model) : undefined;

  /** Colour-coded effort glyph shown in the pill after the model name.
   *  Only when an effort override is set (the default is unknown). */
  $: agentEffortIcon = (() => {
    if (agent !== "claude") return undefined;
    const ic = effortIcon(claudeEffort);
    return ic ? { ...ic, title: `effort: ${claudeEffort}` } : undefined;
  })();

  let codexModels: CodexModelInfo[] = [];
  let codexModelsLoadingKey = "";
  let codexModelsLoading = false;
  let codexModelsError = "";

  async function loadCodexModels(cwd: string): Promise<void> {
    const key = cwd ? codexModelsCacheKey(daemonId, cwd) : "";
    if (!cwd || codexModelsLoadingKey === key) return;
    codexModelsLoading = true;
    codexModelsLoadingKey = key;
    codexModelsError = "";
    try {
      const result = await loadSharedCodexModels(daemonId, cwd);
      if (codexModelsLoadingKey !== key) return;
      codexModels = result.models;
      codexModelsError = result.error;
    } finally {
      if (codexModelsLoadingKey === key) {
        codexModelsLoadingKey = "";
        codexModelsLoading = false;
      }
    }
  }

  $: claudeMenuItems =
    agent === "claude"
      ? claudeSessionMenuItems({
          currentModel: claudeModel,
          detectedModel: model,
          currentEffort: claudeEffort,
          onPickModel: (m) => void applyClaudeMenuSetting(() => dispatch("setModel", { model: m })),
          onPickEffort: (e) => void applyClaudeMenuSetting(() => dispatch("setEffort", { effort: e })),
        })
      : [];

  /** Pill settings popover — mirrors the menu's model/effort selection. */
  $: agentSettings =
    agent === "claude"
      ? claudeAgentSettings({
          currentModel: claudeModel,
          detectedModel: model,
          currentEffort: claudeEffort,
          onPickModel: (m) => dispatch("setModel", { model: m }),
          onPickEffort: (e) => dispatch("setEffort", { effort: e }),
        })
      : agent === "codex"
        ? codexAgentSettings({
            terminal: true,
            models: codexModels,
            detectedModel: model,
            currentModel: codexModel ?? "",
            modelsLoading: codexModelsLoading,
            modelsError: codexModelsError,
            currentEffort: codexEffort ?? "",
            currentServiceTier: codexServiceTier ?? "",
            currentSummary: "auto",
            currentSandbox: "workspaceWrite",
            currentApproval: "on-request",
            currentReviewer: codexReviewer,
            onPickReviewer: reviewer => dispatch("setCodexReviewer", { reviewer }),
            onPickModel: (m) => dispatch("setCodexModel", { model: m }),
            onPickEffort: (e) => dispatch("setCodexEffort", { effort: e }),
            onPickServiceTier: (serviceTier) =>
              dispatch("setCodexServiceTier", { serviceTier }),
            onPickSummary: () => {},
            onPickSandbox: () => {},
            onPickApproval: () => {},
          })
      : [];

  let terminalOutputMenuItems: SessionMenuItem[] = [];
  let terminalOutputShared = false;
  let terminalSharingEnabled = false;
  $: menuItems = [
    ...terminalOutputMenuItems,
    ...claudeMenuItems,
    {
      kind: "copy",
      label: "Copy command + cwd",
      icon: "⧉",
      title: "Copy the spawn command and cwd to the clipboard",
      getText: () => `${cmd.join(" ")}\n${cwd}`,
    },
    {
      kind: "action",
      label: "Create a link note",
      icon: "⤴",
      disabled: !wtPath,
      title: wtPath
        ? "Pin this TUI as a sticky-link on the row (auto-updates when the session names itself)"
        : "No worktree to pin to",
      onSelect: (triggerRect: DOMRect) => void saveAsLink(triggerRect),
    },
    {
      kind: "action",
      label: `Restart ${agent}`,
      icon: "↻",
      title: `Re-run \`${agent}\` in this column (use after a self-update)`,
      onSelect: () => dispatch("restart"),
    },
  ] satisfies SessionMenuItem[];

  let sshSession: SshSessionInfo | null = null;
  let colEl: HTMLElement | null = null;
  let nearViewport = false;
  let visibilityObs: IntersectionObserver | null = null;
  let mounted = false;

  // Keeps an attached PTY alive (and running) while its TerminalView renderer
  // is deferred off-screen — see terminal-hold.ts. Drain follows tab
  // visibility so a backgrounded tab still mutes; merely scrolling the column
  // off-screen leaves the agent working.
  const terminalHold = createTerminalHold({
    connect: holdConnect,
    shouldDrain: () => typeof document === "undefined" || !document.hidden,
    // Keep an otherwise-silent hold warm so it isn't idle-closed and reaped
    // while off-screen — see SessionView's hold for the rationale.
    heartbeatMs: 25_000,
    onAwaiting: (awaiting) => dispatch("awaitingChange", { awaiting }),
    onWorking: (value) => { outputWorking = value; },
    onProgramStatus: reportProgramStatus,
    onExit: (info) => {
      cliExited = true;
      dispatch("exit", info);
    },
  });

  function holdConnect(termId: string): HoldSocket {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    // A browser WebSocket structurally provides the HoldSocket surface; the
    // DOM's MessageEvent-typed onmessage just isn't assignable under strict
    // function types, so bridge across it explicitly.
    return new WebSocket(
      apiWsUrl(
        `/api/terminals/${encodeURIComponent(termId)}/io`,
        location.host,
        proto,
        daemonId,
      ),
    ) as unknown as HoldSocket;
  }

  function refreshTerminalHold(): void {
    terminalHold.refresh();
  }

  let terminalMounted = false;
  let mountedTerminalSource: string | undefined;
  $: {
    terminalMounted = shouldMountNewSessionTerminal({
      hasCwd: !!cwd,
      nearViewport,
      spawnReady,
      alreadyMounted: (agent === "codex" || agent === "claude") && mountedTerminalSource === source,
      outputShared: terminalSharingEnabled && mountedTerminalSource === source,
    });
    mountedTerminalSource = terminalMounted ? source : undefined;
  }

  $: terminalHold.sync(
    mounted &&
      shouldHoldOffscreenAttachedTerminal({ attachTermId, terminalMounted })
      ? attachTermId
      : undefined,
  );

  function syncViewportState(): void {
    // Parent offscreen classes only pause animations. Stale hints must not
    // strand a newly selected, visible terminal before its spawn request.
    const next = !!colEl && colEl.getClientRects().length > 0 &&
      sessionViewportNear(elementNearViewport(colEl));
    if (nearViewport !== next) nearViewport = next;
  }

  onMount(() => {
    mounted = true;
    // A backgrounded tab should mute the held PTY; foreground should resume
    // it. The drain value is recomputed in terminalHold.refresh().
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", refreshTerminalHold);
    }
    if (!colEl || typeof IntersectionObserver === "undefined") {
      nearViewport = true;
      return;
    }
    visibilityObs = new IntersectionObserver(entries => {
      nearViewport = sessionViewportNear(entries.some(entry => entry.isIntersecting));
    }, {
      root: null,
      rootMargin: "300px",
      threshold: 0,
    });
    visibilityObs.observe(colEl);
    syncViewportState();
    requestAnimationFrame(syncViewportState);
  });

  onDestroy(() => {
    mounted = false;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", refreshTerminalHold);
    }
    terminalHold.close();
    visibilityObs?.disconnect();
    visibilityObs = null;
  });

  async function saveAsLink(triggerRect: DOMRect): Promise<void> {
    if (!wtPath) return;
    try {
      await saveSessionAsLink({
        wtPath,
        source,
        fallbackAgent: agent,
        fallbackLabel: manualTitle,
        triggerRect,
      });
    } catch {
      // Best-effort — no error slot on this column. The
      // saveSessionAsLink helper itself only throws on a truly
      // unexpected failure (e.g. a runtime bug); 4xx/5xx are
      // already swallowed at the fetch boundary.
    }
  }
</script>

<div
  class="session new-session-col"
  class:awaiting-input={awaiting}
  bind:this={colEl}
>
  <SessionHeader
    outputShared={terminalOutputShared}
    {agent}
    agentLabel={pillLabel}
    agentIcon={agentEffortIcon}
    {agentSettings}
    {source}
    manualTitle={manualTitle ?? ""}
    aiTitle={aiTitle ?? ""}
    mode="terminal"
    canResume={false}
    canEnd
    awaitingInput={awaiting}
    {programStatus}
    working={working && !awaiting}
    {totalMessageCount}
    {fileSizeBytes}
    {contextTokens}
    {contextTokensExact}
    {contextWindow}
    {model}
    {lastActivityIso}
    {lastUserMessage}
    messageCountFallback={agent === "shell" ? "starting…" : "no messages yet"}
    {menuItems}
    {onDragStart}
    {starred}
    {onToggleStar}
    prepareSettingsApply={agent === "claude" || agent === "codex" ? prepareTerminalSettings : undefined}
    onSettingsOpen={() => {
      if (shouldLoadCodexModelCatalog({ agent, cwd })) void loadCodexModels(cwd);
    }}
    onTitleSaved={(next) => dispatch("titleSave", { title: next })}
    onTitleEditingChange={(e) => dispatch("titleEditingChange", { editing: e })}
    onEndSession={handleEndSession}
    {disposing}
    onClose={() => dispatch("close")}
    endSessionTitle={agent === "shell"
      ? "Dispose the PTY and keep this column in past-shell view (Resume reopens it later)"
      : "SIGTERM the PTY — the column stays open showing the final output until you click × to close."}
    closeTitle={agent === "antigravity"
      ? "Close this column and stop Antigravity. Use Antigravity CLI to reopen its saved conversations."
      : agent === "shell"
      ? "Close this column and dispose the terminal.\nThe transcript is kept on disk and can be reopened from the worktree's session picker."
      : "Close this column and stop the agent.\nOnce the agent has written its first message you can also reopen the session later from the worktree's picker."}
    sshConnected={!!sshSession}
    onSshBrowse={() => {
      console.debug(
        "[NewSessionCol] onSshBrowse → dispatching sshBrowse, sshSession=",
        sshSession,
      );
      if (sshSession) dispatch("sshBrowse", sshSession);
    }}
  />

  {#if disposeError}<p class="error" role="alert">{disposeError}</p>{/if}
  {#if terminalMounted}
    <TerminalView
      bind:this={terminalInput}
      bind:outputMenuItems={terminalOutputMenuItems}
      bind:outputSharingActive={terminalOutputShared}
      bind:outputSharingEnabled={terminalSharingEnabled}
      {cmd}
      {cwd}
      {agent}
      {procName}
      {ownerId}
      {attachTermId}
      {resumeFromTermId}
      sessionSource={source}
      {initialPrompt}
      {prefillCmd}
      {daemonId}
      onSpawn={(id) => {
        cliExited = false;
        dispatch("spawn", { id });
      }}
      onAwaitingChange={(next) =>
        dispatch("awaitingChange", { awaiting: next })}
      onWorkingChange={(value) => { outputWorking = value; }}
      onProgramStatusChange={reportProgramStatus}
      onSshChange={(ssh) => {
        sshSession = ssh;
        if (ssh?.cwd) dispatch("sshCwd", { cwd: ssh.cwd });
      }}
      onExit={(info) => {
        cliExited = true;
        /* Deliberately NOT closing the column on PTY exit. Some agents
           (notably `codex`) restart themselves after an in-place update —
           they exit, then a fresh process spawns. If we auto-disposed
           here, the user would lose the new process and the update
           notice. Instead we leave the column open showing the final
           output; the user dismisses via the × in the header. We do
           bubble an exit event up so the side dock can shrink the
           row's dot to mark the session as ended. */
        dispatch("exit", info);
      }}
    />
  {:else}
    <div class="session-body-deferred" aria-hidden="true"></div>
  {/if}
</div>

<!-- All styling lives in packages/ui/src/styles/new-session.css. -->
