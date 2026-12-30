<script lang="ts">
  import ChevronIcon from "./ChevronIcon.svelte";
  import { afterUpdate, onDestroy, onMount, tick } from "svelte";
  import SessionView from "./SessionView.svelte";
  import SessionArtifactMap from "./SessionArtifactMap.svelte";
  import SessionContextView from "./SessionContextView.svelte";
  import InspectorPanelHeader from "./InspectorPanelHeader.svelte";
  import type { VisualTranscriptItem } from "./last-user-message";
  import type { SubagentParentContext } from "./session-source-routing";
  import { writeBrowserClipboard } from "./clipboard-write";
  import { formatByteSize, formatSessionTokens } from "./context-tokens";
  import { codexAppSource } from "./storage";
  import { createDaemonSubagentUsageLoader, type SubagentUsageLoader } from "./session-subagent-usage";
  import { sessionAgentUsageFromMessages, type SessionAgentUsage } from "@treetop/nicifier";
  import { installIdleTracker } from "./ui-idle";
  import { selectVisualScrollIndex } from "./visual-tail-follow";
  import {
    loadModelsDevPricing,
    type ModelsDevPricingSnapshot,
  } from "@treetop/nicifier";
  import {
    analyzeCodexReplayTurns,
    DEFAULT_REPLAY_PLAYBACK_RATE,
    collectCodexReplayDirectoryFiles,
    codexReplayProjectLabel,
    createCodexReplaySessionTransport,
    createCodexReplayViewModel,
    codexReplayMessagesUntil,
    filterCodexReplaySessions,
    filterCodexReplaySessionsByModel,
    findCodexReplaySubagentSession,
    formatReplayCost,
    formatReplayClock,
    formatReplayDuration,
    formatReplayStepPosition,
    formatReplayTokenCount,
    inspectCodexReplayFilePrefix,
    listCodexReplayModels,
    listCodexReplaySessionModels,
    parseCodexReplayBlobAsync,
    parseCodexReplaySessionFixture,
    REPLAY_SESSION_LOCATIONS,
    replayDurationMs,
    replayElapsedMsAtStep,
    replayPlaybackTiming,
    replayOutputTokensAtStep,
    replayTurnCompletion,
    replayStepAdvanceForElapsed,
    replaySourceProgressAtStep,
    replayStepIndexAtOutputTokens,
    replayStepIndexAtElapsedMs,
    replayLabHasDaemon,
    replayJuiceTransition,
    searchCodexReplaySessions,
    summarizeCodexReplaySessions,
    summarizeCodexReplayPricingUsage,
    setCodexReplayPlaybackStep,
    simulateCodexReplaySession,
    sortCodexReplaySessions,
    type CodexReplayPlaybackState,
    type CodexReplaySessionFilter,
    type CodexReplaySessionFixture,
    type CodexReplaySessionTransport,
    type CodexReplaySessionSelection,
    type CodexReplaySessionSort,
    type CodexReplayMessage,
    type ReplayPlaybackRate,
    type CodexReplayDirectoryFile,
    type CodexReplayDirectoryHandleLike,
    type CodexReplayTranscriptSession,
    type CodexReplayViewModel,
    type ParsedCodexReplay,
    type ReplayJuiceState,
  } from "./codex-replay-lab";

  const daemonEnabled = replayLabHasDaemon(import.meta.env.MODE);

  let fixture: CodexReplaySessionFixture | null = null;
  let transport: CodexReplaySessionTransport | null = null;
  let localReplay: ParsedCodexReplay | null = null;
  let localPlayback: CodexReplayPlaybackState | null = null;
  let localContextBlob: File | undefined;
  let inspectorView: "artifacts" | "context" = "artifacts";
  let fileName = "";
  let stepIndex = 0;
  let scrubStepIndex = 0;
  let replayGeneration = 0;
  let playing = false;
  let playTimer: ReturnType<typeof setInterval> | null = null;
  let playbackRate: ReplayPlaybackRate = DEFAULT_REPLAY_PLAYBACK_RATE;
  let playbackCursorMs = 0;
  let playbackCursorTokens = 0;
  let parseError = "";
  let loading = false;
  let loadingLabel = "";
  let loadRequestId = 0;
  let sessions: ReplaySessionIndexEntry[] = [];
  let recordingsLoading = false;
  let recordingsError = "";
  let daemonAvailable: boolean | undefined;
  let selectedThreadId = "";
  let sessionFilter: CodexReplaySessionFilter = "all";
  let sessionQuery = "";
  let sessionSelection: CodexReplaySessionSelection = "recent";
  let transcriptSession: ReplaySessionIndexEntry | null = null;
  let transcriptSessionOverride: CodexReplayTranscriptSession | undefined;
  let analysisCollapsed = false;
  let analysisMessages: readonly CodexReplayMessage[] = [];
  let completeAnalysisMessages: readonly CodexReplayMessage[] = [];
  let artifactItems: readonly VisualTranscriptItem[] = [];
  let replaySessionView: {
    scrollToTranscriptTurn(turnIndex: number): void;
    scrollTranscriptToEdge(edge: "start" | "end"): void;
  } | null = null;
  let replayTurnMap: HTMLElement | null = null;
  let visibleTranscriptTurnIndex = -1;
  let replayTurnMapSyncSeq = 0;
  let syncingReplayTurnMap = false;
  let modelsDevPricing: ModelsDevPricingSnapshot | undefined;
  let fileInput: HTMLInputElement | null = null;
  let folderInput: HTMLInputElement | null = null;
  let helpDialog: HTMLDialogElement | null = null;
  let copiedHelpPath = "";
  let copiedHelpPathTimer: ReturnType<typeof setTimeout> | null = null;
  let localFile = false;
  let simulation = { omittedBlocks: 0, cursorMs: 0, cursorTokens: 0 };
  $: canSimulate = localFile && localReplay?.agent === "codex" && localReplay.mode === "transcript";
  let localWarnings: string[] = [];
  let dragActive = false;
  let sessionListMode: "daemon" | "directory" = "daemon";
  let directoryLabel = "";
  let directoryStatus = "";
  let directoryGeneration = 0;
  let directoryFiles = new Map<string, CodexReplayDirectoryFile>();
  const childUsageFiles = new WeakMap<object, { size: number; modified: number; mode: "rpc" | "transcript"; usage: SessionAgentUsage }>();
  $: daemonChildUsageLoader = createDaemonSubagentUsageLoader({ live: !!fixture, cwd: transcriptSession?.transcript?.cwd ?? fixture?.cwd ?? "", transport: transport ?? undefined });
  const loadReplaySubagentUsage: SubagentUsageLoader = async id => {
    const child = findCodexReplaySubagentSession(sessions, id);
    const reference = child?.directoryKey ? directoryFiles.get(child.directoryKey) : undefined;
    if (reference) {
      const sourceMode = localReplay?.mode ?? (fixture ? "rpc" : "transcript");
      const file = await reference.handle.getFile();
      const cached = childUsageFiles.get(reference.handle);
      if (cached?.size === file.size && cached.modified === file.lastModified) {
        if (cached.mode !== sourceMode) throw new Error("Load a child file from the same source mode");
        return cached.usage;
      }
      const replay = await parseCodexReplayBlobAsync(file);
      if (replay.mode !== sourceMode) throw new Error("Load a child file from the same source mode");
      const result = sessionAgentUsageFromMessages(codexReplayMessagesUntil(replay, replay.steps.length));
      const usage = { ...result, startedAt: replay.startedAt, complete: result.segments.length > 0 };
      childUsageFiles.set(reference.handle, { size: file.size, modified: file.lastModified, mode: replay.mode, usage });
      return usage;
    }
    if (localFile) throw new Error(`Load the child JSONL ending in ${id}.jsonl to include its usage`);
    return daemonChildUsageLoader(id);
  };
  let replayNavigationStack: ReplaySessionIndexEntry[] = [];
  let subagentParentContexts = new Map<string, SubagentParentContext>();
  let subagentNavigationNotice = "";
  let juiceEnabled = false;
  let juiceImpactCount = 0;
  let juiceMoneyImpactCount = 0;
  let juiceTokenImpactCount = 0;
  const detectJuiceTransition = (() => {
    let previous: ReplayJuiceState | undefined;
    return (
      next: ReplayJuiceState,
      options: { enabled: boolean; playing: boolean },
    ) => {
      const transition = replayJuiceTransition(previous, next, options);
      previous = next;
      return transition;
    };
  })();

  $: stepCount = transport?.stepCount ?? localReplay?.steps.length ?? 0;
  $: playbackTimeline = fixture
      ? {
          steps: fixture.events.map((event) => ({
            at: event.receivedAt,
            event,
          })),
        }
      : localReplay;
  $: replayTotalMs = playbackTimeline ? replayDurationMs(playbackTimeline) : 0;
  $: replayCurrentMs = playbackTimeline
    ? playbackRate.startsWith("time:")
      ? playbackCursorMs
      : replayElapsedMsAtStep(playbackTimeline, scrubStepIndex)
    : 0;
  $: replaySourceProgress = !fixture && localReplay
    ? replaySourceProgressAtStep(localReplay, stepIndex)
    : { exact: true };
  $: replayModel = [...analysisMessages]
    .reverse()
    .find((message) => message.model)?.model;
  $: replayPricingUsage = summarizeCodexReplayPricingUsage(analysisMessages);
  $: turnAnalysis = analyzeCodexReplayTurns(analysisMessages, {
    defaultModel: replayModel,
    modelsDev: modelsDevPricing,
  });
  $: completeTurnAnalysis = analyzeCodexReplayTurns(completeAnalysisMessages, {
    defaultModel: replayModel,
    modelsDev: modelsDevPricing,
  });
  $: replayHasCost = turnAnalysis.turns.some(
    (turn) => turn.estimatedCostUsd !== undefined,
  );
  $: replayHasJuiceMetrics =
    replayHasCost ||
    turnAnalysis.totalNewInputTokens > 0 ||
    turnAnalysis.totalCachedInputTokens > 0 ||
    turnAnalysis.totalOutputTokens > 0;
  $: sessionCounts = summarizeCodexReplaySessions(sessions);
  $: sessionModels = listCodexReplaySessionModels(sessions);
  $: selectedSessionModel = sessionSelection.startsWith("model:")
    ? sessionSelection.slice("model:".length)
    : undefined;
  $: visibleSessions = sortCodexReplaySessions(
    filterCodexReplaySessionsByModel(
      searchCodexReplaySessions(
        filterCodexReplaySessions(sessions, sessionFilter),
        sessionQuery,
      ),
      selectedSessionModel,
    ),
    (selectedSessionModel
      ? "recent"
      : sessionSelection) as CodexReplaySessionSort,
  );

  function installFixture(
    nextFixture: CodexReplaySessionFixture,
    name: string,
    initialStep = 0,
  ): void {
    visibleTranscriptTurnIndex = -1;
    // A simulation keeps the original playback and transcript for the return trip.
    analysisMessages = [];
    artifactItems = [];
    fixture = nextFixture;
    transport = createCodexReplaySessionTransport(nextFixture, initialStep);
    fileName = name;
    stepIndex = initialStep;
    scrubStepIndex = initialStep;
    const timeline = {
      steps: nextFixture.events.map((event) => ({
        at: event.receivedAt,
        event,
      })),
    };
    playbackCursorMs = replayElapsedMsAtStep(timeline, initialStep);
    playbackCursorTokens = replayOutputTokensAtStep(timeline, initialStep);
    replayGeneration += 1;
  }

  function toggleSimulation(): void {
    if (!canSimulate || !localReplay || !localPlayback) return;
    stopPlayback();
    subagentNavigationNotice = "";
    if (fixture) {
      fixture = null;
      transport = null;
      visibleTranscriptTurnIndex = -1;
      artifactItems = [];
      stepIndex = scrubStepIndex = localPlayback.stepIndex;
      analysisMessages = localPlayback.messages;
      playbackCursorMs = simulation.cursorMs;
      playbackCursorTokens = simulation.cursorTokens;
      replayGeneration += 1;
      return;
    }
    try {
      const next = simulateCodexReplaySession(localReplay);
      simulation = { omittedBlocks: next.omittedBlocks, cursorMs: playbackCursorMs, cursorTokens: playbackCursorTokens };
      installFixture(next, fileName);
    } catch (error) {
      subagentNavigationNotice = error instanceof Error ? error.message : String(error);
    }
  }

  function installTranscriptReplay(
    view: CodexReplayViewModel,
    options: { localFile: boolean; warnings?: string[] } = {
      localFile: false,
    },
  ): void {
    visibleTranscriptTurnIndex = -1;
    fixture = null;
    transport = null;
    localReplay = view.replay;
    localPlayback = view.playback;
    transcriptSession = view.entry;
    transcriptSessionOverride = view.session;
    stepIndex = view.playback.stepIndex;
    scrubStepIndex = view.playback.stepIndex;
    playbackCursorMs = replayElapsedMsAtStep(
      view.replay,
      view.playback.stepIndex,
    );
    playbackCursorTokens = replayOutputTokensAtStep(
      view.replay,
      view.playback.stepIndex,
    );
    analysisMessages = view.playback.messages;
    completeAnalysisMessages = view.session.messages;
    localFile = options.localFile;
    if (!options.localFile) localContextBlob = undefined;
    localWarnings = options.warnings ?? view.replay.warnings;
    replayGeneration += 1;
  }

  async function fetchRecordings(): Promise<void> {
    sessionListMode = "daemon";
    sessionSelection = "recent";
    recordingsLoading = true;
    recordingsError = "";
    try {
      const res = await fetch("/api/codex-app/recordings");
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        sessions?: ReplaySessionIndexEntry[];
        error?: string;
      } | null;
      if (!res.ok || !body?.ok) {
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      if (sessionListMode !== "daemon") return;
      daemonAvailable = true;
      sessions = body.sessions ?? [];
    } catch (err) {
      if (sessionListMode === "daemon") {
        daemonAvailable = false;
        recordingsError = err instanceof Error ? err.message : String(err);
      }
    } finally {
      recordingsLoading = false;
    }
  }

  async function loadSession(
    entry: ReplaySessionIndexEntry,
    options: { preserveNavigation?: boolean } = {},
  ): Promise<void> {
    if (!options.preserveNavigation) replayNavigationStack = [];
    subagentNavigationNotice = "";
    if (entry.directoryKey) {
      const reference = directoryFiles.get(entry.directoryKey);
      if (!reference) return;
      try {
        selectedThreadId = entry.threadId;
        await loadDroppedFile(await reference.handle.getFile(), { entry });
      } catch (err) {
        parseError = err instanceof Error ? err.message : String(err);
      }
      return;
    }
    const requestId = ++loadRequestId;
    loading = true;
    loadingLabel = "Loading session";
    selectedThreadId = entry.threadId;
    fileName = entry.title;
    parseError = "";
    fixture = null;
    transport = null;
    localReplay = null;
    localPlayback = null;
    localContextBlob = undefined;
    transcriptSession = null;
    transcriptSessionOverride = undefined;
    analysisMessages = [];
    completeAnalysisMessages = [];
    artifactItems = [];
    localFile = false;
    localWarnings = [];
    stopPlayback();
    try {
      const params = new URLSearchParams({ threadId: entry.threadId });
      const res = await fetch(`/api/codex-app/recordings/read?${params}`);
      const body = (await res
        .json()
        .catch(() => null)) as ReplaySessionReadResponse | null;
      if (!res.ok || !body?.ok) {
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      if (requestId !== loadRequestId) return;
      if (entry.rpcFrameCount === 0 && entry.transcript) {
        if (!body.transcriptSession) {
          throw new Error("Replay response has no transcript session");
        }
        installTranscriptReplay(
          createCodexReplayViewModel({
            session: body.transcriptSession,
            title: body.session.title,
            mtimeMs: body.session.mtimeMs,
            source: body.session.transcript?.path ?? entry.transcript.path,
            fileSizeBytes: body.session.transcript?.size,
          }),
        );
        selectedThreadId = entry.threadId;
        return;
      }
      installFixture(
        parseCodexReplaySessionFixture(body.recordingText, entry.threadId),
        body.session.title,
      );
      selectedThreadId = entry.threadId;
    } catch (err) {
      if (requestId !== loadRequestId) return;
      parseError = err instanceof Error ? err.message : String(err);
    } finally {
      if (requestId === loadRequestId) {
        loading = false;
        loadingLabel = "";
      }
    }
  }

  async function loadDroppedFile(
    file: File,
    options: { entry?: ReplaySessionIndexEntry } = {},
  ): Promise<void> {
    const requestId = ++loadRequestId;
    loading = true;
    loadingLabel = "Reading local JSONL";
    fileName = options.entry?.title ?? file.name;
    parseError = "";
    fixture = null;
    transport = null;
    localReplay = null;
    localPlayback = null;
    localContextBlob = file;
    transcriptSession = null;
    transcriptSessionOverride = undefined;
    analysisMessages = [];
    completeAnalysisMessages = [];
    artifactItems = [];
    selectedThreadId = options.entry?.threadId ?? "";
    stopPlayback();
    localFile = true;
    localWarnings = [];
    try {
      const replay = await parseCodexReplayBlobAsync(file, {
        onProgress: ({ parsed, total }) => {
          if (requestId !== loadRequestId) return;
          const percent = total ? Math.round((parsed / total) * 100) : 0;
          loadingLabel = `Reading local JSONL · ${percent}%`;
        },
      });
      if (requestId !== loadRequestId) return;
      const view = createCodexReplayViewModel({
        replay,
        title: options.entry?.title ?? file.name,
        mtimeMs: file.lastModified,
        fileSizeBytes: file.size,
      });
      const messages = view.playback.messages;
      if (!messages.length) {
        throw new Error(
          "No displayable Codex or Claude messages found in this file",
        );
      }
      installTranscriptReplay(view, {
        localFile: true,
        warnings: replay.warnings,
      });
      if (options.entry?.directoryKey) {
        sessions = sessions.map((entry) =>
          entry.directoryKey === options.entry?.directoryKey
            ? {
                ...entry,
                models: listCodexReplayModels(messages),
                transcript: {
                  ...entry.transcript!,
                  lineCount: replay.lineCount,
                  lineCountExact: true,
                },
              }
            : entry,
        );
      }
      selectedThreadId = options.entry?.threadId ?? "";
    } catch (err) {
      if (requestId !== loadRequestId) return;
      parseError = err instanceof Error ? err.message : String(err);
      transcriptSession = null;
      transcriptSessionOverride = undefined;
    } finally {
      if (requestId === loadRequestId) {
        loading = false;
        loadingLabel = "";
      }
    }
  }

  function onFileInput(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    const files = Array.from(input.files ?? []).filter((file) =>
      file.name.toLowerCase().endsWith(".jsonl"),
    );
    input.value = "";
    if (files.length) void loadDroppedFiles(files);
  }

  async function loadDroppedFiles(files: File[]): Promise<void> {
    replayNavigationStack = [];
    subagentNavigationNotice = "";
    if (files.length === 1) {
      await loadDroppedFile(files[0]!);
      return;
    }
    const references = files.map((file, index) => ({
      relativePath: `dropped/${index}/${file.name}`,
      handle: {
        kind: "file" as const,
        name: file.name,
        getFile: async () => file,
      },
    }));
    const entries = await loadDirectory("Dropped files", references);
    const first = entries.find(
      (entry) => entry.directoryKey === references[0]?.relativePath,
    );
    if (first) await loadSession(first);
  }

  async function chooseFolder(): Promise<void> {
    const picker = (
      window as typeof window & {
        showDirectoryPicker?: () => Promise<CodexReplayDirectoryHandleLike>;
      }
    ).showDirectoryPicker;
    if (!picker) {
      folderInput?.click();
      return;
    }
    try {
      const root = await picker.call(window);
      await loadDirectory(
        root.name,
        await collectCodexReplayDirectoryFiles(root),
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      recordingsError = err instanceof Error ? err.message : String(err);
    }
  }

  async function onFolderInput(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const files = Array.from(input.files ?? []).filter((file) =>
      file.name.toLowerCase().endsWith(".jsonl"),
    );
    input.value = "";
    if (!files.length) return;
    const rootName = files[0]?.webkitRelativePath.split("/")[0] || "folder";
    await loadDirectory(
      rootName,
      files.map((file) => ({
        relativePath: file.webkitRelativePath || file.name,
        handle: {
          kind: "file",
          name: file.name,
          getFile: async () => file,
        },
      })),
    );
  }

  async function loadDirectory(
    label: string,
    references: CodexReplayDirectoryFile[],
  ): Promise<ReplaySessionIndexEntry[]> {
    const generation = ++directoryGeneration;
    sessionListMode = "directory";
    sessionFilter = "all";
    sessionSelection = "recent";
    directoryLabel = label;
    directoryStatus = `Indexing ${references.length.toLocaleString()} files`;
    recordingsError = "";
    recordingsLoading = false;
    const fileMap = new Map(
      references.map((reference) => [reference.relativePath, reference]),
    );
    directoryFiles = fileMap;
    const entries: ReplaySessionIndexEntry[] = [];
    let nextIndex = 0;
    const workers = Array.from(
      { length: Math.min(8, Math.max(1, references.length)) },
      async () => {
        while (nextIndex < references.length) {
          const reference = references[nextIndex++];
          if (!reference) continue;
          const file = await reference.handle.getFile();
          entries.push({
            threadId: `directory:${reference.relativePath}`,
            title: file.name.replace(/\.jsonl$/i, ""),
            mtimeMs: file.lastModified,
            rpcRecordingCount: 0,
            rpcFrameCount: 0,
            hasTranscript: true,
            directoryKey: reference.relativePath,
            transcript: {
              path: reference.relativePath,
              size: file.size,
            },
          });
        }
      },
    );
    await Promise.all(workers);
    if (generation !== directoryGeneration) return [];
    sessions = entries.sort(
      (a, b) => b.mtimeMs - a.mtimeMs || a.title.localeCompare(b.title),
    );
    directoryStatus = `Finding names · 0/${entries.length.toLocaleString()}`;
    void enrichDirectoryNames(generation, entries);
    return entries;
  }

  async function enrichDirectoryNames(
    generation: number,
    entries: ReplaySessionIndexEntry[],
  ): Promise<void> {
    let nextIndex = 0;
    let completed = 0;
    const updates = new Map<string, Partial<ReplaySessionIndexEntry>>();
    const flush = () => {
      if (generation !== directoryGeneration || updates.size === 0) return;
      sessions = sessions.map((entry) => {
        const update = updates.get(entry.directoryKey ?? "");
        return update ? { ...entry, ...update } : entry;
      });
      updates.clear();
    };
    const workers = Array.from(
      { length: Math.min(4, Math.max(1, entries.length)) },
      async () => {
        while (nextIndex < entries.length) {
          const entry = entries[nextIndex++];
          const reference = entry?.directoryKey
            ? directoryFiles.get(entry.directoryKey)
            : undefined;
          if (!entry || !reference || generation !== directoryGeneration)
            return;
          try {
            const overview = await inspectCodexReplayFilePrefix(
              await reference.handle.getFile(),
            );
            if (overview) {
              updates.set(reference.relativePath, {
                agent: overview.agent,
                models: overview.models,
                ...(overview.sessionId
                  ? { sessionId: overview.sessionId }
                  : {}),
                ...(overview.title ? { title: overview.title } : {}),
                transcript: {
                  ...entry.transcript!,
                  cwd: overview.cwd,
                  lineCount: overview.lineCount,
                  lineCountExact: overview.lineCountExact,
                },
              });
            }
          } catch {
            // Keep the filename fallback for an unreadable/non-session JSONL.
          }
          completed += 1;
          if (updates.size >= 24 || completed === entries.length) flush();
          if (generation === directoryGeneration) {
            directoryStatus = `Finding names · ${completed.toLocaleString()}/${entries.length.toLocaleString()}`;
          }
        }
      },
    );
    await Promise.all(workers);
    flush();
    if (generation === directoryGeneration) {
      directoryStatus = "";
    }
  }

  function onDragOver(event: DragEvent): void {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    dragActive = true;
  }

  function onDragLeave(event: DragEvent): void {
    if (event.currentTarget !== event.target) return;
    dragActive = false;
  }

  function onDrop(event: DragEvent): void {
    event.preventDefault();
    dragActive = false;
    const files = Array.from(event.dataTransfer?.files ?? []).filter((file) =>
      file.name.toLowerCase().endsWith(".jsonl"),
    );
    if (files.length) void loadDroppedFiles(files);
  }

  async function openReplaySubagent(
    childId: string,
    _surface: "read" | "terminal",
    context: SubagentParentContext,
  ): Promise<void> {
    const child = findCodexReplaySubagentSession(sessions, childId);
    if (!child || (localFile && !child.directoryKey)) {
      subagentNavigationNotice =
        `Child transcript not loaded. Open the containing sessions folder, ` +
        `or also drop the JSONL file ending in ${childId}.jsonl.`;
      return;
    }
    const current = sessions.find((entry) => entry.threadId === selectedThreadId);
    subagentParentContexts = new Map(subagentParentContexts).set(child.threadId, context);
    if (current && current.threadId !== child.threadId) {
      replayNavigationStack = [...replayNavigationStack, current];
    }
    await loadSession(child, { preserveNavigation: true });
  }

  async function navigateReplayBack(): Promise<void> {
    const parent = replayNavigationStack.at(-1);
    if (!parent) return;
    replayNavigationStack = replayNavigationStack.slice(0, -1);
    await loadSession(parent, { preserveNavigation: true });
  }

  function clearReplay(): void {
    loadRequestId += 1;
    fixture = null;
    transport = null;
    localReplay = null;
    localPlayback = null;
    localContextBlob = undefined;
    transcriptSession = null;
    transcriptSessionOverride = undefined;
    analysisMessages = [];
    completeAnalysisMessages = [];
    artifactItems = [];
    visibleTranscriptTurnIndex = -1;
    fileName = "";
    stepIndex = 0;
    scrubStepIndex = 0;
    playbackCursorMs = 0;
    playbackCursorTokens = 0;
    stopPlayback();
    parseError = "";
    selectedThreadId = "";
    loading = false;
    loadingLabel = "";
    localFile = false;
    localWarnings = [];
    replayNavigationStack = [];
    subagentNavigationNotice = "";
  }

  function togglePlay(): void {
    if (playing) {
      stopPlayback();
      return;
    }
    if (stepIndex >= stepCount) {
      setReplayStep(0);
      playbackCursorMs = 0;
      playbackCursorTokens = 0;
    }
    playing = true;
    startPlaybackTimer();
  }

  function receiveSessionMessages(
    messages: readonly CodexReplayMessage[],
  ): void {
    analysisMessages = messages;
  }

  function onTranscriptTurnChange(turnIndex: number): void {
    if (turnIndex === visibleTranscriptTurnIndex) return;
    visibleTranscriptTurnIndex = turnIndex;
    const syncSeq = ++replayTurnMapSyncSeq;
    syncingReplayTurnMap = true;
    void tick().then(() => {
      const map = replayTurnMap;
      const row = map?.querySelector<HTMLElement>(
        `[data-replay-turn-index="${turnIndex}"]`,
      );
      if (!map || !row) {
        if (syncSeq === replayTurnMapSyncSeq) syncingReplayTurnMap = false;
        return;
      }
      const viewport = map.getBoundingClientRect();
      const box = row.getBoundingClientRect();
      map.scrollTop +=
        (box.top + box.bottom) / 2 - (viewport.top + viewport.bottom) / 2;
      requestAnimationFrame(() => {
        if (syncSeq === replayTurnMapSyncSeq) syncingReplayTurnMap = false;
      });
    });
  }

  function onReplayTurnMapScroll(): void {
    const map = replayTurnMap;
    if (!map || syncingReplayTurnMap) return;
    const rows = Array.from(
      map.querySelectorAll<HTMLElement>("[data-replay-turn-index]"),
    );
    const maxScrollTop = map.scrollHeight - map.clientHeight;
    if (maxScrollTop > 1 && map.scrollTop <= 1) {
      const turnIndex = Number(rows[0]?.dataset.replayTurnIndex);
      if (Number.isInteger(turnIndex)) visibleTranscriptTurnIndex = turnIndex;
      replaySessionView?.scrollTranscriptToEdge("start");
      return;
    }
    if (maxScrollTop > 1 && maxScrollTop - map.scrollTop <= 1) {
      const turnIndex = Number(rows.at(-1)?.dataset.replayTurnIndex);
      if (Number.isInteger(turnIndex)) visibleTranscriptTurnIndex = turnIndex;
      replaySessionView?.scrollTranscriptToEdge("end");
      return;
    }
    const viewport = map.getBoundingClientRect();
    const turnIndex = selectVisualScrollIndex({
      viewportTop: viewport.top,
      viewportBottom: viewport.bottom,
      candidates: rows.map((row) => {
        const box = row.getBoundingClientRect();
        return {
          index: Number(row.dataset.replayTurnIndex),
          top: box.top,
          bottom: box.bottom,
        };
      }),
    });
    if (turnIndex === undefined || turnIndex === visibleTranscriptTurnIndex) {
      return;
    }
    visibleTranscriptTurnIndex = turnIndex;
    replaySessionView?.scrollToTranscriptTurn(turnIndex);
  }

  function jumpToReplayTurn(turnIndex: number): void {
    visibleTranscriptTurnIndex = turnIndex;
    replaySessionView?.scrollToTranscriptTurn(turnIndex);
  }

  function turnCompletionPercent(turn: (typeof turnAnalysis.turns)[number]): number | undefined {
    const completion = replayTurnCompletion(turn, completeTurnAnalysis.turns[turn.index]);
    return completion === undefined ? undefined : Math.round(completion * 100);
  }

  function setReplayStep(nextStepIndex: number): void {
    if (!fixture && localReplay && localPlayback && transcriptSessionOverride) {
      const next = Math.min(stepCount, Math.max(0, Math.floor(nextStepIndex)));
      if (next < stepIndex) replayGeneration += 1;
      localPlayback = setCodexReplayPlaybackStep(localPlayback, next);
      const messages = localPlayback.messages;
      transcriptSessionOverride = {
        ...transcriptSessionOverride,
        endedAt: [...messages].reverse().find((message) => message.timestamp)
          ?.timestamp,
        messages,
      };
      analysisMessages = messages;
      stepIndex = next;
      scrubStepIndex = next;
      return;
    }
    if (!fixture || !transport) return;
    const next = Math.min(stepCount, Math.max(0, Math.floor(nextStepIndex)));
    if (next < stepIndex) {
      transport = createCodexReplaySessionTransport(fixture, next);
      replayGeneration += 1;
    } else {
      transport.setStep(next);
    }
    stepIndex = next;
    scrubStepIndex = next;
  }

  function onScrubInput(event: Event): void {
    scrubStepIndex = Number((event.currentTarget as HTMLInputElement).value);
  }

  function commitScrub(): void {
    seekReplayStep(scrubStepIndex);
  }

  function seekReplayStep(nextStepIndex: number): void {
    setReplayStep(nextStepIndex);
    playbackCursorMs = playbackTimeline
      ? replayElapsedMsAtStep(playbackTimeline, stepIndex)
      : 0;
    playbackCursorTokens = playbackTimeline
      ? replayOutputTokensAtStep(playbackTimeline, stepIndex)
      : 0;
    if (playing) startPlaybackTimer();
  }

  function stopPlayback(): void {
    playing = false;
    if (playTimer) {
      clearInterval(playTimer);
      playTimer = null;
    }
  }

  function startPlaybackTimer(): void {
    if (playTimer) clearInterval(playTimer);
    playTimer = null;
    if (!playing || !playbackTimeline) return;
    const timeline = playbackTimeline;
    const timing = replayPlaybackTiming(playbackRate);
    if (timing.mode === "steps") {
      let previousTick = performance.now();
      let pendingSteps = 0;
      playTimer = setInterval(() => {
        if (stepIndex >= stepCount) {
          stopPlayback();
          return;
        }
        const now = performance.now();
        const elapsed = replayStepAdvanceForElapsed(
          timing.stepsPerSecond,
          now - previousTick,
          pendingSteps,
        );
        previousTick = now;
        const advance = elapsed.advance;
        pendingSteps = elapsed.remainder;
        if (advance < 1) return;
        const next = Math.min(stepCount, stepIndex + advance);
        setReplayStep(next);
        playbackCursorMs = replayElapsedMsAtStep(timeline, next);
        if (next >= stepCount) stopPlayback();
      }, Math.max(50, timing.tickMs));
      return;
    }

    if (timing.mode === "tokens") {
      let previousTick = performance.now();
      const totalTokens = replayOutputTokensAtStep(timeline, stepCount);
      playTimer = setInterval(() => {
        if (stepIndex >= stepCount) {
          stopPlayback();
          return;
        }
        const now = performance.now();
        playbackCursorTokens = Math.min(
          totalTokens,
          playbackCursorTokens +
            ((now - previousTick) * timing.tokensPerSecond) / 1_000,
        );
        previousTick = now;
        const targetStep = replayStepIndexAtOutputTokens(
          timeline,
          playbackCursorTokens,
        );
        if (targetStep !== stepIndex) setReplayStep(targetStep);
        if (targetStep >= stepCount) stopPlayback();
      }, timing.tickMs);
      return;
    }

    let previousTick = performance.now();
    playTimer = setInterval(() => {
      const now = performance.now();
      playbackCursorMs = Math.min(
        replayTotalMs,
        playbackCursorMs + (now - previousTick) * timing.multiplier,
      );
      previousTick = now;
      const targetStep = replayStepIndexAtElapsedMs(timeline, playbackCursorMs);
      if (targetStep !== stepIndex) setReplayStep(targetStep);
      if (playbackCursorMs >= replayTotalMs) stopPlayback();
    }, 50);
  }

  function setPlaybackRate(event: Event): void {
    playbackRate = (event.currentTarget as HTMLSelectElement)
      .value as ReplayPlaybackRate;
    playbackCursorMs = playbackTimeline
      ? replayElapsedMsAtStep(playbackTimeline, stepIndex)
      : 0;
    playbackCursorTokens = playbackTimeline
      ? replayOutputTokensAtStep(playbackTimeline, stepIndex)
      : 0;
    if (playing) startPlaybackTimer();
  }

  function setJuiceEnabled(event: Event): void {
    juiceEnabled = (event.currentTarget as HTMLInputElement).checked;
    detectJuiceTransition(
      {
        stepIndex,
        turnCount: turnAnalysis.turns.length,
        costUsd: turnAnalysis.totalEstimatedCostUsd,
        newInputTokens: turnAnalysis.totalNewInputTokens,
        cachedInputTokens: turnAnalysis.totalCachedInputTokens,
        outputTokens: turnAnalysis.totalOutputTokens,
        reasoningTokens: turnAnalysis.totalReasoningTokens,
      },
      { enabled: false, playing: false },
    );
  }

  function markHelpPathCopied(path: string): void {
    copiedHelpPath = path;
    if (copiedHelpPathTimer) clearTimeout(copiedHelpPathTimer);
    copiedHelpPathTimer = setTimeout(() => {
      copiedHelpPath = "";
      copiedHelpPathTimer = null;
    }, 1200);
  }

  function copyHelpPath(path: string): void {
    void writeBrowserClipboard(path, {
      syncCopy: (text) => {
        const textarea = document.createElement("textarea");
        textarea.value = text;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "fixed";
        textarea.style.left = "-9999px";
        document.body.appendChild(textarea);
        textarea.select();
        let copied = false;
        try {
          copied = document.execCommand("copy");
        } finally {
          textarea.remove();
        }
        return copied;
      },
      asyncWrite: navigator.clipboard?.writeText
        ? (text) => navigator.clipboard.writeText(text)
        : null,
    }).then((copied) => {
      if (copied) markHelpPathCopied(path);
    });
  }

  onDestroy(() => {
    directoryGeneration += 1;
    stopPlayback();
    if (copiedHelpPathTimer) clearTimeout(copiedHelpPathTimer);
  });

  afterUpdate(() => {
    const next: ReplayJuiceState = {
      stepIndex,
      turnCount: turnAnalysis.turns.length,
      costUsd: turnAnalysis.totalEstimatedCostUsd,
      newInputTokens: turnAnalysis.totalNewInputTokens,
      cachedInputTokens: turnAnalysis.totalCachedInputTokens,
      outputTokens: turnAnalysis.totalOutputTokens,
      reasoningTokens: turnAnalysis.totalReasoningTokens,
    };
    const transition = detectJuiceTransition(next, {
      enabled: juiceEnabled,
      playing,
    });
    if (transition.roundImpact) juiceImpactCount += 1;
    if (transition.moneyImpact) juiceMoneyImpactCount += 1;
    if (transition.tokenImpact) juiceTokenImpactCount += 1;
  });

  onMount(() => {
    const uninstallIdleTracker = installIdleTracker();
    if (daemonEnabled) void fetchRecordings();
    void loadModelsDevPricing().then((snapshot) => {
      modelsDevPricing = snapshot;
    });
    return uninstallIdleTracker;
  });

  interface ReplaySessionIndexEntry {
    agent?: "codex" | "claude";
    models?: string[];
    threadId: string;
    sessionId?: string;
    title: string;
    mtimeMs: number;
    rpcRecordingCount: number;
    rpcFrameCount: number;
    hasTranscript: boolean;
    directoryKey?: string;
    transcript?: {
      path: string;
      messageCount?: number;
      cwd?: string;
      size?: number;
      lineCount?: number;
      lineCountExact?: boolean;
    };
  }

  interface ReplaySessionReadResponse {
    ok: boolean;
    session: ReplaySessionIndexEntry;
    recordingText: string;
    transcriptSession?: CodexReplayTranscriptSession;
    error?: string;
  }
</script>

{#snippet replayTimeline()}
  <div class="replay-timeline">
    <div class="replay-transport" aria-label="Replay controls">
      <button
        class="replay-step"
        on:click={() => seekReplayStep(0)}
        disabled={stepIndex <= 0}
        aria-label="Go to start"
        title="Go to start"
      >
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M4 4v12M16 5l-8 5 8 5V5Z" />
        </svg>
      </button>
      <button
        class="replay-step"
        on:click={() => seekReplayStep(stepIndex - 1)}
        disabled={stepIndex <= 0}
      >
        −1
      </button>
      <button
        class="replay-play"
        on:click={togglePlay}
        aria-label={playing ? "Pause replay" : "Play replay"}
      >
        {#if playing}
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="M6 5v10M14 5v10" />
          </svg>
        {:else}
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="m7 5 8 5-8 5V5Z" />
          </svg>
        {/if}
      </button>
      <button
        class="replay-step"
        on:click={() => seekReplayStep(stepIndex + 1)}
        disabled={stepIndex >= stepCount}
      >
        +1 step
      </button>
      <button
        class="replay-step"
        on:click={() => {
          setReplayStep(stepCount);
          playbackCursorMs = replayTotalMs;
          stopPlayback();
        }}
        disabled={stepIndex >= stepCount}
        aria-label="Go to end"
        title="Go to end"
      >
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M16 4v12M4 5l8 5-8 5V5Z" />
        </svg>
      </button>
    </div>
    <label class="replay-rate">
      <span>Speed</span>
      <select
        value={playbackRate}
        on:change={setPlaybackRate}
        aria-label="Playback speed"
      >
        <optgroup label="Time based">
          <option value="time:1">1× realtime</option>
          <option value="time:10">10× realtime</option>
          <option value="time:100">100× realtime</option>
        </optgroup>
        <optgroup label="Step based">
          <option value="steps:1">1 step/s</option>
          <option value="steps:2">2 steps/s</option>
          <option value="steps:5">5 steps/s</option>
          <option value="steps:20">20 steps/s</option>
          <option value="steps:100">100 steps/s</option>
        </optgroup>
        <optgroup label="Token based">
          <option value="tokens:20">20 tokens/s</option>
          <option value="tokens:100">100 tokens/s</option>
          <option value="tokens:1000">1,000 tokens/s</option>
          <option value="tokens:10000">10,000 tokens/s</option>
        </optgroup>
      </select>
    </label>
    <input
      class="replay-scrubber"
      type="range"
      min="0"
      max={stepCount}
      step="1"
      value={scrubStepIndex}
      on:input={onScrubInput}
      on:change={commitScrub}
      aria-label="Replay time"
    />
    <div class="replay-position" aria-live="off">
      <span class="replay-clock"
        >{formatReplayClock(replayCurrentMs)} / {formatReplayClock(
          replayTotalMs,
        )}</span
      >
      <span class="replay-step-position"
        >{formatReplayStepPosition(scrubStepIndex, stepCount)}</span
      >
    </div>
  </div>
{/snippet}

<div
  class="replay-lab"
  class:drag-active={dragActive}
  class:juice-enabled={juiceEnabled}
  class:juice-playing={juiceEnabled && playing}
  role="region"
  aria-label="Treetop Replay Lab"
  on:dragover={onDragOver}
  on:dragleave={onDragLeave}
  on:drop={onDrop}
>
  <header class="replay-lab-header">
    <div>
      <h1>Treetop Replay Lab</h1>
      <p>
        {#if canSimulate && fixture}
          Approximate simulation of the last turn. Timing and text deltas are synthetic.
          {simulation.omittedBlocks} unsupported {simulation.omittedBlocks === 1 ? "block" : "blocks"} omitted.
        {:else if canSimulate}
          Simulate the last turn locally using recorded messages.
        {:else}
          Drop a Codex or Claude JSONL file, open a session folder, or inspect an
          available recorded session.
        {/if}
      </p>
      {#if subagentNavigationNotice}
        <div class="replay-navigation-notice" role="status">
          <span>{subagentNavigationNotice}</span>
          <button
            type="button"
            aria-label="Dismiss child transcript notice"
            on:click={() => (subagentNavigationNotice = "")}>×</button
          >
        </div>
      {/if}
    </div>
    <div class="replay-actions">
      {#if canSimulate}
        <button type="button" class="replay-open" on:click={toggleSimulation}>
          {fixture ? "Back to transcript" : "Simulate live"}
        </button>
      {/if}
      {#if localWarnings.length}
        <span class="replay-warning" title={localWarnings.join("\n")}
          >{localWarnings.length} parse
          {localWarnings.length === 1 ? "warning" : "warnings"}</span
        >
      {/if}
      <input
        bind:this={fileInput}
        class="replay-file-input"
        type="file"
        multiple
        accept=".jsonl,.json,application/json,application/x-ndjson"
        on:change={onFileInput}
      />
      <input
        bind:this={folderInput}
        class="replay-file-input"
        type="file"
        multiple
        webkitdirectory
        on:change={(event) => void onFolderInput(event)}
      />
      <button
        type="button"
        class="replay-open"
        on:click={() => fileInput?.click()}
      >
        Open JSONL
      </button>
      <button type="button" class="replay-open" on:click={chooseFolder}>
        Open folder
      </button>
      <button
        type="button"
        class="replay-help"
        aria-haspopup="dialog"
        on:click={() => helpDialog?.showModal()}
      >
        Help
      </button>
      <button
        type="button"
        class="replay-clear"
        disabled={!fixture &&
          !transcriptSession &&
          !parseError &&
          !loading &&
          !fileName}
        on:click={clearReplay}
      >
        Clear
      </button>
    </div>
  </header>

  <dialog bind:this={helpDialog} class="replay-help-dialog">
    <div class="replay-help-heading">
      <div>
        <h2>Finding session files</h2>
        <p>
          Open the top-level sessions folder to browse parent and subagent
          transcripts together. If you drop files instead, select the parent
          JSONL and every child JSONL you want to review. A child filename ends
          in the thread ID shown in the Subagents list.
        </p>
      </div>
      <button
        type="button"
        aria-label="Close help"
        on:click={() => helpDialog?.close()}>×</button
      >
    </div>
    <div class="replay-help-platforms">
      {#each REPLAY_SESSION_LOCATIONS as location}
        <section>
          <h3>{location.platform}</h3>
          <strong>Codex</strong>
          {#each location.codex as path}
            <div class="replay-help-path">
              <code>{path}</code>
              <button
                type="button"
                aria-label={`Copy ${path}`}
                on:click={() => copyHelpPath(path)}
                >{copiedHelpPath === path ? "Copied" : "Copy"}</button
              >
            </div>
          {/each}
          <strong>Claude Code</strong>
          {#each location.claude as path}
            <div class="replay-help-path">
              <code>{path}</code>
              <button
                type="button"
                aria-label={`Copy ${path}`}
                on:click={() => copyHelpPath(path)}
                >{copiedHelpPath === path ? "Copied" : "Copy"}</button
              >
            </div>
          {/each}
        </section>
      {/each}
    </div>
  </dialog>

  <div class="replay-workspace">
    <aside class="replay-browser" aria-label="Replay sessions">
      <InspectorPanelHeader
        title={sessionListMode === "directory" ? directoryLabel : "Sessions"}
        subtitle={`${sessionCounts.total.toLocaleString()} ${sessionListMode === "directory" ? "files" : "sessions"}`}
      >
        {#if daemonEnabled}
          <button
            type="button"
            on:click={fetchRecordings}
            disabled={recordingsLoading}
          >
            {sessionListMode === "directory" ? "Server" : "Refresh"}
          </button>
        {/if}
      </InspectorPanelHeader>
      {#if sessionListMode === "directory" && directoryStatus}
        <div class="replay-browser-counts" aria-label="Folder indexing status">
          <span>{directoryStatus}</span>
        </div>
      {:else if daemonEnabled}
        <div class="replay-browser-counts" aria-label="Replay coverage">
          <span>RPC {sessionCounts.rpc}</span>
          <span>Transcript {sessionCounts.transcript}</span>
          <span>Both {sessionCounts.both}</span>
        </div>
      {/if}
      <div class="replay-browser-controls">
        <input
          class="replay-browser-search"
          type="search"
          placeholder="Search sessions"
          aria-label="Search sessions"
          bind:value={sessionQuery}
        />
        <select
          bind:value={sessionSelection}
          aria-label="Sort or filter sessions"
        >
          <optgroup label="Sort by">
            <option value="recent">Recent</option>
            <option value="size">File size</option>
            <option value="lines">Lines</option>
            <option value="name">Name</option>
          </optgroup>
          {#if sessionModels.length}
            <optgroup label="Models">
              {#each sessionModels as model}
                <option value={`model:${model}`}>{model}</option>
              {/each}
            </optgroup>
          {/if}
        </select>
      </div>
      {#if daemonEnabled && sessionListMode === "daemon"}
        <div
          class="replay-browser-filters"
          role="tablist"
          aria-label="Filter sessions"
        >
          <button
            type="button"
            role="tab"
            aria-selected={sessionFilter === "all"}
            class:selected={sessionFilter === "all"}
            on:click={() => (sessionFilter = "all")}
            >All {sessionCounts.total}</button
          >
          <button
            type="button"
            role="tab"
            aria-selected={sessionFilter === "both"}
            class:selected={sessionFilter === "both"}
            on:click={() => (sessionFilter = "both")}
            >Both {sessionCounts.both}</button
          >
          <button
            type="button"
            role="tab"
            aria-selected={sessionFilter === "rpc-only"}
            class:selected={sessionFilter === "rpc-only"}
            on:click={() => (sessionFilter = "rpc-only")}
            >RPC only {sessionCounts.rpcOnly}</button
          >
          <button
            type="button"
            role="tab"
            aria-selected={sessionFilter === "transcript-only"}
            class:selected={sessionFilter === "transcript-only"}
            on:click={() => (sessionFilter = "transcript-only")}
            >Transcript only {sessionCounts.transcriptOnly}</button
          >
        </div>
      {/if}
      {#if recordingsLoading}
        <span class="replay-browser-muted">Loading sessions...</span>
      {:else if recordingsError}
        <span
          class:replay-browser-error={daemonAvailable !== false}
          class:replay-browser-muted={daemonAvailable === false}
          >Drop a JSONL file to begin.</span
        >
      {:else if !sessions.length}
        <span class="replay-browser-muted"
          >{daemonEnabled
            ? "No replay sessions found."
            : "Open a JSONL file or folder to begin."}</span
        >
      {:else if !visibleSessions.length}
        <span class="replay-browser-muted">No sessions match this filter.</span>
      {:else}
        <div class="replay-recording-list">
          {#each visibleSessions as entry (entry.threadId)}
            {@const projectPath = entry.transcript?.cwd}
            {@const projectLabel = codexReplayProjectLabel(projectPath)}
            <button
              type="button"
              class:selected={selectedThreadId === entry.threadId}
              title={entry.threadId}
              on:click={() => loadSession(entry)}
            >
              <span class="replay-recording-name">{entry.title}</span>
              {#if projectLabel || entry.models?.length}
                <span
                  class="replay-session-id"
                  title={[projectPath, ...(entry.models ?? [])]
                    .filter(Boolean)
                    .join(" · ")}
                  >{[projectLabel, ...(entry.models ?? [])]
                    .filter(Boolean)
                    .join(" · ")}</span
                >
              {:else if !entry.directoryKey}
                <span class="replay-session-id">{entry.threadId}</span>
              {/if}
              <span class="replay-session-coverage">
                {#if entry.directoryKey}
                  {#if entry.transcript?.size !== undefined}
                    <span>{formatByteSize(entry.transcript.size)}</span>
                  {/if}
                  {#if entry.transcript?.lineCount !== undefined}
                    <span
                      >{entry.transcript.lineCountExact
                        ? ""
                        : "~"}{entry.transcript.lineCount.toLocaleString()}
                      lines</span
                    >
                  {/if}
                {:else}
                  <span>RPC {entry.rpcFrameCount}</span>
                {/if}
                {#if !entry.directoryKey}
                  {#if entry.hasTranscript}
                    <span
                      >Transcript{entry.transcript?.messageCount
                        ? ` ${entry.transcript.messageCount}`
                        : ""}</span
                    >
                  {:else}
                    <span>RPC only</span>
                  {/if}
                {/if}
              </span>
            </button>
          {/each}
        </div>
      {/if}
    </aside>

    <main
      class="replay-main"
      class:analysis-collapsed={analysisCollapsed}
      class:no-analysis={!fileName}
    >
      {#if fileName}
        <aside class="replay-artifacts" aria-label="Session artifact map">
          <div class="replay-inspector-tabs" role="tablist" aria-label="Session inspector">
            <button type="button" role="tab" aria-selected={inspectorView === "artifacts"} class:selected={inspectorView === "artifacts"} on:click={() => (inspectorView = "artifacts")}>Artifacts</button>
            <button type="button" role="tab" aria-selected={inspectorView === "context"} class:selected={inspectorView === "context"} on:click={() => (inspectorView = "context")}>Context</button>
          </div>
          <div class="replay-inspector-content">
            {#if inspectorView === "artifacts"}
              <SessionArtifactMap
                items={artifactItems}
                worktreePath={transcriptSession?.transcript?.cwd ?? fixture?.cwd}
                {juiceEnabled}
              />
            {:else}
              <SessionContextView
                source={localContextBlob ? "" : transcriptSession?.transcript?.path ?? ""}
                sourceBlob={localContextBlob}
                sourceLine={replaySourceProgress.lineCount ?? Number.POSITIVE_INFINITY}
              />
            {/if}
          </div>
        </aside>
      {/if}
      <div class="replay-session-area">
        {#if juiceEnabled && replayHasJuiceMetrics}
          <div
            class="replay-juice-meter"
            class:juice-money-a={juiceMoneyImpactCount > 0 && juiceMoneyImpactCount % 2 === 1}
            class:juice-money-b={juiceMoneyImpactCount > 0 && juiceMoneyImpactCount % 2 === 0}
            style={`--juice-progress:${stepCount > 0 ? Math.min(100, (stepIndex / stepCount) * 100) : 0}%`}
            aria-label={`${replayHasCost ? `${formatReplayCost(turnAnalysis.totalEstimatedCostUsd)} estimated cost, ` : ""}${formatSessionTokens(turnAnalysis.totalNewInputTokens)} fresh input, ${formatSessionTokens(turnAnalysis.totalCachedInputTokens)} cached input, ${formatSessionTokens(turnAnalysis.totalOutputTokens)} output, ${formatSessionTokens(turnAnalysis.totalReasoningTokens)} reasoning`}
          >
            <div class="replay-juice-heading">
              <span class="replay-juice-label">Session burn</span>
              {#if replayHasCost}
                <strong class="replay-juice-price">{formatReplayCost(turnAnalysis.totalEstimatedCostUsd)}</strong>
              {:else}
                <strong class="replay-juice-price replay-juice-price-unpriced">—</strong>
              {/if}
              <span class="replay-juice-rounds"
                >{turnAnalysis.turns.length.toLocaleString()}
                {turnAnalysis.turns.length === 1 ? "round" : "rounds"}</span
              >
            </div>
            <div
              class="replay-juice-tokens"
              class:juice-tokens-a={juiceTokenImpactCount > 0 && juiceTokenImpactCount % 2 === 1}
              class:juice-tokens-b={juiceTokenImpactCount > 0 && juiceTokenImpactCount % 2 === 0}
            >
              <span class="replay-juice-token replay-juice-token-input">
                <em>Input</em>
                <strong>{formatSessionTokens(turnAnalysis.totalNewInputTokens)}</strong>
              </span>
              <span class="replay-juice-token replay-juice-token-cache">
                <em>Cache</em>
                <strong>{formatSessionTokens(turnAnalysis.totalCachedInputTokens)}</strong>
              </span>
              <span class="replay-juice-token replay-juice-token-output">
                <em>Output</em>
                <strong>{formatSessionTokens(turnAnalysis.totalOutputTokens)}</strong>
              </span>
              <span class="replay-juice-token replay-juice-token-reasoning">
                <em>Think</em>
                <strong>{formatSessionTokens(turnAnalysis.totalReasoningTokens)}</strong>
              </span>
            </div>
            <span class="replay-juice-rail" aria-hidden="true"><i></i></span>
            <span class="replay-juice-sparks" aria-hidden="true">
              <i>$</i><i>tok</i><i>↑</i><i>$$</i><i>out</i><i>⚡</i>
            </span>
          </div>
        {/if}
        {#if loading}
          <div
            class="replay-drop replay-loading"
            role="status"
            aria-live="polite"
          >
            <strong>{loadingLabel || "Loading replay"}</strong>
            {#if fileName}<span>{fileName}</span>{/if}
            <progress></progress>
          </div>
        {:else if !fixture && transcriptSession?.transcript}
          <div
            class="replay-stage"
            class:replay-transcript-stage={!localReplay}
          >
            <div
              class="replay-production-session"
              class:juice-impact-a={juiceEnabled && juiceImpactCount > 0 && juiceImpactCount % 2 === 1}
              class:juice-impact-b={juiceEnabled && juiceImpactCount > 0 && juiceImpactCount % 2 === 0}
            >
              {#key `${transcriptSession.threadId}:${replayGeneration}`}
                <SessionView
                  bind:this={replaySessionView}
                  agent={transcriptSessionOverride?.agent ?? "codex"}
                  source={localFile ? "" : transcriptSession.transcript.path}
                  resumeSessionId={transcriptSession.threadId}
                  wtPath={transcriptSession.transcript.cwd ?? ""}
                  manualTitleOverride={transcriptSession.title}
                  model={replayModel}
                  pricingUsage={replayPricingUsage}
                  pricingUsageExact={replayPricingUsage.length > 0}
                  totalMessageCount={analysisMessages.length}
                  fileSizeBytes={replaySourceProgress.fileSizeBytes}
                  fileLineCount={replaySourceProgress.lineCount}
                  fileStatsExact={replaySourceProgress.exact}
                  {transcriptSessionOverride}
                  subagentUsageLoader={loadReplaySubagentUsage}
                  subagentUsageThrough={analysisMessages.at(-1)?.timestamp}
                  renderOnly={true}
                  visualAppEnabled={false}
                  spawnReady={false}
                  onClose={localFile ? clearReplay : () => {}}
                  onMessagesChange={receiveSessionMessages}
                  artifactTrackingEnabled={true}
                  onArtifactItemsChange={(items) => (artifactItems = items)}
                  {onTranscriptTurnChange}
                  onOpenSubagent={openReplaySubagent}
                  parentTaskContext={subagentParentContexts.get(selectedThreadId)}
                  onNavigateBack={replayNavigationStack.length
                    ? () => void navigateReplayBack()
                    : undefined}
                />
              {/key}
            </div>
            {#if localReplay}
              {@render replayTimeline()}
            {/if}
          </div>
        {:else if !fixture || !transport}
          <div class="replay-drop" role="region" aria-label="Replay status">
            <strong>Drop a Codex or Claude JSONL file here</strong>
            <span>or select an available recorded session.</span>
            {#if parseError}<small>{parseError}</small>{/if}
          </div>
        {:else}
          <div class="replay-stage">
            <div
              class="replay-production-session"
              class:juice-impact-a={juiceEnabled && juiceImpactCount > 0 && juiceImpactCount % 2 === 1}
              class:juice-impact-b={juiceEnabled && juiceImpactCount > 0 && juiceImpactCount % 2 === 0}
            >
              {#key replayGeneration}
                <SessionView
                  bind:this={replaySessionView}
                  agent="codex"
                  source={codexAppSource(fixture.threadId)}
                  resumeSessionId={fixture.threadId}
                  wtPath={fixture.cwd}
                  manualTitleOverride={fileName}
                  visualAppEnabled={true}
                  codexAppTransport={transport}
                  renderOnly={localFile}
                  subagentUsageLoader={loadReplaySubagentUsage}
                  subagentUsageThrough={analysisMessages.at(-1)?.timestamp}
                  spawnReady={false}
                  onMessagesChange={receiveSessionMessages}
                  artifactTrackingEnabled={true}
                  onArtifactItemsChange={(items) => (artifactItems = items)}
                  {onTranscriptTurnChange}
                  onOpenSubagent={openReplaySubagent}
                  parentTaskContext={subagentParentContexts.get(selectedThreadId)}
                  onNavigateBack={replayNavigationStack.length
                    ? () => void navigateReplayBack()
                    : undefined}
                />
              {/key}
            </div>
            {@render replayTimeline()}
          </div>
        {/if}
      </div>
      {#if fileName}
        <aside class="replay-analysis" aria-label="Turn analysis">
          {#if analysisCollapsed}
            <button
              type="button"
              class="replay-analysis-toggle"
              title="Expand turn analysis"
              aria-label="Expand turn analysis"
              on:click={() => (analysisCollapsed = false)}
              >
                <ChevronIcon kind="navigation" direction="left" />
              </button>
          {:else}
            <div class="replay-analysis-content">
              <InspectorPanelHeader
                title="Turns"
                subtitle={`${turnAnalysis.issueTurnCount}/${turnAnalysis.turns.length} turns flagged`}
              >
                <button
                  type="button"
                  class="icon-only"
                  title="Collapse turn analysis"
                  aria-label="Collapse turn analysis"
                  on:click={() => (analysisCollapsed = true)}
                >
                  <ChevronIcon kind="navigation" />
                </button>
              </InspectorPanelHeader>
              {#if !turnAnalysis.turns.length}
                <span class="replay-analysis-empty">No turn data</span>
              {:else}
                <div
                  class="replay-turn-map"
                  bind:this={replayTurnMap}
                  on:scroll={onReplayTurnMapScroll}
                >
                  {#each turnAnalysis.turns as turn}
                    <button
                      type="button"
                      class="replay-turn"
                      class:has-issues={turn.issues.length > 0}
                      class:visible-turn={turn.index === visibleTranscriptTurnIndex}
                      data-replay-turn-index={turn.index}
                      title={turn.issues.length
                        ? turn.issues
                            .map((issue) => `${issue.label}: ${issue.detail}`)
                            .join("\n")
                        : turn.label}
                      on:click={() => jumpToReplayTurn(turn.index)}
                    >
                      <div class="replay-turn-heading">
                        <span>{turn.index + 1}</span>
                        <strong>{turn.label}</strong>
                      </div>
                      <div
                        class="replay-turn-progress"
                        role="progressbar"
                        aria-label={`Turn ${turn.index + 1} replay progress`}
                        aria-valuemin="0"
                        aria-valuemax="100"
                        aria-valuenow={turnCompletionPercent(turn)}
                      >
                        {#if turnCompletionPercent(turn) !== undefined}
                          <span style={`--turn-progress:${turnCompletionPercent(turn)}%`}></span>
                        {/if}
                      </div>
                      <div class="replay-turn-metrics">
                        {#if turn.durationMs !== undefined}
                          <span>{formatReplayDuration(turn.durationMs)}</span>
                        {/if}
                        {#if turn.toolCallCount > 0}
                          <span>{turn.toolCallCount} tools</span>
                        {/if}
                        {#if turn.outputTokens > 0}
                          <span
                            >{formatReplayTokenCount(turn.outputTokens)} out</span
                          >
                        {/if}
                        {#if turn.estimatedCostUsd !== undefined}
                          <span>{formatReplayCost(turn.estimatedCostUsd)}</span>
                        {/if}
                        {#if turn.tokensPerSecond !== undefined}
                          <span>{turn.tokensPerSecond.toFixed(1)} tok/s</span>
                        {/if}
                      </div>
                      {#if turn.issues.length}
                        <div class="replay-turn-issues">
                          {#each turn.issues as issue}
                            <span>{issue.label}</span>
                          {/each}
                        </div>
                      {/if}
                    </button>
                  {/each}
                </div>
              {/if}
            </div>
          {/if}
        </aside>
      {/if}
    </main>
  </div>
  <footer class="replay-lab-footer">
    <label class="replay-juice-toggle">
      <span aria-hidden="true">⚡</span>
      <span>Juice</span>
      <input
        type="checkbox"
        checked={juiceEnabled}
        on:change={setJuiceEnabled}
      />
      <span class="replay-juice-switch" aria-hidden="true"></span>
    </label>
  </footer>
</div>

<style>
  .replay-lab {
    position: relative;
    height: 100vh;
    display: grid;
    grid-template-rows: auto 1fr auto;
    gap: 14px;
    padding: 18px;
    box-sizing: border-box;
    overflow: hidden;
    color: var(--text, #f0f0f0);
    background: var(--bg, #151515);
  }

  .replay-lab.drag-active::after {
    content: "Drop JSONL to inspect";
    position: fixed;
    z-index: 1000;
    inset: 12px;
    display: grid;
    place-items: center;
    border: 2px dashed var(--accent, #7dd3fc);
    border-radius: 16px;
    color: var(--text, #f0f0f0);
    background: color-mix(in srgb, var(--bg, #151515) 88%, transparent);
    font-size: 20px;
    font-weight: 700;
    pointer-events: none;
  }

  .replay-lab-header {
    display: flex;
    justify-content: space-between;
    gap: 16px;
    align-items: center;
  }

  .replay-lab-header h1 {
    margin: 0;
    font-size: 20px;
  }

  .replay-lab-header p {
    margin: 4px 0 0;
    color: var(--muted, #999);
    font-size: 13px;
  }

  .replay-actions {
    display: inline-flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    align-items: center;
    gap: 8px;
  }

  .replay-warning {
    color: var(--warning, #fbbf24);
    font-size: 12px;
  }

  .replay-navigation-notice {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 6px;
    color: var(--warning, #fbbf24);
    font-size: 12px;
  }

  .replay-navigation-notice button {
    padding: 0;
    border: 0;
    color: inherit;
    background: transparent;
    font: inherit;
    cursor: pointer;
  }

  .replay-clear,
  .replay-open,
  .replay-help {
    position: relative;
    display: inline-flex;
    align-items: center;
    min-height: 34px;
    padding: 0 12px;
    border: 1px solid var(--border, #3a3a3a);
    border-radius: 999px;
    background: var(--button-bg, #252525);
    cursor: pointer;
    white-space: nowrap;
  }

  .replay-clear,
  .replay-open,
  .replay-help {
    font: inherit;
  }

  .replay-help-dialog {
    width: min(680px, calc(100vw - 32px));
    padding: 20px;
    border: 1px solid var(--border, #3a3a3a);
    border-radius: 14px;
    color: var(--text, #f0f0f0);
    background: var(--panel-bg, #181818);
    box-shadow: 0 24px 80px rgb(0 0 0 / 55%);
  }

  .replay-help-dialog::backdrop {
    background: rgb(0 0 0 / 68%);
  }

  .replay-help-heading {
    display: flex;
    justify-content: space-between;
    gap: 16px;
    align-items: flex-start;
  }

  .replay-help-heading h2,
  .replay-help-platforms h3 {
    margin: 0;
  }

  .replay-help-heading p {
    margin: 5px 0 0;
    color: var(--muted, #aaa);
    font-size: 13px;
  }

  .replay-help-heading button {
    width: 32px;
    height: 32px;
    border: 1px solid var(--border, #3a3a3a);
    border-radius: 50%;
    color: inherit;
    background: var(--button-bg, #252525);
    font: inherit;
    font-size: 20px;
    cursor: pointer;
  }

  .replay-help-platforms {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
    margin-top: 18px;
  }

  .replay-help-platforms section {
    min-width: 0;
    display: grid;
    gap: 8px;
    padding: 14px;
    border: 1px solid var(--border, #303030);
    border-radius: 10px;
    background: color-mix(in srgb, var(--button-bg, #252525), transparent 30%);
  }

  .replay-help-platforms strong {
    margin-top: 5px;
    font-size: 12px;
  }

  .replay-help-platforms code {
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--accent, #9ad45f);
    font-size: 12px;
  }

  .replay-help-path {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .replay-help-path code {
    flex: 1;
  }

  .replay-help-path button {
    flex: none;
    padding: 3px 8px;
    border: 1px solid var(--border, #3a3a3a);
    border-radius: 6px;
    color: inherit;
    background: var(--button-bg, #252525);
    font: inherit;
    font-size: 11px;
    cursor: pointer;
  }

  @media (max-width: 720px) {
    .replay-help-platforms {
      grid-template-columns: 1fr;
    }
  }

  .replay-file-input {
    display: none;
  }

  .replay-clear:disabled {
    opacity: 0.45;
    cursor: default;
  }

  .replay-drop {
    border: 1px dashed var(--border, #444);
    border-radius: 12px;
    display: grid;
    place-content: center;
    gap: 8px;
    text-align: center;
    min-height: 420px;
    color: var(--muted, #aaa);
  }

  .replay-drop strong {
    color: var(--text, #f0f0f0);
    font-size: 18px;
  }

  .replay-drop small {
    color: var(--danger, #ff8f8f);
  }

  .replay-workspace {
    min-height: 0;
    display: grid;
    grid-template-columns: 300px minmax(0, 1fr);
    gap: 14px;
    overflow: hidden;
  }

  .replay-browser,
  .replay-main {
    min-height: 0;
    overflow: hidden;
  }

  .replay-main {
    display: grid;
    grid-template-columns: 280px minmax(0, 1fr) 310px;
    gap: 10px;
    width: auto;
    max-width: none;
    margin: 0;
    padding: 0;
  }

  .replay-main.analysis-collapsed {
    grid-template-columns: 280px minmax(0, 1fr) 36px;
  }

  .replay-main.no-analysis {
    grid-template-columns: minmax(0, 1fr);
  }

  .replay-artifacts {
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    border: 1px solid var(--border, #303030);
    border-radius: 8px;
    background: var(--panel-bg, #181818);
  }

  .replay-inspector-tabs {
    display: grid;
    grid-template-columns: 1fr 1fr;
    padding: 0.3rem;
    border-bottom: 1px solid var(--border, #303030);
    background: var(--surface-2, #202020);
  }

  .replay-inspector-tabs button {
    padding: 0.3rem 0.45rem;
    border: 0;
    border-radius: 0.3rem;
    color: var(--muted, #999);
    background: transparent;
    font: inherit;
    font-size: 0.72rem;
    cursor: pointer;
  }

  .replay-inspector-tabs button.selected {
    color: var(--text, #f0f0f0);
    background: var(--button-bg, #2a2a2a);
  }

  .replay-inspector-content {
    min-width: 0;
    min-height: 0;
    overflow: hidden;
  }

  .replay-session-area {
    position: relative;
    min-width: 0;
    min-height: 0;
  }

  .replay-juice-toggle {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-height: 34px;
    padding: 0 10px 0 12px;
    border: 1px solid var(--border, #3a3a3a);
    border-radius: 999px;
    color: var(--muted, #aaa);
    background: color-mix(in srgb, var(--panel-bg, #181818) 92%, transparent);
    box-shadow: 0 5px 18px rgb(0 0 0 / 35%);
    font-size: 12px;
    font-weight: 700;
    cursor: pointer;
    backdrop-filter: blur(8px);
  }

  .replay-lab-footer {
    display: flex;
    justify-content: flex-end;
  }

  .replay-juice-toggle:has(input:checked) {
    border-color: color-mix(in srgb, #ffb224 70%, transparent);
    color: #ffd774;
    background: color-mix(in srgb, #7b3211 38%, var(--panel-bg, #181818));
  }

  .replay-juice-toggle input {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
  }

  .replay-juice-switch {
    position: relative;
    width: 27px;
    height: 16px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--muted, #999) 30%, transparent);
  }

  .replay-juice-switch::after {
    content: "";
    position: absolute;
    top: 2px;
    left: 2px;
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: currentColor;
    transition: transform 140ms ease;
  }

  .replay-juice-toggle input:checked + .replay-juice-switch::after {
    transform: translateX(11px);
  }

  .replay-juice-toggle:focus-within {
    outline: 2px solid var(--accent, #9ad45f);
    outline-offset: 2px;
  }

  .replay-juice-meter {
    position: absolute;
    z-index: 20;
    top: 70px;
    right: 22px;
    width: min(310px, calc(100% - 44px));
    display: grid;
    gap: 9px;
    padding: 12px 14px 11px;
    box-sizing: border-box;
    color: #ffd66b;
    pointer-events: none;
    filter: drop-shadow(0 3px 0 rgb(104 36 0 / 75%))
      drop-shadow(0 10px 22px rgb(255 91 0 / 28%));
    transform: rotate(0.7deg);
    transform-origin: center;
    isolation: isolate;
    overflow: hidden;
  }

  .replay-juice-meter::before {
    content: "";
    position: absolute;
    z-index: -1;
    inset: 0;
    border: 2px solid rgb(255 185 45 / 55%);
    clip-path: polygon(2% 0, 100% 4%, 98% 94%, 5% 100%, 0 13%);
    background:
      linear-gradient(115deg, rgb(255 128 0 / 11%), transparent 42%),
      rgb(43 18 8 / 91%);
  }

  .replay-juice-meter::after {
    content: "";
    position: absolute;
    z-index: -1;
    inset: -70% -30%;
    background: linear-gradient(105deg, transparent 42%, rgb(255 222 116 / 16%) 49%, transparent 56%);
    transform: translateX(-45%);
  }

  .juice-enabled.juice-playing .replay-juice-meter::after {
    animation: replay-juice-scan 2.4s linear infinite;
  }

  .replay-juice-heading {
    display: grid;
    grid-template-columns: 1fr auto;
    align-items: end;
    column-gap: 10px;
  }

  .replay-juice-label,
  .replay-juice-rounds {
    color: #ff9e45;
    font-size: 10px;
    font-weight: 900;
    letter-spacing: 0.14em;
    text-transform: uppercase;
  }

  .replay-juice-label {
    align-self: center;
  }

  .replay-juice-rounds {
    grid-column: 1;
    opacity: 0.78;
  }

  .replay-juice-price {
    grid-column: 2;
    grid-row: 1 / span 2;
    align-self: center;
    font-size: clamp(31px, 3.6cqw, 48px);
    font-variant-numeric: tabular-nums;
    font-weight: 950;
    line-height: 1;
    letter-spacing: -0.055em;
    text-shadow: 0 0 16px rgb(255 150 36 / 38%);
  }

  .replay-juice-price-unpriced {
    color: #b98f5f;
  }

  .replay-juice-tokens {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 5px;
  }

  .replay-juice-token {
    min-width: 0;
    display: grid;
    gap: 1px;
    padding: 5px 6px 6px;
    border: 1px solid color-mix(in srgb, currentColor 34%, transparent);
    border-radius: 4px;
    background: color-mix(in srgb, currentColor 8%, rgb(15 10 8 / 72%));
    font-variant-numeric: tabular-nums;
  }

  .replay-juice-token em {
    overflow: hidden;
    color: currentColor;
    font-size: 8px;
    font-style: normal;
    font-weight: 900;
    letter-spacing: 0.08em;
    line-height: 1;
    text-overflow: clip;
    text-transform: uppercase;
  }

  .replay-juice-token strong {
    color: #fff3cf;
    font-size: 13px;
    font-weight: 850;
    line-height: 1.15;
    white-space: nowrap;
  }

  .replay-juice-token-input { color: #ffb44f; }
  .replay-juice-token-cache { color: #d69bff; }
  .replay-juice-token-output { color: #72e6a0; }
  .replay-juice-token-reasoning { color: #70cfff; }

  .replay-juice-rail {
    position: relative;
    height: 3px;
    overflow: visible;
    border-radius: 99px;
    background: rgb(255 196 83 / 16%);
  }

  .replay-juice-rail i {
    position: absolute;
    inset: 0 auto 0 0;
    width: var(--juice-progress);
    border-radius: inherit;
    background: linear-gradient(90deg, #ff713b, #ffd85e 70%, #fff4bd);
    box-shadow: 0 0 10px rgb(255 158 46 / 78%);
    transition: width 100ms linear;
  }

  .replay-juice-rail i::after {
    content: "";
    position: absolute;
    top: 50%;
    right: -3px;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #fff4bd;
    box-shadow: 0 0 11px 3px rgb(255 150 45 / 78%);
    transform: translateY(-50%);
  }

  .replay-juice-sparks,
  .replay-juice-sparks i {
    position: absolute;
    inset: 50% auto auto 50%;
  }

  .replay-juice-sparks i {
    color: #ffe899;
    font-size: 11px;
    font-style: normal;
    font-weight: 950;
    letter-spacing: -0.03em;
    opacity: 0;
  }

  .juice-enabled.juice-playing .replay-juice-sparks i {
    animation: replay-juice-spark 1.7s ease-out infinite;
  }

  .replay-juice-sparks i:nth-child(2) {
    animation-delay: 420ms;
  }

  .replay-juice-sparks i:nth-child(3) {
    animation-delay: 840ms;
  }

  .replay-juice-sparks i:nth-child(4) {
    animation-delay: 1260ms;
  }

  .replay-juice-sparks i:nth-child(5) {
    animation-delay: 210ms;
  }

  .replay-juice-sparks i:nth-child(6) {
    animation-delay: 1050ms;
  }

  .juice-money-a {
    animation: replay-juice-money-a 240ms cubic-bezier(0.2, 0.9, 0.3, 1.4);
  }

  .juice-money-b {
    animation: replay-juice-money-b 240ms cubic-bezier(0.2, 0.9, 0.3, 1.4);
  }

  .juice-tokens-a {
    animation: replay-juice-tokens-a 260ms cubic-bezier(0.2, 0.9, 0.3, 1.25);
  }

  .juice-tokens-b {
    animation: replay-juice-tokens-b 260ms cubic-bezier(0.2, 0.9, 0.3, 1.25);
  }

  .juice-impact-a {
    animation: replay-juice-camera-a 330ms ease-out;
  }

  .juice-impact-b {
    animation: replay-juice-camera-b 330ms ease-out;
  }

  @keyframes replay-juice-camera-a {
    0%, 100% { transform: translate3d(0, 0, 0) rotate(0); }
    18% { transform: translate3d(-7px, 3px, 0) rotate(-0.18deg); }
    38% { transform: translate3d(6px, -2px, 0) rotate(0.14deg); }
    62% { transform: translate3d(-3px, 1px, 0) rotate(-0.08deg); }
  }

  @keyframes replay-juice-camera-b {
    0%, 100% { transform: translate3d(0, 0, 0) rotate(0); }
    18% { transform: translate3d(7px, -3px, 0) rotate(0.18deg); }
    38% { transform: translate3d(-6px, 2px, 0) rotate(-0.14deg); }
    62% { transform: translate3d(3px, -1px, 0) rotate(0.08deg); }
  }

  @keyframes replay-juice-money-a {
    0% { transform: rotate(0.7deg) scale(1); }
    45% { transform: rotate(-1.2deg) scale(1.055); }
    100% { transform: rotate(0.7deg) scale(1); }
  }

  @keyframes replay-juice-money-b {
    0% { transform: rotate(0.7deg) scale(1); }
    45% { transform: rotate(2.1deg) scale(1.055); }
    100% { transform: rotate(0.7deg) scale(1); }
  }

  @keyframes replay-juice-tokens-a {
    45% { transform: translateY(-3px); filter: brightness(1.45); }
  }

  @keyframes replay-juice-tokens-b {
    45% { transform: translateY(3px); filter: brightness(1.45); }
  }

  @keyframes replay-juice-spark {
    0% { opacity: 0; transform: translate3d(0, 0, 0) rotate(0) scale(0.7); }
    15% { opacity: 0.9; }
    100% { opacity: 0; transform: translate3d(var(--spark-x, -74px), -54px, 0) rotate(var(--spark-rotate, -24deg)) scale(1.1); }
  }

  .replay-juice-sparks i:nth-child(even) {
    --spark-x: 70px;
    --spark-rotate: 24deg;
  }

  @keyframes replay-juice-scan {
    to { transform: translateX(45%); }
  }

  @media (prefers-reduced-motion: reduce) {
    .juice-impact-a,
    .juice-impact-b,
    .juice-money-a,
    .juice-money-b,
    .juice-tokens-a,
    .juice-tokens-b,
    .juice-enabled.juice-playing .replay-juice-meter::after,
    .juice-enabled.juice-playing .replay-juice-sparks i {
      animation: none;
    }
  }

  .replay-analysis {
    position: relative;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    border: 1px solid var(--border, #303030);
    border-radius: 8px;
    background: var(--panel-bg, #181818);
  }

  .replay-analysis-toggle {
    position: absolute;
    z-index: 1;
    top: 8px;
    right: 7px;
    width: 24px;
    height: 24px;
    padding: 0;
    border: 1px solid var(--border, #3a3a3a);
    border-radius: 50%;
    color: inherit;
    background: var(--button-bg, #252525);
    font: inherit;
    font-size: 18px;
    line-height: 1;
    cursor: pointer;
  }

  .replay-analysis-content {
    height: 100%;
    display: grid;
    grid-template-rows: auto 1fr;
    min-height: 0;
  }

  .replay-analysis-empty {
    color: var(--muted, #999);
    font-size: 12px;
  }

  .replay-analysis-empty {
    padding: 12px;
  }

  .replay-turn-map {
    min-height: 0;
    overflow: auto;
    padding: 8px;
  }

  .replay-turn {
    width: 100%;
    display: grid;
    gap: 5px;
    margin-bottom: 5px;
    padding: 8px;
    border: 0;
    border-left: 2px solid transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    background: color-mix(in srgb, var(--button-bg, #252525), transparent 35%);
    cursor: pointer;
  }

  .replay-turn:hover,
  .replay-turn:focus-visible {
    background: color-mix(
      in srgb,
      var(--accent, #9ad45f) 8%,
      var(--button-bg, #252525)
    );
  }

  .replay-turn:focus-visible {
    outline: 1px solid var(--accent, #9ad45f);
    outline-offset: -1px;
  }

  .replay-turn.has-issues {
    border-left-color: #ff765f;
  }

  .replay-turn.visible-turn {
    background: color-mix(
      in srgb,
      var(--accent, #9ad45f) 12%,
      var(--button-bg, #252525)
    );
    box-shadow: inset 0 0 0 1px
      color-mix(in srgb, var(--accent, #9ad45f) 34%, transparent);
  }

  .replay-turn-heading {
    min-width: 0;
    display: grid;
    grid-template-columns: 20px minmax(0, 1fr);
    gap: 5px;
    align-items: baseline;
  }

  .replay-turn-heading span,
  .replay-turn-metrics {
    color: var(--muted, #999);
    font-size: 11px;
  }

  .replay-turn-heading strong {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
  }

  .replay-turn-progress {
    height: 5px;
    overflow: hidden;
    background: #292d27;
  }

  .replay-turn-progress span {
    display: block;
    width: var(--turn-progress);
    height: 100%;
    background: linear-gradient(90deg, #73b95b, #e6bd4a 62%, #ff675b);
  }

  .replay-turn-metrics,
  .replay-turn-issues {
    display: flex;
    flex-wrap: wrap;
    gap: 3px 8px;
  }

  .replay-turn-issues span {
    padding: 2px 5px;
    border: 1px solid color-mix(in srgb, #ff765f, transparent 55%);
    border-radius: 4px;
    color: #ffad91;
    background: color-mix(in srgb, #ff765f, transparent 88%);
    font-size: 10px;
  }

  .replay-browser {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border, #303030);
    border-radius: 12px;
    background: var(--panel-bg, #181818);
  }

  .replay-browser-counts {
    color: var(--muted, #999);
    font-size: 12px;
    font-weight: 400;
  }

  .replay-browser-counts {
    display: flex;
    gap: 10px;
    padding: 8px 12px 0;
  }

  .replay-browser-filters {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 4px;
    padding: 8px;
    border-bottom: 1px solid var(--border, #303030);
  }

  .replay-browser-controls {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 6px;
    margin: 8px 8px 0;
  }

  .replay-browser-search,
  .replay-browser-controls select {
    min-width: 0;
    padding: 7px 9px;
    border: 1px solid var(--border, #3a3a3a);
    border-radius: 6px;
    color: inherit;
    background: var(--button-bg, #252525);
    font: inherit;
  }

  .replay-browser-controls select {
    max-width: 7.5rem;
    font-size: 12px;
  }

  .replay-browser-filters button {
    min-width: 0;
    min-height: 28px;
    padding: 0 6px;
    border: 1px solid transparent;
    border-radius: 6px;
    color: var(--muted, #aaa);
    background: transparent;
    font: inherit;
    font-size: 11px;
    cursor: pointer;
  }

  .replay-browser-filters button.selected {
    border-color: var(--border, #3a3a3a);
    color: var(--text, #f0f0f0);
    background: var(--button-bg, #252525);
  }

  .replay-recording-list {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: 8px;
  }

  .replay-recording-list button {
    width: 100%;
    display: grid;
    gap: 3px;
    margin: 0 0 4px;
    padding: 9px 10px;
    border: 1px solid transparent;
    border-radius: 8px;
    color: inherit;
    background: transparent;
    text-align: left;
    font: inherit;
    cursor: pointer;
  }

  .replay-recording-list button:hover,
  .replay-recording-list button.selected {
    background: color-mix(in srgb, var(--accent, #9ad45f), transparent 88%);
    border-color: color-mix(in srgb, var(--accent, #9ad45f), transparent 55%);
  }

  .replay-recording-list button span:not(.replay-recording-name),
  .replay-browser-muted,
  .replay-browser-error {
    color: var(--muted, #999);
    font-size: 12px;
  }

  .replay-recording-name {
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    font-weight: 700;
  }

  .replay-session-id {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .replay-session-coverage {
    display: flex;
    gap: 8px;
  }

  .replay-browser-muted,
  .replay-browser-error {
    padding: 12px;
  }

  .replay-browser-error {
    color: var(--danger, #ff8f8f);
  }

  .replay-loading progress {
    width: min(460px, 62vw);
    accent-color: var(--accent, #9ad45f);
  }

  .replay-stage {
    min-height: 0;
    height: 100%;
    display: grid;
    grid-template-rows: 1fr auto;
    border: 1px solid var(--border, #303030);
    border-radius: 12px;
    overflow: hidden;
    background: var(--panel-bg, #181818);
    container-type: inline-size;
  }

  .replay-transcript-stage {
    grid-template-rows: 1fr;
  }

  .replay-production-session {
    min-height: 0;
    overflow: hidden;
  }

  .replay-production-session :global(.session) {
    height: 100%;
    min-height: 0;
    max-height: none;
  }

  .replay-timeline {
    display: grid;
    grid-template-areas:
      "transport rate position"
      "scrubber scrubber scrubber";
    grid-template-columns: auto auto minmax(0, 1fr);
    gap: 10px 14px;
    align-items: center;
    padding: 12px;
    border-top: 1px solid var(--border, #303030);
    background: color-mix(in srgb, var(--panel-bg, #181818), black 12%);
  }

  .replay-transport {
    grid-area: transport;
    justify-self: start;
    display: inline-flex;
    align-items: center;
    min-width: 0;
    overflow: hidden;
    border: 1px solid var(--border, #3a3a3a);
    border-radius: 999px;
    background: var(--button-bg, #252525);
  }

  .replay-play,
  .replay-step {
    min-width: 40px;
    min-height: 34px;
    padding: 0 8px;
    border: 0;
    border-left: 1px solid var(--border, #3a3a3a);
    color: inherit;
    background: transparent;
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }

  .replay-transport button:first-child {
    border-left: 0;
  }

  .replay-play {
    min-width: 42px;
    color: var(--text, #f4f4f4);
    background: color-mix(in srgb, var(--accent, #9ad45f), transparent 78%);
    font-weight: 700;
  }

  .replay-transport svg {
    width: 16px;
    height: 16px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .replay-play svg {
    fill: currentColor;
    stroke: currentColor;
  }

  .replay-transport button:hover:not(:disabled) {
    background: color-mix(in srgb, var(--accent, #9ad45f), transparent 86%);
  }

  .replay-play:disabled,
  .replay-step:disabled {
    opacity: 0.45;
    cursor: default;
  }

  .replay-scrubber {
    grid-area: scrubber;
    width: auto;
    min-width: 0;
    margin: 0;
    accent-color: var(--accent, #9ad45f);
  }

  .replay-rate {
    grid-area: rate;
    display: flex;
    align-items: center;
    gap: 7px;
    color: var(--muted, #999);
    font-size: 11px;
  }

  .replay-rate select {
    min-width: 126px;
    min-height: 34px;
    padding: 0 10px;
    border: 1px solid var(--border, #3a3a3a);
    border-radius: 999px;
    color: inherit;
    background: var(--button-bg, #252525);
    font: inherit;
    font-size: 12px;
  }

  .replay-position {
    grid-area: position;
    min-width: 0;
    display: flex;
    justify-content: flex-end;
    gap: 6px 14px;
    color: var(--muted, #999);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .replay-step-position {
    color: color-mix(in srgb, var(--muted, #999), transparent 18%);
  }

  @container (max-width: 900px) {
    .replay-timeline {
      grid-template-areas:
        "transport rate"
        "scrubber scrubber"
        "position position";
      grid-template-columns: minmax(0, 1fr) auto;
    }

    .replay-position {
      justify-content: space-between;
    }
  }

  @container (max-width: 520px) {
    .replay-timeline {
      grid-template-areas:
        "transport"
        "rate"
        "scrubber"
        "position";
      grid-template-columns: minmax(0, 1fr);
    }

    .replay-transport {
      width: 100%;
      justify-self: stretch;
    }

    .replay-transport button {
      flex: 1 1 0;
      min-width: 0;
      padding-inline: 4px;
    }

    .replay-rate {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
    }

    .replay-rate select {
      width: 100%;
      min-width: 0;
    }

    .replay-position {
      justify-content: space-between;
      flex-wrap: wrap;
    }
  }
</style>
