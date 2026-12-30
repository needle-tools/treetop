<script lang="ts">
  import type { TerminalProgramStatus } from "../../daemon/src/terminals/types";
  import ChevronIcon from "./ChevronIcon.svelte";
  import { createSessionInputController, registerSessionInput } from "./mcp-session-input";
  import { apiUrl, withRequestDeadline, requestTerminalStop } from "./api";
  import {
    estimateSessionTokenCost,
    loadModelsDevPricing,
    type ModelsDevPricingSnapshot,
    type SessionTokenUsageSegment,
  } from "@treetop/nicifier";
  import { play } from "./sound";
  import { backgroundRestorePending } from "./background-state";
  import { onMount, onDestroy, tick } from "svelte";
  import { flip } from "svelte/animate";
  import TerminalView from "./TerminalView.svelte";
  import VisualTranscript from "./VisualTranscript.svelte";
  import AsyncQuestionCard from "./AsyncQuestionCard.svelte";
  import ComposerBadge from "./ComposerBadge.svelte";
  import ComposerPanel from "./ComposerPanel.svelte";
  import ComposerPanelItem from "./ComposerPanelItem.svelte";
  import {
    canRequestOlderTranscriptMessages,
    shouldPrefetchOlderVisualHistory,
  } from "./visual-tail-follow";
  import {
    createSessionScrollController,
    type PausedSessionReaderAnchor,
  } from "./session-scroll-controller";
  import LoadingOverlay from "./LoadingOverlay.svelte";
  import LoadingSpinner from "./LoadingSpinner.svelte";
  import { type SessionMenuItem } from "./SessionMenu.svelte";
  import SessionHeader from "./SessionHeader.svelte";
  import ContextFindScope from "./ContextFindScope.svelte";
  import { saveSessionAsLink } from "./save-session-as-link";
  import {
    claudeModelAlias,
    isLiveCodexAppSource,
    resolveSessionMessageSource,
    type SessionMessageSource,
  } from "./storage";
  import {
    claudeSessionMenuItems,
    claudeAgentSettings,
    codexAgentSettings,
    effortIcon,
    resolveCodexSessionModel,
    codexSessionModelLabel,
    shouldLoadCodexModelCatalog,
    type CodexModelInfo,
  } from "./claude-session-menu";
  import {
    elementNearViewport,
    observePreviewRange,
    sessionViewportNear,
    visibleSessionRequestKey,
  } from "./col-visibility";
  import { scheduleDashboardReveal } from "./scroll-activity";
  import { getDaemonKV } from "./daemon-kv";
  import { codexResumeCommand, rememberCodexStandalone } from "./terminal-reconnect";
  import { openSummarize, activeSummarize } from "./summarize-dialog";
  import {
    invalidateCachedSessionSummary,
    loadCachedSessionSummary,
    nextCachedSessionSummaryRequest,
  } from "./summary-queue";
  import {
    shouldAutoSummarizeTui,
    isSessionSummaryOutdated,
    shouldCancelBackgroundSummary,
  } from "./tui-auto-summary";
  import { openRepair } from "./repair-session-dialog";
  import { openShare } from "./share-session-dialog";
  import { openCopy } from "./copy-session-dialog";
  import { ICONS } from "./icons";
  import {
    codexModelsCacheKey,
    loadSharedCodexModels,
  } from "./codex-model-catalog";
  import {
    applyVisualTranscriptDeltaPatches,
    formatVisualWorkDuration,
    hasCanonicalUserMessageMatchingOptimistic,
    canonicalUserMessageInsertionIndex,
    getVisualTranscriptItemKey,
    sessionScrollPreview,
    lastUserMessageBurst,
    lastUserMessageWithContext as buildLastUserMessageWithContext,
    createSessionActivityTracker,
    createVisualMessageTracker,
    mergeVisualSessionMessages,
    updateVisualTranscriptItems,
    visualPendingQuestions,
    visualSubagentLabel,
    createVisualSubagentTracker,
    visualTranscriptReaderWindow,
    visualTranscriptTailKey,
    visualPlanFromPayload,
    withOptimisticUserMessageIntent,
    type VisualGoal,
    type VisualPlan,
    type VisualPlanItem,
    type VisualTranscriptDeltaPatch,
    type VisualTranscriptItem,
    type VisualSubagentMeta,
  } from "./last-user-message";
  import {
    applySessionMessagePatchToMessages,
    registerSessionPoll,
    requestSessionPollNow,
    type BatchSessionPatch,
  } from "./session-poll";
  import {
    resumeTargetForSessionSurface,
    shouldHoldOffscreenAttachedTerminal,
    shouldApplyTranscriptSessionOverride,
    shouldMountTerminalView,
    shouldRenderSessionReadBody,
    visibleSubagentParentContext,
    type SubagentParentContext,
  } from "./session-source-routing";
  import { apiWsUrl } from "./api";
  import { createTerminalHold, type HoldSocket } from "./terminal-hold";
  import {
    CODEX_APP_HISTORY_TURNS_PAGE_SIZE,
    codexCliStates,
    isCodexCliWorking,
    resolveTerminalWorking,
    CodexDeferredEventBuffer,
    canRequestOlderCodexAppThreadHistory,
    codexAppEventDeliveryMode,
    codexAsyncQuestionAnswerText,
    codexEventLifecycleHandledStateOnly,
    codexEventReplayKey,
    codexEventRequiresHistoryReconciliation,
    codexEventStreamRequiresHistoryReconciliation,
    codexRecoverableIssueFromEvent,
    codexEventResolvesRecoverableIssue,
    codexEventDeltaSupersededByCompletedItem,
    codexOffscreenProjectionAction,
    codexUsageEventBelongsToObservedTurn,
    codexEventItemId,
    codexAppHistoryMessagesFromTurnPage,
    codexAppThreadStartedAt,
    codexAppHistoryTurnIds,
    codexAppHistoryKey,
    codexAppHistoryFailureMessage,
    codexAppHistoryRetryDelayMs,
    CODEX_LIVE_OUTPUT_LIMIT,
    codexEventThreadIdForSession,
    codexEventVisualDelivery,
    codexOutputDeltaNeedsToolUse,
    codexLiveMessagesFromEvent,
    codexLiveMessagesEndTurn,
    codexLiveToolUseFromEvent,
    codexIsUserInputRequest,
    codexQuestionRequestSummary,
    codexQuestionRequestTarget,
    codexRequestAllowsAction,
    codexRequestPresentation,
    codexRequestNeedsUserInteraction,
    codexVisibleWorking,
    codexRequestResponseResult,
    codexRequestSupportsPersistence,
    codexToolInputQuality,
    mergeCodexAppHistoryMessages,
    reconcileCodexAppHistoryMessages,
    shouldApplyCodexAppHistoryResponse,
    shouldApplyCodexAppMutation,
    shouldLoadCodexAppThreadHistory,
    shouldRunCodexAppLiveSurface,
    shouldSubscribeCodexAppLiveState,
    shouldUseCodexAppHistorySource,
    subscribeCodexEvents,
    withoutResolvedCodexRecoverableIssueMessages,
    type CodexAppEvent,
    type CodexAppHistoryMessage,
    type CodexAppSessionTransport,
    type CodexAppThreadPage,
    type CodexEventStreamState,
    type CodexLiveNormalizeContext,
    type CodexRecoverableIssue,
  } from "./codex-event-stream";
  import { record, time } from "./timings";
  import { splitParent } from "./file-browser-utils";
  import { imageBlobHasAlpha, shrinkImageBlob } from "./image-shrink";
  import {
    INLINE_ATTACHMENT_DRAG_MIME,
    STAGE_PROMPT_EVENT,
    codexAppInputFromComposer,
    codexComposerDropPayloadFromInlineAttachment,
    codexComposerDropPayloadFromNoteBody,
    extractNoteClipboardPayloadFromHtml,
    inlineAttachmentLabel,
    parseInlineAttachments,
    type ImageInlineAttachment,
    type InlineAttachment,
  } from "./note-inline-attachments";
  import { agentSupportsVisualImageAttachments } from "./display-helpers";
  import { randomUUID } from "./random-id";
  import { createDaemonSubagentUsageLoader, createSubagentUsageTracker, type SubagentUsageLoader } from "./session-subagent-usage";
  import type { SessionAgentUsage } from "@treetop/nicifier";
  import {
    canSaveCodexQueueEdit,
    enqueueCodexQueue,
    mergeCodexQueuedMessageUp,
    parseCodexQueue,
    removeCodexQueuedMessage as removeCodexQueueItem,
    reorderCodexQueuedMessage,
    updateCodexQueuedMessage,
    type CodexQueuedMessage,
  } from "./codex-queue";

  export let agent: "claude" | "codex" | "copilot" | "ollama" = "claude";
  export let source: string;
  /** Opt-in background cache reads and periodic TUI summary generation. */
  export let backgroundSummariesEnabled = false;
  export let focusComposerSeq = 0;
  /** Provider session/thread id for live native app sessions whose
   *  supergit source is synthetic rather than an on-disk transcript path. */
  export let resumeSessionId: string | undefined = undefined;
  /** Provider transcript path for stopped/history views and file-oriented
   *  menu actions. Live Codex App rendering does not poll this path. */
  export let transcriptSource: string | undefined = undefined;
  export let manualTitleOverride: string | undefined = undefined;
  /** Owning daemon for this session's worktree. Undefined ⇒ local daemon
   *  (byte-identical behaviour). Set for remote daemon folder rows. */
  export let daemonId: string | undefined = undefined;
  /** Worktree this session column lives in. Used by the "Save as
   *  link" menu item to anchor the resulting sticky-link chip.
   *  Empty when the column is rendered outside a worktree context
   *  (orphan view, future surfaces) — the menu item is disabled
   *  then. */
  export let wtPath: string = "";
  export let onClose: () => void = () => {};
  /** Navigate back to the parent lane that opened this subagent. */
  export let onNavigateBack: (() => void) | undefined = undefined;
  export let onDragStart: (e: DragEvent) => void = () => {};
  /** Overrides the header's Resume button behavior. By default the
   *  Resume action flips this column to terminal mode (which then
   *  spawns `claude --resume <sid>` / `codex resume <sid>`). Some
   *  agents (Ollama) don't have a CLI resume — the parent supplies a
   *  callback that spawns a fresh column elsewhere. When supplied
   *  this also forces `canResume = true` in the header so the button
   *  shows even though the default gate (which requires Claude or
   *  Codex + a sessionId) would have hidden it. */
  export let onCustomResume: (() => void) | undefined = undefined;
  /** Called when the column is in visual display mode and the user clicks
   *  Resume. For Codex App, the parent swaps a stopped transcript source
   *  to the live app-server source while preserving the transcript path. */
  export let onVisualResume: (() => void) | undefined = undefined;
  /** Called after a visual session is stopped (including interrupting an
   *  active turn) so its saved history stays open until explicit resume. */
  export let onStopVisualApp: (() => void) | undefined = undefined;
  /** Optional extra menu items appended after the built-in ones in
   *  the header's burger menu. Used by Ollama to inject "Resume with
   *  context" alongside the default Resume action. */
  export let extraMenuItems: SessionMenuItem[] = [];
  /** Called when the user picks "Continue with <agent>" from the burger
   *  menu. The parent fetches /api/session/context, opens a new column
   *  for `targetAgent`, and seeds it with the conversation context.
   *  When undefined the menu items are hidden (e.g. copilot sessions
   *  where continuation isn't supported). */
  export let onContinueWith:
    | ((
        targetAgent: "claude" | "codex" | "ollama",
        ollamaModel?: string,
      ) => void)
    | undefined = undefined;
  /** Called when the user successfully renames this session. Lets the
   *  parent refresh its `/api/repos` snapshot so the worktree row and
   *  the "+N sessions" popover reflect the new title immediately,
   *  without waiting on SSE / a poll cycle. */
  export let onTitleChange: () => void = () => {};
  /** Which view this column should mount in. `"read"` shows the markdown
   *  chat history; `"terminal"` immediately spawns a `claude --resume
   *  <sid>` PTY (the same thing the "Resume in terminal" button does at
   *  runtime). The parent persists this across reload so a hard refresh
   *  doesn't drop a user out of an active TUI back to history view. */
  export let initialMode: "read" | "terminal" = "read";
  /** Presentation style for the saved transcript when this column is not
   *  running a live PTY. "read" is the visual chat layout; "terminal"
   *  keeps the same parsed transcript but renders it as square-edged,
   *  monospace terminal history. */
  export let initialTranscriptSurface: "read" | "terminal" = "read";
  /** True only when the parent knows the user explicitly picked the
   *  experimental visual app-server surface for this session. Default
   *  read/transcript views must not grow the Codex composer. */
  export let visualAppEnabled: boolean = false;
  export let visualAppStopped = false;
  /** Recorded app-server boundary for Replay Lab. Production leaves this
   *  undefined and continues through the shared HTTP/SSE transport. */
  export let codexAppTransport: CodexAppSessionTransport | undefined =
    undefined;
  export let subagentUsageLoader: SubagentUsageLoader | undefined = undefined;
  export let subagentUsageThrough: string | undefined = undefined;
  let childUsage = new Map<string, SessionAgentUsage>() as ReadonlyMap<string, SessionAgentUsage>;
  let childUsageErrors = new Map<string, string>() as ReadonlyMap<string, string>;
  let childUsageTracker: ReturnType<typeof createSubagentUsageTracker> | undefined;
  let childUsageKey = "";
  let childUsageRefreshKey = "";
  let childUsageLoaderUsed: SubagentUsageLoader | undefined;
  /** Read-only observation hook used by Replay Lab diagnostics. */
  export let onMessagesChange: (
    messages: readonly CodexAppHistoryMessage[],
  ) => void = () => {};
  /** Opt-in cumulative artifact feed. It is disabled for ordinary session
   * columns so full-history work is paid only while an Artifact Map is open. */
  export let artifactTrackingEnabled = false;
  export let onArtifactItemsChange: (
    items: readonly VisualTranscriptItem[],
  ) => void = () => {};
  export let onOpenArtifactMap: () => void = () => {};
  export let onOpenContextView: (source: string) => void = () => {};
  export let onTranscriptTurnChange:
    | ((turnIndex: number) => void)
    | undefined = undefined;
  /** Open a subagent transcript discovered inside this transcript/live
   *  stream. The parent owns column placement; this view never owns the
   *  child process lifecycle. */
  export let onOpenSubagent: (
    subagentId: string,
    surface: "read" | "terminal",
    context: SubagentParentContext,
  ) => void = () => {};
  export let parentTaskContext: SubagentParentContext | undefined = undefined;

  function openSubagentWithContext(id: string, surface: "read" | "terminal", meta: VisualSubagentMeta): void {
    const subagent = codexSubagents.find((entry) => entry.id === id) ?? meta;
    onOpenSubagent(id, surface, { sourceKind: sessionMessageSource.kind, subagent });
  }
  export let onOpenRemotePath: (
    remoteHost: string,
    path: string,
  ) => void | Promise<void> = () => {};
  /** Fired whenever the user flips between read and terminal mode (or
   *  the PTY exits and we flip back). The parent persists this so a
   *  page reload restores the same view. */
  export let onModeChange: (mode: "read" | "terminal") => void = () => {};
  /** Fired when the user picks "View as…" from the overflow menu. Unlike
   *  onModeChange, this must never spawn or stop a PTY. */
  export let onTranscriptSurfaceChange: (
    surface: "read" | "terminal",
  ) => void = () => {};
  /** Bubble PTY state up to App so the session-dock dot can render
     the same working/awaiting animations as the agent pill. Same
     shape as NewSessionCol's on:workingChange / on:awaitingChange. */
  export let onWorkingChange: (working: boolean) => void = () => {};
  export let onAwaitingChange: (awaiting: boolean) => void = () => {};
  export let onProgramStatusChange: (status: TerminalProgramStatus | null) => void = () => {};
  /** Bubble the daemon terminal id up to App when this column spawns (or
   *  re-spawns, e.g. after a stale-attach fallback) a PTY, so the parent
   *  can keep the session's `attachTermId` pointed at the live terminal. */
  export let onSpawn: (id: string) => void = () => {};
  export let onTerminalStopped: () => void = () => {};
  export let onTerminalSettingsStop: (id: string) => void = () => {};
  /** Whole-file message count for this session, supplied by the parent
   *  from `/api/repos`'s pre-scanned agent metadata. `/api/session`
   *  only ships the trimmed tail (last MAX_CACHED_MESSAGES = 100), so
   *  the header reads "{loaded} of {total} messages" whenever total
   *  exceeds the loaded slice. undefined → fall back to just the
   *  loaded count. */
  export let totalMessageCount: number | undefined = undefined;
  /** Current transcript byte size from the daemon's cheap agent-file stat. */
  export let fileSizeBytes: number | undefined = undefined;
  /** Current row count supplied by a non-daemon source such as Replay Lab. */
  export let fileLineCount: number | undefined = undefined;
  /** Whether supplied file stats are exact rather than replay-progress estimates. */
  export let fileStatsExact = true;
  /** Estimated context size, sourced from /api/repos' agent metadata.
   *  For Claude this is exact (last assistant turn's `usage.input +
   *  cache_read + cache_creation`); for Codex it's a chars/4 estimate.
   *  Rendered as a small chip in the header next to the message count. */
  export let contextTokens: number | undefined = undefined;
  /** True when `contextTokens` came from an authoritative usage block
   *  (Claude), false when it's a Codex chars/4 estimate. Drives the
   *  leading `~` in the chip. */
  export let contextTokensExact: boolean | undefined = undefined;
  /** Authoritative context-window cap shipped by the agent's JSONL
   *  itself (Codex 0.130+). When set, the chip uses it instead of the
   *  model-id heuristic. */
  export let contextWindow: number | undefined = undefined;
  /** Model id so the chip can pick a context-window cap (200k vs 1M). */
  export let model: string | undefined = undefined;
  export let indexedLastUserMessage: string | undefined = undefined;
  export let indexedLastMessageIso: string | undefined = undefined;
  export let pricingUsage: SessionTokenUsageSegment[] | undefined = undefined;
  export let pricingUsageExact: boolean | undefined = undefined;
  /** Pre-parsed transcript supplied by the replay lab. This is deliberately
   * transcript-only: while present, SessionView does not poll or subscribe to
   * app-server history for the same thread. */
  export let transcriptSessionOverride: NormalizedSession | undefined =
    undefined;
  /** Render a supplied transcript without daemon-backed controls or reads.
   * Used by Replay Lab when it is hosted as a static file-drop page. */
  export let renderOnly: boolean = false;
  /** When set, skip spawning a new PTY and reattach to this existing
   *  daemon-side terminal. Used when a transient `__new__:` column
   *  migrates to SessionView while the PTY is still alive. */
  export let attachTermId: string | undefined = undefined;
  /** False during page bootstrap until App.svelte has reconciled the
   *  first /api/terminals snapshot. Terminal-mode sessions are still
   *  rendered, but their TerminalView must not spawn `agent resume` before
   *  the parent has had a chance to provide a live attachTermId. */
  export let spawnReady = true;
  export let terminalSettingsGeneration = 0;
  /** Restored dormant: this session was idle past the restore threshold and
   *  was NOT among the most-recently-active ones kept warm, so it comes back
   *  listed and read-only with no PTY (see `selectDormantTuiSources`).
   *  Mounting TerminalView is what spawns `agent resume`, so a dormant column
   *  must not mount even when scrolled into view — otherwise merely looking at
   *  it wakes a real agent process. Cleared when the user resumes it. */
  export let dormant = false;
  /** Resting-state line cap for the read-mode summary snippet pill.
   *  The pill hover-expands to 50vh same as the TUI pin; this prop
   *  controls the at-rest cap. Default 6 so a ~300-char one-paragraph
   *  summary fits without truncation. */
  export let summaryMaxLines: number = 6;
  export let starred: boolean = false;
  export let onToggleStar: () => void = () => {};
  /** Agent execution overrides for this session (persisted by the
   *  parent in openSessionsByWt). Drive the agent-pill label, the ✓ in
   *  the header settings, and the next visual turn / resume PTY. */
  export let claudeModel: string | undefined = undefined;
  export let claudeEffort: string | undefined = undefined;
  export let codexModelOverride: string | undefined = undefined;
  export let codexResumeModel: string | undefined = undefined;
  export let codexEffortOverride: string | undefined = undefined;
  export let codexServiceTierOverride: string | undefined = undefined;
  export let codexSandboxOverride: string | undefined = undefined;
  export let codexReviewerOverride: string | undefined = undefined;
  export let codexApprovalOverride: string | undefined = undefined;
  export let codexSummaryOverride: string | undefined = undefined;
  /** Called when the user picks a model/effort from the header menu.
   *  The parent persists the choice and re-keys the column so the resume
   *  PTY respawns with the new flag ("restart via resume"). */
  export let onSetClaudeModel: (model: string) => void = () => {};
  export let onSetClaudeEffort: (effort: string) => void = () => {};
  export let onSetCodexModel: (model: string) => void = () => {};
  export let onSetCodexEffort: (effort: string) => void = () => {};
  export let onSetCodexServiceTier: (serviceTier: string) => void = () => {};
  export let onSetCodexSandbox: (sandbox: string) => void = () => {};
  export let onSetCodexReviewer: (reviewer: string) => void = () => {};
  export let onSetCodexApproval: (approval: string) => void = () => {};
  export let onSetCodexSummary: (summary: string) => void = () => {};

  interface NormalizedBlock {
    type:
      | "text"
      | "thinking"
      | "plan"
      | "tool_use"
      | "tool_result"
      | "media"
      | "ide_context"
      | "system_reminder"
      | "context_update"
      | "command"
      | "question"
      | "goal"
      | "marker"
      | "subagent";
    text?: string;
    questionId?: string;
    questionSecret?: boolean;
    questionOptions?: readonly { label: string; description?: string }[];
    streaming?: boolean;
    toolName?: string;
    toolInput?: unknown;
    toolUseId?: string;
    approvalPolicy?: string;
    approvalDecision?: string;
    sandboxPolicy?: string;
    explanation?: string;
    planItems?: VisualPlanItem[];
    goalObjective?: string;
    goalStatus?: string;
    goalTokensUsed?: number;
    goalTimeUsedSeconds?: number;
    contextCategory?: string;
    contextCharacters?: number;
    contextRole?: "developer" | "system";
    contextPhase?: "set" | "changed" | "reapplied";
    contextPreviousCharacters?: number;
    contextDeltaCharacters?: number;
    contextDiff?: string;
    goalUpdatedAt?: number;
    goalThreadId?: string;
    tagName?: string;
    mediaKind?: "image" | "file" | "artifact";
    mimeType?: string;
    path?: string;
    url?: string;
    title?: string;
    alt?: string;
    hasAlpha?: boolean;
    subagentId?: string;
    subagentNickname?: string;
    subagentAction?: "spawn" | "wait" | "notification";
    subagentStatus?: "running" | "completed" | "failed" | "unknown";
    subagentType?: string;
    subagentModel?: string;
    subagentEffort?: string;
    subagentMessage?: string;
    subagentResult?: string;
  }
  interface NormalizedMessage {
    role: "user" | "assistant" | "system" | "tool";
    blocks: NormalizedBlock[];
    timestamp?: string;
    id?: string;
    tokensUsed?: number;
    tokenUsage?: CodexAppHistoryMessage["tokenUsage"];
    model?: string;
    turnId?: string;
    intent?: "steer";
    optimisticAfterMessageId?: string;
    optimisticAfterMessageIndex?: number;
    /** Optional per-turn assistant label override. Set by the
     *  daemon's Ollama parser to the model that produced the turn
     *  (e.g. `gemma4:latest`). */
    author?: string;
  }
  interface NormalizedGoal {
    objective?: string;
    status?: string;
    tokensUsed?: number;
    timeUsedSeconds?: number;
    updatedAt?: number;
    threadId?: string;
  }
  interface NormalizedSession {
    agent: string;
    cwd: string;
    sessionId: string;
    startedAt?: string;
    endedAt?: string;
    goal?: NormalizedGoal;
    messages: NormalizedMessage[];
    manualTitle?: string;
  }
  interface CodexUserInputOption {
    label: string;
    description: string | undefined;
  }
  interface CodexUserInputQuestion {
    id: string;
    header: string | undefined;
    question: string;
    isOther: boolean;
    isSecret: boolean;
    options: CodexUserInputOption[] | null;
  }
  let session: NormalizedSession | null = null;
  let reportedMessages: NormalizedMessage[] | null = null;
  $: if (session?.messages && session.messages !== reportedMessages) {
    reportedMessages = session.messages;
    onMessagesChange(session.messages);
  }
  let liveCodexApp = false;
  let codexAppHistorySourceActive = false;
  let codexAppHistoryFetchActive = false;
  let codexAppSessionKey = "";
  let answeredAsyncQuestionIds = new Set<string>();
  let codexTranscriptQuestionDrafts: Record<string, string> = {};
  const codexTranscriptQuestionDraftCache = new Map<string, Record<string, string>>();
  let codexQuestionBatchSubmitting = false;
  let codexQuestionBatchIds = new Set<string>();
  let codexQuestionError = "";
  let codexRespondingRequestIds = new Set<string>();
  let sessionFileSource = "";
  let sessionMessageSource: SessionMessageSource = {
    kind: "unavailable",
    reason: "missing-transcript",
  };
  let shouldPollTranscript = true;
  let loading = false;
  let error = "";
  /** Outer column wrapper — used by the Save-as-link action so the
   *  fly animation can launch from the session column's bounding
   *  rect (visually anchors the chip to the source the user clicked
   *  from) before flying into the row's pin slot. */
  let sessionEl: HTMLDivElement | null = null;
  let messagesEl: HTMLElement | null = null;
  let sessionFindScope: { openFind: () => void } | null = null;
  /** True while the cursor sits in the session column's top-right
   *  hotspot. Drives the pinned summary / last-message reveal: at
   *  rest the pin is hidden; the small corner target keeps ordinary
   *  reading/scrolling in the transcript from opening the overlay. */
  /** Debug switch: `?debugPin` (any value) forces the summary /
   *  last-message overlay to stay revealed so its layout, pointer-events,
   *  and scroll behavior can be inspected without chasing the hover. */
  const FORCE_PIN =
    typeof location !== "undefined" &&
    new URLSearchParams(location.search).has("debugPin");
  let pinnedRevealed = FORCE_PIN;
  /** Vertical fraction of the session column within which the pin reveals.
   *  Generous on purpose: the summary / last-message overlay should appear
   *  whenever the cursor is anywhere near the top of the column (reading the
   *  header), not only when it's parked in the tiny top-right corner above
   *  the overlay. A previous pass shrank this to a fixed 120px corner square,
   *  which made the overlay nearly impossible to surface. */
  const PIN_REVEAL_RATIO = 0.5;
  /** Hide-only debounce. The pin shows instantly when the cursor
   *  enters the top zone, but lingers for 300ms after leaving so
   *  small excursions (or micro-movements past the threshold while
   *  reading) don't flicker it off. */
  const PIN_HIDE_DELAY_MS = 300;
  let pinHideTimer: ReturnType<typeof setTimeout> | null = null;
  let pinOverlayHovered = false;
  function cancelPinHide(): void {
    if (pinHideTimer) {
      clearTimeout(pinHideTimer);
      pinHideTimer = null;
    }
  }
  function setPinRevealed(target: boolean): void {
    if (FORCE_PIN) {
      pinnedRevealed = true;
      return;
    }
    if (target) {
      cancelPinHide();
      if (!pinnedRevealed) pinnedRevealed = true;
      return;
    }
    if (pinOverlayHovered) return;
    if (!pinnedRevealed || pinHideTimer) return;
    pinHideTimer = setTimeout(() => {
      pinnedRevealed = false;
      pinHideTimer = null;
    }, PIN_HIDE_DELAY_MS);
  }
  function onSessionMouseMove(ev: MouseEvent): void {
    if (!sessionEl) return;
    const r = sessionEl.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    const y = ev.clientY - r.top;
    // Reveal whenever the cursor sits in the top fraction of the column —
    // i.e. anywhere near the header — not just the top-right corner.
    setPinRevealed(y >= 0 && y <= r.height * PIN_REVEAL_RATIO);
  }
  function onSessionMouseLeave(): void {
    setPinRevealed(false);
  }
  function onOverlayEnter(): void {
    pinOverlayHovered = true;
    cancelPinHide();
  }
  function onOverlayLeave(): void {
    pinOverlayHovered = false;
    setPinRevealed(false);
  }

  function onMessagesEnter(): void {
    sessionScroll.onMouseEnter();
  }
  function onMessagesLeave(): void {
    sessionScroll.onMouseLeave();
  }
  function onMessagesWheel(ev: WheelEvent): void {
    sessionScroll.onWheel(ev);
  }
  function onMessagesKeyDown(ev: KeyboardEvent): void {
    sessionScroll.onKeyDown(ev);
  }
  function onMessagesPointerDown(): void {
    sessionScroll.onPointerDown();
  }
  function onMessagesPointerUp(): void {
    sessionScroll.onPointerUp();
  }
  function onMessagesScroll(): void {
    sessionScroll.onScroll();
    publishTranscriptTurn();
  }
  function publishTranscriptTurn(): void {
    if (
      !onTranscriptTurnChange ||
      transcriptTurnNavigationTarget !== undefined
    ) {
      return;
    }
    const turnIndex = sessionScroll.visibleTurnIndex();
    if (turnIndex !== undefined) onTranscriptTurnChange(turnIndex);
  }
  function onLiveWorkBodyScroll(workKey: string, body: HTMLElement): boolean {
    return sessionScroll.onLiveWorkBodyScroll(workKey, body);
  }
  let lastLoadedAt = 0;
  let pollCount = 0;
  let sessionLineCount: number | undefined = undefined;
  let measuredFileSizeBytes: number | undefined = undefined;
  let measuredPricingModel: string | undefined = undefined;
  let measuredPricingUsage: SessionTokenUsageSegment[] | undefined = undefined;
  let sessionStatsKey = "";
  let sessionStatsRefreshSeq = 0;
  const DEFAULT_VISUAL_HISTORY_MESSAGES = 100;
  const VISUAL_HISTORY_MESSAGES_STEP = 100;
  const MAX_VISUAL_HISTORY_MESSAGES = 2_000;
  let visualHistoryMinMessages = DEFAULT_VISUAL_HISTORY_MESSAGES;
  let visualTailFollowPaused = false;
  let visualHistoryRequestInFlight = false;
  let visualHistorySourceKey = "";
  let codexAppHistoryLoadedKey = "";
  let codexAppHistoryLoadingKey = "";
  let historyRead: AbortController | undefined;
  let codexAppHistoryFailedKeys = new Set<string>();
  let codexAppHistoryFailureKey = "";
  let codexAppHistoryFailureText = "";
  let codexAppHistoryFailureCount = 0;
  let codexAppHistoryInvalidationSeq = 0;
  let codexAppHistoryRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let codexAppHistoryNextCursor: string | null = null;
  let codexAppLiveTurnIds = new Set<string>();
  // Ever observed starts for this mounted source, not active turns: final usage
  // can arrive after completion. Active state belongs to codexActiveTurnId.
  let codexAppStartedTurnIds = new Set<string>();
  let codexTurnLifecycleSeq = 0;
  let codexTurnSourceEpoch = 0;
  let codexPendingTurnStartOptimisticId: string | null = null;
  let codexCompletedLiveItemIds = new Set<string>();
  const codexDeferredVisualEvents = new CodexDeferredEventBuffer();
  let codexHasDeferredVisualEvents = false;
  let visualHistoryScrollAnchor: {
    el: HTMLElement;
    scrollHeight: number;
    scrollTop: number;
  } | null = null;
  let inputText = "";
  const mcpInput = createSessionInputController({
    snapshot: () => ({
      owner: source,
      known: codexVisualAppSurface && showChatComposer && !editingCodexQueueId,
      text: inputText,
      attachments: composerAttachments.length,
      queue: codexQueuedMessages,
    }),
    setText: text => { inputText = text; },
    submit: async origin => {
      const owner = source;
      const payload = currentCodexPayload();
      if (!payload) throw new Error("Session is not ready for a message");
      if (codexRunning || sending || awaitingInput || codexQueuedMessages.length) {
        const id = enqueueCodexPayload(payload);
        codexQueuedMessages = codexQueuedMessages.map(item => item.id === id ? { ...item, ai: origin } : item);
        clearCodexComposer();
        return { status: "queued", queueId: id, confirmed: true };
      }
      clearCodexComposer();
      const accepted = await startCodexTurn(payload);
      if (!accepted) {
        if (source === owner && !inputText && !composerAttachments.length) inputText = payload.text;
        throw new Error(sendError || "Message submission failed; inspect the draft before retrying");
      }
      return { delivery: "native", status: "submitted", confirmed: false };
    },
  });
  let mcpDraftLabel: Record<string, unknown> | undefined;
  $: { inputText; composerAttachments; source; codexVisualAppSurface; showChatComposer; editingCodexQueueId; mcpDraftLabel = mcpInput.inspect().draft as Record<string, unknown> | undefined; }
  let unregisterMcpInput: (() => void) | undefined;
  let sending = false;
  let archiving = false;
  let sendError = "";
  let codexRecoverableIssue: CodexRecoverableIssue | null = null;
  let composerMotionSourceEl: HTMLElement | null = null;
  let composerQueueTargetEl: HTMLButtonElement | undefined = undefined;
  let composerInputEl: HTMLTextAreaElement | null = null;
  type ComposerMotionRect = {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  let composerMessageMotionSources = new Map<string, ComposerMotionRect>();
  let composerQueueMotionSources = new Map<string, ComposerMotionRect>();
  /** Cached summary body for this session, fetched lazily from
   *  `<workspace>/summaries/<key>.md` via /api/sessions/summarize.
   *  Empty string when none exists. Drives both the always-visible
   *  Summarize / Refresh button (in read mode) and the hover-reveal
   *  snippet pill that mirrors the TUI's last-user-message pin. */
  let summarySnippet: string = "";
  let summaryModel: string = "";
  /** AI-generated title from the cached summary. Fed to SessionHeader as
   *  the rename input's placeholder when the user hasn't named the
   *  session. Empty when there's no summary or it predates titles. */
  let summaryTitle: string = "";
  let summarySource: string = "";
  // The transcript position sampled by the saved summary, independent of
  // the number of messages retained in the UI's sliding history window.
  let summaryGeneratedAt: string | undefined;
  let summaryReportedStale = false;
  const trackActivity = createSessionActivityTracker();
  $: activity = trackActivity(session?.messages ?? [], indexedLastMessageIso ?? session?.endedAt);
  $: currentSampledCount = activity.sampled;
  $: shouldShowRefresh = !!summarySnippet && isSessionSummaryOutdated(
    summaryGeneratedAt, summaryReportedStale, activity.latestConversationMs,
  );
  /** True while a Refresh summary stream is running in-place
   *  (chip-driven, no dialog). Drives the chip label/disabled
   *  state and the snippet's live-update mode. */
  let summaryRefreshing = false;
  let backgroundSummaryAbort: AbortController | null = null;
  $: if (
    shouldCancelBackgroundSummary({
      enabled: backgroundSummariesEnabled,
      backgroundRequestActive: backgroundSummaryAbort !== null,
    })
  ) {
    backgroundSummaryAbort?.abort();
  }
  async function refreshSummary(): Promise<void> {
    if (!sessionFileSource) {
      summarySnippet = "";
      summaryModel = "";
      summaryTitle = "";
      summarySource = "";
      summaryGeneratedAt = undefined;
      summaryReportedStale = false;
      return;
    }
    const targetSource = sessionFileSource;
    try {
      const qs = new URLSearchParams({ source: targetSource });
      const body = await loadCachedSessionSummary(
        targetSource,
        apiUrl(`/api/sessions/summarize?${qs.toString()}`),
      );
      if (targetSource !== sessionFileSource) return;
      summarySnippet = body?.summary?.body?.trim() ?? "";
      summaryModel = body?.summary?.frontmatter?.model ?? "";
      summaryTitle = body?.summary?.frontmatter?.title ?? "";
      summarySource = targetSource;
      const sourceMtime = body?.summary?.frontmatter?.sourceMtimeMs;
      summaryGeneratedAt = typeof sourceMtime === "number"
        ? new Date(sourceMtime).toISOString()
        : body?.summary?.frontmatter?.generatedAt;
      summaryReportedStale = body?.stale === true;
    } catch {
      if (targetSource === sessionFileSource) {
        summarySnippet = "";
        summaryModel = "";
        summaryTitle = "";
        summaryGeneratedAt = undefined;
        summaryReportedStale = false;
      }
    }
  }
  /** Tiny ephemeral notice that floats next to the Summarize chip.
   *  Used to tell the user "install a model first" without popping
   *  the full dialog — the chip is supposed to stay one-click. */
  let summarizeNotice: string = "";
  let noticeAction: "install" | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  function showSummarizeNotice(
    msg: string,
    action: "install" | null = null,
  ): void {
    summarizeNotice = msg;
    noticeAction = action;
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      summarizeNotice = "";
      noticeAction = null;
      noticeTimer = null;
    }, 6000);
  }
  function dismissSummarizeNotice(): void {
    summarizeNotice = "";
    noticeAction = null;
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
  }

  /** Chip-triggered entry point. Picks the best model on the user's
   *  behalf (last-used → llama3.2:3b → smallest non-embed) and
   *  kicks off an in-place summary stream. The dialog never opens
   *  from here — when no model is installed, we surface a small
   *  notice with a click path into the dialog's install flow. */
  async function summarizeFromChip(
    origin: "manual" | "background" = "manual",
  ): Promise<void> {
    if (summaryRefreshing) return;
    if (origin === "background" && !backgroundSummariesEnabled) return;
    if (!sessionFileSource) {
      showSummarizeNotice("No session source available.");
      return;
    }
    dismissSummarizeNotice();
    // Refresh path: reuse the cached summary's model unless it's a
    // cloud model (older summaries may have been generated before the
    // local-only filter existed). Fall through to the first-run picker
    // so a local model gets chosen instead.
    const isCloud = (n: string) =>
      /(^|[-:/])[a-z0-9.]*cloud(\b|$|:)/.test(n.toLowerCase());
    if (summaryModel && !isCloud(summaryModel)) {
      void runSummaryStream(
        /^(claude|codex|gemini):/.test(summaryModel) ? "@agent" : summaryModel,
        origin,
      );
      return;
    }
    // First-run path: probe installed models.
    let list: { name: string; size?: number }[] = [];
    try {
      const res = await fetch(apiUrl("/api/ollama/models"));
      if (!res.ok) {
        showSummarizeNotice(
          "Couldn't reach Ollama — try the menu's Summarize for details.",
        );
        return;
      }
      const body = (await res.json()) as { models?: typeof list };
      list = body.models ?? [];
    } catch {
      showSummarizeNotice(
        "Couldn't reach Ollama — try the menu's Summarize for details.",
      );
      return;
    }
    if (list.length === 0) {
      if (agent === "claude" || agent === "codex") {
        void runSummaryStream("@agent", origin);
        return;
      }
      showSummarizeNotice(
        "No Ollama model installed — click to install one.",
        "install",
      );
      return;
    }
    const remembered = localStorage.getItem("supergit:summarize:lastModel");
    let pick = "";
    if (
      remembered &&
      !isCloud(remembered) &&
      list.some((m) => m.name === remembered)
    ) {
      pick = remembered;
    } else if (list.some((m) => m.name === "llama3.2:3b")) {
      pick = "llama3.2:3b";
    } else {
      const usable = list.filter((m) => {
        const n = m.name.toLowerCase();
        if (n.endsWith("-embed") || n.endsWith(":embed")) return false;
        if (isCloud(m.name)) return false;
        return true;
      });
      usable.sort(
        (a, b) =>
          (a.size ?? Number.MAX_SAFE_INTEGER) -
          (b.size ?? Number.MAX_SAFE_INTEGER),
      );
      pick = usable[0]?.name ?? list[0].name;
    }
    if (!pick) {
      showSummarizeNotice("No suitable Ollama model found.");
      return;
    }
    if (origin === "background" && !backgroundSummariesEnabled) return;
    localStorage.setItem("supergit:summarize:lastModel", pick);
    void runSummaryStream(pick, origin);
  }

  /** Stream a summary against `targetModel` and persist it. Shared
   *  by the Refresh chip (model = cached frontmatter's model) and
   *  the first-run chip flow (model auto-picked). `summarySnippet`
   *  only updates after the daemon writes the final body to disk —
   *  during the stream the chip spins, the old snippet stays. */
  async function runSummaryStream(
    targetModel: string,
    origin: "manual" | "background" = "manual",
  ): Promise<void> {
    if (summaryRefreshing) return;
    if (!sessionFileSource || !targetModel) {
      showSummarizeNotice("No session source to summarise.");
      return;
    }
    summaryRefreshing = true;
    const targetSource = sessionFileSource;
    const backgroundAbort =
      origin === "background" ? new AbortController() : null;
    if (backgroundAbort) backgroundSummaryAbort = backgroundAbort;
    let collected = "";
    try {
      const res = await fetch(apiUrl("/api/sessions/summarize"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: targetSource, model: targetModel }),
        signal: backgroundAbort?.signal,
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        showSummarizeNotice(
          errBody?.error ?? `Summarise failed (HTTP ${res.status})`,
        );
        return;
      }
      if (!res.body) {
        showSummarizeNotice("No response from summarise endpoint.");
        return;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let sep: number;
        while ((sep = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          let event = "message";
          let data = "";
          for (const line of frame.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) data += line.slice(5).trim();
          }
          if (!data) continue;
          try {
            const payload = JSON.parse(data) as {
              delta?: string;
              message?: string;
              kind?: string;
            };
            if (event === "chunk") {
              collected += payload.delta ?? "";
            } else if (event === "error") {
              const label =
                payload.kind === "ollama_unreachable"
                  ? "Ollama unreachable"
                  : payload.kind === "ollama_model_missing"
                    ? "Model not installed"
                    : payload.kind === "empty"
                      ? "Nothing to summarise"
                      : "Summarise failed";
              showSummarizeNotice(
                `${label}: ${payload.message ?? "unknown error"}`,
              );
              await refreshSummary();
              return;
            }
          } catch {
            // ignore malformed SSE frame
          }
        }
      }
      invalidateCachedSessionSummary(targetSource);
      await refreshSummary();
    } catch (e) {
      if (backgroundAbort?.signal.aborted) return;
      const msg = e instanceof Error ? e.message : String(e);
      showSummarizeNotice(`Summarise failed: ${msg}`);
      invalidateCachedSessionSummary(targetSource);
      await refreshSummary();
    } finally {
      if (backgroundSummaryAbort === backgroundAbort) {
        backgroundSummaryAbort = null;
      }
      summaryRefreshing = false;
    }
  }
  let lastSummaryRequestSource: string | undefined = undefined;
  let columnNearViewport = false;
  let sessionElementIntersecting = false;
  let sessionVisibilityObs: IntersectionObserver | null = null;

  function sessionElementNearViewport(): boolean {
    if (!sessionEl) return true;
    return elementNearViewport(sessionEl);
  }

  let cancelReveal: (() => void) | undefined;
  function syncSessionViewportState(initial = false): void {
    cancelReveal?.();
    cancelReveal = undefined;
    const near = sessionViewportNear(sessionElementIntersecting);
    if (columnNearViewport === near) return;
    // Open initially visible rows immediately. Keep normal hold sockets and
    // live subscriptions while a newly intersecting row moves past.
    if (near && !initial) {
      cancelReveal = scheduleDashboardReveal(() => {
        cancelReveal = undefined;
        columnNearViewport = true;
        // Live app-server columns hydrate via their own event stream.
        if (unregisterPoll) void requestSessionPollNow({ daemonId });
      }, mode === "read");
      return;
    }
    // Initial registration queues one shared refresh after mount.
    columnNearViewport = near;
  }

  function observeSessionVisibility(): void {
    if (typeof IntersectionObserver === "undefined" || !sessionEl) {
      columnNearViewport = true;
      return;
    }
    sessionVisibilityObs?.disconnect();
    sessionElementIntersecting = elementNearViewport(sessionEl);
    syncSessionViewportState(true);
    sessionVisibilityObs = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        sessionElementIntersecting = entry.isIntersecting;
        syncSessionViewportState();
      },
      { root: null, rootMargin: "300px", threshold: 0 },
    );
    sessionVisibilityObs.observe(sessionEl);
  }

  // While an attached agent column is scrolled off-screen (or hidden behind
  // zen mode) its TerminalView renderer is deferred — see
  // shouldMountTerminalView. Without a live subscriber the daemon's 60s grace
  // timer reaps the PTY and the session dies + drops out of the dock. This
  // hold socket keeps a muted subscriber alive (and, while the tab is visible,
  // keeps the agent running) until the renderer remounts on reveal. Mirrors
  // NewSessionCol's hold for transient columns.
  const terminalHold = createTerminalHold({
    connect: holdConnect,
    shouldDrain: () => typeof document === "undefined" || !document.hidden,
    // Re-send the muted visibility frame periodically so an otherwise-silent
    // hold (an idle agent emitting nothing) isn't idle-closed and then reaped
    // while the column sits off-screen / in zen mode. Comfortably under the
    // daemon's 60s grace and a typical WS idle timeout.
    heartbeatMs: 25_000,
    onAwaiting: (awaiting) => {
      awaitingInput = awaiting;
      onAwaitingChange(awaiting);
    },
    onWorking: (value) => { terminalOutputWorking = value; },
    onProgramStatus: reportProgramStatus,
    onExit: () => handleTerminalExit(),
  });

  function handleTerminalExit(): void {
    // Replacement exits are not a user's Stop action. Canonical recovery will
    // replace the terminal ID before lifting the startup gate.
    if ($backgroundRestorePending) return;
    cliExited = true;
    working = false;
    awaitingInput = false;
    onTerminalStopped();
    // PTY finished by itself (user typed `exit`, agent crashed, ...).
    // Same effect as Dispose: flip to read, scroll to the newest messages on
    // the next render. This is shared by the painted TerminalView and the
    // offscreen hold socket so an offscreen exit cannot reconnect forever.
    terminalId = null;
    resetVisualTailFollow();
    mode = "read";
    onModeChange(mode);
    void load();
  }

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

  // Keep the opened conversation terminal's parser and scrollback across
  // reveals. TerminalView buffers hidden output and releases its WebGL slot.
  let terminalMounted = false;
  let mountedTerminalSource: string | undefined;
  $: {
    terminalMounted = shouldMountTerminalView({
      mode,
      hasSessionId: !!effectiveSessionId,
      hasCwd: !!effectiveSessionCwd,
      nearViewport: columnNearViewport,
      spawnReady,
      dormant,
      alreadyMounted: (agent === "codex" || agent === "claude") && mountedTerminalSource === source,
      outputShared: terminalSharingEnabled && mountedTerminalSource === source,
    });
    mountedTerminalSource = terminalMounted ? source : undefined;
  }

  $: terminalHold.sync(
    mounted &&
      shouldHoldOffscreenAttachedTerminal({
        attachTermId,
        terminalMounted,
      })
      ? attachTermId
      : undefined,
  );

  // Re-fetch after the transcript body is present + whenever its source changes.
  // Initial transcript hydration is batched by session-poll.ts; summary lookups
  // should not compete with first paint for every restored off-screen column.
  $: {
    const nextSummaryRequest = nextCachedSessionSummaryRequest({
      enabled: backgroundSummariesEnabled,
      target: sessionFileSource,
      sessionLoaded: !!session && !waitingForLiveHistory,
      nearViewport: columnNearViewport,
      lastRequested: lastSummaryRequestSource,
    });
    if (nextSummaryRequest !== null) {
      lastSummaryRequestSource = nextSummaryRequest;
      void refreshSummary();
    }
  }
  // Re-fetch whenever the global summarize dialog *closes* against
  // this source — picks up newly-generated or just-deleted summaries
  // without polling.
  let prevDialogSource: string | null = null;
  $: {
    const cur = $activeSummarize;
    if (!cur && prevDialogSource === sessionFileSource) {
      invalidateCachedSessionSummary(sessionFileSource);
      void refreshSummary();
    }
    prevDialogSource = cur?.source ?? null;
  }
  /** Render mode for this column. "read" is the markdown-rendered chat
   *  view (default). "terminal" flips the panel to an xterm.js TUI
   *  running `claude --resume <sid>` against the same session id. The
   *  Resume button toggles this; closing the terminal flips back.
   *  Initial value comes from `initialMode` so the parent can hydrate
   *  it from persisted state on remount. */
  let mode: "read" | "terminal" = initialMode;
  let transcriptSurface: "read" | "terminal" = initialTranscriptSurface;
  // Notify the parent on every user-initiated mode flip so it can
  // persist the preference. We compare against `prevMode` so the initial
  // assignment doesn't fire a callback before any interaction (the
  // parent already knows the initial value — it set it).
  let prevMode: "read" | "terminal" = initialMode;
  $: if (mode !== prevMode) {
    prevMode = mode;
    onModeChange(mode);
  }
  let prevTranscriptSurface: "read" | "terminal" = initialTranscriptSurface;
  $: if (transcriptSurface !== prevTranscriptSurface) {
    prevTranscriptSurface = transcriptSurface;
    onTranscriptSurfaceChange(transcriptSurface);
  }

  /** Auto-refresh the session summary every 5 minutes while the TUI
   *  is active. Re-fires `summarizeFromChip()` (which picks the same
   *  model as the last run) so the summary stays roughly in sync with
   *  the live conversation. The interval is cleared when the TUI
   *  exits or the component unmounts. */
  const TUI_SUMMARY_INTERVAL_MS = 5 * 60_000;
  let tuiSummaryTimer: ReturnType<typeof setInterval> | null = null;
  /** `currentSampledCount` at the last auto-summary attempt (-1 = never).
   *  Gates the first-summary seed so a TUI with no installed model (or a
   *  failing generation) doesn't retry every interval on unchanged
   *  content. See tui-auto-summary.ts. */
  let lastAutoSummaryAttemptCount = -1;
  $: {
    if (mode === "terminal" && backgroundSummariesEnabled) {
      if (!tuiSummaryTimer) {
        tuiSummaryTimer = setInterval(() => {
          // Fire when a never-summarised TUI has enough conversation to
          // seed a first summary, OR when an existing summary has drifted
          // (`shouldShowRefresh`). The seed path is guarded on the turn
          // count growing since the last attempt so idle / model-less TUIs
          // don't pile up Ollama calls.
          if (
            shouldAutoSummarizeTui({
              enabled: backgroundSummariesEnabled && columnNearViewport,
              refreshing: summaryRefreshing,
              hasSummary: !!summarySnippet,
              sampledCount: currentSampledCount,
              lastAttemptCount: lastAutoSummaryAttemptCount,
              summaryDrifted: shouldShowRefresh,
            })
          ) {
            lastAutoSummaryAttemptCount = currentSampledCount;
            void summarizeFromChip("background");
          }
        }, TUI_SUMMARY_INTERVAL_MS);
      }
    } else {
      if (tuiSummaryTimer) {
        clearInterval(tuiSummaryTimer);
        tuiSummaryTimer = null;
      }
    }
  }
  /** The daemon-assigned terminal id once TerminalView spawns the PTY.
   *  The Dispose button DELETEs against this. */
  let terminalId: string | null = null;
  let disposing = false;
  /** Daemon-detected "agent is paused on a prompt" flag. Drives the
   *  amber outline on the column + a "needs input" pill in the
   *  header. Cleared automatically when the agent prints non-prompt
   *  output or the user types. */
  let awaitingInput = false;
  /** Live "agent is emitting output right now" flag — TerminalView
   *  uses JSONL turn lifecycle for Codex and recent PTY output otherwise.
   *  Drives the rotating-gradient border on the agent pill. */
  let working = false;
  let terminalOutputWorking = false;
  let programStatus: TerminalProgramStatus | null = null;
  let cliExited = false;
  $: cliWorking =
    !cliExited &&
    isCodexCliWorking($codexCliStates, source, effectiveSessionId, daemonId);
  $: if (mode === "terminal") working = !cliExited && resolveTerminalWorking(
    agent, terminalOutputWorking, cliWorking, awaitingInput, programStatus,
  );
  function reportProgramStatus(status: TerminalProgramStatus | null): void {
    programStatus = status;
    onProgramStatusChange(status);
  }

  /** Minimum visible "Stopping…" feedback window. The fetch itself is
   *  typically <10ms (the daemon just sends SIGTERM and returns) so
   *  without this floor the spinner would flicker by too fast to read.
   *  Doubles as a cancel-window: a second click on the button during
   *  this gap aborts the dispose, keeping the TUI alive. */
  const DISPOSE_MIN_FEEDBACK_MS = 1000;
  /** Timer for the cancellable grace window. Non-null ⇒ we're in the
   *  1s "click again to cancel" phase; the SIGTERM hasn't fired yet. */
  let disposeGraceTimer: ReturnType<typeof setTimeout> | null = null;
  function disposeTerminal() {
    if (disposeGraceTimer !== null) {
      // Second click inside the grace window — abort. The PTY is
      // untouched; we just clear the visible "Stopping…" state and
      // stay in TUI mode.
      clearTimeout(disposeGraceTimer);
      disposeGraceTimer = null;
      disposing = false;
      return;
    }
    if (disposing) return; // SIGTERM already in flight, ignore
    disposing = true;
    disposeGraceTimer = setTimeout(() => {
      disposeGraceTimer = null;
      void runActualDispose();
    }, DISPOSE_MIN_FEEDBACK_MS);
  }
  async function prepareTerminalSettings(): Promise<void> {
    if (working || awaitingInput || disposing) {
      throw new Error("Wait for the current terminal turn or prompt to finish before changing settings.");
    }
    if (!terminalInput) throw new Error("Wait for the terminal to connect before changing settings.");
    const target = source;
    const id = await terminalInput.stopForSettings();
    if (!mounted || mode !== "terminal" || target !== source) {
      throw new Error("The session changed while stopping the terminal.");
    }
    terminalId = null;
    onTerminalSettingsStop(id);
  }

  async function applyClaudeMenuSetting(apply: () => void): Promise<void> {
    try {
      if (mode === "terminal") await prepareTerminalSettings();
      apply();
    } catch (error) {
      sendError = error instanceof Error ? error.message : String(error);
    }
  }
  async function runActualDispose() {
    // Session-end sound — mirrors App's disposeNewSessionColumn so
    // "Stop Session" chimes whether the column is a fresh NewSessionCol
    // or a resumed SessionView in terminal mode. Fires here (post grace
    // window) so a cancelled stop stays silent.
    play("session-stop");
    try {
      const termId = terminalId ?? attachTermId;
      if (termId) {
        await requestTerminalStop(termId, daemonId);
      }
      onTerminalStopped();
      // Flip back to read mode and force a scroll-to-bottom on the next
      // render — the user expects to land at the newest messages, not
      // wherever they last scrolled to before opening the terminal.
      // Persist the mode flip too, otherwise App.svelte's openSessionsByWt
      // still carries `mode: "terminal"` and the next load() / page reload
      // tries to respawn the PTY we just killed — which races the daemon's
      // grace-timer cleanup and can look like the column disappeared.
      terminalId = null;
      cliExited = true;
      working = false;
      awaitingInput = false;
      disposing = false;
      resetVisualTailFollow();
      mode = "read";
      onModeChange(mode);
      void load();
    } catch (e) {
      sendError = e instanceof Error ? e.message : String(e);
    } finally {
      disposing = false;
    }
  }
  /** Live count of claude subprocesses the daemon is still running for
   *  THIS session — set from /api/active-sends polling. Renders an
   *  in-header indicator with a cancel-all button. */
  interface InflightRec {
    id: string;
    agent: string;
    sessionId: string;
    pid: number;
    textPreview: string;
    startedAt: string;
  }
  let inflight: InflightRec[] = [];
  $: manualTitle = session?.manualTitle ?? manualTitleOverride ?? "";

  function onManualTitleSaved(next: string) {
    // Optimistic local mirror so the header reads the new title
    // immediately, without waiting on the 2s /api/session poll. The
    // next load() reconfirms it (the daemon injects manualTitle into
    // the /api/session response from its own title store).
    if (session) {
      session = { ...session, manualTitle: next || undefined };
    }
    // Nudge the parent to re-fetch /api/repos so the worktree row's
    // agent badge and the "+N sessions" popover pick the new title
    // up right away (defense in depth — the daemon also broadcasts a
    // change event over SSE).
    onTitleChange();
  }

  /** Walk the normalized message tree from the tail and return the
   *  text content of the most recent user-typed message(s) — used by
   *  the header's "last activity" tooltip + the pinned overlay so
   *  the user can glance back at what they just asked without
   *  scrolling the column. Skips user messages whose only blocks are
   *  tool_result payloads (Claude routes those under role: "user"
   *  but they aren't user-typed).
   *
   *  If multiple user messages were sent in a short burst — each
   *  within `BURST_GAP_MS` of the next — they're combined into a
   *  single newline-joined preview in chronological order, so a
   *  rapid-fire "5 quick messages" sequence shows the whole thread
   *  of intent rather than only the last fragment. */
  let codexOptimisticUserMessages: NormalizedMessage[] = [];
  let retainedVisualWindowStartMessage: NormalizedMessage | undefined;
  function currentVisualRenderWindow(
    messages: NormalizedMessage[],
    minMessages: number,
    paused: boolean,
  ) {
    const window = visualTranscriptReaderWindow(messages, {
      minMessages,
      minUserTurns: 2,
      paused,
      retainedStartMessage: retainedVisualWindowStartMessage,
    });
    retainedVisualWindowStartMessage = window.messages[0];
    return window;
  }
  $: visualSessionMessages = mergeVisualSessionMessages(
    transcriptSessionOverride?.messages ?? session?.messages ?? [],
    codexOptimisticUserMessages,
  );
  const trackVisualMessages = createVisualMessageTracker();
  $: visualIndex = trackVisualMessages(visualSessionMessages);
  $: visualSessionMessageTurnIndexes = visualIndex.turns;
  $: visualRenderWindow = currentVisualRenderWindow(
    visualSessionMessages,
    visualHistoryMinMessages,
    visualTailFollowPaused,
  );
  $: visualHistoryHiddenMessageCount = Math.max(
    visualRenderWindow.hiddenMessageCount,
    Math.max(
      0,
      (totalMessageCount ?? visualSessionMessages.length) -
        visualRenderWindow.messages.length,
    ),
  );
  $: lastUserMessage = lastUserMessageBurst(visualSessionMessages);
  $: lastUserMessageWithContext = buildLastUserMessageWithContext(
    visualSessionMessages,
    lastUserMessage,
  );
  $: renderReadBody = shouldRenderSessionReadBody({
    mode,
    nearViewport: columnNearViewport,
    transcriptOverride: !!transcriptSessionOverride,
    liveAppHistorySource: codexAppHistorySourceActive,
    hasDeferredVisualEvents: codexHasDeferredVisualEvents,
  });
  let previousRenderReadBody = renderReadBody;
  $: if (previousRenderReadBody !== renderReadBody) {
    if (previousRenderReadBody && !renderReadBody) {
      saveVisualScrollMemory();
    }
    previousRenderReadBody = renderReadBody;
  }
  let visualTranscriptItems: VisualTranscriptItem<
    NormalizedBlock,
    NormalizedMessage
  >[] = [];
  let previousVisualSessionMessages: NormalizedMessage[] = [];
  let previousVisualMessageIndexOffset = 0;
  let previousVisualTranscriptActive: boolean | undefined;
  let transcriptTurnPublishSeq = 0;
  let modelsDevPricing: ModelsDevPricingSnapshot | undefined;
  let visualTranscriptChangeStartHint: number | undefined;
  let artifactTranscriptItems: VisualTranscriptItem<
    NormalizedBlock,
    NormalizedMessage
  >[] = [];
  let previousArtifactMessages: NormalizedMessage[] = [];
  let previousArtifactTranscriptActive: boolean | undefined;
  $: if (renderReadBody) {
    const changeStartHint = visualTranscriptChangeStartHint;
    const relativeChangeStartHint =
      typeof changeStartHint === "number"
        ? Math.max(0, changeStartHint - visualRenderWindow.messageIndexOffset)
        : undefined;
    visualTranscriptItems = updateVisualTranscriptItems({
      previousMessages: previousVisualSessionMessages,
      previousItems: visualTranscriptItems,
      previousActive: previousVisualTranscriptActive,
      previousMessageIndexOffset: previousVisualMessageIndexOffset,
      messages: visualRenderWindow.messages,
      active: visualTranscriptActive,
      changeStartHint: relativeChangeStartHint,
      messageIndexOffset: visualRenderWindow.messageIndexOffset,
    });
    sessionScroll.preserveLiveWorkReader(
      (key) =>
        visualTranscriptActive &&
        visualTranscriptItems.some(
          (item, index) =>
            item.kind === "work" &&
            item.open === true &&
            !item.endedAt &&
            getVisualTranscriptItemKey(item, index) === key,
        ),
    );
    const pausedReaderAnchor = capturePausedVisualReaderAnchor();
    previousVisualSessionMessages = visualRenderWindow.messages;
    previousVisualMessageIndexOffset = visualRenderWindow.messageIndexOffset;
    previousVisualTranscriptActive = visualTranscriptActive;
    visualTranscriptChangeStartHint = undefined;
    if (pausedReaderAnchor) {
      restorePausedVisualReaderAnchor(pausedReaderAnchor);
    }
  } else {
    visualTranscriptItems = [];
    previousVisualSessionMessages = [];
    previousVisualMessageIndexOffset = 0;
    previousVisualTranscriptActive = undefined;
    visualTranscriptChangeStartHint = undefined;
  }
  $: if (artifactTrackingEnabled) {
    artifactTranscriptItems = updateVisualTranscriptItems({
      previousMessages: previousArtifactMessages,
      previousItems: artifactTranscriptItems,
      previousActive: previousArtifactTranscriptActive,
      messages: visualSessionMessages,
      active: visualTranscriptActive,
      changeStartHint: visualTranscriptChangeStartHint,
      messageIndexOffset: 0,
    });
    previousArtifactMessages = visualSessionMessages;
    previousArtifactTranscriptActive = visualTranscriptActive;
    onArtifactItemsChange(artifactTranscriptItems);
  } else if (artifactTranscriptItems.length > 0) {
    artifactTranscriptItems = [];
    previousArtifactMessages = [];
    previousArtifactTranscriptActive = undefined;
  }
  $: if (onTranscriptTurnChange && messagesEl && visualTranscriptItems) {
    void visualSessionMessageTurnIndexes;
    const publishSeq = ++transcriptTurnPublishSeq;
    void tick().then(() => {
      requestAnimationFrame(() => {
        if (publishSeq === transcriptTurnPublishSeq) publishTranscriptTurn();
      });
    });
  }
  $: codexLatestPlan = renderReadBody
    ? visualIndex.plan
    : null;
  $: codexLatestGoal = renderReadBody
    ? (visualGoalFromSessionGoal(session?.goal) ??
      visualIndex.goal)
    : null;

  /** Build the shell command we'd hand to an external terminal to
   *  resume this session. Mirrors the argv the inline TerminalView
   *  uses (so a "Resume in external terminal" lands the user in the
   *  same place a click on Resume would), but as a single quoted
   *  string that survives an AppleScript `do script` round-trip. */
  function resumeShellCommand(sid: string): string {
    if (agent === "codex") {
      return codexResumeCommand(["codex","resume",sid],getDaemonKV(),sid,daemonId).join(" ");
    }
    return `claude --resume ${sid} --allow-dangerously-skip-permissions`;
  }

  /** POST /api/open with `command` set so the daemon spawns the user's
   *  OS terminal in `session.cwd` AND runs `<resume cmd>` in the new
   *  window. The /api/open extension is honoured only for app=terminal;
   *  other apps ignore `command`. */
  async function resumeInExternalTerminal(): Promise<void> {
    const sid = effectiveSessionId;
    const cwd = effectiveSessionCwd;
    if (!sid || !cwd) return;
    try {
      const res = await fetch(apiUrl("/api/open"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: cwd,
          app: "terminal",
          command: resumeShellCommand(sid),
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  $: sessionResumeTarget = renderOnly ? null : resumeTargetForSessionSurface({
      agent,
      transcriptSurface,
      sessionId: effectiveSessionId,
      hasCustomResume: !!onCustomResume,
      liveAppSurface: codexVisualAppSurface,
      hasVisualResume: !!onVisualResume,
    });

  function resumeTitleForAgent(target: "visual" | "terminal" | null): string {
    if (target === "visual") {
      return agent === "codex"
        ? "Resume this Codex session in the visual chat surface"
        : "Resume this session in the visual chat surface";
    }
    return agent === "codex"
      ? "Spawn a live `codex resume <id>` PTY in this session's cwd"
      : "Spawn a live `claude --resume <id>` PTY in this session's cwd";
  }

  function showVisualSurface(): void {
    transcriptSurface = "read";
    if (mode === "terminal") {
      terminalId = null;
      resetVisualTailFollow();
      mode = "read";
      void load();
    }
  }

  function showTerminalTranscriptSurface(): void {
    transcriptSurface = "terminal";
    if (attachTermId && !cliExited) mode = "terminal";
  }

  function resumeInTerminalSurface(): void {
    if (onCustomResume) onCustomResume();
    else {
      transcriptSurface = "terminal";
      cliExited = false;
      mode = "terminal";
    }
  }

  function resumeInVisualSurface(): void {
    transcriptSurface = "read";
    codexQueueBlocked = false;
    onVisualResume?.();
  }

  function resumeCurrentSurface(): void {
    const target = resumeTargetForSessionSurface({
      agent,
      transcriptSurface,
      sessionId: effectiveSessionId,
      hasCustomResume: !!onCustomResume,
      liveAppSurface: codexVisualAppSurface,
      hasVisualResume: !!onVisualResume,
    });
    if (target === "terminal") resumeInTerminalSurface();
    else if (target === "visual") resumeInVisualSurface();
  }

  /** Open the on-disk directory that holds this session's transcript
   *  (`~/.claude/projects/<encoded>/…` or codex's session store) in the
   *  OS file manager (Explorer / Finder / xdg). `sessionFileSource` is the
   *  absolute path to the session file itself, so open its parent directory.
   *  This is the actual session-log folder — NOT the repo/cwd the TUI runs in. */
  async function openSessionDirectory(): Promise<void> {
    const dir = sessionFileSource ? splitParent(sessionFileSource).dir : "";
    if (!dir) return;
    try {
      const res = await fetch(apiUrl("/api/open"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: dir, app: "files" }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  async function archiveCodexThread(): Promise<void> {
    const threadId = effectiveSessionId;
    const cwd = effectiveSessionCwd;
    if (agent !== "codex" || !threadId || !cwd || archiving) return;
    archiving = true;
    sendError = "";
    try {
      const res = await fetch(apiUrl("/api/codex-app/thread/archive", daemonId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId, cwd }),
      });
      const body = (await res.json().catch(() => null)) as {
        error?: unknown;
      } | null;
      if (!res.ok) {
        throw new Error(
          typeof body?.error === "string" ? body.error : `HTTP ${res.status}`,
        );
      }
      onClose();
    } catch (e) {
      sendError = e instanceof Error ? e.message : String(e);
    } finally {
      archiving = false;
    }
  }

  /** Burger-menu items for the per-session header. SessionMenu owns the
   *  popover, click-outside handling, and "Copied to clipboard" flash
   *  for `kind: "copy"` items. */
  let terminalOutputMenuItems: SessionMenuItem[] = [];
  let terminalOutputShared = false;
  let terminalSharingEnabled = false;
  $: menuItems = ((): SessionMenuItem[] => {
    if (renderOnly) return extraMenuItems;
    const sid = effectiveSessionId;
    const claudeItems: SessionMenuItem[] =
      agent === "claude"
        ? claudeSessionMenuItems({
            currentModel: claudeModel,
            detectedModel: model,
            currentEffort: claudeEffort,
            onPickModel: (m) => void applyClaudeMenuSetting(() => onSetClaudeModel(m)),
            onPickEffort: (e) => void applyClaudeMenuSetting(() => onSetClaudeEffort(e)),
          })
        : [];
    const base: SessionMenuItem[] = [
      ...(terminalMounted ? terminalOutputMenuItems : []),
      ...claudeItems,
      ...(agent === "codex" && sid && mode === "read" && !terminalMounted && !codexVisualAppSurface ? [{
        kind: "action" as const,
        label: "Resume without shared server",
        title: "Resume separately and remember this choice for this session",
        onSelect: () => {
          rememberCodexStandalone(getDaemonKV(),sid,daemonId);
          resumeInTerminalSurface();
        },
      }] : []),
      {
        kind: "action",
        label: "Resume in external terminal",
        iconSvg: [
          // Lucide "external-link": a window with an arrow leaving its
          // top-right corner. Reads as "open elsewhere" universally —
          // matches how the OpenIn chips style their open-in icons.
          "M5 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7",
          "M15 3h6v6",
          "M10 14 21 3",
        ],
        disabled: !sid,
        title: sid
          ? `Open your OS terminal at the session's cwd and run \`${agent === "codex" ? `codex resume ${sid.slice(0, 8)}…` : `claude --resume ${sid.slice(0, 8)}…`}\``
          : "No session id yet",
        onSelect: () => void resumeInExternalTerminal(),
      },
      {
        kind: "copy",
        label: "Copy session ID + path",
        icon: "⧉",
        disabled: !sid,
        title: sid
          ? "Copy session id and transcript path to clipboard"
          : "No session id yet",
        getText: () => `${sid}\n${sessionFileSource}`,
      },
      {
        kind: "action",
        label: "Open session directory",
        iconSvg: [
          // Lucide "folder-open" — an open folder, reads as "reveal in
          // the file manager".
          "M6 14l1.45-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.55 6a2 2 0 0 1-1.94 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2",
        ],
        disabled: !sessionFileSource,
        title: sessionFileSource
          ? "Open the folder containing this session's on-disk log file"
          : "No session file for this session yet",
        onSelect: () => void openSessionDirectory(),
      },
      {
        kind: "action",
        label: "Show Artifact Map",
        iconSvg: [
          "M3 6h7l2 2h9v10H3z",
          "M7 12h2",
          "M11 12h2",
          "M15 12h2",
        ],
        disabled: !session,
        title: "Show this session's cumulative file reads and writes",
        onSelect: onOpenArtifactMap,
      },
      {
        kind: "action",
        label: "Show Context",
        iconSvg: [
          "M4 5h16v14H4z",
          "M8 9h8",
          "M8 13h5",
        ],
        disabled: !sessionFileSource,
        title: sessionFileSource
          ? "Inspect the request context reconstructable from this session log"
          : "No session log is available yet",
        onSelect: () => onOpenContextView(sessionFileSource),
      },
      {
        kind: "action",
        label: "Summarize with Ollama",
        icon: "✦",
        disabled: !(
          session &&
          session.messages.length > 0 &&
          sessionFileSource
        ),
        title:
          session && session.messages.length > 0
            ? "Summarize this session with a local Ollama model"
            : "Session is empty — nothing to summarize",
        onSelect: () => openSummarize(sessionFileSource),
      },
      {
        kind: "action",
        label: "Copy to",
        iconSvg: [
          "M20 16V7a2 2 0 0 0-2-2H6",
          "M14 2H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2z",
        ],
        disabled: !sessionFileSource,
        title: "Copy this session to another workspace for resuming there",
        onSelect: () => openCopy(sessionFileSource),
      },
      {
        kind: "action",
        label: "Share session in local network",
        // Lucide "send"-ish: paper-plane silhouette. Reads as "ship
        // this somewhere" without confusing with "open in external".
        iconSvg: ["M22 2 11 13", "m22 2-7 20-4-9-9-4 20-7z"],
        disabled: !sessionFileSource,
        title: "Send this session to another supergit on the LAN",
        onSelect: () => openShare(sessionFileSource),
      },
      {
        kind: "action",
        label: "Create a link note",
        icon: "⤴",
        // Anchor is the current worktree — same data the saved-link
        // chip uses for its commit-provider / move-to picker. No
        // worktree → no anchor → disable.
        disabled: !wtPath,
        title: wtPath
          ? "Pin this session as a sticky-link on the row"
          : "No worktree to pin to",
        // SessionMenu passes the burger-button's bounding rect so
        // the fly animation launches from where the user actually
        // clicked, not from the whole session column.
        onSelect: (triggerRect: DOMRect) => void saveAsLink(triggerRect),
      },
      {
        kind: "action",
        label: "Repair session",
        iconSvg: [
          "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z",
        ],
        disabled: agent !== "claude" || !sessionFileSource,
        title:
          agent === "claude"
            ? "Diagnose and repair broken parent chains in the JSONL file"
            : "Repair is only supported for Claude sessions",
        onSelect: () => void openRepair(sessionFileSource),
      },
    ];
    if (agent === "codex") {
      base.push({
        kind: "action",
        label: archiving ? "Archiving…" : "Archive session",
        iconSvg: [
          "M21 8v13H3V8",
          "M1 3h22v5H1z",
          "M10 12h4",
        ],
        disabled: !sid || archiving || codexRunning,
        title: codexRunning
          ? "Stop the running turn before archiving this Codex session"
          : sid
            ? "Archive this thread through Codex app-server"
            : "No Codex thread id yet",
        onSelect: () => void archiveCodexThread(),
      });
    }
    if (onContinueWith && session && session.messages.length > 0) {
      const others: Array<{
        agent: "claude" | "codex" | "ollama";
        label: string;
      }> = [
        { agent: "claude", label: "Claude" },
        { agent: "codex", label: "Codex" },
        { agent: "ollama", label: "Ollama" },
      ].filter((o) => o.agent !== agent) as Array<{
        agent: "claude" | "codex" | "ollama";
        label: string;
      }>;
      base.push({
        kind: "submenu",
        label: "Continue with…",
        iconSvg: ["m16 3 4 4-4 4", "M20 7H4", "m8 21-4-4 4-4", "M4 17h16"],
        title:
          "Start a new session with another agent, seeded with this conversation's context",
        children: others.map((o) => ({
          kind: "action" as const,
          label: o.label,
          title: `Continue with ${o.label}`,
          onSelect: () => onContinueWith!(o.agent),
        })),
      });
    }
    const effectiveSurface =
      mode === "terminal" ? "terminal" : transcriptSurface;
    const surfaceItems: SessionMenuItem[] = [
      {
        kind: "submenu",
        label: "View as",
        iconSvg: [
          "M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z",
          "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
        ],
        title: "Switch display style without resuming the session",
        children: [
          {
            kind: "action",
            label: "Visual",
            iconSvg: [
              "M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z",
              "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
            ],
            selected: effectiveSurface === "read",
            title: liveCodexApp
              ? "Use the app-server visual chat surface for this Codex App session"
              : mode === "terminal"
                ? "Detach the live terminal view and show this session in visual chat style"
                : "Show the transcript in visual chat style",
            onSelect: showVisualSurface,
          },
          {
            kind: "action",
            label: "Terminal",
            iconSvg: ["m4 17 6-6-6-6", "M12 19h8"],
            selected: effectiveSurface === "terminal",
            title: "Show the transcript in terminal style",
            onSelect: showTerminalTranscriptSurface,
          },
        ],
      },
    ];
    return [...base, ...extraMenuItems, ...surfaceItems];
  })();

  /** Colour-coded effort glyph shown in the agent pill after the model
   *  name. Only when an effort override is set (default is unknown). */
  $: agentEffortIcon = (() => {
    if (agent !== "claude") return undefined;
    const ic = effortIcon(claudeEffort);
    return ic ? { ...ic, title: `effort: ${claudeEffort}` } : undefined;
  })();

  /** Settings shared by the pill dialog and the session menu. */
  $: agentSettings =
    agent === "claude"
      ? claudeAgentSettings({
          currentModel: claudeModel,
          detectedModel: model,
          currentEffort: claudeEffort,
          onPickModel: (m) => onSetClaudeModel(m),
          onPickEffort: (e) => onSetClaudeEffort(e),
        })
      : agent === "codex"
        ? codexSettings
        : [];

  $: codexAgentLabel =
    agent === "codex"
      ? codexSessionModelLabel({
          mode,
          selectedModel: codexModel,
          detectedModel: mode === "terminal" ? codexTerminalModel : codexDetectedModel,
        })
      : undefined;

  /** Pin this session as a sticky-link chip on the current
   *  worktree's row. Thin wrapper over the shared
   *  `saveSessionAsLink` util so chat-session and active-TUI
   *  surfaces stay in sync — bug fixes / display-shape changes
   *  land in one place. */
  async function saveAsLink(triggerRect?: DOMRect): Promise<void> {
    if (!wtPath) return;
    const origin =
      triggerRect ??
      sessionEl?.getBoundingClientRect() ??
      new DOMRect(
        window.innerWidth / 2 - 100,
        window.innerHeight / 2 - 50,
        200,
        100,
      );
    try {
      await saveSessionAsLink({
        wtPath,
        source,
        fallbackAgent: agent,
        triggerRect: origin,
      });
    } catch (e) {
      error = `save-as-link failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  /** When non-null we have a prompt in flight. The numeric value is the
   *  session.messages.length at the moment we hit Send; once load() sees
   *  a higher count we know claude wrote something back and can clear
   *  the composer + the in-flight flag. */
  let pendingSinceLen: number | null = null;
  /** Hard timeout for in-flight prompts. If claude never produces an
   *  answer (crashed, hung, no API key, ...), we surface an error
   *  instead of leaving the spinner up indefinitely. */
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let composerAttachments: ImageInlineAttachment[] = [];
  let composerUploadingImages = 0;
  let composerAttachmentError = "";
  let openComposerAttachmentIndex: number | null = null;
  $: openComposerAttachment =
    openComposerAttachmentIndex === null
      ? null
      : (composerAttachments[openComposerAttachmentIndex] ?? null);
  $: composerCanSend =
    !!inputText.trim() ||
    ((agent === "codex" || agent === "ollama") &&
      composerAttachments.length > 0);
  // Track whether we've already shown a session at least once. First render
  // = scroll to bottom. Subsequent renders = only auto-scroll if the user
  // was already near the bottom (so polling can't snatch them away when
  // they've scrolled up to read history).
  let visualTailFollowActive = false;
  let visualOpenWorkFoldoutKeys = new Set<string>();
  let visualOpenWorkEntryKeys = new Set<string>();
  let visualExpandedThinkingWorkKeys = new Set<string>();
  const sessionScroll = createSessionScrollController({
    scheduler: {
      afterRender(task) {
        void tick().then(task);
      },
      nextFrame(task) {
        requestAnimationFrame(task);
      },
    },
    requestOlder: maybeRequestOlderVisualHistory,
    historyAnchorActive: () => visualHistoryScrollAnchor !== null,
    transcriptActive: () => visualTranscriptActive,
    onActiveChange(active) {
      visualTailFollowActive = active;
    },
    onPausedChange(paused) {
      visualTailFollowPaused = paused;
    },
  });
  let transcriptTurnNavigationSeq = 0;
  let transcriptTurnNavigationTarget: number | undefined;

  export function scrollToTranscriptTurn(turnIndex: number): void {
    const messageIndex = visualSessionMessageTurnIndexes.indexOf(turnIndex);
    if (messageIndex < 0) return;
    visualHistoryMinMessages = Math.max(
      visualHistoryMinMessages,
      visualSessionMessages.length - messageIndex,
    );
    transcriptTurnNavigationTarget = turnIndex;
    const navigationSeq = ++transcriptTurnNavigationSeq;
    void tick().then(() => {
      requestAnimationFrame(() => {
        if (navigationSeq !== transcriptTurnNavigationSeq) return;
        sessionScroll.scrollToTurn(turnIndex);
        transcriptTurnNavigationTarget = undefined;
        publishTranscriptTurn();
      });
    });
  }

  export function scrollTranscriptToEdge(edge: "start" | "end"): void {
    if (edge === "end") {
      transcriptTurnNavigationTarget = undefined;
      sessionScroll.scrollToEdge("end");
      return;
    }
    visualHistoryMinMessages = visualSessionMessages.length;
    transcriptTurnNavigationTarget = 0;
    const navigationSeq = ++transcriptTurnNavigationSeq;
    void tick().then(() => {
      requestAnimationFrame(() => {
        if (navigationSeq !== transcriptTurnNavigationSeq) return;
        sessionScroll.scrollToEdge("start");
        transcriptTurnNavigationTarget = undefined;
        publishTranscriptTurn();
      });
    });
  }

  function openSessionFind(): void {
    sessionFindScope?.openFind();
  }

  function sessionFindRoot(): HTMLElement | null {
    return messagesEl ?? sessionEl;
  }

  function capturePausedVisualReaderAnchor():
    | PausedSessionReaderAnchor
    | undefined {
    return sessionScroll.capturePausedReaderAnchor();
  }

  function restorePausedVisualReaderAnchor(
    anchor: PausedSessionReaderAnchor,
  ): void {
    sessionScroll.restorePausedReaderAnchor(anchor);
  }

  function saveVisualScrollMemory(el: HTMLElement | null = messagesEl): void {
    sessionScroll.saveMemory(el);
  }

  function resetVisualTailFollow(): void {
    sessionScroll.reset();
  }

  function setVisualTailFollowPaused(paused: boolean): void {
    sessionScroll.setPaused(paused);
  }

  function scheduleVisualTailFollow(opts: { force?: boolean } = {}): void {
    sessionScroll.scheduleTailFollow(opts);
  }

  function forceVisualTailFollow(): void {
    sessionScroll.forceTailFollow();
  }

  function resetVisualHistoryWindow(): void {
    visualHistoryMinMessages = DEFAULT_VISUAL_HISTORY_MESSAGES;
    retainedVisualWindowStartMessage = undefined;
    visualHistoryRequestInFlight = false;
    visualHistoryScrollAnchor = null;
    codexAppHistoryNextCursor = null;
  }

  function resetVisualExpansionState(): void {
    visualOpenWorkFoldoutKeys = new Set();
    visualOpenWorkEntryKeys = new Set();
    visualExpandedThinkingWorkKeys = new Set();
  }

  function resetToCodexAppSession(): void {
    if (!codexAppHistorySourceActive || !effectiveSessionId) return;
    const key = codexAppHistoryKey(effectiveSessionId, effectiveSessionCwd);
    if (key && key === codexAppSessionKey) return;
    answeredAsyncQuestionIds = new Set();
    const previous = session;
    session = {
      agent,
      cwd: effectiveSessionCwd || wtPath,
      sessionId: effectiveSessionId,
      manualTitle: previous?.manualTitle,
      messages: [],
    };
    codexAppSessionKey = key;
  }

  function maxVisualHistoryMessages(): number {
    if (transcriptSessionOverride) {
      return transcriptSessionOverride.messages.length;
    }
    const total =
      typeof totalMessageCount === "number" && totalMessageCount > 0
        ? totalMessageCount
        : MAX_VISUAL_HISTORY_MESSAGES;
    return Math.min(MAX_VISUAL_HISTORY_MESSAGES, Math.max(total, 0));
  }

  function canRequestOlderVisualHistory(): boolean {
    if (!session || !messagesEl) return false;
    if (transcriptSessionOverride) {
      const renderedMessages = visualRenderWindow.messages.length;
      return canRequestOlderTranscriptMessages({
        minMessages: renderedMessages,
        maxMessages: transcriptSessionOverride.messages.length,
        loadedMessages: renderedMessages,
        totalMessageCount: transcriptSessionOverride.messages.length,
      });
    }
    if (codexAppHistorySourceActive) {
      if (visualRenderWindow.messages.length < session.messages.length) {
        return true;
      }
      const threadId = effectiveSessionId;
      return canRequestOlderCodexAppThreadHistory({
        threadId,
        cwd: effectiveSessionCwd,
        nextCursor: codexAppHistoryNextCursor,
      });
    }
    if (sessionMessageSource.kind !== "transcript") return false;
    return canRequestOlderTranscriptMessages({
      minMessages: visualHistoryMinMessages,
      maxMessages: maxVisualHistoryMessages(),
      loadedMessages: session.messages.length,
      totalMessageCount,
    });
  }

  function maybeRequestOlderVisualHistory(): void {
    const el = messagesEl;
    if (!el) return;
    const hasMore = canRequestOlderVisualHistory();
    if (
      !shouldPrefetchOlderVisualHistory({
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
        hasMore,
        requestInFlight: visualHistoryRequestInFlight,
      })
    ) {
      return;
    }
    const loadedMessageCount = session?.messages.length ?? 0;
    const loadedHistoryMax = codexAppHistorySourceActive
      ? loadedMessageCount
      : Math.min(maxVisualHistoryMessages(), loadedMessageCount);
    if (visualRenderWindow.messages.length < loadedHistoryMax) {
      visualHistoryMinMessages = Math.min(
        loadedHistoryMax,
        Math.max(
          visualHistoryMinMessages + VISUAL_HISTORY_MESSAGES_STEP,
          visualRenderWindow.messages.length + VISUAL_HISTORY_MESSAGES_STEP,
        ),
      );
      visualHistoryScrollAnchor = {
        el,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
      setVisualTailFollowPaused(true);
      void tick().then(() => {
        preserveVisualHistoryScrollAnchor();
      });
      return;
    }
    if (codexAppHistorySourceActive) {
      visualHistoryRequestInFlight = true;
      visualHistoryScrollAnchor = {
        el,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
      setVisualTailFollowPaused(true);
      void loadCodexAppThreadHistory().finally(() => {
        visualHistoryRequestInFlight = false;
      });
      return;
    }
    const total = maxVisualHistoryMessages();
    const next = Math.min(
      total,
      Math.max(
        visualHistoryMinMessages + VISUAL_HISTORY_MESSAGES_STEP,
        (session?.messages.length ?? 0) + VISUAL_HISTORY_MESSAGES_STEP,
      ),
    );
    if (next <= visualHistoryMinMessages) return;
    visualHistoryMinMessages = next;
    visualHistoryRequestInFlight = true;
    visualHistoryScrollAnchor = {
      el,
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
    };
    setVisualTailFollowPaused(true);
    void requestSessionPollNow({ daemonId }).finally(() => {
      visualHistoryRequestInFlight = false;
    });
  }

  function preserveVisualHistoryScrollAnchor(): void {
    const anchor = visualHistoryScrollAnchor;
    if (!anchor) return;
    visualHistoryScrollAnchor = null;
    requestAnimationFrame(() => {
      if (messagesEl !== anchor.el) return;
      const delta = anchor.el.scrollHeight - anchor.scrollHeight;
      if (delta <= 0) return;
      anchor.el.scrollTop = anchor.scrollTop + delta;
      sessionScroll.recordProgrammaticScroll();
    });
  }

  function sessionMessageSourceHistoryKey(
    dataSource: SessionMessageSource,
  ): string {
    switch (dataSource.kind) {
      case "app-server":
        return `app-server:${dataSource.source}`;
      case "transcript":
        return `transcript:${dataSource.source}`;
      case "unavailable":
        return `unavailable:${dataSource.reason}`;
    }
  }

  function currentVisualHistorySourceKey(): string {
    const sourceKey = codexAppHistorySourceActive
      ? `codex-app:${effectiveSessionId ?? ""}:${effectiveSessionCwd ?? ""}`
      : sessionMessageSourceHistoryKey(sessionMessageSource);
    return `${daemonId ?? "local"}:${sourceKey}`;
  }

  $: {
    void effectiveSessionId;
    void effectiveSessionCwd;
    void sessionMessageSource;
    const key = currentVisualHistorySourceKey();
    if (key !== visualHistorySourceKey) {
      saveVisualScrollMemory();
      if (visualHistorySourceKey) {
        if (Object.keys(codexTranscriptQuestionDrafts).length)
          codexTranscriptQuestionDraftCache.set(
            visualHistorySourceKey, codexTranscriptQuestionDrafts,
          );
        else codexTranscriptQuestionDraftCache.delete(visualHistorySourceKey);
      }
      visualHistorySourceKey = key;
      historyRead?.abort();
      sessionScroll.setMemoryKey(key);
      resetVisualHistoryWindow();
      resetVisualTailFollow();
      resetVisualExpansionState();
      codexAppHistoryLoadedKey = "";
      codexAppHistoryLoadingKey = "";
      codexAppHistoryFailedKeys = new Set<string>();
      codexAppHistoryFailureKey = "";
      codexAppHistoryFailureText = "";
      codexAppHistoryFailureCount = 0;
      if (codexAppHistoryRetryTimer !== null) {
        clearTimeout(codexAppHistoryRetryTimer);
        codexAppHistoryRetryTimer = null;
      }
      codexDeferredVisualEvents.clear();
      codexHasDeferredVisualEvents = false;
      codexSeenEvents.clear();
      codexAppLiveTurnIds = new Set();
      codexAppStartedTurnIds = new Set();
      codexCompletedLiveItemIds = new Set();
      codexTurnLifecycleSeq += 1;
      codexTurnSourceEpoch += 1;
      codexTranscriptQuestionDrafts = codexTranscriptQuestionDraftCache.get(key) ?? {};
      codexQuestionBatchSubmitting = false;
      codexQuestionBatchIds = new Set();
      codexQuestionError = "";
      codexRespondingRequestIds = new Set();
      awaitingInput = codexRequests.some(
        request => !request.threadId || request.threadId === effectiveSessionId,
      );
      codexPendingTurnStartOptimisticId = null;
      codexOptimisticUserMessages = [];
      codexActiveTurnId = null;
      codexQueueDraining = false;
      // Hydrate the new owner's queue before clearing running state can
      // promote work. A live-to-live switch need not change liveCodexApp.
      const queueKey =
        agent === "codex" && !codexAppTransport
          ? codexQueueStorageKey()
          : undefined;
      if (queueKey) {
        restoreCodexQueue(queueKey);
      } else {
        codexQueueHydratedKey = "";
        codexQueuedMessages = [];
        codexQueueBlocked = false;
      }
      if (agent === "codex") {
        sending = false;
        sendError = "";
      }
      codexLiveDetectedModel = "";
      if (!codexAppHistorySourceActive) codexAppSessionKey = "";
      resetToCodexAppSession();
    }
  }

  /** ETag from the last /api/session response. Sent as If-None-Match on
   *  subsequent polls so the daemon can return 304 when the session file
   *  hasn't changed — skips body transfer, JSON.parse, and all downstream
   *  markdown/reactivity churn. */
  let lastEtag: string | null = null;
  let lastResponseBody: string | null = null;

  /** Apply a freshly-parsed session payload. Forces a new identity for the
   *  messages array so Svelte's reactivity always re-renders, and clears the
   *  composer once a pending send has landed in the JSONL. Shared by load()
   *  (event-driven immediate refresh) and the shared poller (periodic). */
  function applyParsedSession(next: NormalizedSession) {
    const messages =
      codexOptimisticUserMessages.length > 0
        ? withOptimisticUserMessageIntent(
            next.messages,
            codexOptimisticUserMessages,
          )
        : next.messages;
    session = { ...next, messages };
    preserveVisualHistoryScrollAnchor();
    if (codexOptimisticUserMessages.length > 0) {
      codexOptimisticUserMessages = codexOptimisticUserMessages.filter(
        (message) =>
          !hasCanonicalUserMessageMatchingOptimistic(next.messages, message),
      );
    }
    lastLoadedAt = Date.now();
    pollCount += 1;
    // If a send is in flight, watch for the message count to grow — that
    // means the agent has written at least the user-turn into the JSONL.
    if (pendingSinceLen !== null && session.messages.length > pendingSinceLen) {
      inputText = "";
      sending = false;
      pendingSinceLen = null;
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
    }
  }

  function applySessionPatch(update: BatchSessionPatch): void {
    if (!session) return;
    const { oldStart, oldEnd, messages } = update.patch;
    if (
      !Number.isInteger(oldStart) ||
      !Number.isInteger(oldEnd) ||
      oldStart < 0 ||
      oldEnd < oldStart ||
      oldEnd > session.messages.length ||
      !Array.isArray(messages)
    ) {
      return;
    }
    applyParsedSession({
      ...session,
      ...(update.session as Partial<NormalizedSession>),
      messages: applySessionMessagePatchToMessages(session.messages, {
        oldStart,
        oldEnd,
        messages,
      }) as NormalizedMessage[],
    });
  }

  async function loadCodexAppThreadHistory(): Promise<void> {
    const threadId = effectiveSessionId;
    const cwd = effectiveSessionCwd;
    if (!threadId || !cwd || !session) return;
    const targetThreadId = threadId;
    const targetCwd = cwd;
    const targetHistoryKey = codexAppHistoryKey(threadId, cwd);
    const invalidationSeqAtReadStart = codexAppHistoryInvalidationSeq;
    const messagesAtReadStart = session.messages;
    const request = codexAppTransport ? undefined : new AbortController();
    historyRead = request;
    const renderedMessagesAtReadStart = visualRenderWindow.messages.length;
    const historySnapshotCapturedDuringActiveTurn =
      sending || codexActiveTurnId !== null;
    const targetStillOwned = () => !request?.signal.aborted &&
      shouldApplyCodexAppHistoryResponse({
        sourceActive: codexAppHistoryFetchActive,
        requestedThreadId: targetThreadId,
        requestedCwd: targetCwd,
        currentThreadId: effectiveSessionId,
        currentCwd: effectiveSessionCwd,
      });
    const cursor =
      codexAppHistoryLoadedKey === targetHistoryKey
        ? codexAppHistoryNextCursor
        : null;
    const qs = new URLSearchParams({
      threadId,
      cwd,
      limit: String(CODEX_APP_HISTORY_TURNS_PAGE_SIZE),
    });
    if (cursor) qs.set("cursor", cursor);
    try {
      let body: CodexAppThreadPage | null;
      if (codexAppTransport) {
        body = await codexAppTransport.readThread({
          threadId,
          cwd,
          limit: CODEX_APP_HISTORY_TURNS_PAGE_SIZE,
          cursor,
        });
      } else {
        const res = await fetch(
          apiUrl(`/api/codex-app/thread?${qs.toString()}`, daemonId),
          { signal: request?.signal, priority: "high" },
        );
        const responseBody = (await res.json().catch(() => null)) as
          | (CodexAppThreadPage & { error?: string })
          | null;
        if (!res.ok) {
          throw new Error(responseBody?.error ?? `HTTP ${res.status}`);
        }
        body = responseBody;
      }
      if (!body?.thread || !session || !targetStillOwned()) return;
      if (typeof body.model === "string") {
        codexLiveDetectedModel = body.model;
        codexLiveNormalizeContext.model = body.model;
      }
      flushCodexDeltaPatches();
      const historyMessages = codexAppHistoryMessagesFromTurnPage(
        body.thread,
        codexLiveNormalizeContext,
        { seedToolScripts: !cursor && codexAppLiveTurnIds.size === 0 },
      ) as NormalizedMessage[];
      const threadStartedAt = codexAppThreadStartedAt(body.thread);
      const historyTurnIds = codexAppHistoryTurnIds(body.thread);
      // A turns page is not a superset of app-server notifications: it may be
      // stale just after completion and it omits notification-only rows such
      // as token checkpoints. Once this mounted surface has observed a turn
      // live, history may enrich that projection but must not delete from it.
      const preserveLiveProjection = codexAppLiveTurnIds.size > 0;
      const latestLiveTurnId = [...codexAppLiveTurnIds].at(-1);
      const historyMissingLiveTurn =
        !cursor &&
        !!latestLiveTurnId &&
        !historyTurnIds.has(latestLiveTurnId);
      if (historyMissingLiveTurn) {
        console.warn(
          "Codex app-server history omitted a live-observed turn; preserving the live projection",
          {
            threadId: targetThreadId,
            missingTurnId: latestLiveTurnId,
          },
        );
      }
      const mergedMessages = (
        cursor
          ? mergeCodexAppHistoryMessages(historyMessages, session.messages)
          : reconcileCodexAppHistoryMessages(
              historyMessages,
              session.messages,
              messagesAtReadStart,
              {
                historySnapshotCapturedDuringActiveTurn,
                preserveLiveProjection,
              },
            )
      ) as NormalizedMessage[];
      if (cursor && mergedMessages.length > messagesAtReadStart.length) {
        visualHistoryMinMessages = Math.min(
          mergedMessages.length,
          Math.max(
            visualHistoryMinMessages,
            renderedMessagesAtReadStart + VISUAL_HISTORY_MESSAGES_STEP,
          ),
        );
      }
      if (!sameMessageReferences(session.messages, mergedMessages)) {
        noteVisualTranscriptChangedFrom(0);
        session = {
          ...session,
          ...(threadStartedAt ? { startedAt: threadStartedAt } : {}),
          messages: mergedMessages,
        };
      } else if (threadStartedAt && session.startedAt !== threadStartedAt) {
        session = { ...session, startedAt: threadStartedAt };
      }
      codexAppHistoryLoadedKey =
        invalidationSeqAtReadStart === codexAppHistoryInvalidationSeq
          ? targetHistoryKey
          : "";
      codexDeferredVisualEvents.clear();
      codexHasDeferredVisualEvents = false;
      codexAppHistoryFailureKey = "";
      codexAppHistoryFailureText = "";
      codexAppHistoryFailureCount = 0;
      if (codexAppHistoryRetryTimer !== null) {
        clearTimeout(codexAppHistoryRetryTimer);
        codexAppHistoryRetryTimer = null;
      }
      if (codexAppHistoryFailedKeys.has(targetHistoryKey)) {
        const nextFailed = new Set(codexAppHistoryFailedKeys);
        nextFailed.delete(targetHistoryKey);
        codexAppHistoryFailedKeys = nextFailed;
      }
      codexAppHistoryNextCursor =
        typeof body.nextCursor === "string" && body.nextCursor
          ? body.nextCursor
          : null;
      preserveVisualHistoryScrollAnchor();
    } catch (e) {
      if (!targetStillOwned()) return;
      const failure = e instanceof Error ? e.message : String(e);
      codexAppHistoryFailureCount =
        codexAppHistoryFailureKey === targetHistoryKey
          ? codexAppHistoryFailureCount + 1
          : 1;
      codexAppHistoryFailureKey = targetHistoryKey;
      codexAppHistoryFailureText = codexAppHistoryFailureMessage(
        failure,
        session.messages.length > 0,
      );
      codexAppHistoryFailedKeys = new Set(codexAppHistoryFailedKeys).add(
        targetHistoryKey,
      );
      if (codexAppHistoryRetryTimer !== null) {
        clearTimeout(codexAppHistoryRetryTimer);
      }
      codexAppHistoryRetryTimer = setTimeout(() => {
        codexAppHistoryRetryTimer = null;
        if (
          targetHistoryKey !==
          codexAppHistoryKey(effectiveSessionId, effectiveSessionCwd)
        ) {
          return;
        }
        if (codexAppHistoryFetchActive) {
          retryCodexAppThreadHistory();
        } else {
          const nextFailed = new Set(codexAppHistoryFailedKeys);
          nextFailed.delete(targetHistoryKey);
          codexAppHistoryFailedKeys = nextFailed;
        }
      }, codexAppHistoryRetryDelayMs(codexAppHistoryFailureCount, failure));
      console.warn("Codex app-server conversation history load failed", {
        threadId: targetThreadId,
        error: failure,
        retryAttempt: codexAppHistoryFailureCount,
      });
      preserveVisualHistoryScrollAnchor();
    } finally {
      if (historyRead === request) historyRead = undefined;
    }
  }

  function retryCodexAppThreadHistory(): void {
    const key = codexAppHistoryKey(effectiveSessionId, effectiveSessionCwd);
    if (!key || codexAppHistoryLoadingKey === key) return;
    if (codexAppHistoryRetryTimer !== null) {
      clearTimeout(codexAppHistoryRetryTimer);
      codexAppHistoryRetryTimer = null;
    }
    const nextFailed = new Set(codexAppHistoryFailedKeys);
    nextFailed.delete(key);
    codexAppHistoryFailedKeys = nextFailed;
    codexAppHistoryLoadingKey = key;
    visualHistoryRequestInFlight = true;
    void loadCodexAppThreadHistory().finally(() => {
      visualHistoryRequestInFlight = false;
      if (codexAppHistoryLoadingKey === key) codexAppHistoryLoadingKey = "";
    });
  }

  function invalidateCodexAppHistoryForReconciliation(): void {
    const key = codexAppHistoryKey(effectiveSessionId, effectiveSessionCwd);
    if (!key) return;
    codexAppHistoryInvalidationSeq += 1;
    codexAppHistoryLoadedKey = "";
    if (codexAppHistoryFailedKeys.has(key)) {
      const nextFailed = new Set(codexAppHistoryFailedKeys);
      nextFailed.delete(key);
      codexAppHistoryFailedKeys = nextFailed;
    }
  }

  async function load() {
    if (sessionMessageSource.kind !== "transcript") return;
    if (loading) return;
    if (ollamaStreamingIdx !== null) return;
    loading = true;
    error = "";
    try {
      await requestSessionPollNow({ daemonId });
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      loading = false;
    }
  }

  // An indexed user prompt alone says nothing about the recent answer.
  // Read a text excerpt independently of the full poll. Never merge
  // this partial window into history or let it take ownership of live data.
  let coldPreview: ReturnType<typeof sessionScrollPreview> | undefined;
  function watchColdPreview(node: HTMLElement, url: string) {
    let request: AbortController | undefined;
    let stop: (() => void) | undefined;
    function cancel() {
      request?.abort();
      request = undefined;
    }
    function update(next: string) {
      stop?.();
      cancel();
      coldPreview = undefined;
      if (!next) return;
      stop = observePreviewRange(node, near => {
        // Keep the last bounded excerpt on a return trip until the
        // fresh read arrives. Changing sources always drops it above.
        if (!near) return cancel();
        if (request) return;
        request = new AbortController();
        loadColdPreview(next, request.signal);
      });
    }
    update(url);
    return { update, destroy() { stop?.(); request?.abort(); } };
  }

  function loadColdPreview(url: string, signal: AbortSignal) {
    void fetch(url, { signal, priority: "low" })
      .then(async response => {
        if (!response.ok) {
          if (!signal.aborted) coldPreview = undefined;
          return;
        }
        const messages = await response.json();
        if (signal.aborted || !Array.isArray(messages)) return;
        const excerpt = sessionScrollPreview(messages);
        coldPreview = excerpt.prompt || excerpt.reply ? excerpt : undefined;
      })
      .catch(error => {
        if (!signal.aborted) console.warn("Session preview unavailable", error);
      });
  }

  async function loadSessionFileStats(source: string, key: string) {
    try {
      const qs = new URLSearchParams({ source });
      const res = await fetch(
        apiUrl(`/api/session/stats?${qs.toString()}`, daemonId),
      );
      const body = (await res.json().catch(() => null)) as {
        fileSizeBytes?: unknown;
        lineCount?: unknown;
        model?: unknown;
        pricingUsage?: unknown;
        pricingUsageExact?: unknown;
      } | null;
      if (!res.ok || sessionStatsKey !== key) return;
      measuredFileSizeBytes =
        typeof body?.fileSizeBytes === "number"
          ? body.fileSizeBytes
          : undefined;
      sessionLineCount =
        typeof body?.lineCount === "number" ? body.lineCount : undefined;
      measuredPricingModel =
        typeof body?.model === "string" ? body.model : undefined;
      measuredPricingUsage =
        body?.pricingUsageExact === true && Array.isArray(body.pricingUsage)
          ? (body.pricingUsage as SessionTokenUsageSegment[])
          : undefined;
    } catch {
      // The cheap stat supplied by /api/repos remains useful even when the
      // optional exact row count cannot be read.
    }
  }

  async function refreshInflight() {
    if (!session?.sessionId) return;
    try {
      const res = await fetch(
        `/api/active-sends?sessionId=${encodeURIComponent(session.sessionId)}`,
      );
      if (!res.ok) return;
      inflight = (await res.json()) as InflightRec[];
    } catch {
      // best-effort indicator; ignore network blips
    }
  }

  async function cancelInflight(id: string) {
    try {
      await fetch(
        apiUrl(`/api/active-sends/${encodeURIComponent(id)}`, daemonId),
        {
          method: "DELETE",
        },
      );
    } finally {
      void refreshInflight();
    }
  }

  async function cancelAllInflight() {
    const ids = inflight.map((r) => r.id);
    await Promise.allSettled(
      ids.map((id) =>
        fetch(apiUrl(`/api/active-sends/${encodeURIComponent(id)}`, daemonId), {
          method: "DELETE",
        }),
      ),
    );
    void refreshInflight();
  }

  /** Active AbortController for an in-flight /api/ollama/chat stream.
   *  Set in sendOllamaMessage on POST start, cleared on completion or
   *  abort. The Stop button calls `.abort()`. */
  let ollamaAbort: AbortController | null = null;
  /** Streaming assistant bubble's index in session.messages while a
   *  response is arriving. Lets each SSE chunk append to the right
   *  bubble. Cleared on `done` or abort. */
  let ollamaStreamingIdx: number | null = null;
  let unsubscribeCodexEvents: (() => void) | null = null;
  let codexEventSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let codexEventSettleStartedAt: number | null = null;
  const codexEventSettleMethods = new Set<string>();
  let codexEventsThreadId: string | null = null;
  let codexEventStreamState: CodexEventStreamState | "closed" = "closed";
  let codexActiveTurnId: string | null = null;
  let codexRequests: CodexAppEvent[] = [];
  let codexPendingTranscriptQuestions: NormalizedBlock[] = [];
  let codexPendingQuestionCount = 0;
  let codexRequestDrafts: Record<string, Record<string, string>> = {};
  let codexQueuedMessages: CodexQueuedMessage<ImageInlineAttachment>[] = [];
  let codexQueueDraining = false;
  let codexQueueBlocked = false;
  let codexQueueExpanded = false;
  let codexQuestionsExpanded = false;
  let codexSubagentsExpanded = false;
  let codexSubagents: VisualSubagentMeta[] = [];
  let codexActiveSubagents: VisualSubagentMeta[] = [];
  const trackSessionSubagents = createVisualSubagentTracker();
  let codexGoalExpanded = false;
  let codexPlanExpanded = false;
  let codexWarningsExpanded = false;
  let composerWarnings: string[] = [];
  let editingCodexQueueId: string | null = null;
  let editingCodexQueueDraft: {
    text: string;
    attachments: ImageInlineAttachment[];
  } | null = null;
  let draggingCodexQueueId: string | null = null;
  let codexQueueDropBeforeId: string | null = null;
  let codexQueueDropAtEnd = false;
  let codexGoalBusy = false;
  let codexGoalEditing = false;
  let codexGoalDraft = "";
  let codexGoalLoadKey = "";
  let codexQueueHydratedKey = "";
  let codexModels: CodexModelInfo[] = [];
  let codexModelsAwaitingRestart: string[] = [];
  let codexModelsLoadingKey = "";
  let codexModelsLoading = false;
  let codexModelsError = "";
  let codexLiveDetectedModel = "";
  let codexModelResolutionKey = "";
  let codexPendingDeltaPatches: VisualTranscriptDeltaPatch<NormalizedBlock>[] =
    [];
  let codexLiveNormalizeContext: CodexLiveNormalizeContext = {
    toolNames: new Map(),
    toolInputs: new Map(),
  };
  let codexDeltaFlushFrame: number | null = null;
  let codexDeltaFlushTimer: ReturnType<typeof setTimeout> | null = null;
  const CODEX_SETTINGS_KEY = "supergit:codexApp:turnSettings";
  const CODEX_QUEUE_KEY_PREFIX = "supergit:codexApp:queue:";
  // The daemon gives app-server RPCs 30 s; leave enough transport margin for
  // its structured timeout response before the browser frees the connection.
  const CODEX_TURN_REQUEST_TIMEOUT_MS = 35_000;
  const codexSavedSettings = readCodexSettings();
  // The transcript can still show the last turn's model after a successful
  // explicit resume. Use the launch model until the next model is detected.
  let codexModelAtLaunch: {
    id: string;
    source: string;
    model: string;
    recordedModel: string;
  } | undefined;
  $: codexDetectedModel =
    agent === "codex" ? codexLiveDetectedModel || model || "" : "";
  $: if (
    codexModelAtLaunch &&
    (mode !== "terminal" ||
      source !== codexModelAtLaunch.source ||
      (codexDetectedModel && codexDetectedModel !== codexModelAtLaunch.recordedModel))
  ) codexModelAtLaunch = undefined;
  $: codexTerminalModel = codexModelAtLaunch?.model ?? codexDetectedModel;
  let codexModel = resolveCodexSessionModel({
    overrideModel: mode === "terminal" ? codexResumeModel : codexModelOverride,
    detectedModel: model,
    savedModel: codexSavedSettings.model,
  });
  let codexSandbox =
    codexSandboxOverride ?? codexSavedSettings.sandbox ?? "workspaceWrite";
  let codexReviewer = codexReviewerOverride ?? codexSavedSettings.reviewer ?? "";
  let codexApproval =
    codexApprovalOverride ?? codexSavedSettings.approval ?? "on-request";
  let codexEffort = codexEffortOverride ?? codexSavedSettings.effort ?? "";
  let codexServiceTier =
    codexServiceTierOverride ?? codexSavedSettings.serviceTier ?? "";
  let codexSummary =
    codexSummaryOverride ?? codexSavedSettings.summary ?? "auto";
  const codexSeenEvents = new Set<string>();
  const codexUnhandledEventMethods = new Set<string>();

  $: {
    const key = JSON.stringify([
      mode,
      codexResumeModel,
      codexModelOverride,
      codexDetectedModel,
      codexTerminalModel,
      codexSavedSettings.model,
    ]);
    if (key !== codexModelResolutionKey) {
      codexModelResolutionKey = key;
      codexModel = resolveCodexSessionModel({
        overrideModel: mode === "terminal" ? codexResumeModel : codexModelOverride,
        detectedModel: mode === "terminal" ? codexTerminalModel : codexDetectedModel,
        savedModel: codexSavedSettings.model,
      });
    }
  }

  $: liveCodexApp = agent === "codex" && isLiveCodexAppSource(source);
  $: codexVisualAppSurface =
    liveCodexApp && visualAppEnabled && !visualAppStopped && !attachTermId && transcriptSurface === "read" && mode === "read";
  $: codexAppLiveSurfaceActive = shouldRunCodexAppLiveSurface({
    visualAppSurface: codexVisualAppSurface,
    mode,
    nearViewport: columnNearViewport,
  });
  $: codexAppLiveStateActive = shouldSubscribeCodexAppLiveState({
    visualAppSurface: codexVisualAppSurface,
    mode,
  });
  $: codexAppHistorySourceActive = shouldUseCodexAppHistorySource({
    liveSurfaceActive: liveCodexApp && transcriptSurface === "read" && mode === "read" && (codexVisualAppSurface || (visualAppStopped && !transcriptSource)),
    transcriptSource,
  });
  $: codexAppHistoryFetchActive =
    codexAppHistorySourceActive && columnNearViewport;
  // An offscreen response is already rejected by targetStillOwned. Release
  // the HTTP slot immediately, keeping the event subscription and deltas.
  $: if (!codexAppHistoryFetchActive) historyRead?.abort();
  $: waitingForLiveHistory = codexAppHistorySourceActive &&
    !session?.messages.length && !codexAppHistoryLoadedKey && !codexAppHistoryFailureText;
  $: if (codexAppLiveSurfaceActive && codexHasDeferredVisualEvents) {
    // Run after this visibility flush: synchronous replay mutates session
    // behind already-evaluated derived messages in Svelte's legacy graph.
    queueMicrotask(() => {
      if (codexAppLiveSurfaceActive && codexHasDeferredVisualEvents) {
        catchUpDeferredCodexVisualEvents();
      }
    });
  }
  $: sessionFileSource = liveCodexApp ? (transcriptSource ?? "") : source;
  $: sessionMessageSource = resolveSessionMessageSource({
    agent,
    source,
    transcriptSource,
    liveAppSurface: codexAppHistorySourceActive,
  });
  $: titleStorageSource = sessionFileSource || source;
  $: shouldPollTranscript =
    sessionMessageSource.kind === "transcript" && !transcriptSessionOverride;
  // Sample the already buffered reply when a live column enters the
  // reveal margin. Do not project deltas on every offscreen update.
  let passingReply = "";
  $: passingReply =
    sessionElementIntersecting && !renderReadBody && codexAppHistorySourceActive &&
      codexHasDeferredVisualEvents
      ? codexDeferredVisualEvents.previewAgentText(codexCompletedLiveItemIds)
      : "";
  $: coldPreviewUrl =
    !session && (mode === "read" || !indexedLastUserMessage) && !terminalMounted && !renderOnly &&
      (agent === "claude" || agent === "codex") &&
      shouldPollTranscript && sessionMessageSource.kind === "transcript" && sessionMessageSource.source
      ? apiUrl(`/api/session/preview?${new URLSearchParams({ source: sessionMessageSource.source })}`, daemonId)
      : "";
  $: {
    const statsSource = renderOnly
      ? ""
      : sessionMessageSource.kind === "transcript"
        ? sessionMessageSource.source
        : sessionFileSource;
    const key = visibleSessionRequestKey(
      statsSource,
      daemonId,
      columnNearViewport && !waitingForLiveHistory,
      sessionStatsRefreshSeq,
    );
    if (key && key !== sessionStatsKey) {
      sessionStatsKey = key;
      sessionLineCount = undefined;
      measuredFileSizeBytes = undefined;
      measuredPricingModel = undefined;
      measuredPricingUsage = undefined;
      void loadSessionFileStats(statsSource, key);
    } else if (!statsSource) {
      sessionStatsKey = "";
      sessionLineCount = undefined;
      measuredFileSizeBytes = undefined;
      measuredPricingModel = undefined;
      measuredPricingUsage = undefined;
    }
  }
  let appliedTranscriptSessionOverride: NormalizedSession | undefined;
  $: {
    if (
      shouldApplyTranscriptSessionOverride(
        appliedTranscriptSessionOverride,
        transcriptSessionOverride,
      )
    ) {
      appliedTranscriptSessionOverride = transcriptSessionOverride;
      applyParsedSession(transcriptSessionOverride);
    } else if (!transcriptSessionOverride) {
      appliedTranscriptSessionOverride = undefined;
    }
  }
  $: effectiveSessionId = resumeSessionId ?? session?.sessionId;
  $: effectiveSessionCwd = session?.cwd || wtPath;
  $: codexRunning = codexAppLiveStateActive && (sending || !!codexActiveTurnId);
  $: codexWorking = codexVisibleWorking(codexRunning, awaitingInput);
  $: codexVisualAppCanStop =
    codexVisualAppSurface && (codexRunning || !!onStopVisualApp);
  $: visualTranscriptActive = liveCodexApp ? codexWorking : sending;
  $: effectiveLastActivityIso = activity.latest;
  $: sessionTokenCost =
    measuredPricingUsage?.length || (pricingUsageExact && pricingUsage?.length)
      ? estimateSessionTokenCost(
          measuredPricingUsage ?? pricingUsage ?? [],
          measuredPricingModel ?? model,
          {
            modelsDev: modelsDevPricing,
          },
        )
      : undefined;

  let reportedWorking: boolean | undefined;
  let reportedAwaiting: boolean | undefined;
  $: {
    const nextWorking =
      mode === "terminal"
        ? working && !awaitingInput
        : liveCodexApp
          ? codexWorking
          : inflight.length > 0;
    const nextAwaiting = (mode === "terminal" || codexAppLiveStateActive) && awaitingInput;
    if (reportedWorking !== nextWorking) {
      reportedWorking = nextWorking;
      onWorkingChange(nextWorking);
    }
    if (reportedAwaiting !== nextAwaiting) {
      reportedAwaiting = nextAwaiting;
      onAwaitingChange(nextAwaiting);
    }
  }

  $: if (
    liveCodexApp &&
    resumeSessionId &&
    (!session ||
      session.sessionId !== resumeSessionId ||
      (codexAppHistorySourceActive &&
        codexAppSessionKey !== codexAppHistoryKey(resumeSessionId, wtPath)))
  ) {
    answeredAsyncQuestionIds = new Set();
    session = {
      agent,
      cwd: wtPath,
      sessionId: resumeSessionId,
      messages: [],
    };
    codexAppSessionKey = codexAppHistorySourceActive
      ? codexAppHistoryKey(resumeSessionId, wtPath)
      : "";
  }

  $: if (
    shouldLoadCodexAppThreadHistory({
      visualAppSurface: codexAppHistoryFetchActive,
      threadId: effectiveSessionId,
      cwd: effectiveSessionCwd,
      hasSession: !!session,
      loadedHistoryKey: codexAppHistoryLoadedKey,
      loadingHistoryKey: codexAppHistoryLoadingKey,
      failedHistoryKeys: codexAppHistoryFailedKeys,
    })
  ) {
    const key = codexAppHistoryKey(effectiveSessionId, effectiveSessionCwd);
    codexAppHistoryLoadingKey = key;
    void loadCodexAppThreadHistory().finally(() => {
      if (codexAppHistoryLoadingKey === key) codexAppHistoryLoadingKey = "";
    });
  }

  $: {
    const key =
      codexAppHistorySourceActive && effectiveSessionId && effectiveSessionCwd
        ? `${effectiveSessionId}\0${effectiveSessionCwd}`
        : "";
    if (!codexAppTransport && key && key !== codexGoalLoadKey) {
      codexGoalLoadKey = key;
      void loadCodexGoal();
    } else if (!key) {
      codexGoalLoadKey = "";
    }
  }

  $: if (liveCodexApp && !codexAppTransport) {
    const key = codexQueueStorageKey();
    if (key) restoreCodexQueue(key);
  }

  $: if (liveCodexApp && !codexAppTransport && codexQueueHydratedKey) {
    codexQueuedMessages;
    persistCodexQueue();
  }

  function readCodexSettings(): {
    model?: string;
    sandbox?: string;
    approval?: string;
    reviewer?: string;
    effort?: string;
    serviceTier?: string;
    summary?: string;
  } {
    try {
      const raw = getDaemonKV().getItem(CODEX_SETTINGS_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      return {
        model: typeof parsed.model === "string" ? parsed.model : undefined,
        sandbox:
          typeof parsed.sandbox === "string" ? parsed.sandbox : undefined,
        approval:
          typeof parsed.approval === "string" ? parsed.approval : undefined,
        reviewer: parsed.reviewer === "user" || parsed.reviewer === "auto_review" ? parsed.reviewer : undefined,
        effort: typeof parsed.effort === "string" ? parsed.effort : undefined,
        serviceTier:
          typeof parsed.serviceTier === "string"
            ? parsed.serviceTier
            : undefined,
        summary:
          typeof parsed.summary === "string" ? parsed.summary : undefined,
      };
    } catch {
      return {};
    }
  }

  function persistCodexSettings(): void {
    getDaemonKV().setItem(
      CODEX_SETTINGS_KEY,
      JSON.stringify({
        model: codexModel,
        sandbox: codexSandbox,
        approval: codexApproval,
        reviewer: codexReviewer,
        effort: codexEffort,
        serviceTier: codexServiceTier,
        summary: codexSummary,
      }),
    );
  }

  function codexQueueStorageKey(): string | undefined {
    const id = effectiveSessionId;
    return id ? `${CODEX_QUEUE_KEY_PREFIX}${id}` : undefined;
  }

  function readCodexQueue(
    key: string,
  ): CodexQueuedMessage<ImageInlineAttachment>[] {
    try {
      return parseCodexQueue<ImageInlineAttachment>(getDaemonKV().getItem(key));
    } catch {
      return [];
    }
  }

  function restoreCodexQueue(key: string): void {
    if (codexQueueHydratedKey === key) return;
    codexQueueHydratedKey = key;
    codexQueuedMessages = readCodexQueue(key);
    codexQueueBlocked = false;
    cancelEditCodexQueuedMessage();
  }

  function persistCodexQueue(): void {
    const key = codexQueueStorageKey();
    if (!key || codexQueueHydratedKey !== key) return;
    getDaemonKV().setItem(key, JSON.stringify(codexQueuedMessages));
  }

  function pickCodexModel(value: string): void {
    codexModel = value;
    persistCodexSettings();
    onSetCodexModel(value);
  }
  function pickCodexSandbox(value: string): void {
    codexSandbox = value;
    persistCodexSettings();
    onSetCodexSandbox(value);
  }
  function pickCodexReviewer(value: string): void {
    codexReviewer = value;
    persistCodexSettings();
    onSetCodexReviewer(value);
  }
  function pickCodexApproval(value: string): void {
    codexApproval = value;
    persistCodexSettings();
    onSetCodexApproval(value);
  }
  function pickCodexEffort(value: string): void {
    codexEffort = value;
    persistCodexSettings();
    onSetCodexEffort(value);
  }
  function pickCodexServiceTier(value: string): void {
    codexServiceTier = value;
    persistCodexSettings();
    onSetCodexServiceTier(value);
  }
  function pickCodexSummary(value: string): void {
    codexSummary = value;
    persistCodexSettings();
    onSetCodexSummary(value);
  }

  function codexTerminalConfigFlags(): string[] {
    const flags: string[] = [];
    if (codexReviewer) flags.push("-c", `approvals_reviewer=${JSON.stringify(codexReviewer)}`);
    if (codexEffort) {
      flags.push("-c", `model_reasoning_effort=${JSON.stringify(codexEffort)}`);
    }
    if (codexServiceTier) {
      flags.push("-c", `service_tier=${JSON.stringify(codexServiceTier)}`);
    }
    return flags;
  }

  $: codexUsesAppModelCatalog = mode === "read" &&
    (codexVisualAppSurface || sessionResumeTarget === "visual");
  $: codexSettings = codexAgentSettings({
    terminal: mode === "terminal",
    models: codexModels,
    modelsAwaitingRestart: codexUsesAppModelCatalog ? codexModelsAwaitingRestart : [],
    detectedModel: codexDetectedModel,
    currentModel: codexModel,
    modelsLoading: codexModelsLoading,
    modelsError: codexModelsError,
    currentEffort: codexEffort,
    currentServiceTier: codexServiceTier,
    currentSummary: codexSummary,
    currentSandbox: codexSandbox,
    currentApproval: codexApproval,
    currentReviewer: codexReviewer,
    onPickReviewer: pickCodexReviewer,
    onPickModel: pickCodexModel,
    onPickEffort: pickCodexEffort,
    onPickServiceTier: pickCodexServiceTier,
    onPickSummary: pickCodexSummary,
    onPickSandbox: pickCodexSandbox,
    onPickApproval: pickCodexApproval,
  });
  async function loadCodexModels(cwd: string): Promise<void> {
    const surface = codexUsesAppModelCatalog ? "app-server" : "terminal";
    const key = cwd ? codexModelsCacheKey(daemonId, cwd, surface) : "";
    if (!cwd || codexModelsLoadingKey === key) return;
    codexModelsLoading = true;
    codexModelsLoadingKey = key;
    codexModelsError = "";
    try {
      const result = await loadSharedCodexModels(daemonId, cwd, surface);
      if (codexModelsLoadingKey !== key) return;
      codexModels = result.models;
      codexModelsAwaitingRestart = result.modelsAwaitingRestart;
      codexModelsError = result.error;
    } finally {
      if (codexModelsLoadingKey === key) {
        codexModelsLoadingKey = "";
        codexModelsLoading = false;
      }
    }
  }

  async function sendOllamaMessage(): Promise<void> {
    const text = inputText.trim();
    const attachments = [...composerAttachments];
    if ((!text && attachments.length === 0) || sending || !session?.sessionId) {
      return;
    }
    sending = true;
    sendError = "";
    // Optimistic local update: drop the user turn + an empty
    // assistant bubble into the rendered list immediately so the
    // chat feels responsive while the daemon's first byte is still
    // in flight.
    const optimisticUser: NormalizedMessage = {
      role: "user",
      blocks: [
        ...attachments.map(
          (attachment): NormalizedBlock => ({
            type: "media",
            mediaKind: "image",
            path: attachment.path,
            title: inlineAttachmentLabel(attachment),
            alt: inlineAttachmentLabel(attachment),
            mimeType: attachment.mimeType,
            hasAlpha: attachment.hasAlpha,
          }),
        ),
        ...(text ? [{ type: "text" as const, text }] : []),
      ],
      timestamp: new Date().toISOString(),
    };
    const optimisticAssistant: NormalizedMessage = {
      role: "assistant",
      blocks: [{ type: "text", text: "" }],
      timestamp: new Date().toISOString(),
      author: model,
    };
    if (session) {
      session.messages = [
        ...session.messages,
        optimisticUser,
        optimisticAssistant,
      ];
      ollamaStreamingIdx = session.messages.length - 1;
    }
    inputText = "";
    composerAttachments = [];
    openComposerAttachmentIndex = null;
    const ac = new AbortController();
    ollamaAbort = ac;
    try {
      const res = await fetch(apiUrl("/api/ollama/chat"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          termId: session.sessionId,
          content: text,
          attachments: attachments.map((attachment) => ({
            path: attachment.path,
            title: inlineAttachmentLabel(attachment),
            mimeType: attachment.mimeType,
            hasAlpha: attachment.hasAlpha,
          })),
        }),
        signal: ac.signal,
      });
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      // SSE-frame parser: events look like
      //   event: chunk\ndata: {...}\n\n
      // Frames are delimited by a blank line. We buffer until we have
      // a complete frame, parse, then continue.
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let frameEnd: number;
        while ((frameEnd = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, frameEnd);
          buf = buf.slice(frameEnd + 2);
          let event = "message";
          let dataLine = "";
          for (const line of frame.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
          }
          if (!dataLine) continue;
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(dataLine) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (event === "chunk" && typeof payload.delta === "string") {
            applyOllamaChunk(payload.delta);
          } else if (event === "error") {
            const msg =
              typeof payload.message === "string"
                ? payload.message
                : "stream error";
            sendError = msg;
          } else if (event === "done") {
            // Stream finished cleanly. Stop here; the outer reader
            // loop sees `done` on the next read.
          }
        }
      }
    } catch (e) {
      if ((e as { name?: string })?.name === "AbortError") {
        // Stopped by user — leave the partial bubble in place; the
        // daemon will have persisted it with `partial: true`.
      } else {
        sendError = e instanceof Error ? e.message : String(e);
      }
    } finally {
      sending = false;
      ollamaAbort = null;
      ollamaStreamingIdx = null;
      // Re-sync from disk so timestamps and any daemon-side
      // normalization replace the optimistic local entries.
      void load();
    }
  }

  function applyOllamaChunk(delta: string): void {
    if (ollamaStreamingIdx === null || !session) return;
    const idx = ollamaStreamingIdx;
    const msg = session.messages[idx];
    if (!msg) return;
    const block = msg.blocks[0];
    if (!block || block.type !== "text") return;
    const messages = [...session.messages];
    messages[idx] = {
      ...msg,
      blocks: [{ ...block, text: (block.text ?? "") + delta }],
    };
    session = { ...session, messages };
  }

  function stopOllamaStream(): void {
    ollamaAbort?.abort();
  }

  function codexStringParam(
    obj: Record<string, unknown> | undefined,
    key: string,
  ): string | undefined {
    const value = obj?.[key];
    return typeof value === "string" && value.trim() ? value : undefined;
  }

  function codexObjectParam(
    obj: Record<string, unknown> | undefined,
    key: string,
  ): Record<string, unknown> | undefined {
    const value = obj?.[key];
    return value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : undefined;
  }

  function mediaKindFromEvidence(
    type: string | undefined,
    mimeType: string | undefined,
    source: string | undefined,
  ): "image" | "file" | "artifact" {
    const t = type?.toLowerCase() ?? "";
    const mime = mimeType?.toLowerCase() ?? "";
    const src = source?.toLowerCase() ?? "";
    if (
      t.includes("image") ||
      mime.startsWith("image/") ||
      /\.(png|jpe?g|gif|webp|svg|bmp|avif)(?:$|[?#])/i.test(src)
    ) {
      return "image";
    }
    return src || mime ? "file" : "artifact";
  }

  function codexMediaBlockFromParams(
    method: string,
    params: Record<string, unknown>,
  ): NormalizedBlock | null {
    const source =
      codexObjectParam(params, "source") ??
      codexObjectParam(params, "image_url") ??
      codexObjectParam(params, "output_image") ??
      codexObjectParam(params, "file");
    const container = source ?? params;
    const type =
      codexStringParam(params, "type") ??
      codexStringParam(container, "type") ??
      method;
    const path =
      codexStringParam(params, "path") ??
      codexStringParam(params, "file_path") ??
      codexStringParam(params, "filePath") ??
      codexStringParam(container, "path") ??
      codexStringParam(container, "file_path") ??
      codexStringParam(container, "filePath");
    const url =
      codexStringParam(params, "url") ??
      codexStringParam(params, "image_url") ??
      codexStringParam(container, "url") ??
      codexStringParam(container, "image_url");
    const mimeType =
      codexStringParam(params, "mime_type") ??
      codexStringParam(params, "mimeType") ??
      codexStringParam(params, "media_type") ??
      codexStringParam(container, "mime_type") ??
      codexStringParam(container, "mimeType") ??
      codexStringParam(container, "media_type");
    const sourceRef = path ?? url;
    const kind = mediaKindFromEvidence(type, mimeType, sourceRef);
    const methodLooksRelevant = /(?:image|media|artifact|file)$/i.test(method);
    const hasImageEvidence =
      kind === "image" ||
      type.toLowerCase().includes("image") ||
      (mimeType?.toLowerCase().startsWith("image/") ?? false);
    if (!hasImageEvidence && !methodLooksRelevant) return null;
    if (!sourceRef && !mimeType) return null;

    const title =
      codexStringParam(params, "title") ??
      codexStringParam(params, "name") ??
      codexStringParam(params, "filename") ??
      codexStringParam(container, "title") ??
      codexStringParam(container, "name") ??
      codexStringParam(container, "filename") ??
      (kind === "image" ? "Image" : "Artifact");
    const alt =
      codexStringParam(params, "alt") ??
      codexStringParam(params, "alt_text") ??
      codexStringParam(container, "alt") ??
      codexStringParam(container, "alt_text") ??
      title;
    return {
      type: "media",
      mediaKind: kind,
      mimeType,
      path,
      url,
      title,
      alt,
    };
  }

  function logUnhandledCodexEvent(event: CodexAppEvent): void {
    if (codexUnhandledEventMethods.has(event.method)) return;
    codexUnhandledEventMethods.add(event.method);
    console.warn("supergit: unhandled Codex app-server event", {
      method: event.method,
      kind: event.kind,
      paramKeys: Object.keys(event.params ?? {}),
    });
  }

  function openCodexEventStream(threadId: string): void {
    if (unsubscribeCodexEvents && codexEventsThreadId === threadId) return;
    closeCodexEventStream();
    codexLiveNormalizeContext = {
      toolNames: new Map(),
      toolInputs: new Map(),
      model: codexLiveDetectedModel || codexModel || undefined,
    };
    codexEventsThreadId = threadId;
    codexEventStreamState = "connecting";
    const subscriber = {
      batchItems: true,
      onState: (state) => {
        const previousState = codexEventStreamState;
        codexEventStreamState = state;
        if (
          codexEventStreamRequiresHistoryReconciliation(previousState, state)
        ) {
          codexDeferredVisualEvents.clear();
          codexHasDeferredVisualEvents = false;
          invalidateCodexAppHistoryForReconciliation();
        }
      },
      onEvent: (event) => {
        const deliveryMode = codexAppEventDeliveryMode({
          liveStateActive: codexAppLiveStateActive,
          liveSurfaceActive: codexAppLiveSurfaceActive,
          subscribedThreadId: threadId,
          eventThreadId: event.threadId,
          currentThreadId: effectiveSessionId,
        });
        if (deliveryMode === "ignore") return;
        codexEventStreamState = "live";
        if (deliveryMode === "state-only") {
          applyCodexEventStateOnly(event);
          const projectionAction = codexOffscreenProjectionAction(event);
          if (projectionAction === "defer") {
            codexDeferredVisualEvents.push(event);
            // The first event in the reveal margin may have been a tool.
            // Fill the empty preview once when text arrives, without
            // rerendering the passing row for every subsequent token.
            if (sessionElementIntersecting && !renderReadBody &&
                !passingReply && event.method === "item/agentMessage/delta") {
              passingReply = codexDeferredVisualEvents.previewAgentText(codexCompletedLiveItemIds);
            }
            if (!codexHasDeferredVisualEvents) {
              codexHasDeferredVisualEvents = true;
            }
          } else {
            // Commit any remaining partial output before closing this turn.
            if (event.method === "turn/completed") catchUpDeferredCodexVisualEvents();
            applyCodexEvent(event, true);
          }
          return;
        }
        const startedAt = performance.now();
        time("codex-event.sync", () =>
          time(codexEventTimingName(event.method), () =>
            applyCodexEvent(event),
          ),
        );
        scheduleCodexEventSettleTiming(event.method, startedAt);
      },
    } satisfies Parameters<typeof subscribeCodexEvents>[2];
    unsubscribeCodexEvents = codexAppTransport
      ? codexAppTransport.subscribe(threadId, subscriber)
      : subscribeCodexEvents(daemonId, threadId, subscriber);
  }

  function catchUpDeferredCodexVisualEvents(): void {
    const threadId = effectiveSessionId;
    if (!codexHasDeferredVisualEvents || !threadId) return;
    const replay = codexDeferredVisualEvents.drain();
    codexHasDeferredVisualEvents = false;
    if (!replay.complete) {
      const historyKey = codexAppHistoryKey(threadId, effectiveSessionCwd);
      codexAppHistoryLoadedKey = "";
      if (codexAppHistoryFailedKeys.has(historyKey)) {
        const nextFailed = new Set(codexAppHistoryFailedKeys);
        nextFailed.delete(historyKey);
        codexAppHistoryFailedKeys = nextFailed;
      }
      return;
    }
    time("codex-event.offscreen-catchup", () => {
      for (const event of replay.events) applyCodexEvent(event, true);
      flushCodexDeltaPatches();
    });
  }

  function codexEventTimingName(method: string): string {
    return `codex-event.sync.${method.replace(/[^a-zA-Z0-9]+/g, "-")}`;
  }

  function scheduleCodexEventSettleTiming(
    method: string,
    startedAt: number,
  ): void {
    codexEventSettleStartedAt = Math.min(
      codexEventSettleStartedAt ?? startedAt,
      startedAt,
    );
    codexEventSettleMethods.add(method);
    if (codexEventSettleTimer !== null) return;
    codexEventSettleTimer = setTimeout(() => {
      codexEventSettleTimer = null;
      const batchStartedAt = codexEventSettleStartedAt;
      codexEventSettleStartedAt = null;
      const methods = [...codexEventSettleMethods];
      codexEventSettleMethods.clear();
      if (batchStartedAt === null) return;
      const elapsed = performance.now() - batchStartedAt;
      record("codex-event.settle", elapsed);
      if (elapsed < 16) return;
      for (const eventMethod of methods) {
        record(
          `codex-event.settle.${eventMethod.replace(/[^a-zA-Z0-9]+/g, "-")}`,
          elapsed,
        );
      }
    }, 0);
  }

  function closeCodexEventStream(): void {
    discardCodexDeltaPatches();
    codexDeferredVisualEvents.clear();
    codexHasDeferredVisualEvents = false;
    unsubscribeCodexEvents?.();
    unsubscribeCodexEvents = null;
    codexEventsThreadId = null;
    codexEventStreamState = "closed";
    codexRecoverableIssue = null;
    codexLiveNormalizeContext = { toolNames: new Map(), toolInputs: new Map() };
  }

  function discardCodexDeltaPatches(): void {
    if (codexDeltaFlushFrame !== null) {
      cancelAnimationFrame(codexDeltaFlushFrame);
      codexDeltaFlushFrame = null;
    }
    if (codexDeltaFlushTimer !== null) {
      clearTimeout(codexDeltaFlushTimer);
      codexDeltaFlushTimer = null;
    }
    codexPendingDeltaPatches = [];
  }

  function scheduleCodexDeltaFlush(): void {
    if (codexDeltaFlushFrame !== null || codexDeltaFlushTimer !== null) return;
    if (typeof requestAnimationFrame === "function") {
      codexDeltaFlushFrame = requestAnimationFrame(() => {
        codexDeltaFlushFrame = null;
        flushCodexDeltaPatches();
      });
      return;
    }
    codexDeltaFlushTimer = setTimeout(() => {
      codexDeltaFlushTimer = null;
      flushCodexDeltaPatches();
    }, 16);
  }

  function flushCodexDeltaPatches(): void {
    if (codexDeltaFlushFrame !== null) {
      cancelAnimationFrame(codexDeltaFlushFrame);
      codexDeltaFlushFrame = null;
    }
    if (codexDeltaFlushTimer !== null) {
      clearTimeout(codexDeltaFlushTimer);
      codexDeltaFlushTimer = null;
    }
    if (codexPendingDeltaPatches.length === 0) return;
    if (
      !codexEventsThreadId ||
      !shouldApplyCodexAppMutation({
        sourceActive: codexAppLiveSurfaceActive,
        subscribedThreadId: codexEventsThreadId,
        eventThreadId: undefined,
        currentThreadId: effectiveSessionId,
      })
    ) {
      codexPendingDeltaPatches = [];
      return;
    }
    if (!session) return;
    const patches = codexPendingDeltaPatches;
    codexPendingDeltaPatches = [];
    const messages = applyVisualTranscriptDeltaPatches(
      session.messages,
      patches,
      noteVisualTranscriptChangedFrom,
    );
    session = { ...session, messages };
  }

  function noteVisualTranscriptChangedFrom(index: number): void {
    if (!Number.isFinite(index)) return;
    const cleanIndex = Math.max(0, Math.trunc(index));
    visualTranscriptChangeStartHint =
      visualTranscriptChangeStartHint === undefined
        ? cleanIndex
        : Math.min(visualTranscriptChangeStartHint, cleanIndex);
  }

  function sameMessageReferences(
    a: readonly NormalizedMessage[],
    b: readonly NormalizedMessage[],
  ): boolean {
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) return false;
    }
    return true;
  }

  function queueCodexBlockDelta(
    id: string,
    role: NormalizedMessage["role"],
    type: NormalizedBlock["type"],
    delta: string,
    blockFields: Partial<NormalizedBlock> = {},
    turnId?: string,
  ): void {
    if (!delta || !session) return;
    const previous = codexPendingDeltaPatches.at(-1);
    if (
      previous?.id === id &&
      previous.type === type &&
      previous.role === role
    ) {
      previous.delta += delta;
      previous.blockFields = { ...previous.blockFields, ...blockFields };
      previous.timestamp = new Date().toISOString();
      previous.turnId ??= turnId;
      scheduleCodexDeltaFlush();
      return;
    }
    codexPendingDeltaPatches.push({
      id,
      role,
      type,
      delta,
      blockFields,
      timestamp: new Date().toISOString(),
      turnId,
      ...(type === "tool_result"
        ? { maxTextChars: CODEX_LIVE_OUTPUT_LIMIT }
        : {}),
    });
    scheduleCodexDeltaFlush();
  }

  function bindPendingCodexTurn(turnId: string | undefined): void {
    if (!turnId || !codexPendingTurnStartOptimisticId) return;
    const optimisticId = codexPendingTurnStartOptimisticId;
    codexPendingTurnStartOptimisticId = null;
    codexOptimisticUserMessages = codexOptimisticUserMessages.map((message) =>
      message.id === optimisticId && !message.turnId
        ? { ...message, turnId }
        : message,
    );
  }

  function applyCodexEventStateOnly(event: CodexAppEvent): void {
    updateCodexRecoverableIssue(event);
    if (
      event.method === "turn/started" ||
      event.method === "turn/completed" ||
      event.method === "turn/status"
    ) {
      codexTurnLifecycleSeq += 1;
    }
    if (event.kind === "request") {
      if (codexRequestNeedsUserInteraction(event.method)) {
        codexRequests = [
          ...codexRequests.filter((request) => request.id !== event.id),
          event,
        ];
        awaitingInput = true;
      }
      return;
    }
    if (event.method === "turn/started") {
      bindPendingCodexTurn(event.turnId);
      if (event.turnId) {
        codexAppLiveTurnIds = new Set(codexAppLiveTurnIds).add(event.turnId);
        codexAppStartedTurnIds.add(event.turnId);
      }
      codexActiveTurnId = event.turnId ?? codexActiveTurnId;
      sending = true;
      sendError = "";
      return;
    }
    if (event.method === "turn/status") {
      const active = event.params?.active === true;
      codexActiveTurnId = active
        ? (event.turnId ??
          (typeof event.params?.turnId === "string"
            ? event.params.turnId
            : codexActiveTurnId))
        : null;
      sending = active;
      return;
    }
    if (event.method === "turn/completed") {
      if (event.turnId) {
        codexAppLiveTurnIds = new Set(codexAppLiveTurnIds).add(event.turnId);
      }
      invalidateCodexAppHistoryForReconciliation();
      codexActiveTurnId = null;
      sending = false;
      sessionStatsRefreshSeq += 1;
      awaitingInput = codexRequests.some(
        request => !request.threadId || request.threadId === effectiveSessionId,
      );
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      void drainCodexQueue();
      return;
    }
    if (event.method === "serverRequest/resolved") {
      const id = (event.params?.requestId ?? event.params?.id) as
        | string
        | number
        | undefined;
      if (id !== undefined) {
        codexRequests = codexRequests.filter((request) => request.id !== id);
      }
      awaitingInput = codexRequests.some(
        request => !request.threadId || request.threadId === effectiveSessionId,
      );
      return;
    }
    if (event.method === "error" || event.method === "warning") {
      const error = event.params.error;
      sendError =
        typeof event.params.message === "string"
          ? event.params.message
          : error &&
              typeof error === "object" &&
              typeof (error as Record<string, unknown>).message === "string"
            ? String((error as Record<string, unknown>).message)
            : JSON.stringify(event.params);
    }
  }

  function updateCodexRecoverableIssue(event: CodexAppEvent): void {
    const nextIssue = codexRecoverableIssueFromEvent(event);
    if (nextIssue) {
      codexRecoverableIssue = nextIssue;
      return;
    }
    const resolved = codexRecoverableIssue;
    if (!resolved || !codexEventResolvesRecoverableIssue(resolved, event)) {
      return;
    }
    codexRecoverableIssue = null;
    if (sendError === resolved.message) sendError = "";
    if (!session) return;
    const messages = withoutResolvedCodexRecoverableIssueMessages(
      session.messages,
      resolved,
    );
    if (
      messages.length === session.messages.length &&
      messages.every((message, index) => message === session?.messages[index])
    ) {
      return;
    }
    const changedIndex = session.messages.findIndex(
      (message, index) => message !== messages[index],
    );
    noteVisualTranscriptChangedFrom(
      changedIndex >= 0 ? changedIndex : messages.length,
    );
    session = { ...session, messages };
  }

  function applyCodexEvent(
    event: CodexAppEvent,
    lifecycleAlreadyApplied = false,
  ): void {
    const delivery = codexEventVisualDelivery(event);
    if (delivery === "ignore") return;
    const key = codexEventReplayKey(event);
    if (codexSeenEvents.has(key)) return;
    codexSeenEvents.add(key);
    updateCodexRecoverableIssue(event);
    if (codexSeenEvents.size > 1000) {
      const first = codexSeenEvents.values().next().value;
      if (first) codexSeenEvents.delete(first);
    }
    const eventItemId = codexEventItemId(event);
    if (
      codexEventDeltaSupersededByCompletedItem(
        event,
        codexCompletedLiveItemIds,
      )
    ) {
      return;
    }
    if (event.method === "item/completed" && eventItemId) {
      codexCompletedLiveItemIds.add(eventItemId);
    }
    if (delivery !== "batched-delta") {
      flushCodexDeltaPatches();
    }
    if (
      (event.method === "turn/started" ||
        event.method === "turn/completed") &&
      event.turnId
    ) {
      codexAppLiveTurnIds = new Set(codexAppLiveTurnIds).add(event.turnId);
    }
    if (event.method === "turn/started" && event.turnId) {
      codexAppStartedTurnIds.add(event.turnId);
    }
    const skipLifecycle =
      lifecycleAlreadyApplied && codexEventLifecycleHandledStateOnly(event);
    if (
      !skipLifecycle &&
      (event.method === "turn/started" ||
        event.method === "turn/completed" ||
        event.method === "turn/status")
    ) {
      codexTurnLifecycleSeq += 1;
    }
    const eventTurnId =
      event.turnId ??
      (typeof event.params.turnId === "string"
        ? event.params.turnId
        : undefined);
    if (event.kind === "request") {
      flushCodexDeltaPatches();
      upsertCodexLiveMessages(
        codexLiveMessagesFromEvent(
          event,
          codexLiveNormalizeContext,
        ).map((message) =>
          eventTurnId ? { ...message, turnId: eventTurnId } : message,
        ) as NormalizedMessage[],
      );
      if (!skipLifecycle && codexRequestNeedsUserInteraction(event.method)) {
        codexRequests = [
          ...codexRequests.filter((r) => r.id !== event.id),
          event,
        ];
        awaitingInput = true;
      }
      return;
    }
    const normalizedLiveMessages = codexLiveMessagesFromEvent(
      event,
      codexLiveNormalizeContext,
    ).map((message) =>
      eventTurnId ? { ...message, turnId: eventTurnId } : message,
    ) as NormalizedMessage[];
    const liveMessages = codexUsageEventBelongsToObservedTurn(
      event,
      codexAppStartedTurnIds,
    )
      ? normalizedLiveMessages
      : normalizedLiveMessages.filter((message) => !message.tokenUsage);
    const hasLiveMarker = liveMessages.some((message) =>
      message.blocks.some((block) => block.type === "marker"),
    );
    // A successful completion marker belongs to the transcript as well as
    // the normal turn lifecycle below (history refresh and queue promotion).
    if (hasLiveMarker && event.method !== "turn/completed") {
      flushCodexDeltaPatches();
      upsertCodexLiveMessages(liveMessages);
      if (skipLifecycle) {
        return;
      } else if (codexLiveMessagesEndTurn(liveMessages)) {
        codexActiveTurnId = null;
        sending = false;
        awaitingInput = false;
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          pendingTimer = null;
        }
      } else if (event.method === "error" || event.method === "warning") {
        const error = event.params.error;
        sendError =
          typeof event.params.message === "string"
            ? event.params.message
            : error &&
                typeof error === "object" &&
                typeof (error as Record<string, unknown>).message === "string"
              ? String((error as Record<string, unknown>).message)
              : JSON.stringify(event.params);
      }
      return;
    }
    if (liveMessages.length > 0 && !event.method.endsWith("/outputDelta")) {
      flushCodexDeltaPatches();
      upsertCodexLiveMessages(liveMessages);
      if (
        event.method === "item/started" ||
        event.method === "item/completed"
      ) {
        return;
      }
      if (event.method === "thread/tokenUsage/updated") {
        return;
      }
    }

    if (event.method === "turn/started") {
      if (skipLifecycle) return;
      bindPendingCodexTurn(event.turnId);
      codexActiveTurnId = event.turnId ?? codexActiveTurnId;
      sending = true;
      sendError = "";
      return;
    }
    if (event.method === "turn/status") {
      flushCodexDeltaPatches();
      if (skipLifecycle) return;
      const active = event.params?.active === true;
      codexActiveTurnId = active
        ? (event.turnId ??
          (typeof event.params?.turnId === "string"
            ? event.params.turnId
            : codexActiveTurnId))
        : null;
      sending = active;
      return;
    }
    if (event.method === "turn/completed") {
      flushCodexDeltaPatches();
      if (skipLifecycle) return;
      if (codexEventRequiresHistoryReconciliation(event)) {
        invalidateCodexAppHistoryForReconciliation();
      }
      codexActiveTurnId = null;
      sending = false;
      sessionStatsRefreshSeq += 1;
      awaitingInput = codexRequests.some(
        request => !request.threadId || request.threadId === effectiveSessionId,
      );
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      void drainCodexQueue();
      return;
    }
    if (event.method === "serverRequest/resolved") {
      flushCodexDeltaPatches();
      if (skipLifecycle) return;
      const id = (event.params?.requestId ?? event.params?.id) as
        | string
        | number
        | undefined;
      if (id !== undefined) {
        codexRequests = codexRequests.filter((r) => r.id !== id);
      }
      awaitingInput = codexRequests.some(
        request => !request.threadId || request.threadId === effectiveSessionId,
      );
      return;
    }
    if (event.method === "item/agentMessage/delta") {
      queueCodexBlockDelta(
        `codex-agent-${event.params.itemId ?? event.turnId ?? "message"}`,
        "assistant",
        "text",
        String(event.params.delta ?? ""),
        { streaming: true },
        eventTurnId,
      );
      return;
    }
    if (
      event.method === "item/plan/delta" ||
      event.method === "item/reasoning/summaryTextDelta" ||
      event.method === "item/reasoning/textDelta"
    ) {
      queueCodexBlockDelta(
        `codex-plan-${event.params.itemId ?? event.turnId ?? "plan"}`,
        "assistant",
        "thinking",
        String(event.params.delta ?? ""),
        {},
        eventTurnId,
      );
      return;
    }
    if (
      event.method === "command/exec/outputDelta" ||
      event.method === "process/outputDelta" ||
      event.method === "item/commandExecution/outputDelta" ||
      event.method === "item/fileChange/outputDelta"
    ) {
      const itemId = codexEventItemId(event);
      const liveToolUse = codexLiveToolUseFromEvent(
        event,
        codexLiveNormalizeContext,
      );
      if (
        liveToolUse &&
        codexOutputDeltaNeedsToolUse(session?.messages ?? [], liveToolUse)
      ) {
        upsertCodexToolUse(
          liveToolUse.id,
          liveToolUse.toolName,
          liveToolUse.toolInput,
          liveToolUse.toolUseId,
          liveToolUse.inputQuality,
          liveToolUse.mediaBlock ? [liveToolUse.mediaBlock] : [],
          {
            approvalPolicy: liveToolUse.approvalPolicy,
            approvalDecision: liveToolUse.approvalDecision,
            sandboxPolicy: liveToolUse.sandboxPolicy,
            subagentId: liveToolUse.subagentId,
            subagentNickname: liveToolUse.subagentNickname,
            subagentAction: liveToolUse.subagentAction,
            subagentStatus: liveToolUse.subagentStatus,
            subagentType: liveToolUse.subagentType,
            subagentModel: liveToolUse.subagentModel,
            subagentEffort: liveToolUse.subagentEffort,
            subagentMessage: liveToolUse.subagentMessage,
            subagentResult: liveToolUse.subagentResult,
          },
          eventTurnId,
        );
      }
      queueCodexBlockDelta(
        `codex-output-${itemId ?? "output"}`,
        "tool",
        "tool_result",
        String(event.params.delta ?? ""),
        {
          toolName:
            event.method === "item/fileChange/outputDelta"
              ? "file change"
              : "exec_command",
          toolUseId: itemId,
          streaming: true,
        },
        eventTurnId,
      );
      return;
    }
    if (event.method === "item/fileChange/patchUpdated") {
      return;
    }
    if (event.method === "turn/plan/updated") {
      flushCodexDeltaPatches();
      upsertCodexPlan(
        `codex-turn-plan-${event.turnId ?? "plan"}`,
        event.params,
        eventTurnId,
      );
      return;
    }
    if (event.method === "thread/goal/updated") {
      flushCodexDeltaPatches();
      upsertCodexGoal(event.params.goal ?? event.params);
      return;
    }
    if (event.method === "thread/goal/cleared") {
      flushCodexDeltaPatches();
      clearCodexGoalBlock();
      return;
    }
    if (event.method === "error" || event.method === "warning") {
      flushCodexDeltaPatches();
      if (skipLifecycle) return;
      const message =
        typeof event.params.message === "string"
          ? event.params.message
          : JSON.stringify(event.params);
      sendError = message;
      return;
    }
    const media = codexMediaBlockFromParams(event.method, event.params);
    if (media) {
      flushCodexDeltaPatches();
      upsertCodexMedia(
        `codex-media-${event.params.itemId ?? event.turnId ?? event.seq ?? "media"}`,
        media,
      );
      return;
    }
    flushCodexDeltaPatches();
    logUnhandledCodexEvent(event);
  }

  function upsertCodexMedia(id: string, block: NormalizedBlock): void {
    if (!session) return;
    const messages = [...session.messages];
    const existingIndex = messages.findIndex((m) => m.id === id);
    if (existingIndex < 0) {
      noteVisualTranscriptChangedFrom(messages.length);
      messages.push({
        id,
        role: "assistant",
        timestamp: new Date().toISOString(),
        blocks: [block],
      });
    } else {
      noteVisualTranscriptChangedFrom(existingIndex);
      messages[existingIndex] = {
        ...messages[existingIndex]!,
        blocks: [block],
      };
    }
    session = { ...session, messages };
  }

  function upsertCodexLiveMessages(incoming: NormalizedMessage[]): void {
    if (!session || incoming.length === 0) return;
    const messages = [...session.messages];
    let firstChangedIndex = messages.length;
    let changed = false;
    for (const message of incoming) {
      const existingIndex =
        message.id !== undefined
          ? messages.findIndex((candidate) => candidate.id === message.id)
          : -1;
      if (
        existingIndex >= 0 &&
        shouldKeepExistingCodexLiveMessage(messages[existingIndex]!, message)
      ) {
        continue;
      }
      if (existingIndex >= 0) {
        messages[existingIndex] = message;
        firstChangedIndex = Math.min(firstChangedIndex, existingIndex);
      } else {
        const insertionIndex = canonicalUserMessageInsertionIndex(
          messages,
          message,
          codexOptimisticUserMessages,
        );
        firstChangedIndex = Math.min(firstChangedIndex, insertionIndex);
        messages.splice(insertionIndex, 0, message);
      }
      changed = true;
    }
    if (!changed) return;
    noteVisualTranscriptChangedFrom(firstChangedIndex);
    session = { ...session, messages };
  }

  function shouldKeepExistingCodexLiveMessage(
    existing: NormalizedMessage,
    incoming: NormalizedMessage,
  ): boolean {
    const incomingToolUse = incoming.blocks.find(
      (block) => block.type === "tool_use",
    );
    if (incomingToolUse) {
      const existingToolUse = existing.blocks.find(
        (block) => block.type === "tool_use",
      );
      if (
        codexToolInputQuality(existingToolUse?.toolInput) >
        codexToolInputQuality(incomingToolUse.toolInput)
      ) {
        return true;
      }
    }
    const incomingResultText = incoming.blocks
      .filter((block) => block.type === "tool_result")
      .map((block) => block.text ?? "")
      .join("");
    if (incomingResultText !== "") {
      const incomingFinalResult = incoming.blocks.some(
        (block) => block.type === "tool_result" && !block.streaming,
      );
      const existingStreamingResult = existing.blocks.some(
        (block) => block.type === "tool_result" && block.streaming,
      );
      const existingHasResult = existing.blocks.some(
        (block) => block.type === "tool_result",
      );
      if (incomingFinalResult && existingStreamingResult) return false;
      if (!incomingFinalResult && existingHasResult && !existingStreamingResult)
        return true;
      const existingResultText = existing.blocks
        .filter((block) => block.type === "tool_result")
        .map((block) => block.text ?? "")
        .join("");
      if (existingResultText.trim() && !incomingResultText.trim()) return true;
      if (existingResultText.length > incomingResultText.length) return true;
    }
    return false;
  }

  function upsertCodexToolUse(
    id: string,
    toolName: string,
    toolInput: unknown,
    toolUseId?: string,
    inputQuality = codexToolInputQuality(toolInput),
    extraBlocks: NormalizedBlock[] = [],
    toolMeta: Pick<
      NormalizedBlock,
      | "approvalPolicy"
      | "approvalDecision"
      | "sandboxPolicy"
      | "subagentId"
      | "subagentNickname"
      | "subagentAction"
      | "subagentStatus"
      | "subagentType"
      | "subagentModel"
      | "subagentEffort"
      | "subagentMessage"
      | "subagentResult"
    > = {},
    turnId?: string,
  ): void {
    if (!session) return;
    const messages = [...session.messages];
    const existingIndex = messages.findIndex((m) => m.id === id);
    if (existingIndex >= 0) {
      const existingToolUse = messages[existingIndex]?.blocks.find(
        (block) => block.type === "tool_use",
      );
      const existingQuality = codexToolInputQuality(existingToolUse?.toolInput);
      if (existingQuality > inputQuality) return;
    }
    const block: NormalizedBlock = {
      type: "tool_use",
      toolName,
      toolInput,
      toolUseId,
      ...(toolMeta.approvalPolicy
        ? { approvalPolicy: toolMeta.approvalPolicy }
        : {}),
      ...(toolMeta.approvalDecision
        ? { approvalDecision: toolMeta.approvalDecision }
        : {}),
      ...(toolMeta.sandboxPolicy
        ? { sandboxPolicy: toolMeta.sandboxPolicy }
        : {}),
      ...(toolMeta.subagentId ? { subagentId: toolMeta.subagentId } : {}),
      ...(toolMeta.subagentNickname
        ? { subagentNickname: toolMeta.subagentNickname }
        : {}),
      ...(toolMeta.subagentAction
        ? { subagentAction: toolMeta.subagentAction }
        : {}),
      ...(toolMeta.subagentStatus
        ? { subagentStatus: toolMeta.subagentStatus }
        : {}),
      ...(toolMeta.subagentType ? { subagentType: toolMeta.subagentType } : {}),
      ...(toolMeta.subagentModel
        ? { subagentModel: toolMeta.subagentModel }
        : {}),
      ...(toolMeta.subagentEffort
        ? { subagentEffort: toolMeta.subagentEffort }
        : {}),
      ...(toolMeta.subagentMessage
        ? { subagentMessage: toolMeta.subagentMessage }
        : {}),
      ...(toolMeta.subagentResult
        ? { subagentResult: toolMeta.subagentResult }
        : {}),
    };
    const blocks = [block, ...extraBlocks];
    if (existingIndex >= 0) {
      noteVisualTranscriptChangedFrom(existingIndex);
      messages[existingIndex] = {
        ...messages[existingIndex]!,
        ...(!messages[existingIndex]?.turnId && turnId ? { turnId } : {}),
        blocks,
      };
    } else {
      noteVisualTranscriptChangedFrom(messages.length);
      messages.push({
        id,
        role: "assistant",
        timestamp: new Date().toISOString(),
        turnId,
        blocks,
      });
    }
    session = { ...session, messages };
  }

  function codexGoalBlockFromUnknown(goal: unknown): NormalizedBlock | null {
    if (!goal || typeof goal !== "object") return null;
    const record = goal as Record<string, unknown>;
    const objective =
      typeof record.objective === "string" && record.objective.trim()
        ? record.objective.trim()
        : undefined;
    const status =
      typeof record.status === "string" && record.status.trim()
        ? record.status.trim()
        : undefined;
    if (!objective && !status) return null;
    return {
      type: "goal",
      goalObjective: objective,
      goalStatus: status,
      goalTokensUsed:
        typeof record.tokensUsed === "number" ? record.tokensUsed : undefined,
      goalTimeUsedSeconds:
        typeof record.timeUsedSeconds === "number"
          ? record.timeUsedSeconds
          : undefined,
      goalUpdatedAt:
        typeof record.updatedAt === "number" ? record.updatedAt : undefined,
      goalThreadId:
        typeof record.threadId === "string" ? record.threadId : undefined,
    };
  }

  function codexGoalStateFromBlock(block: NormalizedBlock): NormalizedGoal {
    return {
      objective: block.goalObjective,
      status: block.goalStatus,
      tokensUsed: block.goalTokensUsed,
      timeUsedSeconds: block.goalTimeUsedSeconds,
      updatedAt: block.goalUpdatedAt,
      threadId: block.goalThreadId,
    };
  }

  function visualGoalFromSessionGoal(
    goal: NormalizedGoal | undefined,
  ): VisualGoal | undefined {
    if (!goal) return undefined;
    const objective = goal.objective?.trim() || undefined;
    const status = goal.status?.trim() || undefined;
    if (!objective && !status) return undefined;
    return {
      objective: objective ?? "Active thread goal",
      status: status ?? "active",
      tokensUsed: goal.tokensUsed,
      timeUsedSeconds: goal.timeUsedSeconds,
      updatedAt: goal.updatedAt,
      threadId: goal.threadId,
    };
  }

  function upsertCodexGoal(goal: unknown): void {
    if (!session) return;
    const block = codexGoalBlockFromUnknown(goal);
    if (!block) {
      clearCodexGoalBlock();
      return;
    }
    const id = `codex-goal-${block.goalThreadId ?? effectiveSessionId ?? "thread"}`;
    const messages = session.messages.filter(
      (message) =>
        !message.blocks.some((existing) => existing.type === "goal") ||
        message.id === id,
    );
    const existingIndex = messages.findIndex((m) => m.id === id);
    const next = {
      id,
      role: "system",
      timestamp: new Date().toISOString(),
      blocks: [block],
    } satisfies NormalizedMessage;
    if (existingIndex >= 0) {
      noteVisualTranscriptChangedFrom(existingIndex);
      messages[existingIndex] = next;
    } else {
      noteVisualTranscriptChangedFrom(messages.length);
      messages.push(next);
    }
    session = { ...session, goal: codexGoalStateFromBlock(block), messages };
  }

  function clearCodexGoalBlock(): void {
    if (!session) return;
    let changed = false;
    const messages = session.messages
      .map((message) => {
        const blocks = message.blocks.filter((block) => block.type !== "goal");
        if (blocks.length !== message.blocks.length) changed = true;
        return { ...message, blocks };
      })
      .filter((message) => message.blocks.length > 0);
    if (!changed && !session.goal) return;
    noteVisualTranscriptChangedFrom(0);
    session = { ...session, goal: undefined, messages };
    codexGoalEditing = false;
    codexGoalDraft = "";
  }

  async function loadCodexGoal(): Promise<void> {
    if (!effectiveSessionId || !effectiveSessionCwd) return;
    try {
      const qs = new URLSearchParams({
        threadId: effectiveSessionId,
        cwd: effectiveSessionCwd,
      });
      const res = await fetch(
        apiUrl(`/api/codex-app/goal?${qs.toString()}`, daemonId),
      );
      const body = (await res.json().catch(() => null)) as {
        goal?: unknown;
        error?: string;
      } | null;
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      if (body?.goal) {
        upsertCodexGoal(body.goal);
      } else {
        clearCodexGoalBlock();
      }
    } catch (e) {
      console.warn("supergit: failed to load Codex goal", {
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  async function updateCodexGoal(fields: {
    objective?: string;
    status?: string;
  }): Promise<void> {
    if (!effectiveSessionId || !effectiveSessionCwd || codexGoalBusy) return;
    codexGoalBusy = true;
    sendError = "";
    try {
      const res = await fetch(apiUrl("/api/codex-app/goal", daemonId), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: effectiveSessionId,
          cwd: effectiveSessionCwd,
          ...fields,
        }),
      });
      const body = (await res.json().catch(() => null)) as {
        goal?: unknown;
        error?: string;
      } | null;
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      if (body?.goal) upsertCodexGoal(body.goal);
      codexGoalEditing = false;
      codexGoalDraft = "";
    } catch (e) {
      sendError = e instanceof Error ? e.message : String(e);
    } finally {
      codexGoalBusy = false;
    }
  }

  async function clearCodexGoal(): Promise<void> {
    if (!effectiveSessionId || !effectiveSessionCwd || codexGoalBusy) return;
    codexGoalBusy = true;
    sendError = "";
    try {
      const res = await fetch(apiUrl("/api/codex-app/goal", daemonId), {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: effectiveSessionId,
          cwd: effectiveSessionCwd,
        }),
      });
      const body = (await res.json().catch(() => null)) as {
        error?: string;
      } | null;
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      clearCodexGoalBlock();
      codexGoalExpanded = false;
    } catch (e) {
      sendError = e instanceof Error ? e.message : String(e);
    } finally {
      codexGoalBusy = false;
    }
  }

  function startCodexGoalEdit(goal: VisualGoal): void {
    codexGoalDraft = goal.objective;
    codexGoalEditing = true;
  }

  function cancelCodexGoalEdit(): void {
    codexGoalEditing = false;
    codexGoalDraft = "";
  }

  function saveCodexGoalEdit(): void {
    const objective = codexGoalDraft.trim();
    if (!objective) return;
    void updateCodexGoal({ objective });
  }

  function codexPlanFromParams(params: unknown): VisualPlan | undefined {
    return visualPlanFromPayload(params);
  }

  function upsertCodexPlan(
    id: string,
    params: unknown,
    turnId?: string,
  ): void {
    if (!session) return;
    const plan = codexPlanFromParams(params);
    if (!plan) {
      console.warn("supergit: Codex plan event missing plan items", {
        id,
        params,
      });
      return;
    }
    const block: NormalizedBlock = {
      type: "plan",
      explanation: plan.explanation,
      planItems: plan.items,
      toolName: "update_plan",
      toolInput: params,
    };
    const messages = [...session.messages];
    const existingIndex = messages.findIndex((m) => m.id === id);
    if (existingIndex >= 0) {
      messages[existingIndex] = {
        ...messages[existingIndex]!,
        ...(!messages[existingIndex]?.turnId && turnId ? { turnId } : {}),
        blocks: [block],
      };
    } else {
      messages.push({
        id,
        role: "assistant",
        timestamp: new Date().toISOString(),
        turnId,
        blocks: [block],
      });
    }
    session = { ...session, messages };
  }

  function optimisticCodexUser(
    text: string,
    attachments: readonly ImageInlineAttachment[] = [],
    sourceRect: ComposerMotionRect | null = null,
    intent?: "steer",
  ): string | null {
    if (!session) return null;
    const id = `codex-optimistic-user-${intent === "steer" ? "steer-" : ""}${randomUUID()}`;
    const anchorIndex = session.messages.length - 1;
    const anchorId = session.messages[anchorIndex]?.id;
    const blocks: NormalizedBlock[] = [
      ...attachments.map(
        (attachment): NormalizedBlock => ({
          type: "media",
          mediaKind: "image",
          path: attachment.path,
          title: inlineAttachmentLabel(attachment),
          alt: inlineAttachmentLabel(attachment),
          mimeType: attachment.mimeType,
          hasAlpha: attachment.hasAlpha,
        }),
      ),
      ...(text ? [{ type: "text" as const, text }] : []),
    ];
    codexOptimisticUserMessages = [
      ...codexOptimisticUserMessages,
      {
        id,
        role: "user",
        timestamp: new Date().toISOString(),
        intent,
        ...(intent === "steer" && codexActiveTurnId
          ? { turnId: codexActiveTurnId }
          : {}),
        optimisticAfterMessageId: anchorId,
        optimisticAfterMessageIndex: anchorIndex,
        blocks,
      },
    ];
    rememberComposerMessageMotion(id, sourceRect);
    forceVisualTailFollow();
    return id;
  }

  function removeOptimisticCodexUser(id: string | null): void {
    if (!id) return;
    const messages = codexOptimisticUserMessages.filter((m) => m.id !== id);
    if (messages.length === codexOptimisticUserMessages.length) return;
    codexOptimisticUserMessages = messages;
  }

  function composerImageUrl(attachment: ImageInlineAttachment): string {
    return apiUrl(
      `/api/image?path=${encodeURIComponent(attachment.path)}&max=320`,
      daemonId,
    );
  }

  function logComposerAttach(
    id: string,
    phase: string,
    startedAt: number,
    extra: Record<string, unknown> = {},
  ): void {
    console.info("supergit: codex visual image attach", {
      id,
      phase,
      elapsedMs: Math.round(performance.now() - startedAt),
      ...extra,
    });
  }

  function composerTransferImages(dt: DataTransfer | null): File[] {
    if (!dt) return [];
    const byFile = Array.from(dt.files ?? []).filter((file) =>
      file.type.startsWith("image/"),
    );
    if (byFile.length) return byFile;
    return Array.from(dt.items ?? [])
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => !!file);
  }

  function composerHasImageTransfer(dt: DataTransfer | null): boolean {
    if (!dt) return false;
    return (
      Array.from(dt.files ?? []).some((file) =>
        file.type.startsWith("image/"),
      ) ||
      Array.from(dt.items ?? []).some(
        (item) => item.kind === "file" && item.type.startsWith("image/"),
      )
    );
  }

  function composerInlineAttachmentFromTransfer(
    dt: DataTransfer | null,
  ): InlineAttachment | null {
    const raw = dt?.getData(INLINE_ATTACHMENT_DRAG_MIME);
    if (!raw) return null;
    try {
      const value = JSON.parse(raw) as unknown;
      if (!value || typeof value !== "object") return null;
      const attachment = (value as { attachment?: unknown }).attachment;
      if (!attachment || typeof attachment !== "object") return null;
      return attachment as InlineAttachment;
    } catch {
      return null;
    }
  }

  function composerNoteBodyFromTransfer(dt: DataTransfer | null): string {
    if (!dt) return "";
    const html = dt.getData("text/html");
    const notePayload = html ? extractNoteClipboardPayloadFromHtml(html) : null;
    if (notePayload) return notePayload.body;
    const plain = dt.getData("text/plain");
    if (!plain || !plain.includes("supergit://attachment/")) return "";
    return parseInlineAttachments(plain).some(
      (part) => part.kind === "attachment",
    )
      ? plain
      : "";
  }

  function composerHasNoteTransfer(dt: DataTransfer | null): boolean {
    if (!dt) return false;
    const types = Array.from(dt.types ?? []);
    return (
      types.includes(INLINE_ATTACHMENT_DRAG_MIME) || types.includes("text/html")
    );
  }

  function appendComposerText(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const sep = inputText.trim()
      ? inputText.endsWith("\n")
        ? "\n"
        : "\n\n"
      : "";
    inputText = `${inputText}${sep}${trimmed}`;
  }

  function appendComposerAttachments(
    attachments: readonly ImageInlineAttachment[],
  ): void {
    if (!attachments.length) return;
    const seen = new Set(composerAttachments.map((a) => a.path));
    const next = attachments.filter((attachment) => {
      if (seen.has(attachment.path)) return false;
      seen.add(attachment.path);
      return true;
    });
    if (!next.length) return;
    composerAttachments = [...composerAttachments, ...next];
  }

  function appendComposerDropPayload(payload: {
    text: string;
    attachments: readonly ImageInlineAttachment[];
  }): void {
    appendComposerText(payload.text);
    appendComposerAttachments(payload.attachments);
    sendError = "";
    composerAttachmentError = "";
    void focusComposerInput();
  }

  async function addComposerImageAttachment(
    blob: Blob,
    opts: { filename?: string; source: "clipboard" | "drop"; types: string[] },
  ): Promise<void> {
    const debugId = `cv_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const startedAt = performance.now();
    composerUploadingImages += 1;
    composerAttachmentError = "";
    try {
      logComposerAttach(debugId, "start", startedAt, {
        source: opts.source,
        filename: opts.filename ?? null,
        inputBytes: blob.size,
        inputType: blob.type || null,
        types: opts.types,
      });
      const shrinkStarted = performance.now();
      const shrunk = await shrinkImageBlob(blob);
      const shrinkMs = Math.round(performance.now() - shrinkStarted);
      logComposerAttach(debugId, "shrink-complete", startedAt, {
        outputBytes: shrunk.size,
        outputType: shrunk.type || null,
        changed: shrunk !== blob,
        shrinkMs,
      });
      const alphaStarted = performance.now();
      const hasAlpha = await imageBlobHasAlpha(shrunk);
      const alphaMs = Math.round(performance.now() - alphaStarted);
      logComposerAttach(debugId, "alpha-complete", startedAt, {
        hasAlpha,
        alphaMs,
      });
      const filename =
        opts.filename && opts.filename !== "blob" ? opts.filename : undefined;
      const form = new FormData();
      form.append(
        "file",
        filename ? new File([shrunk], filename, { type: shrunk.type }) : shrunk,
      );
      form.append("source", "codex-visual-image-paste");
      form.append("pasteDebugId", debugId);
      form.append("clientSource", opts.source);
      form.append("clientInputBytes", String(blob.size));
      form.append("clientOutputBytes", String(shrunk.size));
      if (blob.type) form.append("clientInputType", blob.type);
      if (shrunk.type) form.append("clientOutputType", shrunk.type);
      form.append("clientShrinkMs", String(shrinkMs));
      form.append("clientAlphaMs", String(alphaMs));
      form.append(
        "clientBeforeUploadMs",
        String(Math.round(performance.now() - startedAt)),
      );
      logComposerAttach(debugId, "upload-start", startedAt, {
        uploadBytes: shrunk.size,
      });
      const res = await fetch(apiUrl("/api/attach", daemonId), {
        method: "POST",
        body: form,
      });
      if (!res.ok) throw new Error(`attach failed: ${res.status}`);
      const { path } = (await res.json()) as { path: string };
      logComposerAttach(debugId, "upload-complete", startedAt, {
        path,
        status: res.status,
      });
      composerAttachments = [
        ...composerAttachments,
        {
          kind: "image",
          path,
          ...(filename ? { filename } : {}),
          mimeType: shrunk.type || blob.type || undefined,
          size: shrunk.size,
          ...(hasAlpha ? { hasAlpha } : {}),
          source: {
            kind: opts.source,
            types: opts.types,
            ...(filename ? { filename } : {}),
          },
        },
      ];
      logComposerAttach(debugId, "visible", startedAt, {
        attachmentCount: composerAttachments.length,
      });
    } catch (e) {
      composerAttachmentError =
        e instanceof Error ? e.message : "Could not attach image";
      logComposerAttach(debugId, "failed", startedAt, {
        error: composerAttachmentError,
      });
    } finally {
      composerUploadingImages = Math.max(0, composerUploadingImages - 1);
      logComposerAttach(debugId, "finished", startedAt, {
        remainingUploads: composerUploadingImages,
      });
    }
  }

  function onComposerPaste(e: ClipboardEvent): void {
    if (!agentSupportsVisualImageAttachments(agent)) return;
    const cd = e.clipboardData;
    const images = composerTransferImages(cd);
    if (!images.length) return;
    if (!cd?.getData("text/plain")) e.preventDefault();
    const types = Array.from(cd?.types ?? []);
    for (const image of images) {
      void addComposerImageAttachment(image, {
        filename: image.name,
        source: "clipboard",
        types,
      });
    }
  }

  function onComposerDragOver(e: DragEvent): void {
    if (
      !agentSupportsVisualImageAttachments(agent) ||
      (!composerHasImageTransfer(e.dataTransfer) &&
        !composerHasNoteTransfer(e.dataTransfer))
    )
      return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  }

  function onComposerDrop(e: DragEvent): void {
    if (!agentSupportsVisualImageAttachments(agent)) return;
    const inlineAttachment = composerInlineAttachmentFromTransfer(
      e.dataTransfer,
    );
    if (inlineAttachment) {
      e.preventDefault();
      appendComposerDropPayload(
        codexComposerDropPayloadFromInlineAttachment(inlineAttachment),
      );
      return;
    }
    const noteBody = composerNoteBodyFromTransfer(e.dataTransfer);
    if (noteBody) {
      e.preventDefault();
      appendComposerDropPayload(codexComposerDropPayloadFromNoteBody(noteBody));
      return;
    }
    const images = composerTransferImages(e.dataTransfer);
    if (!images.length) return;
    e.preventDefault();
    const types = Array.from(e.dataTransfer?.types ?? []);
    for (const image of images) {
      void addComposerImageAttachment(image, {
        filename: image.name,
        source: "drop",
        types,
      });
    }
  }

  function onStagePrompt(e: Event): void {
    if (!showChatComposer || agent !== "codex") return;
    const detail = (
      e as CustomEvent<{
        source?: string;
        text?: string;
        chunks?: string[];
        noteBody?: string;
      }>
    ).detail;
    if (!detail || detail.source !== source) return;
    const body =
      detail.noteBody ??
      detail.text ??
      (detail.chunks && detail.chunks.length > 0
        ? detail.chunks.join("\n\n")
        : "");
    if (!body.trim()) return;
    appendComposerDropPayload(codexComposerDropPayloadFromNoteBody(body));
  }

  function removeComposerAttachment(index: number): void {
    composerAttachments = composerAttachments.filter((_, i) => i !== index);
    if (openComposerAttachmentIndex === null) return;
    if (composerAttachments.length === 0) {
      openComposerAttachmentIndex = null;
    } else if (index < openComposerAttachmentIndex) {
      openComposerAttachmentIndex -= 1;
    } else if (index === openComposerAttachmentIndex) {
      openComposerAttachmentIndex = Math.min(
        openComposerAttachmentIndex,
        composerAttachments.length - 1,
      );
    }
  }

  function removeOpenComposerAttachment(): void {
    if (openComposerAttachmentIndex === null) return;
    removeComposerAttachment(openComposerAttachmentIndex);
  }

  function openComposerAttachmentAt(index: number): void {
    if (!composerAttachments[index]) return;
    openComposerAttachmentIndex = index;
  }

  function closeComposerAttachment(): void {
    openComposerAttachmentIndex = null;
  }

  function stepComposerAttachment(delta: number): void {
    if (openComposerAttachmentIndex === null || composerAttachments.length < 2)
      return;
    openComposerAttachmentIndex =
      (openComposerAttachmentIndex + delta + composerAttachments.length) %
      composerAttachments.length;
  }

  function onComposerAttachmentKeydown(e: KeyboardEvent): void {
    if (e.key === "Escape") {
      e.preventDefault();
      closeComposerAttachment();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      stepComposerAttachment(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      stepComposerAttachment(1);
    }
  }

  function currentCodexPayload(): {
    text: string;
    attachments: ImageInlineAttachment[];
  } | null {
    const text = inputText.trim();
    const attachments = [...composerAttachments];
    if (
      (!text && attachments.length === 0) ||
      !session?.sessionId ||
      !session.cwd
    )
      return null;
    return { text, attachments };
  }

  function clearCodexComposer(): void {
    inputText = "";
    mcpInput.inspect();
    composerAttachments = [];
    openComposerAttachmentIndex = null;
  }

  function snapshotRect(rect: DOMRect): ComposerMotionRect {
    return {
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
    };
  }

  function composerMotionSourceRect(): ComposerMotionRect | null {
    const rect = composerMotionSourceEl?.getBoundingClientRect();
    return rect ? snapshotRect(rect) : null;
  }

  function prefersReducedMotion(): boolean {
    return (
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  }

  function rememberComposerMessageMotion(
    id: string,
    source: ComposerMotionRect | null | undefined,
  ): void {
    if (!source || prefersReducedMotion()) return;
    composerMessageMotionSources = new Map(composerMessageMotionSources).set(
      id,
      source,
    );
  }

  function clearComposerMessageMotion(id: string): void {
    if (!composerMessageMotionSources.has(id)) return;
    const next = new Map(composerMessageMotionSources);
    next.delete(id);
    composerMessageMotionSources = next;
  }

  function rememberComposerQueueMotion(
    id: string,
    source: ComposerMotionRect | null | undefined,
  ): void {
    if (!source || prefersReducedMotion()) return;
    composerQueueMotionSources = new Map(composerQueueMotionSources).set(
      id,
      source,
    );
  }

  function clearComposerQueueMotion(id: string): void {
    if (!composerQueueMotionSources.has(id)) return;
    const next = new Map(composerQueueMotionSources);
    next.delete(id);
    composerQueueMotionSources = next;
  }

  function flyActualQueueItemFromComposer(
    node: HTMLElement,
    params: { id: string; source?: ComposerMotionRect },
  ) {
    let cancelled = false;
    const { id, source } = params;
    if (source && !prefersReducedMotion()) {
      requestAnimationFrame(() => {
        if (cancelled) return;
        const target = node.getBoundingClientRect();
        if (target.width <= 0 || target.height <= 0) {
          clearComposerQueueMotion(id);
          return;
        }
        const dx = source.x - target.left;
        const dy = source.y - target.top;
        const sx = Math.max(0.72, Math.min(1, source.width / target.width));
        const sy = Math.max(0.72, Math.min(1, source.height / target.height));
        node.style.transformOrigin = "top left";
        node.style.willChange = "transform, opacity";
        node
          .animate(
            [
              {
                opacity: 0.74,
                transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`,
              },
              {
                opacity: 1,
                transform: "translate3d(0, 0, 0) scale(1, 1)",
              },
            ],
            {
              duration: 420,
              easing: "cubic-bezier(.16, 1, .3, 1)",
              fill: "both",
            },
          )
          .finished.catch(() => {})
          .finally(() => {
            node.style.transformOrigin = "";
            node.style.willChange = "";
            clearComposerQueueMotion(id);
          });
      });
    }
    return {
      update() {
        // Mount-only, like message motion: reorder/drag updates use flip.
      },
      destroy() {
        cancelled = true;
        if (source) clearComposerQueueMotion(id);
      },
    };
  }

  function enqueueCodexPayload(
    payload: {
      text: string;
      attachments: ImageInlineAttachment[];
    },
    sourceRect: ComposerMotionRect | null = null,
  ): string {
    const id = randomUUID();
    codexQueuedMessages = enqueueCodexQueue(
      codexQueuedMessages,
      payload,
      id,
      new Date().toISOString(),
    );
    rememberComposerQueueMotion(id, sourceRect);
    codexQueueBlocked = false;
    sendError = "";
    forceVisualTailFollow();
    return id;
  }

  function queueCodexMessage(): void {
    const payload = currentCodexPayload();
    if (!payload) return;
    const fromRect = composerMotionSourceRect();
    const ai = mcpInput.inspect().draft as { author?: string; senderSource?: string; edited?: boolean } | undefined;
    const id = enqueueCodexPayload(payload, fromRect);
    if (ai?.author === "ai") codexQueuedMessages = codexQueuedMessages.map(item => item.id === id ? { ...item, ai: { source: ai.senderSource, edited: ai.edited } } : item);
    clearCodexComposer();
  }

  async function startCodexTurn(
    payload: { text: string; attachments: ImageInlineAttachment[] },
    opts: {
      steer: boolean;
      fromQueue?: CodexQueuedMessage<ImageInlineAttachment>;
      sourceRect?: ComposerMotionRect | null;
      restoreComposerOnFailure?: boolean;
    } = { steer: false },
  ): Promise<boolean> {
    const threadId = session?.sessionId;
    const cwd = session?.cwd;
    if (!threadId || !cwd) return false;
    if (!opts.steer && sending) return false;
    sending = true;
    sendError = "";
    const lifecycleSeqAtSend = codexTurnLifecycleSeq;
    const sourceEpochAtSend = codexTurnSourceEpoch;
    const optimisticId = optimisticCodexUser(
      payload.text,
      payload.attachments,
      opts.sourceRect ?? null,
      opts.steer ? "steer" : undefined,
    );
    if (!opts.steer) codexPendingTurnStartOptimisticId = optimisticId;
    try {
      const { res, body } = await withRequestDeadline(
        CODEX_TURN_REQUEST_TIMEOUT_MS,
        async (signal) => {
          const response = await fetch(
            apiUrl("/api/codex-app/turns", daemonId),
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                threadId,
                cwd,
                text: payload.text,
                input: codexAppInputFromComposer(
                  payload.text,
                  payload.attachments,
                ),
                steer: opts.steer,
                expectedTurnId: opts.steer ? codexActiveTurnId : undefined,
                model: codexModel || undefined,
                effort: codexEffort || undefined,
                serviceTier: codexServiceTier || undefined,
                summary: codexSummary || undefined,
                sandboxPolicy: codexSandbox,
                approvalPolicy: codexApproval,
                approvalsReviewer: codexReviewer || undefined,
              }),
              signal,
            },
          );
          return {
            res: response,
            body: await response.json().catch(() => null),
          };
        },
      );
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      if (codexTurnSourceEpoch !== sourceEpochAtSend) return true;
      if (typeof body?.turnId === "string") {
        // SSE can finish this turn (and promote the next queued turn) before
        // the request response arrives. Its lifecycle state is already newer.
        if (codexTurnLifecycleSeq === lifecycleSeqAtSend) {
          codexActiveTurnId = body.turnId;
        }
        codexOptimisticUserMessages = codexOptimisticUserMessages.map(
          (message) =>
            message.id === optimisticId
              ? { ...message, turnId: body.turnId }
              : message,
        );
      }
      return true;
    } catch (e) {
      if (codexTurnSourceEpoch !== sourceEpochAtSend) return false;
      const optimistic = codexOptimisticUserMessages.find(
        (message) => message.id === optimisticId,
      );
      // A failed HTTP response cannot undo a send the app-server has already
      // accepted over SSE. A steer needs its own user-item acknowledgment:
      // its turn was already running before this request.
      if (
        optimistic &&
        ((!opts.steer &&
          optimistic.turnId &&
          codexAppLiveTurnIds.has(optimistic.turnId)) ||
          hasCanonicalUserMessageMatchingOptimistic(
            session?.messages ?? [],
            optimistic,
            codexOptimisticUserMessages,
          ))
      ) {
        return true;
      }
      removeOptimisticCodexUser(optimisticId);
      sendError = e instanceof Error ? e.message : String(e);
      if (codexTurnLifecycleSeq === lifecycleSeqAtSend) sending = opts.steer;
      if (opts.fromQueue) {
        codexQueuedMessages = [opts.fromQueue, ...codexQueuedMessages];
      } else if (
        opts.restoreComposerOnFailure !== false &&
        !inputText.trim() && composerAttachments.length === 0
      ) {
        inputText = payload.text;
        composerAttachments = payload.attachments;
      }
      return false;
    } finally {
      if (codexPendingTurnStartOptimisticId === optimisticId) {
        codexPendingTurnStartOptimisticId = null;
      }
    }
  }

  async function sendCodexMessage(): Promise<void> {
    const payload = currentCodexPayload();
    if (!payload) return;
    if (codexRunning) {
      queueCodexMessage();
      return;
    }
    const fromRect = composerMotionSourceRect();
    clearCodexComposer();
    const sendPromise = startCodexTurn(payload, {
      steer: false,
      sourceRect: fromRect,
    });
    await sendPromise;
  }

  function setCodexQuestionAnswerDraft(
    block: NormalizedBlock,
    answer: string,
  ): void {
    if (!block.questionId) return;
    const target = codexQuestionRequestTarget(codexQuestionSummary.questionRequests, block.questionId);
    const question =
      target &&
      codexRequestQuestions(target.request).find(
        (q) => q.id === target.questionId,
      );
    if (target && question)
      setCodexQuestionDraft(target.request, question, answer);
    else
      codexTranscriptQuestionDrafts = {
        ...codexTranscriptQuestionDrafts,
        [block.questionId]: answer,
      };
  }

  async function answerCodexAsyncQuestion(
    block: NormalizedBlock,
    answer: string,
  ): Promise<void> {
    if (!block.questionId || answeredAsyncQuestionIds.has(block.questionId))
      return;
    setCodexQuestionAnswerDraft(block, answer);
    const target = codexQuestionRequestTarget(codexQuestionSummary.questionRequests, block.questionId);
    if (target) {
      if (
        codexRequestQuestions(target.request).length === 1 &&
        codexRequestQuestions(target.request).every((q) =>
          codexQuestionDraft(target.request, q).trim(),
        )
      )
        await answerCodexRequest(target.request, "accept");
      else if (!codexQuestionsExpanded) toggleCodexQuestionsPane();
      return;
    }
    if (
      codexPendingTranscriptQuestions.length === 1 &&
      codexPendingTranscriptQuestions.every((q) =>
        codexTranscriptQuestionDrafts[q.questionId ?? ""]?.trim(),
      )
    )
      await submitCodexTranscriptQuestionAnswers();
    else if (!codexQuestionsExpanded) toggleCodexQuestionsPane();
  }

  async function submitCodexTranscriptQuestionAnswers(): Promise<void> {
    const questions = codexPendingTranscriptQuestions;
    if (
      codexQuestionBatchSubmitting ||
      !questions.length ||
      questions.some(
        (q) => !codexTranscriptQuestionDrafts[q.questionId ?? ""]?.trim(),
      )
    )
      return;
    const sourceEpoch = codexTurnSourceEpoch;
    codexQuestionBatchSubmitting = true;
    codexQuestionBatchIds = new Set(questions.map((q) => q.questionId!));
    codexQuestionError = "";
    const payload = {
      text: questions
        .map((q) =>
          codexAsyncQuestionAnswerText(
            q.text,
            codexTranscriptQuestionDrafts[q.questionId!]!.trim(),
          ),
        )
        .join("\n\n"),
      attachments: [] as ImageInlineAttachment[],
    };
    try {
      let accepted = true;
      if (codexRunning && codexActiveTurnId)
        accepted = await startCodexTurn(payload, {
          steer: true,
          restoreComposerOnFailure: false,
        });
      else if (codexRunning) enqueueCodexPayload(payload);
      else
        accepted = await startCodexTurn(payload, {
          steer: false,
          restoreComposerOnFailure: false,
        });
      if (codexTurnSourceEpoch !== sourceEpoch) return;
      if (!accepted) {
        codexQuestionError =
          sendError || "Could not send answers. Please try again.";
        if (!codexQuestionsExpanded) toggleCodexQuestionsPane();
        return;
      }
      answeredAsyncQuestionIds = new Set([
        ...answeredAsyncQuestionIds,
        ...questions.map((q) => q.questionId!),
      ]);
      const remaining = { ...codexTranscriptQuestionDrafts };
      for (const question of questions) delete remaining[question.questionId!];
      codexTranscriptQuestionDrafts = remaining;
    } finally {
      if (codexTurnSourceEpoch === sourceEpoch) {
        codexQuestionBatchSubmitting = false;
        codexQuestionBatchIds = new Set();
      }
    }
  }

  async function steerCodexMessage(): Promise<void> {
    const payload = currentCodexPayload();
    if (!payload || !codexActiveTurnId) return;
    const fromRect = composerMotionSourceRect();
    clearCodexComposer();
    const sendPromise = startCodexTurn(payload, {
      steer: true,
      sourceRect: fromRect,
    });
    await sendPromise;
  }

  async function drainCodexQueue(): Promise<void> {
    if (!codexAppLiveStateActive || disposing || codexQueueBlocked || codexQueueDraining || codexRunning || sending || awaitingInput || codexQueuedMessages.length === 0)
      return;
    const [next, ...rest] = codexQueuedMessages;
    if (!next) return;
    codexQueueDraining = true;
    const sourceEpochAtSend = codexTurnSourceEpoch;
    codexQueuedMessages = rest;
    try {
      const ok = await startCodexTurn(next, { steer: false, fromQueue: next });
      if (!ok && codexTurnSourceEpoch === sourceEpochAtSend) {
        codexQueueBlocked = true;
      }
    } finally {
      if (codexTurnSourceEpoch === sourceEpochAtSend) {
        codexQueueDraining = false;
      }
    }
  }

  function beginEditCodexQueuedMessage(
    item: CodexQueuedMessage<ImageInlineAttachment>,
  ): void {
    codexQueueExpanded = true;
    if (editingCodexQueueId !== item.id) {
      editingCodexQueueDraft ??= {
        text: inputText,
        attachments: [...composerAttachments],
      };
    }
    editingCodexQueueId = item.id;
    inputText = item.text;
    composerAttachments = [...item.attachments];
    openComposerAttachmentIndex = null;
    sendError = "";
  }

  function finishCodexQueueEdit(restoreDraft: boolean): void {
    const draft = editingCodexQueueDraft;
    editingCodexQueueId = null;
    editingCodexQueueDraft = null;
    if (restoreDraft && draft) {
      inputText = draft.text;
      composerAttachments = draft.attachments;
    } else {
      clearCodexComposer();
    }
  }

  function cancelEditCodexQueuedMessage(): void {
    finishCodexQueueEdit(true);
  }

  function saveCodexQueuedMessage(
    id: string | null = editingCodexQueueId,
  ): void {
    if (!id) return;
    if (!canSaveCodexQueueEdit(inputText, composerAttachments)) return;
    codexQueuedMessages = updateCodexQueuedMessage(codexQueuedMessages, id, {
      text: inputText,
      attachments: composerAttachments,
    });
    codexQueueBlocked = false;
    finishCodexQueueEdit(true);
  }

  function removeCodexQueuedMessage(id: string): void {
    codexQueuedMessages = removeCodexQueueItem(codexQueuedMessages, id);
    codexQueueBlocked = false;
    if (editingCodexQueueId === id) cancelEditCodexQueuedMessage();
  }

  function reorderCodexQueueItem(id: string, beforeId: string | null): void {
    const next = reorderCodexQueuedMessage(codexQueuedMessages, id, beforeId);
    if (next === codexQueuedMessages) return;
    codexQueuedMessages = next;
    codexQueueBlocked = false;
  }

  function mergeCodexQueuedMessageIntoPrevious(id: string): void {
    const next = mergeCodexQueuedMessageUp(codexQueuedMessages, id);
    if (next === codexQueuedMessages) return;
    codexQueuedMessages = next;
    codexQueueBlocked = false;
    if (editingCodexQueueId === id) finishCodexQueueEdit(true);
  }

  function onCodexQueueDragStart(
    e: DragEvent,
    item: CodexQueuedMessage<ImageInlineAttachment>,
  ): void {
    if (editingCodexQueueId) {
      e.preventDefault();
      return;
    }
    draggingCodexQueueId = item.id;
    codexQueueDropBeforeId = null;
    codexQueueDropAtEnd = false;
    e.dataTransfer?.setData("text/plain", item.id);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
  }

  function onCodexQueueDragOver(e: DragEvent, beforeId: string | null): void {
    if (!draggingCodexQueueId) return;
    if (beforeId === draggingCodexQueueId) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    codexQueueDropBeforeId = beforeId;
    codexQueueDropAtEnd = beforeId === null;
  }

  function clearCodexQueueDragState(): void {
    draggingCodexQueueId = null;
    codexQueueDropBeforeId = null;
    codexQueueDropAtEnd = false;
  }

  function onCodexQueueDrop(e: DragEvent, beforeId: string | null): void {
    const id =
      draggingCodexQueueId || e.dataTransfer?.getData("text/plain") || null;
    if (!id) return;
    e.preventDefault();
    reorderCodexQueueItem(id, beforeId);
    clearCodexQueueDragState();
  }

  async function runCodexQueuedMessage(
    item: CodexQueuedMessage<ImageInlineAttachment>,
  ): Promise<void> {
    if (codexRunning) return;
    codexQueueBlocked = false;
    codexQueuedMessages = codexQueuedMessages.filter((q) => q.id !== item.id);
    if (editingCodexQueueId === item.id) cancelEditCodexQueuedMessage();
    await startCodexTurn(
      { text: item.text, attachments: item.attachments },
      { steer: false, fromQueue: item },
    );
  }

  async function steerCodexQueuedMessage(
    item: CodexQueuedMessage<ImageInlineAttachment>,
  ): Promise<void> {
    if (!codexActiveTurnId) return;
    codexQueueBlocked = false;
    codexQueuedMessages = codexQueuedMessages.filter((q) => q.id !== item.id);
    if (editingCodexQueueId === item.id) cancelEditCodexQueuedMessage();
    await startCodexTurn(
      { text: item.text, attachments: item.attachments },
      { steer: true },
    );
  }

  async function stopCodexTurn(): Promise<boolean> {
    if (!session?.sessionId) return false;
    try {
      const response = await fetch(apiUrl("/api/codex-app/turns/interrupt", daemonId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: session.sessionId,
          turnId: codexActiveTurnId,
        }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error ?? `Interrupt failed (HTTP ${response.status})`);
      }
      return true;
    } catch (e) {
      sendError = e instanceof Error ? e.message : String(e);
      return false;
    }
  }

  async function stopCodexVisualAppSession(): Promise<void> {
    if (disposing) return;
    disposing = true;
    codexQueueBlocked = true;
    try {
      if (codexRunning && !(await stopCodexTurn())) return;
      sending = false;
      codexActiveTurnId = null;
      awaitingInput = false;
      onStopVisualApp?.();
    } finally { disposing = false; }
  }

  function codexRequestKey(req: CodexAppEvent): string {
    return `${daemonId ?? "local"}:${String(req.id ?? `${req.method}:${req.receivedAt}`)}`;
  }

  function codexRequestQuestions(req: CodexAppEvent): CodexUserInputQuestion[] {
    const questions = req.params.questions;
    if (!Array.isArray(questions)) return [];
    return questions
      .map((q) => (q && typeof q === "object" ? q : null))
      .filter((q): q is Record<string, unknown> => !!q)
      .map((q, idx) => {
        const options: CodexUserInputOption[] | null = Array.isArray(q.options)
          ? q.options.flatMap((opt) => {
              if (!opt || typeof opt !== "object") return [];
              const obj = opt as Record<string, unknown>;
              const label = typeof obj.label === "string" ? obj.label : "";
              if (!label) return [];
              return [
                {
                  label,
                  description:
                    typeof obj.description === "string"
                      ? obj.description
                      : undefined,
                },
              ];
            })
          : null;
        return {
          id: typeof q.id === "string" && q.id ? q.id : `q${idx}`,
          header: typeof q.header === "string" ? q.header : undefined,
          question: typeof q.question === "string" ? q.question : "",
          isOther: q.isOther === true,
          isSecret: q.isSecret === true,
          options,
        };
      });
  }

  function codexQuestionDraft(
    req: CodexAppEvent,
    q: CodexUserInputQuestion,
  ): string {
    return codexRequestDrafts[codexRequestKey(req)]?.[q.id] ?? "";
  }

  function setCodexQuestionDraft(
    req: CodexAppEvent,
    q: CodexUserInputQuestion,
    value: string,
  ): void {
    const key = codexRequestKey(req);
    codexRequestDrafts = {
      ...codexRequestDrafts,
      [key]: { ...(codexRequestDrafts[key] ?? {}), [q.id]: value },
    };
  }

  function codexCanAcceptForSession(req: CodexAppEvent): boolean {
    return (
      codexRequestSupportsPersistence(req, "session") &&
      codexRequestAllowsAction(req, "acceptForSession")
    );
  }

  function codexCanAcceptAlways(req: CodexAppEvent): boolean {
    return codexRequestSupportsPersistence(req, "always");
  }

  async function answerCodexRequest(
    req: CodexAppEvent,
    action:
      | "accept"
      | "acceptForSession"
      | "acceptAlways"
      | "acceptWithExecpolicyAmendment"
      | "applyNetworkPolicyAmendment"
      | "decline"
      | "cancel",
  ): Promise<boolean> {
    const requestKey = codexRequestKey(req);
    if (req.id === undefined || codexRespondingRequestIds.has(requestKey))
      return false;
    if (
      action === "accept" &&
      codexIsUserInputRequest(req) &&
      codexRequestQuestions(req).some((q) => !codexQuestionDraft(req, q).trim())
    )
      return false;
    const sourceEpoch = codexTurnSourceEpoch;
    if (codexIsUserInputRequest(req)) {
      if (sendError === codexQuestionError) sendError = "";
      codexQuestionError = "";
    }
    codexRespondingRequestIds = new Set(codexRespondingRequestIds).add(
      requestKey,
    );
    const answers: Record<string, { answers: string[] }> = {};
    if (codexIsUserInputRequest(req)) {
      for (const q of codexRequestQuestions(req)) {
        const value = codexQuestionDraft(req, q).trim();
        if (value) answers[q.id] = { answers: [value] };
      }
    }
    const result = codexRequestResponseResult(req, action, answers);
    try {
      const res = await fetch(
        apiUrl(
          `/api/codex-app/requests/${encodeURIComponent(String(req.id))}/respond`,
          daemonId,
        ),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ result }),
        },
      );
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      codexRequests = codexRequests.filter((request) => request !== req);
      const { [requestKey]: _removed, ...remainingDrafts } = codexRequestDrafts;
      codexRequestDrafts = remainingDrafts;
      if (codexTurnSourceEpoch !== sourceEpoch) return false;
      if (codexIsUserInputRequest(req)) {
        const requestId = String(req.id ?? req.seq ?? req.receivedAt);
        const answered = new Set(answeredAsyncQuestionIds);
        for (const question of codexRequestQuestions(req)) {
          answered.add(`${requestId}:${question.id}`);
        }
        answeredAsyncQuestionIds = answered;
      }
      awaitingInput = codexRequests.some(
        (request) => !request.threadId || request.threadId === effectiveSessionId,
      );
      return true;
    } catch (e) {
      if (codexTurnSourceEpoch === sourceEpoch) {
        sendError = e instanceof Error ? e.message : String(e);
        if (codexIsUserInputRequest(req)) {
          codexQuestionError = sendError;
          if (!codexQuestionsExpanded) toggleCodexQuestionsPane();
        }
      }
      return false;
    } finally {
      if (codexTurnSourceEpoch === sourceEpoch) {
        const next = new Set(codexRespondingRequestIds);
        next.delete(requestKey);
        codexRespondingRequestIds = next;
      }
    }
  }

  async function sendMessage() {
    if (agent === "ollama") {
      await sendOllamaMessage();
      return;
    }
    if (agent === "codex") {
      await sendCodexMessage();
      return;
    }
    const text = inputText.trim();
    if (!text || sending || !session?.sessionId || !session.cwd) return;
    sending = true;
    sendError = "";
    // Capture the message count at send time. We clear the composer only
    // once a *new* message lands in the JSONL — see load() below.
    pendingSinceLen = session.messages.length;
    if (pendingTimer) clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => {
      if (pendingSinceLen !== null) {
        sendError = `${agentDisplayName()} didn't respond in 90s — try again or check agent logs`;
        pendingSinceLen = null;
        sending = false;
      }
    }, 90_000);
    try {
      const res = await fetch(apiUrl("/api/session/send", daemonId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent,
          sessionId: session.sessionId,
          cwd: session.cwd,
          text,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
    } catch (e) {
      sendError = e instanceof Error ? e.message : String(e);
      pendingSinceLen = null;
      sending = false;
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
    }
    // Note: we don't clear inputText or set sending=false here on success —
    // load() does it once it observes the new message(s) on disk.
  }

  $: showChatComposer =
    mode === "read" &&
    renderReadBody &&
    (agent === "ollama" ||
      (agent === "codex" && codexVisualAppSurface && !codexAppTransport));
  $: stoppedTranscriptSurface =
    mode === "read" && !showChatComposer && !visualTranscriptActive;
  let lastFocusComposerSeq = 0;
  let terminalInput: { focusInput(): void; stopForSettings(): Promise<string> } | null = null;
  $: if (focusComposerSeq > 0 && focusComposerSeq !== lastFocusComposerSeq) {
    lastFocusComposerSeq = focusComposerSeq;
    void focusComposerInput();
  }
  $: codexQuestionSummary = codexQuestionRequestSummary(
    codexRequests.filter(
      (req) => !req.threadId || req.threadId === effectiveSessionId,
    ),
  );
  $: codexPendingTranscriptQuestions = visualPendingQuestions<
    NormalizedBlock,
    NormalizedMessage
  >(session?.messages ?? [], answeredAsyncQuestionIds).filter(
    (question) =>
      !question.questionId ||
      !codexQuestionRequestTarget(
        codexQuestionSummary.questionRequests,
        question.questionId,
      ),
  );
  $: codexQuestionAnswerDrafts = {
    ...codexTranscriptQuestionDrafts,
    ...Object.fromEntries(
      codexQuestionSummary.questionRequests.flatMap((req) =>
        codexRequestQuestions(req).map((q) => [
          `${String(req.id ?? req.seq ?? req.receivedAt)}:${q.id}`,
          codexRequestDrafts[codexRequestKey(req)]?.[q.id] ?? "",
        ]),
      ),
    ),
  };
  $: codexQuestionReviewIds = new Set([
    ...(codexPendingTranscriptQuestions.length > 1
      ? codexPendingTranscriptQuestions.map((q) => q.questionId!)
      : []),
    ...codexQuestionSummary.questionRequests.flatMap((req) =>
      codexRequestQuestions(req).length > 1
        ? codexRequestQuestions(req).map(
            (q) => `${String(req.id ?? req.seq ?? req.receivedAt)}:${q.id}`,
          )
        : [],
    ),
  ]);
  $: codexQuestionSubmittingIds = new Set([
    ...(codexQuestionBatchSubmitting ? codexQuestionBatchIds : []),
    ...codexQuestionSummary.questionRequests.flatMap((req) =>
      codexRespondingRequestIds.has(codexRequestKey(req))
        ? codexRequestQuestions(req).map(
            (q) => `${String(req.id ?? req.seq ?? req.receivedAt)}:${q.id}`,
          )
        : [],
    ),
  ]);

  $: codexPendingQuestionCount =
    codexQuestionSummary.questionCount + codexPendingTranscriptQuestions.length;
  $: codexSubagents = trackSessionSubagents(visualSessionMessages);
  $: codexActiveSubagents = codexSubagents.filter(
    (subagent) =>
      subagent.status !== "completed" && subagent.status !== "failed",
  );
  $: {
    const key = `${sessionMessageSource.kind}\0${effectiveSessionId}\0${source}\0${daemonId ?? ""}\0${effectiveSessionCwd}\0${renderOnly}`;
    if (key !== childUsageKey || subagentUsageLoader !== childUsageLoaderUsed) {
      childUsageTracker?.stop();
      childUsageKey = key;
      childUsageRefreshKey = "";
      childUsageLoaderUsed = subagentUsageLoader;
      childUsage = new Map();
      childUsageErrors = new Map();
      const loader = subagentUsageLoader ?? (!renderOnly && agent === "codex" && sessionMessageSource.kind !== "unavailable" ? createDaemonSubagentUsageLoader({ live: sessionMessageSource.kind === "app-server", cwd: effectiveSessionCwd, daemonId, transport: codexAppTransport }) : undefined);
      childUsageTracker = loader ? createSubagentUsageTracker(loader, (usage, errors) => { childUsage = usage; childUsageErrors = errors; }, effectiveSessionId) : undefined;
    }
  }
  $: if (renderReadBody && columnNearViewport && childUsageTracker) {
    const children = codexSubagents.filter(child => child.id && !child.isParent && child.id !== effectiveSessionId);
    const refreshKey = `${childUsageKey}\0${codexRunning}\0${children.map(child => `${child.id}:${child.status}`).join("|")}`;
    if (refreshKey !== childUsageRefreshKey) {
      childUsageRefreshKey = refreshKey;
      childUsageTracker.ensure(children.map(child => child.id!), true);
    }
  }
  onMount(() => {
    const timer = setInterval(() => {
      if (renderReadBody && columnNearViewport && (codexRunning || codexActiveSubagents.length)) childUsageTracker?.ensure([...childUsage.keys(), ...codexActiveSubagents.filter(child => child.id && !child.isParent).map(child => child.id!)], true);
    }, 5000);
    return () => { clearInterval(timer); childUsageTracker?.stop(); };
  });
  $: showComposerTray =
    codexVisualAppSurface && codexQuestionSummary.otherRequests.length > 0;
  $: if (
    codexPendingQuestionCount === 0 &&
    codexQuestionsExpanded
  ) {
    codexQuestionsExpanded = false;
  }
  $: if (codexActiveSubagents.length === 0 && codexSubagentsExpanded) {
    codexSubagentsExpanded = false;
  }
  $: if (codexQueuedMessages.length === 0 && codexQueueExpanded) {
    codexQueueExpanded = false;
  }
  $: if (!codexLatestPlan && codexPlanExpanded) {
    codexPlanExpanded = false;
  }
  $: if (!codexLatestGoal && codexGoalExpanded) {
    codexGoalExpanded = false;
  }
  $: composerWarnings = sendError ? [sendError] : [];
  $: if (composerWarnings.length === 0 && codexWarningsExpanded) {
    codexWarningsExpanded = false;
  }

  $: composerPlaceholder = editingCodexQueueId
    ? "Edit queued message…"
    : agent === "codex"
      ? "Message Codex…"
      : `Message ${model || "Ollama"}…`;

  async function focusComposerInput(): Promise<void> {
    await tick();
    if (typeof requestAnimationFrame === "function") {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    }
    if (mode === "terminal") {
      terminalInput?.focusInput();
      return;
    }
    if (!showChatComposer || !composerInputEl || composerInputEl.disabled)
      return;
    composerInputEl.focus({ preventScroll: true });
    const end = composerInputEl.value.length;
    composerInputEl.setSelectionRange(end, end);
  }

  function onComposerKey(e: KeyboardEvent) {
    // Enter sends. Shift+Enter inserts a newline. IME composition keeps
    // its own use of Enter and must not trigger a send.
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (editingCodexQueueId) {
        saveCodexQueuedMessage();
        return;
      }
      void sendMessage();
    }
  }

  function codexPlanBadgeLabel(plan: VisualPlan | undefined): string {
    if (!plan) return "Todo";
    return `Todo: ${plan.completed}/${plan.total}`;
  }

  function codexGoalBadgeLabel(goal: VisualGoal | undefined): string {
    if (!goal) return "Goal";
    if (goal.status && goal.status !== "active") {
      return `Goal: ${codexGoalStatusLabel(goal.status)}`;
    }
    return "Goal";
  }

  function codexGoalStatusLabel(status: string): string {
    if (status === "active") return "Active";
    if (status === "paused") return "Paused";
    if (status === "blocked") return "Blocked";
    if (status === "usageLimited" || status === "usage_limited") {
      return "Usage limited";
    }
    if (status === "budgetLimited" || status === "budget_limited") {
      return "Budget limited";
    }
    if (status === "complete" || status === "completed") return "Complete";
    return status.replace(/_/g, " ");
  }

  function codexGoalTimeLabel(seconds: number | undefined): string {
    if (typeof seconds !== "number" || !Number.isFinite(seconds)) return "";
    const start = new Date(0).toISOString();
    const end = new Date(Math.max(0, seconds) * 1000).toISOString();
    return formatVisualWorkDuration(start, end) ?? "";
  }

  function codexPlanStatusLabel(status: string): string {
    if (status === "completed") return "Done";
    if (status === "in_progress") return "Doing";
    if (status === "pending") return "Todo";
    return status.replace(/_/g, " ");
  }

  function codexPlanStatusIcon(status: string): string {
    if (status === "completed") return "✓";
    if (status === "in_progress") return "•";
    return "○";
  }

  function toggleCodexPlanPane(): void {
    codexPlanExpanded = !codexPlanExpanded;
    if (codexPlanExpanded) {
      codexGoalExpanded = false;
      codexQueueExpanded = false;
      codexQuestionsExpanded = false;
      codexWarningsExpanded = false;
      codexSubagentsExpanded = false;
    }
  }

  function toggleCodexGoalPane(): void {
    codexGoalExpanded = !codexGoalExpanded;
    if (codexGoalExpanded) {
      codexPlanExpanded = false;
      codexQueueExpanded = false;
      codexQuestionsExpanded = false;
      codexWarningsExpanded = false;
      codexSubagentsExpanded = false;
    } else {
      cancelCodexGoalEdit();
    }
  }

  function toggleCodexQueuePane(): void {
    codexQueueExpanded = !codexQueueExpanded;
    if (codexQueueExpanded) {
      codexGoalExpanded = false;
      codexPlanExpanded = false;
      codexQuestionsExpanded = false;
      codexWarningsExpanded = false;
      codexSubagentsExpanded = false;
    }
  }

  function toggleCodexQuestionsPane(): void {
    codexQuestionsExpanded = !codexQuestionsExpanded;
    if (codexQuestionsExpanded) {
      codexGoalExpanded = false;
      codexPlanExpanded = false;
      codexQueueExpanded = false;
      codexWarningsExpanded = false;
      codexSubagentsExpanded = false;
    }
  }

  function toggleCodexSubagentsPane(): void {
    codexSubagentsExpanded = !codexSubagentsExpanded;
    if (codexSubagentsExpanded) {
      codexGoalExpanded = false;
      codexPlanExpanded = false;
      codexQueueExpanded = false;
      codexQuestionsExpanded = false;
      codexWarningsExpanded = false;
    }
  }

  function toggleCodexWarningsPane(): void {
    codexWarningsExpanded = !codexWarningsExpanded;
    if (codexWarningsExpanded) {
      codexGoalExpanded = false;
      codexPlanExpanded = false;
      codexQueueExpanded = false;
      codexQuestionsExpanded = false;
      codexSubagentsExpanded = false;
    }
  }

  function agentDisplayName(): string {
    if (agent === "claude") return "Claude";
    if (agent === "codex") return "Codex";
    if (agent === "copilot") return "Copilot";
    if (agent === "ollama") return model || "Ollama";
    return "Agent";
  }

  function relTimeFromNow(ts: number): string {
    const s = Math.floor((Date.now() - ts) / 1000);
    if (s < 2) return "just now";
    if (s < 60) return `${s}s ago`;
    return `${Math.floor(s / 60)}m ago`;
  }

  $: {
    const threadId = codexEventThreadIdForSession({
      agent,
      mode,
      sessionId: effectiveSessionId,
      liveCodexApp: codexAppLiveStateActive,
    });
    if (threadId) openCodexEventStream(threadId);
    else closeCodexEventStream();
  }

  $: if (
    codexAppLiveStateActive &&
    !disposing &&
    !codexRunning &&
    !sending &&
    !awaitingInput &&
    codexQueuedMessages.length > 0 &&
    !codexQueueDraining &&
    !codexQueueBlocked
  ) {
    void drainCodexQueue();
  }

  // Scroll-to-bottom policy:
  //   - First render (right after open or after switching sessions): jump
  //     to the newest message so you see "now".
  //   - Subsequent renders: only follow the tail if the user was already
  //     pinned near the bottom. This includes the nested live "Worked for…"
  //     scroller; live deltas inside that foldout need to tail like a TUI.
  $: {
    sessionScroll.setElement(messagesEl);
    if (messagesEl) {
      sessionScroll.updateTail(visualTranscriptTailKey(visualSessionMessages));
    }
  }

  // Live sync. Registers with the SHARED session poller instead of running a
  // per-column setInterval: one timer + one batched request per daemon for the
  // whole dashboard, instead of ~50 req/s when 30+ columns are open (see
  // plans/performance.md "per-column session-poll storm"). The poller is
  // idle-gated and resume-aware centrally; it dispatches transcript bodies via
  // onSession for transcript/review panes and this column's active-sends slice
  // via onInflight.
  //
  // Message ownership is intentionally exclusive. Live Codex app panes use
  // app-server history plus SSE events end to end; transcript/review panes use
  // the JSONL session poller end to end. `transcriptSource` may arrive after a
  // live app-server pane mounts, but it must not move that pane onto the
  // transcript poller.

  let unregisterPoll: (() => void) | null = null;
  let mounted = false;
  let registeredPollKey = "";

  function syncSessionPollRegistration(): void {
    if (!mounted) return;
    const transcriptSource =
      sessionMessageSource.kind === "transcript"
        ? sessionMessageSource.source
        : "";
    const nextKey =
      shouldPollTranscript && transcriptSource
        ? `${daemonId ?? ""}\0${transcriptSource}`
        : "";
    if (nextKey === registeredPollKey) return;
    if (unregisterPoll) {
      unregisterPoll();
      unregisterPoll = null;
    }
    registeredPollKey = nextKey;
    if (!nextKey) return;
    unregisterPoll = registerSessionPoll({
      source: transcriptSource,
      daemonId,
      getSessionId: () => session?.sessionId,
      getMinMessages: () => visualHistoryMinMessages,
      needsInitialSession: () => mode === "read" && !session && !error && !document.hidden,
      // Skip passing rows before reading layout. Keep the geometry check
      // for a previously visible row that just folded or entered Zen,
      // before its observer has delivered the exit.
      shouldPollSession: () =>
        columnNearViewport &&
        ollamaStreamingIdx === null &&
        !codexAppHistorySourceActive &&
        sessionElementNearViewport(),
      onSession: (bodyText, etag) => {
        if (ollamaStreamingIdx !== null || codexAppHistorySourceActive) return;
        if (bodyText === lastResponseBody) return;
        lastEtag = etag;
        lastResponseBody = bodyText;
        try {
          applyParsedSession(JSON.parse(bodyText) as NormalizedSession);
        } catch (e) {
          error = e instanceof Error ? e.message : String(e);
        }
      },
      onSessionPatch: (patch, etag) => {
        if (ollamaStreamingIdx !== null || codexAppHistorySourceActive) return;
        lastEtag = etag;
        applySessionPatch(patch);
      },
      onInflight: (list) => {
        inflight = list as unknown as InflightRec[];
      },
    });
  }

  $: {
    void sessionMessageSource;
    void shouldPollTranscript;
    void daemonId;
    syncSessionPollRegistration();
  }

  onMount(() => {
    mounted = true;
    unregisterMcpInput = registerSessionInput({
      matches: (target, id) => !daemonId && (target === source || (sessionMessageSource.kind === "transcript" && target === sessionMessageSource.source) || (!!id && (id === session?.sessionId || id === resumeSessionId))),
      act: mcpInput.act,
    });
    void loadModelsDevPricing().then((snapshot) => {
      if (mounted) modelsDevPricing = snapshot;
    });
    observeSessionVisibility();
    window.addEventListener(STAGE_PROMPT_EVENT, onStagePrompt);
    // Backgrounding the tab should mute a held PTY; foregrounding resumes it.
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", refreshTerminalHold);
    }
    syncSessionPollRegistration();
  });

  onDestroy(() => {
    unregisterMcpInput?.();
    sessionScroll.dispose();
    window.removeEventListener(STAGE_PROMPT_EVENT, onStagePrompt);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", refreshTerminalHold);
    }
    terminalHold.close();
    if (unregisterPoll) unregisterPoll();
    unregisterPoll = null;
    registeredPollKey = "";
    mounted = false;
    historyRead?.abort();
    sessionVisibilityObs?.disconnect();
    sessionVisibilityObs = null;
    cancelReveal?.();
    if (pendingTimer) clearTimeout(pendingTimer);
    if (codexEventSettleTimer !== null) {
      clearTimeout(codexEventSettleTimer);
      codexEventSettleTimer = null;
    }
    if (codexAppHistoryRetryTimer !== null) {
      clearTimeout(codexAppHistoryRetryTimer);
      codexAppHistoryRetryTimer = null;
    }
    closeCodexEventStream();
    if (disposeGraceTimer) clearTimeout(disposeGraceTimer);
    if (tuiSummaryTimer) clearInterval(tuiSummaryTimer);
    backgroundSummaryAbort?.abort();
    backgroundSummaryAbort = null;
    cancelPinHide();
  });
</script>

{#snippet composerActionIcon(
  name:
    | "cancel"
    | "edit"
    | "merge-up"
    | "queue"
    | "remove"
    | "run"
    | "save"
    | "send"
    | "steer"
    | "stop",
)}
  <svg
    class="composer-action-icon"
    viewBox="0 0 24 24"
    aria-hidden="true"
    focusable="false"
  >
    {#if name === "send"}
      <path d="M12 19V5" />
      <path d="M5 12l7-7 7 7" />
    {:else if name === "queue"}
      <circle cx="12" cy="4" r="1.15" />
      <circle cx="12" cy="7.2" r="1.15" />
      <path d="M12 20V10.5" />
      <path d="M5 17l7-7 7 7" />
    {:else if name === "stop"}
      <rect x="7" y="7" width="10" height="10" rx="1.6" />
    {:else if name === "steer"}
      <path d="M9 7l-5 5 5 5" />
      <path d="M5 12h9a5 5 0 0 1 5 5v1" />
    {:else if name === "save"}
      <path d="M5 12.5l4.2 4.2L19 7" />
    {:else if name === "cancel" || name === "remove"}
      <path d="M6 6l12 12" />
      <path d="M18 6L6 18" />
    {:else if name === "edit"}
      <path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3z" />
      <path d="M14 7l3 3" />
    {:else if name === "merge-up"}
      <path d="M12 20V6" />
      <path d="M7 11l5-5 5 5" />
      <path d="M6 4h12" />
    {:else if name === "run"}
      <path d="M8 5l11 7-11 7z" />
    {/if}
  </svg>
{/snippet}

<div
  class="session"
  class:awaiting-input={(mode === "terminal" || codexVisualAppSurface) &&
    awaitingInput}
  class:read-mode={mode === "read"}
  class:terminal-transcript-surface={mode === "read" &&
    transcriptSurface === "terminal"}
  class:stopped-transcript-surface={stoppedTranscriptSurface}
  class:tail-following={visualTailFollowActive && !showChatComposer}
  class:empty-chat-composer={showChatComposer && !waitingForLiveHistory &&
    (session?.messages.length ?? 0) === 0}
  bind:this={sessionEl}
  use:watchColdPreview={coldPreviewUrl}
  on:mousemove={onSessionMouseMove}
  on:mouseleave={onSessionMouseLeave}
  role="presentation"
>
  <!-- Header + the pinned "last message" reminder live in the same
       relative box so the pin can hang below the header without
       pushing the TUI down. The pin floats over the top of the TUI
       (no layout impact); hover reveals the full text. -->
  <div class="session-head-stack">
    <SessionHeader
    outputShared={terminalOutputShared}
      {agent}
      agentLabel={agent === "ollama"
        ? model || undefined
        : agent === "claude"
          ? claudeModelAlias(claudeModel ?? model)
          : codexAgentLabel}
      agentIcon={agentEffortIcon}
      {agentSettings}
      settingsNotice={codexUsesAppModelCatalog && codexModelsAwaitingRestart.length
        ? "New Codex models are installed. Restart Treetop’s background broker after active work finishes to use them."
        : undefined}
      source={titleStorageSource}
      {manualTitle}
      aiTitle={summaryTitle}
      titleEditable={!renderOnly}
      {mode}
      canResume={sessionResumeTarget !== null}
      canEnd={mode === "read"
        ? codexVisualAppCanStop || (!!attachTermId && !cliExited)
        : !!effectiveSessionId && (agent === "claude" || agent === "codex")}
      showEndInRead={codexVisualAppCanStop || (!!attachTermId && !cliExited)}
      {disposing}
      {awaitingInput}
      programStatus={mode === "terminal" ? programStatus : null}
      working={mode === "terminal"
        ? working && !awaitingInput
        : codexVisualAppSurface && codexWorking}
      loadedMessageCount={waitingForLiveHistory ? undefined : session?.messages.length}
      messageCountFallback={waitingForLiveHistory ? "Loading history…" : undefined}
      {totalMessageCount}
      lineCount={sessionLineCount ?? fileLineCount}
      fileSizeBytes={measuredFileSizeBytes ?? fileSizeBytes}
      {fileStatsExact}
      {contextTokens}
      {contextTokensExact}
      {contextWindow}
      {model}
      lastActivityIso={effectiveLastActivityIso}
      startedAtIso={session?.startedAt}
      sessionCost={sessionTokenCost}
      lastUserMessage={lastUserMessageWithContext}
      {pollCount}
      {lastLoadedAt}
      {inflight}
      {menuItems}
      titleTooltipExtra={summarySnippet || undefined}
      {starred}
      {onToggleStar}
      prepareSettingsApply={mode === "terminal" ? prepareTerminalSettings : undefined}
      onTitleSaved={(next) => onManualTitleSaved(next)}
      onSettingsOpen={() => {
        if (
          shouldLoadCodexModelCatalog({
            agent,
            cwd: effectiveSessionCwd,
          })
        )
          void loadCodexModels(effectiveSessionCwd);
      }}
      onResume={resumeCurrentSurface}
      onEndSession={mode === "read" && codexVisualAppSurface
        ? stopCodexVisualAppSession
        : disposeTerminal}
      onCancelInflight={cancelAllInflight}
      onFind={openSessionFind}
      {onClose}
      {onNavigateBack}
      {onDragStart}
      resumeTitle={resumeTitleForAgent(sessionResumeTarget)}
      endSessionTitle={mode === "read" && codexVisualAppSurface
        ? "Stop this visual session and keep its history open"
        : undefined}
      endSessionLabel={mode === "read" && codexVisualAppSurface
        ? "Stop"
        : undefined}
    />
    <ContextFindScope
      bind:this={sessionFindScope}
      root={sessionFindRoot()}
      kind="session"
      placeholder="Find in session..."
    />
    {#if mode === "terminal" && ((session && session.messages.length > 0) || (lastUserMessage && lastUserMessage.trim().length > 0))}
      <div
        class="pinned-last-msg-wrap tui-overlay-stack"
        class:revealed={pinnedRevealed}
      >
        {#if summarySnippet || summaryRefreshing || (session && session.messages.length > 0)}
          <div
            class="tui-summary-box"
            on:mouseenter={onOverlayEnter}
            on:mouseleave={onOverlayLeave}
          >
            <svg
              class="tui-overlay-icon"
              viewBox="0 0 24 24"
              width="11"
              height="11"
              fill="currentColor"
              aria-hidden="true"
            >
              {#each ICONS.ai.paths ?? [] as d}<path {d} />{/each}
            </svg>
            <div class="tui-summary-body">
              {#if summaryRefreshing}
                <span class="tui-summary-refreshing">
                  <LoadingSpinner
                    size="0.65rem"
                    thickness="2px"
                    label="Refreshing summary"
                  />
                  <span class="dim"
                    >refreshing{summaryModel
                      ? ` with ${summaryModel}`
                      : ""}…</span
                  >
                </span>
              {:else if summarySnippet}
                {#if shouldShowRefresh}<span class="dim">Outdated: </span>{/if}
                {summarySnippet}
                {#if summaryModel}
                  <span class="tui-summary-model">{summaryModel}</span>
                {/if}
              {:else}
                <button
                  type="button"
                  class="tui-summary-cta"
                  on:click={() => void summarizeFromChip()}
                  title="Summarize this session with a local Ollama model"
                  >Summarize</button
                >
              {/if}
            </div>
            {#if !summaryRefreshing}
              <button
                type="button"
                class="tui-summary-refresh"
                title={summaryModel
                  ? `Refresh summary with ${summaryModel}`
                  : "Refresh summary"}
                on:click={() => void summarizeFromChip()}
                aria-label="Refresh summary"
              >
                <svg
                  viewBox="0 0 24 24"
                  width="10"
                  height="10"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <polyline points="23 4 23 10 17 10" />
                  <polyline points="1 20 1 14 7 14" />
                  <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10" />
                  <path d="M20.49 15A9 9 0 0 1 5.64 18.36L1 14" />
                </svg>
              </button>
            {/if}
          </div>
        {/if}
        {#if lastUserMessage && lastUserMessage.trim().length > 0}
          <div
            class="pinned-last-msg"
            on:mouseenter={onOverlayEnter}
            on:mouseleave={onOverlayLeave}
          >
            <svg
              class="tui-overlay-icon"
              viewBox="0 0 24 24"
              width="11"
              height="11"
              fill="currentColor"
              aria-hidden="true"
            >
              {#each ICONS.speech.paths ?? [] as d}<path {d} />{/each}
            </svg>
            <span class="pinned-last-msg-text"
              >{lastUserMessageWithContext}</span
            >
          </div>
        {/if}
      </div>
    {/if}
    {#if mode === "read" && session && session.messages.length > 0}
      <!-- Unified overlay: one box that holds the Summarize CTA, the
           snippet, or the refreshing spinner — whichever applies.
           Stacks above the pinned-last-user-message just like TUI
           mode so we don't overlap with it. -->
      <div
        class="pinned-last-msg-wrap tui-overlay-stack"
        class:revealed={pinnedRevealed}
      >
        <div
          class="tui-summary-box"
          on:mouseenter={onOverlayEnter}
          on:mouseleave={onOverlayLeave}
        >
          <svg
            class="tui-overlay-icon"
            viewBox="0 0 24 24"
            width="11"
            height="11"
            fill="currentColor"
            aria-hidden="true"
          >
            {#each ICONS.ai.paths ?? [] as d}<path {d} />{/each}
          </svg>
          <div class="tui-summary-body">
            {#if summaryRefreshing}
              <span class="tui-summary-refreshing">
                <LoadingSpinner
                  size="0.65rem"
                  thickness="2px"
                  label="Refreshing summary"
                />
                <span class="dim"
                  >refreshing{summaryModel
                    ? ` with ${summaryModel}`
                    : ""}…</span
                >
              </span>
            {:else if summarySnippet}
              {#if shouldShowRefresh}<span class="dim">Outdated: </span>{/if}
              {summarySnippet}
              {#if summaryModel}
                <span class="tui-summary-model">{summaryModel}</span>
              {/if}
            {:else}
              <button
                type="button"
                class="tui-summary-cta"
                on:click={() => void summarizeFromChip()}
                title="Summarize this session with a local Ollama model"
                >Summarize</button
              >
              {#if summarizeNotice}
                <button
                  type="button"
                  class="tui-summary-notice"
                  class:clickable={noticeAction === "install"}
                  on:click={() => {
                    if (noticeAction === "install") {
                      dismissSummarizeNotice();
                      openSummarize(sessionFileSource);
                    } else {
                      dismissSummarizeNotice();
                    }
                  }}
                  title={noticeAction === "install"
                    ? "Open the install dialog"
                    : "Dismiss"}>{summarizeNotice}</button
                >
              {/if}
            {/if}
          </div>
          {#if summarySnippet && !summaryRefreshing}
            <button
              type="button"
              class="tui-summary-refresh"
              title={summaryModel
                ? `Refresh summary with ${summaryModel}`
                : "Refresh summary"}
              on:click={() => void summarizeFromChip()}
              aria-label="Refresh summary"
            >
              <svg
                viewBox="0 0 24 24"
                width="10"
                height="10"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <polyline points="23 4 23 10 17 10" />
                <polyline points="1 20 1 14 7 14" />
                <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10" />
                <path d="M20.49 15A9 9 0 0 1 5.64 18.36L1 14" />
              </svg>
            </button>
          {/if}
        </div>
        {#if lastUserMessage && lastUserMessage.trim().length > 0}
          <div
            class="pinned-last-msg"
            on:mouseenter={onOverlayEnter}
            on:mouseleave={onOverlayLeave}
          >
            <svg
              class="tui-overlay-icon"
              viewBox="0 0 24 24"
              width="11"
              height="11"
              fill="currentColor"
              aria-hidden="true"
            >
              {#each ICONS.speech.paths ?? [] as d}<path {d} />{/each}
            </svg>
            <span class="pinned-last-msg-text"
              >{lastUserMessageWithContext}</span
            >
          </div>
        {/if}
      </div>
    {/if}
  </div>

  {#snippet renderImageAttachmentFrame(
    src: string,
    label: string,
    extraClass: string,
    hasAlpha = false,
  )}
    <span
      class={`image-frame ${extraClass}`.trim()}
      class:image-frame-alpha={hasAlpha}
      title={label}
    >
      <img
        {src}
        alt={label}
        draggable="false"
        loading="lazy"
        decoding="async"
      />
    </span>
  {/snippet}

  {#if sendError && !showChatComposer}<p class="error" role="alert">{sendError}</p>{/if}
  {#if terminalMounted && effectiveSessionId}
    {#key terminalSettingsGeneration}
      <TerminalView
        bind:outputMenuItems={terminalOutputMenuItems}
        bind:outputSharingActive={terminalOutputShared}
        bind:outputSharingEnabled={terminalSharingEnabled}
        bind:this={terminalInput}
        cmd={agent === "codex"
          ? [
              // codex's `resume` subcommand takes a session id as a
              // positional arg (per `codex resume --help`: picker by
              // default, --last for most recent, or pass an id). We
              // don't pass `--dangerously-bypass-approvals-and-sandbox`
              // — that's the analog of claude's
              // `--allow-dangerously-skip-permissions` and we leave
              // approval policy to the user's codex config.
              "codex",
              "resume",
              ...(codexResumeModel ? ["--model", codexResumeModel] : []),
              ...codexTerminalConfigFlags(),
              effectiveSessionId,
            ]
          : [
              "claude",
              "--resume",
              effectiveSessionId,
              // Unlocks the in-TUI option to switch to dangerously-skip-permissions
              // (without enabling it by default). This is the flag from
              // `claude --help` whose description is exactly "Enable bypassing all
              // permission checks as an option, without it being enabled by default".
              // Without it, the slash-command toggle inside the TUI is unavailable.
              "--allow-dangerously-skip-permissions",
              // Model/effort overrides picked from the header menu. Switching
              // mid-thread is the "restart via resume" UX: the terminal view
              // remounts with the new flags while the session stays open.
              ...(claudeModel ? ["--model", claudeModel] : []),
              ...(claudeEffort ? ["--effort", claudeEffort] : []),
            ]}
        cwd={effectiveSessionCwd}
        ownerId={effectiveSessionId}
        {agent}
        sessionSource={source}
        {attachTermId}
        procName={`supergit-tui-${effectiveSessionId.slice(0, 8)}-${agent}`}
        {daemonId}
        onSpawn={(id) => {
          cliExited = false;
          terminalId = id;
          if (agent === "codex" && codexResumeModel) {
            codexModelAtLaunch = {
              id,
              source,
              model: codexResumeModel,
              recordedModel: codexDetectedModel,
            };
          } else if (codexModelAtLaunch?.id !== id) {
            codexModelAtLaunch = undefined;
          }
          onSpawn(id);
        }}
        onAwaitingChange={(a) => {
          awaitingInput = a;
          onAwaitingChange(a);
        }}
        onWorkingChange={(value) => { terminalOutputWorking = value; }}
        onProgramStatusChange={reportProgramStatus}
        onExit={handleTerminalExit}
      />
    {/key}
  {:else if mode === "terminal" || !renderReadBody || (!session && !error && (indexedLastUserMessage || coldPreview) && shouldPollTranscript)}
    {@const preview = coldPreview ?? sessionScrollPreview(visualSessionMessages, indexedLastUserMessage ?? lastUserMessage)}
    <div class="session-body-deferred" aria-hidden="true">
      {#if preview.prompt}<p class="preview-prompt" dir="auto">{preview.prompt}</p>{/if}
      {#if preview.reply}
        <p dir="auto">{preview.reply}</p>
      {:else if passingReply}
        <p dir="auto">{passingReply}</p>
      {:else if !preview.prompt && codexAppHistorySourceActive}
        <p class="muted">{awaitingInput ? "Waiting for input" : codexWorking ? "Working…" : "No preview yet"}</p>
      {/if}
    </div>
    {#if mode === "read" && renderReadBody && shouldPollTranscript && !session}
      <span class="preview-loading" role="status">Loading session…</span>
    {/if}
  {:else if error}
    <p class="error">{error}</p>
  {:else if !session && (loading || shouldPollTranscript)}
    <LoadingOverlay text="loading session…" />
  {:else if waitingForLiveHistory}
    {@const prompt = sessionScrollPreview([], indexedLastUserMessage).prompt}
    <div class="session-body-deferred live-loading">
      {#if prompt}<p class="preview-prompt" dir="auto">{prompt}</p>{/if}
      <span role="status">Loading conversation…</span>
    </div>
  {:else if codexVisualAppSurface && codexAppHistoryFailureText && session && session.messages.length === 0}
    <div class="history-load-error" role="alert">
      <p>{codexAppHistoryFailureText}</p>
      <button type="button" on:click={retryCodexAppThreadHistory}>Retry</button>
    </div>
  {:else if session && session.messages.length === 0 && !showChatComposer}
    <p class="muted small">
      {liveCodexApp
        ? "No messages yet."
        : "No messages parsed from this session."}
    </p>
  {:else if session}
    <VisualTranscript
      {agent}
      pricingModel={agent === "codex"
        ? codexLiveDetectedModel || codexModel || undefined
        : model}
      {modelsDevPricing}
      subagentUsage={childUsage}
      subagentUsageErrors={childUsageErrors}
      subagentUsageThrough={subagentUsageThrough}
      sessionId={effectiveSessionId}
      {daemonId}
      items={visualTranscriptItems}
      messageTurnIndexes={visualSessionMessageTurnIndexes}
      sessionCwd={effectiveSessionCwd}
      {transcriptSurface}
      {ollamaStreamingIdx}
      bind:messagesEl
      bind:expandedThinkingWorkKeys={visualExpandedThinkingWorkKeys}
      bind:openWorkFoldoutKeys={visualOpenWorkFoldoutKeys}
      bind:openWorkEntryKeys={visualOpenWorkEntryKeys}
      {onMessagesEnter}
      {onMessagesLeave}
      {onMessagesWheel}
      {onMessagesKeyDown}
      {onMessagesPointerDown}
      {onMessagesPointerUp}
      {onMessagesScroll}
      {onLiveWorkBodyScroll}
      loadingOlder={visualHistoryRequestInFlight}
      hiddenMessageCount={visualHistoryHiddenMessageCount}
      active={visualTranscriptActive}
      showLiveThinkingLine={codexVisualAppSurface && codexWorking}
      messageMotionSources={composerMessageMotionSources}
      onMessageMotionDone={clearComposerMessageMotion}
      onAnswerQuestion={codexVisualAppSurface
        ? answerCodexAsyncQuestion
        : undefined}
      questionAnswerDrafts={codexQuestionAnswerDrafts}
      questionReviewIds={codexQuestionReviewIds}
      questionSubmittingIds={codexQuestionSubmittingIds}
      onQuestionAnswerChange={codexVisualAppSurface ? setCodexQuestionAnswerDraft : undefined}
      {answeredAsyncQuestionIds}
      onOpenSubagent={openSubagentWithContext}
      parentTask={effectiveSessionId ? visibleSubagentParentContext(parentTaskContext, effectiveSessionId, sessionMessageSource.kind) : undefined}
      {onOpenRemotePath}
    />
  {/if}

  {#if codexVisualAppSurface && codexAppHistoryFailureText && session && session.messages.length > 0}
    <div class="history-load-warning" role="status">
      <span>{codexAppHistoryFailureText}</span>
      <button
        type="button"
        disabled={codexAppHistoryLoadingKey !== ""}
        on:click={retryCodexAppThreadHistory}
      >{codexAppHistoryLoadingKey ? "Retrying…" : "Retry"}</button>
    </div>
  {/if}

  {#if mode === "read" && session && session.messages.length > 0 && !showChatComposer}
    <button
      type="button"
      class="session-tail-follow"
      class:active={visualTailFollowActive}
      on:click={() => scrollTranscriptToEdge("end")}
      title={visualTailFollowActive ? "Following latest" : "Jump to latest"}
      aria-label={visualTailFollowActive
        ? "Following latest transcript messages"
        : "Jump to latest transcript message"}
    ></button>
  {/if}

  {#if showChatComposer}
    <!-- API-driven chat composer. Ollama streams through /api/ollama/chat;
         Codex App streams through its app-server event channel. -->
    <div class="composer-shell">
      {#if showComposerTray}
        <div class="composer-tray">
          <div class="codex-requests">
            {#each codexQuestionSummary.otherRequests as req (req.id)}
              {@const presentation = codexRequestPresentation(req)}
              <div class="codex-request">
                <div class="codex-request-main">
                  <div class="codex-request-heading">
                    <span class="codex-request-title">{presentation.title}</span>
                    {#if presentation.riskLevel}
                      <span class="codex-request-risk {presentation.riskLevel.toLowerCase()}"
                        >{presentation.riskLevel} risk</span
                      >
                    {/if}
                  </div>
                  {#if presentation.structured}
                    <div class="codex-request-message">{presentation.preview}</div>
                    {#if presentation.details.length}
                      <dl class="codex-request-details">
                        {#each presentation.details as detail (`${detail.label}:${detail.value}`)}
                          <div>
                            <dt>{detail.label}</dt>
                            <dd>{detail.value}</dd>
                          </div>
                        {/each}
                      </dl>
                    {/if}
                    {#if presentation.description}
                      <p class="codex-request-description">{presentation.description}</p>
                    {/if}
                  {:else}
                    <code
                      class="codex-request-preview"
                      title={presentation.preview}>{presentation.preview}</code
                    >
                  {/if}
                </div>
                <div class="codex-request-actions">
                  {#if codexRequestAllowsAction(req, "accept")}
                      <button
                        type="button"
                        on:click={() => void answerCodexRequest(req, "accept")}
                        title="Approve this Codex request">Accept</button
                      >
                    {/if}
                    {#if codexCanAcceptForSession(req)}
                      <button
                        type="button"
                        on:click={() =>
                          void answerCodexRequest(req, "acceptForSession")}
                        title="Approve similar Codex requests for this session"
                        >Session</button
                      >
                    {/if}
                    {#if codexCanAcceptAlways(req)}
                      <button
                        type="button"
                        on:click={() => void answerCodexRequest(req, "acceptAlways")}
                        title="Approve similar Codex requests permanently"
                        >Always</button
                      >
                    {/if}
                    {#if codexRequestAllowsAction(req, "acceptWithExecpolicyAmendment")}
                      <button
                        type="button"
                        on:click={() =>
                          void answerCodexRequest(
                            req,
                            "acceptWithExecpolicyAmendment",
                          )}
                        title="Approve and allow matching commands">Allow similar</button
                      >
                    {/if}
                    {#if codexRequestAllowsAction(req, "applyNetworkPolicyAmendment")}
                      <button
                        type="button"
                        on:click={() =>
                          void answerCodexRequest(
                            req,
                            "applyNetworkPolicyAmendment",
                          )}
                        title="Approve and remember this network rule"
                        >Allow network rule</button
                      >
                    {/if}
                    {#if codexRequestAllowsAction(req, "decline")}
                      <button
                        type="button"
                        on:click={() => void answerCodexRequest(req, "decline")}
                        title="Decline this Codex request">Decline</button
                      >
                    {/if}
                    {#if codexRequestAllowsAction(req, "cancel")}
                      <button
                        type="button"
                        on:click={() => void answerCodexRequest(req, "cancel")}
                        title="Cancel this Codex request">Cancel</button
                      >
                  {/if}
                </div>
              </div>
            {/each}
          </div>
        </div>
      {/if}
      {#if agent === "codex" && codexActiveSubagents.length && codexSubagentsExpanded}
        <ComposerPanel
          kind="subagents"
          ariaLabel="Codex subagents"
          list={true}
        >
          {#each codexActiveSubagents as subagent (subagent.id ?? visualSubagentLabel(subagent))}
            <ComposerPanelItem
              interactive={true}
              disabled={!subagent.id}
              tone={subagent.status === "running"
                ? "active"
                : subagent.status === "failed"
                  ? "danger"
                  : "default"}
              title={subagent.id
                ? `Open ${visualSubagentLabel(subagent)} · ${subagent.id}`
                : "This subagent has no resolvable session id"}
              onActivate={() => {
                if (subagent.id) openSubagentWithContext(subagent.id, transcriptSurface, subagent);
              }}
            >
              <div class="composer-panel-item-head">
                <strong class="composer-panel-item-title">
                  {visualSubagentLabel(subagent)}
                </strong>
                <span class="composer-panel-item-meta">{subagent.status}</span>
              </div>
              {#if subagent.model || subagent.effort || subagent.type}
                <div class="composer-panel-item-meta">
                  {[subagent.model, subagent.effort, subagent.type]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              {/if}
              {#if subagent.task}
                <div class="composer-panel-item-copy">{subagent.task}</div>
              {:else if subagent.taskEncrypted}
                <div class="composer-panel-item-copy muted">Task text is encrypted in this recording.</div>
              {/if}
              {#if subagent.result}
                <div class="composer-panel-item-copy muted">
                  {subagent.result}
                </div>
              {/if}
            </ComposerPanelItem>
          {/each}
        </ComposerPanel>
      {/if}
      {#if agent === "codex" && codexPendingQuestionCount && codexQuestionsExpanded}
        <ComposerPanel kind="questions" ariaLabel="Codex questions">
          {#if codexQuestionError}<p class="codex-question-error" role="alert">
              {codexQuestionError}
            </p>{/if}
          <div class="codex-requests">
            {#each codexQuestionSummary.questionRequests as req (req.id)}
              {@const submitting = codexRespondingRequestIds.has(
                codexRequestKey(req),
              )}
              {@const drafts = codexRequestDrafts[codexRequestKey(req)] ?? {}}
              <form
                class="codex-request question-request"
                on:submit|preventDefault={() =>
                  void answerCodexRequest(req, "accept")}
              >
                <div class="codex-request-questions">
                  {#each codexRequestQuestions(req) as q (q.id)}
                    <AsyncQuestionCard
                      questionId={q.id}
                      text={q.question || q.header}
                      options={q.options ?? []}
                      value={drafts[q.id] ?? ""}
                      secret={q.isSecret}
                      disabled={submitting}
                      onChange={(answer) => setCodexQuestionDraft(req, q, answer)}
                    />
                  {/each}
                </div>
                <div class="codex-request-actions">
                  <button
                    type="submit"
                    disabled={submitting ||
                      codexRequestQuestions(req).some((q) => !drafts[q.id]?.trim())}
                    >Send answers</button
                  >
                  <button
                    type="button"
                    disabled={submitting}
                    on:click={() => void answerCodexRequest(req, "cancel")}
                    >Cancel</button
                  >
                </div>
              </form>
            {/each}
            {#if codexPendingTranscriptQuestions.length}
              <form
                class="codex-request question-request"
                on:submit|preventDefault={() =>
                  void submitCodexTranscriptQuestionAnswers()}
              >
                <div class="codex-request-questions">
                  {#each codexPendingTranscriptQuestions as question (question.questionId ?? question.text)}
                    <AsyncQuestionCard
                      questionId={question.questionId}
                      text={question.text}
                      secret={question.questionSecret ?? false}
                      options={question.questionOptions ?? []}
                      value={codexTranscriptQuestionDrafts[
                        question.questionId ?? ""
                      ] ?? ""}
                      disabled={codexQuestionSubmittingIds.has(question.questionId ?? "")}
                      onChange={(answer) =>
                        setCodexQuestionAnswerDraft(question, answer)}
                    />
                  {/each}
                </div>
                <div class="codex-request-actions">
                  <button
                    type="submit"
                    disabled={codexQuestionBatchSubmitting ||
                      codexPendingTranscriptQuestions.some(
                        (q) =>
                          !codexTranscriptQuestionDrafts[q.questionId ?? ""]?.trim(),
                      )}>Send answers</button
                  >
                </div>
              </form>
            {/if}
          </div>
        </ComposerPanel>
      {/if}

      {#if agent === "codex" && composerWarnings.length && codexWarningsExpanded}
        <ComposerPanel kind="warnings" ariaLabel="Codex warnings" list={true}>
          {#each composerWarnings as warning, i (`${i}:${warning}`)}
            <ComposerPanelItem tone="danger" density="compact">
              <div class="composer-panel-item-copy">{warning}</div>
            </ComposerPanelItem>
          {/each}
        </ComposerPanel>
      {/if}
      {#if agent === "codex" && codexLatestGoal && codexGoalExpanded}
        <ComposerPanel kind="goal" ariaLabel="Codex goal">
          <div class="codex-goal-head">
            <span
              class="codex-goal-status"
              class:paused={codexLatestGoal.status === "paused"}
              class:blocked={codexLatestGoal.status === "blocked"}
              class:complete={codexLatestGoal.status === "complete" ||
                codexLatestGoal.status === "completed"}
            >
              {codexGoalStatusLabel(codexLatestGoal.status)}
            </span>
            {#if codexGoalTimeLabel(codexLatestGoal.timeUsedSeconds)}
              <span class="codex-goal-meta">
                {codexGoalTimeLabel(codexLatestGoal.timeUsedSeconds)}
              </span>
            {/if}
            {#if typeof codexLatestGoal.tokensUsed === "number"}
              <span class="codex-goal-meta">
                {Math.round(codexLatestGoal.tokensUsed / 1000)}k tokens
              </span>
            {/if}
          </div>
          {#if codexGoalEditing}
            <textarea
              class="codex-goal-editor"
              bind:value={codexGoalDraft}
              rows="3"
              on:keydown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  cancelCodexGoalEdit();
                }
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  saveCodexGoalEdit();
                }
              }}
            ></textarea>
          {:else}
            <div class="codex-goal-objective">{codexLatestGoal.objective}</div>
          {/if}
          <div class="codex-goal-actions">
            {#if codexGoalEditing}
              <button
                type="button"
                class="codex-goal-action primary"
                disabled={codexGoalBusy || !codexGoalDraft.trim()}
                on:click={saveCodexGoalEdit}
                title="Save goal objective"
                aria-label="Save goal objective">Save</button
              >
              <button
                type="button"
                class="codex-goal-action"
                disabled={codexGoalBusy}
                on:click={cancelCodexGoalEdit}
                title="Cancel goal edit"
                aria-label="Cancel goal edit">Cancel</button
              >
            {:else}
              <button
                type="button"
                class="codex-goal-action"
                disabled={codexGoalBusy}
                on:click={() => startCodexGoalEdit(codexLatestGoal)}
                title="Edit goal objective"
                aria-label="Edit goal objective">Edit</button
              >
              {#if codexLatestGoal.status === "paused"}
                <button
                  type="button"
                  class="codex-goal-action primary"
                  disabled={codexGoalBusy}
                  on:click={() => void updateCodexGoal({ status: "active" })}
                  title="Resume goal"
                  aria-label="Resume goal">Resume</button
                >
              {:else if codexLatestGoal.status !== "complete" && codexLatestGoal.status !== "completed"}
                <button
                  type="button"
                  class="codex-goal-action"
                  disabled={codexGoalBusy}
                  on:click={() => void updateCodexGoal({ status: "paused" })}
                  title="Pause goal"
                  aria-label="Pause goal">Pause</button
                >
              {/if}
              {#if codexLatestGoal.status !== "complete" && codexLatestGoal.status !== "completed"}
                <button
                  type="button"
                  class="codex-goal-action"
                  disabled={codexGoalBusy}
                  on:click={() => void updateCodexGoal({ status: "complete" })}
                  title="Mark goal complete"
                  aria-label="Mark goal complete">Complete</button
                >
              {/if}
              <button
                type="button"
                class="codex-goal-action danger"
                disabled={codexGoalBusy}
                on:click={() => void clearCodexGoal()}
                title="Clear goal"
                aria-label="Clear goal">Clear</button
              >
            {/if}
          </div>
        </ComposerPanel>
      {/if}
      {#if agent === "codex" && codexLatestPlan && codexPlanExpanded}
        <ComposerPanel kind="plan" ariaLabel="Codex plan">
          {#if codexLatestPlan.explanation}
            <div class="codex-plan-explanation">
              {codexLatestPlan.explanation}
            </div>
          {/if}
          <div class="codex-plan-items">
            {#each codexLatestPlan.items as item, i (`${item.status}:${item.step}:${i}`)}
              <ComposerPanelItem
                density="compact"
                tone={item.status === "in_progress" ? "active" : "default"}
              >
                <div class="codex-plan-item-layout">
                  <span
                    class="codex-plan-status"
                    class:done={item.status === "completed"}
                    class:active={item.status === "in_progress"}
                    title={codexPlanStatusLabel(item.status)}
                    aria-label={codexPlanStatusLabel(item.status)}
                  >
                    {codexPlanStatusIcon(item.status)}
                  </span>
                  <span class="codex-plan-step">{item.step}</span>
                </div>
              </ComposerPanelItem>
            {/each}
          </div>
        </ComposerPanel>
      {/if}
      {#if agent === "codex" && codexQueuedMessages.length && codexQueueExpanded}
        <ComposerPanel
          kind="queue"
          ariaLabel="Queued Codex messages"
          size="wide"
        >
          <div
            class="codex-queue"
            class:drop-at-end={codexQueueDropAtEnd}
            role="list"
            on:dragover={(e) => onCodexQueueDragOver(e, null)}
            on:drop={(e) => onCodexQueueDrop(e, null)}
          >
            {#each codexQueuedMessages as item, itemIndex (item.id)}
              {@const queueAttachments = item.attachments}
              <div
                class="codex-queue-motion"
                class:editing={editingCodexQueueId === item.id}
                class:dragging={draggingCodexQueueId === item.id}
                class:drop-before={codexQueueDropBeforeId === item.id}
                role="listitem"
                use:flyActualQueueItemFromComposer={{
                  id: item.id,
                  source: composerQueueMotionSources.get(item.id),
                }}
                on:dragover|stopPropagation={(e) =>
                  onCodexQueueDragOver(e, item.id)}
                on:drop|stopPropagation={(e) => onCodexQueueDrop(e, item.id)}
                animate:flip={{ duration: 180 }}
              >
                <ComposerPanelItem
                  extraClass="queue"
                  tone={editingCodexQueueId === item.id ? "active" : "default"}
                >
                  <svelte:fragment slot="leading">
                    <button
                      type="button"
                      class="codex-queue-drag"
                      draggable={!editingCodexQueueId}
                      disabled={!!editingCodexQueueId}
                      on:dragstart={(e) => onCodexQueueDragStart(e, item)}
                      on:dragend={clearCodexQueueDragState}
                      title="Drag to reorder queued message"
                      aria-label="Drag to reorder queued message"
                    >
                      ⋮⋮
                    </button>
                  </svelte:fragment>
                  <div class="composer-panel-item-head">
                    <strong class="composer-panel-item-title">
                      {itemIndex === 0 ? "Next" : `Queued #${itemIndex + 1}`}
                    </strong>
                    <span class="composer-panel-item-meta">
                      {queueAttachments.length
                        ? `${queueAttachments.length} ${queueAttachments.length === 1 ? "attachment" : "attachments"}`
                        : "Waiting"}
                    </span>
                  </div>
                  <div class="composer-panel-item-copy" title={item.text}>
                    {#if item.ai}<span class="ai-filled-label">AI-filled{item.ai.edited ? " \u00b7 edited" : ""}</span>{/if}
                    {item.text || "(attachments only)"}
                  </div>
                  {#if queueAttachments.length}
                    <div class="codex-queue-attachments">
                      {#each queueAttachments as attachment, attachmentIndex (`${item.id}:${attachment.path}:${attachmentIndex}`)}
                        <div class="composer-attachment codex-queue-attachment">
                          {@render renderImageAttachmentFrame(
                            composerImageUrl(attachment),
                            inlineAttachmentLabel(attachment),
                            "composer-photo-frame codex-queue-photo",
                            attachment.hasAlpha === true,
                          )}
                        </div>
                      {/each}
                    </div>
                  {/if}
                  <svelte:fragment slot="actions">
                    <div class="codex-queue-actions">
                      {#if editingCodexQueueId === item.id}
                        <span class="codex-queue-editing">editing</span>
                      {:else}
                        <button
                          type="button"
                          on:click={() =>
                            mergeCodexQueuedMessageIntoPrevious(item.id)}
                          disabled={itemIndex === 0 || !!editingCodexQueueId}
                          title="Merge into previous queued message"
                          aria-label="Merge into previous queued message"
                        >
                          {@render composerActionIcon("merge-up")}
                        </button>
                        <button
                          type="button"
                          on:click={() => beginEditCodexQueuedMessage(item)}
                          disabled={!!editingCodexQueueId}
                          title="Edit queued message"
                          aria-label="Edit queued message"
                        >
                          {@render composerActionIcon("edit")}
                        </button>
                        {#if codexActiveTurnId}
                          <button
                            type="button"
                            on:click={() => void steerCodexQueuedMessage(item)}
                            disabled={!!editingCodexQueueId}
                            title="Send this queued message as steering now"
                            aria-label="Steer queued message"
                          >
                            {@render composerActionIcon("steer")}
                          </button>
                        {:else}
                          <button
                            type="button"
                            on:click={() => void runCodexQueuedMessage(item)}
                            disabled={!!editingCodexQueueId}
                            title="Run this queued message now"
                            aria-label="Run queued message"
                          >
                            {@render composerActionIcon("run")}
                          </button>
                        {/if}
                        <button
                          type="button"
                          on:click={() => removeCodexQueuedMessage(item.id)}
                          disabled={!!editingCodexQueueId}
                          title="Remove queued message"
                          aria-label="Remove queued message"
                        >
                          {@render composerActionIcon("remove")}
                        </button>
                      {/if}
                    </div>
                  </svelte:fragment>
                </ComposerPanelItem>
              </div>
            {/each}
          </div>
        </ComposerPanel>
      {/if}
      <div
        class="composer"
        class:wide-actions={agent === "codex" && codexRunning}
        class:tail-following={visualTranscriptActive && visualTailFollowActive}
      >
        <button
          type="button"
          class="session-tail-follow composer-tail-follow"
          class:active={visualTranscriptActive && visualTailFollowActive}
          on:click={() => scrollTranscriptToEdge("end")}
          title={visualTailFollowActive ? "Following latest" : "Jump to latest"}
          aria-label={visualTailFollowActive
            ? "Following latest transcript messages"
            : "Jump to latest transcript message"}
        ></button>
        {#if (agent === "codex" || agent === "ollama") && (composerAttachments.length || composerUploadingImages || composerAttachmentError)}
          <div class="composer-attachments" aria-label="Message attachments">
            {#each composerAttachments as attachment, i (`${attachment.path}:${i}`)}
              <div class="composer-attachment">
                <button
                  type="button"
                  class="composer-attachment-open"
                  on:click={() => openComposerAttachmentAt(i)}
                  title={`Open ${inlineAttachmentLabel(attachment)}`}
                  aria-label={`Open ${inlineAttachmentLabel(attachment)}`}
                >
                  {@render renderImageAttachmentFrame(
                    composerImageUrl(attachment),
                    inlineAttachmentLabel(attachment),
                    "composer-photo-frame",
                    attachment.hasAlpha === true,
                  )}
                </button>
                <button
                  type="button"
                  class="composer-attachment-remove"
                  on:click={() => removeComposerAttachment(i)}
                  title={`Remove ${inlineAttachmentLabel(attachment)}`}
                  aria-label={`Remove ${inlineAttachmentLabel(attachment)}`}
                >
                  ×
                </button>
              </div>
            {/each}
            {#if composerUploadingImages}
              {#each Array.from({ length: composerUploadingImages }) as _, i}
                <div
                  class="composer-attachment"
                  aria-label="Attaching image"
                  title="Attaching image"
                >
                  <span
                    class="image-frame composer-photo-frame composer-photo-frame-uploading"
                  >
                    <span
                      class="composer-photo-frame-uploading-mark"
                      aria-hidden="true"
                    ></span>
                  </span>
                </div>
              {/each}
            {/if}
            {#if composerAttachmentError}
              <span
                class="composer-attachment-error"
                title={composerAttachmentError}
              >
                {composerAttachmentError}
              </span>
            {/if}
          </div>
        {/if}
        {#if mcpDraftLabel?.author === "ai"}
          <span class="ai-filled-label" title={String(mcpDraftLabel.senderSource ?? "MCP")}>AI-filled{mcpDraftLabel.edited ? " · edited" : ""}</span>
        {/if}
        <div class="composer-box" bind:this={composerMotionSourceEl}>
          <textarea
            class="composer-input"
            bind:this={composerInputEl}
            bind:value={inputText}
            placeholder={composerPlaceholder}
            rows="2"
            on:keydown={onComposerKey}
            on:paste={onComposerPaste}
            on:dragover={onComposerDragOver}
            on:drop={onComposerDrop}
            disabled={sending && agent !== "codex" && !ollamaAbort}
          ></textarea>
        </div>
        {#if agent === "codex" && (codexLatestGoal || codexLatestPlan || codexQueuedMessages.length || codexActiveSubagents.length || codexPendingQuestionCount || composerWarnings.length)}
          <div class="composer-indicators">
            {#if codexLatestGoal}
              <ComposerBadge
                label={codexGoalBadgeLabel(codexLatestGoal)}
                tone="goal"
                expanded={codexGoalExpanded}
                onToggle={toggleCodexGoalPane}
                title={codexGoalExpanded ? "Collapse goal" : "Show goal"}
                ariaLabel={codexGoalExpanded ? "Collapse goal" : "Show goal"}
              />
            {/if}
            {#if codexLatestPlan}
              <ComposerBadge
                label={codexPlanBadgeLabel(codexLatestPlan)}
                expanded={codexPlanExpanded}
                onToggle={toggleCodexPlanPane}
                title={codexPlanExpanded ? "Collapse todo" : "Show todo"}
                ariaLabel={codexPlanExpanded ? "Collapse todo" : "Show todo"}
              />
            {/if}
            {#if codexQueuedMessages.length}
              <ComposerBadge
                label={`Queue: ${codexQueuedMessages.length}`}
                expanded={codexQueueExpanded}
                bind:element={composerQueueTargetEl}
                onToggle={toggleCodexQueuePane}
                title={codexQueueExpanded
                  ? "Collapse queued messages"
                  : "Show queued messages"}
                ariaLabel={codexQueueExpanded
                  ? "Collapse queued messages"
                  : "Show queued messages"}
              />
            {/if}
            {#if codexActiveSubagents.length}
              <ComposerBadge
                label={`Subagents: ${codexActiveSubagents.length}`}
                tone="subagent"
                expanded={codexSubagentsExpanded}
                onToggle={toggleCodexSubagentsPane}
                title={codexSubagentsExpanded
                  ? "Collapse subagents"
                  : "Show subagents"}
                ariaLabel={codexSubagentsExpanded
                  ? "Collapse subagents"
                  : "Show subagents"}
              />
            {/if}
            {#if codexPendingQuestionCount}
              <ComposerBadge
                label={codexPendingQuestionCount === 1
                  ? "Question"
                  : `Questions: ${codexPendingQuestionCount}`}
                tone="question"
                expanded={codexQuestionsExpanded}
                onToggle={toggleCodexQuestionsPane}
                title={codexQuestionsExpanded
                  ? "Collapse questions"
                  : "Show questions"}
                ariaLabel={codexQuestionsExpanded
                  ? "Collapse pending questions"
                  : "Show pending questions"}
              />
            {/if}
            {#if composerWarnings.length}
              <ComposerBadge
                label={`Warnings: ${composerWarnings.length}`}
                tone="warning"
                expanded={codexWarningsExpanded}
                onToggle={toggleCodexWarningsPane}
                title={codexWarningsExpanded
                  ? "Collapse warnings"
                  : "Show warnings"}
                ariaLabel={codexWarningsExpanded
                  ? "Collapse warnings"
                  : "Show warnings"}
              />
            {/if}
          </div>
        {/if}
        <div class="composer-footer">
          <div class="composer-send-wrap">
            {#if editingCodexQueueId}
              <button
                type="button"
                class="composer-send composer-save-queue"
                on:click={() => saveCodexQueuedMessage()}
                disabled={!canSaveCodexQueueEdit(
                  inputText,
                  composerAttachments,
                ) || composerUploadingImages > 0}
                title="Save queued message (Enter)"
                aria-label="Save queued message"
              >
                {@render composerActionIcon("save")}
              </button>
              <button
                type="button"
                class="composer-send composer-cancel-queue"
                on:click={cancelEditCodexQueuedMessage}
                title="Cancel queued message edit"
                aria-label="Cancel queued message edit"
              >
                {@render composerActionIcon("cancel")}
              </button>
            {:else if sending && agent === "ollama"}
              <button
                type="button"
                class="composer-send is-sending"
                on:click={stopOllamaStream}
                title="Stop generating"
                aria-label="Stop"
              >
                {@render composerActionIcon("stop")}
              </button>
            {:else if codexRunning && agent === "codex"}
              {#if codexActiveTurnId && composerCanSend}
                <button
                  type="button"
                  class="composer-send composer-steer"
                  on:click={() => void steerCodexMessage()}
                  disabled={composerUploadingImages > 0}
                  title="Steer the running Codex turn"
                  aria-label="Steer Codex"
                >
                  {@render composerActionIcon("steer")}
                </button>
              {/if}
              <button
                type="button"
                class="composer-send"
                on:click={() => void sendMessage()}
                disabled={!composerCanSend || composerUploadingImages > 0}
                title="Queue for the next Codex turn"
                aria-label="Queue Codex message"
              >
                {@render composerActionIcon("queue")}
              </button>
              <button
                type="button"
                class="composer-send is-sending"
                on:click={() => void stopCodexTurn()}
                title="Stop Codex"
                aria-label="Stop Codex"
              >
                {@render composerActionIcon("stop")}
              </button>
            {:else}
              <button
                type="button"
                class="composer-send"
                on:click={() => void sendMessage()}
                disabled={!composerCanSend ||
                  composerUploadingImages > 0 ||
                  (sending && agent !== "codex")}
                title={agent === "codex" && codexActiveTurnId
                  ? "Steer the running Codex turn"
                  : "Send (Enter). Shift+Enter for newline."}
                aria-label="Send"
              >
                {#if sending}
                  <LoadingSpinner
                    size="0.9rem"
                    thickness="2px"
                    label="Sending"
                  />
                {:else}
                  {@render composerActionIcon("send")}
                {/if}
              </button>
            {/if}
          </div>
        </div>
      </div>
    </div>
  {/if}
  {#if openComposerAttachment && openComposerAttachmentIndex !== null}
    <div
      class="attachment-media-scrim composer-media-scrim"
      role="presentation"
      tabindex="-1"
      on:click={closeComposerAttachment}
      on:keydown={onComposerAttachmentKeydown}
    >
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <div
        class="attachment-media-modal attachment-media-modal-image"
        role="dialog"
        aria-modal="true"
        aria-label="Attachment"
        tabindex="-1"
        on:click|stopPropagation
        on:dblclick|stopPropagation
      >
        <header class="attachment-media-head">
          <span class="attachment-media-title">
            {inlineAttachmentLabel(openComposerAttachment)}
          </span>
          <span
            class="attachment-media-actions"
            role="toolbar"
            aria-label="Attachment actions"
          >
            <button
              type="button"
              class="composer-media-btn danger"
              title="Remove attachment"
              aria-label="Remove attachment"
              on:click={removeOpenComposerAttachment}
            >
              ×
            </button>
          </span>
          {#if composerAttachments.length > 1}
            <button
              type="button"
              class="attachment-media-nav"
              aria-label="Previous attachment"
              title="Previous attachment"
              on:click={() => stepComposerAttachment(-1)}
            >
              <ChevronIcon kind="navigation" direction="left" />
            </button>
            <button
              type="button"
              class="attachment-media-nav"
              aria-label="Next attachment"
              title="Next attachment"
              on:click={() => stepComposerAttachment(1)}
            >
              <ChevronIcon kind="navigation" />
            </button>
          {/if}
          <span class="attachment-media-count">
            {openComposerAttachmentIndex + 1} / {composerAttachments.length}
          </span>
          <button
            type="button"
            class="composer-media-btn"
            title="Close"
            aria-label="Close attachment"
            on:click={closeComposerAttachment}>×</button
          >
        </header>
        <div class="attachment-media-shell attachment-media-shell-image">
          <div class="attachment-media-body">
            <span
              class="image-frame image-frame-media"
              class:image-frame-alpha={openComposerAttachment.hasAlpha === true}
            >
              <img
                src={composerImageUrl(openComposerAttachment)}
                alt={inlineAttachmentLabel(openComposerAttachment)}
                draggable="true"
                decoding="async"
              />
            </span>
          </div>
        </div>
      </div>
    </div>
  {/if}
</div>

<style>
  .ai-filled-label {
    display: block;
    color: var(--muted, #999);
    font-size: 11px;
    line-height: 1.5;
    padding: 2px 0;
  }
  .session {
    --composer-tray-max-height: min(13rem, 34vh);
    /* Relative so the LoadingOverlay (and any other absolutely
       positioned in-column callout) anchors against the column box. */
    position: relative;
    border: 1px solid var(--surface-2);
    border-radius: var(--radius-md);
    background: var(--surface-1);
    overflow: hidden;
    /* Fill the column so the row's height (which is set by the tallest
       sibling via the strip's default flex stretch) reaches the body —
       header takes its natural height, the body (TerminalView or
       .messages) grows to fill what's left via flex:1.
       No margin-top here: the parent .sessions-strip already provides
       its own spacing from the row above. Let the panel's min/max drive
       the row height just like TerminalView's .terminal-wrap does. */
    flex: 1 1 calc(var(--session-body-min-height) + var(--session-head-height));
    height: 100%;
    max-height: calc(
      var(--session-body-max-height) + var(--session-head-height)
    );
    min-height: calc(
      var(--session-body-min-height) + var(--session-head-height)
    );
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    transition: border-color 0.2s ease;
  }
  .session-body-deferred {
    display: flex;
    flex: 1 1 0;
    min-height: 0;
    flex-direction: column;
    justify-content: flex-end;
    overflow: hidden;
    padding-bottom: 2rem;
    gap: 0.75rem;
    color: var(--text-2);
    font-size: 0.875rem;
    line-height: 1.45;
  }
  .preview-loading {
    position: absolute;
    bottom: 0.5rem;
    left: 1rem;
    color: var(--text-2);
    font-size: 0.75rem;
  }
  .session-body-deferred p {
    margin: 0 1rem;
    overflow: hidden;
    white-space: pre-line;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 10;
    line-clamp: 10;
    -webkit-box-orient: vertical;
  }
  .live-loading {
    padding-bottom: 0.5rem;
  }
  .live-loading [role="status"] {
    margin: 0 1rem;
    color: var(--text-2);
    font-size: 0.75rem;
  }
  .session-body-deferred .preview-prompt {
    align-self: flex-end;
    max-width: 85%;
    padding: 0.55rem 0.75rem;
    background: var(--surface-2);
    border-radius: var(--radius-md);
    color: var(--text-1);
  }
  /* When the daemon detects this column's PTY is paused on a prompt,
     outline the panel in soft amber + a gentle pulse, and surface a
     small "needs input" pill in the header. Matches the visual
     treatment on the App-side new-session-col so the language is
     consistent across read-mode-resumed terminals and brand-new
     transient TUI columns. */
  .session.awaiting-input {
    border-color: var(--status-dirty);
  }
  .session.terminal-transcript-surface {
    border-radius: 0;
  }
  .session.stopped-transcript-surface :global(.messages) {
    /* Dim text to ~50% — strong enough contrast against the
       full-strength text-1 in active TUIs that the eye can spot
       which sessions are read-only at a glance. */
    color: color-mix(in srgb, var(--text-1) 50%, transparent);
  }
  /* Inline code + code blocks have their own explicit colors and
     backgrounds (set in VisualTranscript / Markdown), so the parent
     `color` dim doesn't reach them. Mute them explicitly so the
     read-only state reads as uniformly faded. */
  .session.stopped-transcript-surface :global(.messages code),
  .session.stopped-transcript-surface :global(.messages pre) {
    color: color-mix(in srgb, var(--text-1) 50%, transparent);
    background: color-mix(in srgb, var(--surface-2) 40%, transparent);
    border-color: color-mix(in srgb, var(--surface-3) 35%, transparent);
  }
  .session.terminal-transcript-surface :global(header),
  .session.terminal-transcript-surface :global(button),
  .session.terminal-transcript-surface :global(input),
  .session.terminal-transcript-surface :global(select),
  .session.terminal-transcript-surface :global(textarea) {
    border-radius: 0 !important;
  }
  /* Composited attention pulse. The old version animated box-shadow with
     an interpolated color-mix(var()), which WebKit re-resolves EVERY frame
     as a style recalc over the whole column subtree (~1.9ms each, ~2/frame
     across awaiting columns — see plans/performance.md). Here we animate
     only the OPACITY of a pseudo-element holding a STATIC inset glow
     (color-mix resolved once): opacity is GPU-composited, so no per-frame
     recalc/layout/paint. Inset (not an outer ring) because .session is
     overflow:hidden and would clip an outer ::after. */
  .session.awaiting-input::after {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: inherit;
    pointer-events: none;
    box-shadow: inset 0 0 8px 2px
      color-mix(in srgb, var(--status-dirty) 45%, transparent);
    animation: session-awaiting-pulse 1.8s ease-in-out infinite;
  }
  @keyframes session-awaiting-pulse {
    0%,
    100% {
      opacity: 0;
    }
    50% {
      opacity: 1;
    }
  }
  /* When this column goes fullscreen, drop the rounded border + fill
     the viewport. TerminalView's ResizeObserver re-fits xterm for us. */
  .session:fullscreen {
    width: 100vw;
    height: 100vh;
    max-height: none;
    border-radius: 0;
    border: 0;
    background: var(--surface-1);
  }
  :global(.row.row-zen) .session {
    max-height: none;
  }
  /* TerminalView caps itself at 60vh so a TUI never dominates the
     normal dashboard. In fullscreen that cap leaves dead space below
     the terminal — lift it so the TUI fills the viewport, same as zen
     does (zen-row.css). FitAddon re-fits via TerminalView's
     ResizeObserver. */
  .session:fullscreen :global(.terminal-wrap) {
    max-height: none;
    min-height: 0;
    flex: 1 1 0;
  }
  /* The head-stack hosts the header + the absolutely-positioned pin.
     This layer must clear both the transcript and the chat composer
     so summary / last-message popups stay readable instead of tucking
     underneath the message bar. */
  .session-head-stack {
    position: relative;
    flex: 0 0 auto;
    z-index: 6;
  }
  /* The pin hangs just below the header. Fast opacity transition so
     the appear/disappear feels snappy rather than gradual — short
     enough that the backdrop-blur "growing in" effect is too brief
     to register. */
  .pinned-last-msg-wrap {
    position: absolute;
    top: 100%;
    left: 0;
    right: 0;
    z-index: 1;
    display: flex;
    /* Right-aligned so the pill hugs the column's right edge —
       leaves the left/centre of the TUI uncovered when the pin is
       revealed. Right padding keeps the pill clear of the column's
       vertical scrollbar so the overlay never sits on top of it. */
    justify-content: flex-end;
    padding: 0.3rem 2rem 0 0.5rem;
    pointer-events: none;
    opacity: 0;
    transition: opacity 80ms ease;
  }
  .pinned-last-msg-wrap.revealed {
    opacity: 1;
    /* The wrap stays pointer-events:none even when revealed — it spans
       the full column width (left:0/right:0), so making it interactive
       would swallow wheel/clicks meant for the TUI and its scrollbar
       underneath. Only the visible pills (gated below) take events. */
  }
  /* Always-visible Summarize / Refresh chip in read mode — sits in
     the same below-header zone as the pinned-last-msg pill, so the
     read view picks up the TUI's pin affordance. Reset button
     styles so it reads as a small ghost chip, not a form button. */
  /* Inline "Summarize" CTA shown inside the read-mode summary
     overlay when no snippet exists yet. Compact button styled to
     match the surrounding overlay; clicking fires summarizeFromChip
     and the box flips to the spinner / snippet states. */
  .tui-summary-cta {
    font: inherit;
    font-size: 0.72rem;
    line-height: 1.2;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--text-2);
    cursor: pointer;
    text-align: left;
  }
  .tui-summary-cta:hover {
    color: var(--text-1);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  /* Ephemeral notice inside the read-mode summary overlay — e.g.
     "No Ollama model installed". Sits below the Summarize CTA when
     present. */
  .tui-summary-notice {
    display: block;
    margin-top: 0.25rem;
    font-size: 0.65rem;
    line-height: 1.3;
    padding: 0.1rem 0.4rem;
    border-radius: var(--radius-sm);
    border: 1px solid color-mix(in srgb, #d9822b 35%, transparent);
    background: color-mix(in srgb, #d9822b 18%, transparent);
    color: var(--text-1);
    cursor: default;
    text-align: left;
  }
  .tui-summary-notice.clickable {
    cursor: pointer;
  }
  .tui-summary-notice.clickable:hover {
    background: color-mix(in srgb, #d9822b 28%, transparent);
  }
  .pinned-last-msg {
    /* Intrinsic text width, capped so a long message stays compact
       and doesn't crowd the TUI underneath. */
    max-width: 50%;
    box-sizing: border-box;
    padding: 0.25rem 0.6rem;
    background: rgb(26, 26, 27);
    border: 1px solid color-mix(in srgb, var(--text-muted) 30%, transparent);
    border-radius: var(--radius-sm);
    color: var(--text-2);
    font-family: ui-monospace, monospace;
    font-size: 0.65rem;
    line-height: 1.35;
    text-align: left;
    /* Resting state: hard 3-line cut via max-height + overflow:
       hidden. On hover the pill expands to show up to ~50vh of
       content so the user can read a longer burst in full without
       jumping into the chat. Both heights animate so the expand
       feels intentional rather than snapping. */
    display: flex;
    align-items: flex-start;
    gap: 0.4rem;
    overflow: hidden;
    word-break: break-word;
    max-height: calc(3lh + 0.5rem);
    transition: max-height 180ms ease;
  }
  .pinned-last-msg:hover {
    /* Tall enough for a long burst of quick messages but capped so
       the pill never grows beyond the visible column. Overflow stays
       hidden, switching to auto only when the natural content is
       taller than the cap — so the user can scroll within the
       expanded pill if they really need to. */
    max-height: 50vh;
    overflow: auto;
  }
  /* Only re-enable pointer events on the pill once it's revealed —
     otherwise the invisible pill at rest would still swallow clicks
     meant for the TUI underneath. */
  .pinned-last-msg-wrap.revealed .pinned-last-msg {
    pointer-events: auto;
  }
  /* Burger menu UI + .session-menu-popover sizing now live in
     SessionMenu.svelte / styles/popover.css respectively. */
  .error {
    color: var(--error-text);
    padding: 0.5rem 0.75rem;
    margin: 0;
  }
  .history-load-error {
    align-self: center;
    margin: auto;
    color: var(--muted);
    text-align: center;
  }
  .history-load-error p {
    margin: 0 0 0.75rem;
  }
  .history-load-warning {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.65rem;
    flex: 0 0 auto;
    padding: 0.35rem 0.65rem;
    color: var(--muted);
    background: var(--surface-2);
    border-top: 1px solid var(--surface-3);
    font-size: 0.78rem;
  }
  /* One rounded chat control: the textarea is the surface, and the send
     actions sit inside it rather than in a second footer panel. */
  .composer-shell {
    position: relative;
    z-index: 3;
    align-self: center;
    width: calc(100% - 0.8rem);
    margin: 0.45rem auto 0.45rem;
    flex: 0 0 auto;
  }
  .composer {
    position: relative;
    width: 100%;
    min-height: 6.4rem;
    border: 1px solid color-mix(in srgb, var(--surface-3) 72%, transparent);
    border-radius: 0.5rem;
    background: color-mix(in srgb, var(--surface-2) 82%, var(--surface-1));
    padding: 0.72rem 3.75rem 0.72rem 0.95rem;
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    box-sizing: border-box;
    overflow: visible;
    box-shadow: inset 0 1px 0 color-mix(in srgb, white 4%, transparent);
  }
  .composer.wide-actions {
    padding-right: 8rem;
  }
  .session-tail-follow {
    position: absolute;
    z-index: 7;
    left: 50%;
    bottom: 0;
    width: 2.75rem;
    height: 1rem;
    padding: 0;
    border: 0;
    background: transparent;
    transform: translateX(-50%);
    cursor: pointer;
  }
  .session-tail-follow::before {
    content: "";
    position: absolute;
    left: 50%;
    bottom: 0;
    width: 1.65rem;
    height: 2px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text-muted) 62%, transparent);
    transform: translateX(-50%);
    opacity: 0;
    transition:
      opacity 120ms ease,
      width 120ms ease,
      background 120ms ease;
  }
  .session-tail-follow.active::before,
  .session-tail-follow:hover::before,
  .session-tail-follow:focus-visible::before {
    opacity: 1;
  }
  .session-tail-follow:hover::before,
  .session-tail-follow:focus-visible::before {
    width: 2.1rem;
    background: var(--text-muted);
  }
  .session-tail-follow:focus-visible {
    outline: 1px solid var(--focus-ring, var(--accent));
    outline-offset: -2px;
  }
  .composer-tail-follow {
    top: -0.5rem;
    bottom: auto;
  }
  .composer-tail-follow::before {
    top: 0.5rem;
    bottom: auto;
  }
  .session.empty-chat-composer:not(.has-composer-error) .composer-shell {
    margin-top: auto;
    margin-bottom: auto;
  }
  .session.empty-chat-composer.has-composer-error .composer-shell {
    margin-top: auto;
    margin-bottom: 0.35rem;
  }
  .composer-tray {
    position: absolute;
    left: 0.6rem;
    right: 0.6rem;
    bottom: calc(100% + 0.35rem);
    z-index: 4;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    min-height: 0;
    min-width: 0;
    max-height: var(--composer-tray-max-height);
    padding: 0.35rem;
    border: 1px solid color-mix(in srgb, var(--surface-3) 80%, transparent);
    border-radius: var(--radius-sm);
    background: color-mix(in srgb, var(--surface-2) 94%, transparent);
    box-shadow: 0 10px 26px -20px rgba(0, 0, 0, 0.9);
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .codex-goal-head {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    min-width: 0;
    margin-bottom: 0.35rem;
  }
  .codex-goal-status {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 1.35rem;
    padding: 0 0.48rem;
    border-radius: 999px;
    border: 1px solid
      color-mix(in srgb, var(--status-clean) 48%, var(--surface-3));
    color: var(--text-1);
    background: color-mix(in srgb, var(--status-clean) 18%, transparent);
    font-size: 0.68rem;
    font-weight: 700;
    line-height: 1;
  }
  .codex-goal-status.paused {
    border-color: color-mix(in srgb, var(--text-muted) 52%, var(--surface-3));
    background: color-mix(in srgb, var(--surface-1) 78%, transparent);
    color: var(--text-2);
  }
  .codex-goal-status.blocked {
    border-color: color-mix(in srgb, var(--status-dirty) 58%, var(--surface-3));
    background: color-mix(in srgb, var(--status-dirty) 16%, transparent);
  }
  .codex-goal-status.complete {
    border-color: color-mix(in srgb, var(--text-muted) 42%, var(--surface-3));
    background: color-mix(in srgb, var(--surface-1) 86%, transparent);
    color: var(--text-2);
  }
  .codex-goal-meta {
    min-width: 0;
    color: var(--text-muted);
    font-size: 0.68rem;
    line-height: 1;
    white-space: nowrap;
  }
  .codex-goal-objective {
    color: var(--text-1);
    font-size: 0.74rem;
    line-height: 1.35;
    white-space: pre-wrap;
  }
  .codex-goal-editor {
    width: 100%;
    min-width: 0;
    resize: vertical;
    border: 1px solid color-mix(in srgb, var(--surface-3) 86%, transparent);
    border-radius: var(--radius-sm);
    background: color-mix(in srgb, var(--surface-1) 92%, transparent);
    color: var(--text-1);
    padding: 0.45rem 0.5rem;
    font: inherit;
    font-size: 0.74rem;
    line-height: 1.35;
  }
  .codex-goal-editor:focus {
    outline: 1px solid color-mix(in srgb, var(--status-clean) 58%, transparent);
    outline-offset: 1px;
  }
  .codex-goal-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 0.35rem;
    margin-top: 0.45rem;
  }
  .codex-goal-action {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 1.5rem;
    padding: 0 0.55rem;
    border: 1px solid color-mix(in srgb, var(--surface-3) 86%, transparent);
    border-radius: var(--radius-sm);
    background: color-mix(in srgb, var(--surface-1) 80%, transparent);
    color: var(--text-2);
    font: inherit;
    font-size: 0.68rem;
    font-weight: 700;
    line-height: 1;
    cursor: pointer;
  }
  .codex-goal-action:hover:not(:disabled),
  .codex-goal-action:focus-visible {
    color: var(--text-1);
    border-color: color-mix(in srgb, var(--status-clean) 58%, var(--surface-3));
    outline: none;
  }
  .codex-goal-action.primary {
    border-color: color-mix(in srgb, var(--status-clean) 56%, var(--surface-3));
  }
  .codex-goal-action.danger {
    border-color: color-mix(in srgb, var(--error-text) 38%, var(--surface-3));
  }
  .codex-goal-action:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .composer-box,
  .composer-footer {
    flex: 0 0 auto;
  }
  .composer-box {
    min-width: 0;
    flex: 1 1 auto;
    display: flex;
  }
  .codex-requests {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }
  .codex-request {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 0.5rem;
    align-items: start;
    padding: 0.45rem 0.5rem;
    border: 1px solid var(--surface-3);
    border-radius: var(--radius-sm);
    background: var(--surface-1);
  }
  .codex-question-error {
    margin: 0 0 0.35rem;
    color: var(--error-text);
    font-size: 0.74rem;
    line-height: 1.35;
  }
  .codex-request.question-request {
    grid-template-columns: minmax(0, 1fr);
    border: 0;
    padding: 0;
    background: transparent;
  }
  .codex-request-main {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.18rem;
  }
  .codex-request-title {
    color: var(--text-1);
    font-size: 0.75rem;
    font-weight: 650;
  }
  .codex-request-heading {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }
  .codex-request-risk {
    border: 1px solid var(--surface-3);
    border-radius: 999px;
    color: var(--text-muted);
    font-size: 0.62rem;
    font-weight: 650;
    line-height: 1;
    padding: 0.18rem 0.32rem;
    text-transform: uppercase;
  }
  .codex-request-risk.high {
    border-color: color-mix(in srgb, var(--warning, #e0a34b) 45%, var(--surface-3));
    color: var(--warning, #e0a34b);
  }
  .codex-request-message {
    color: var(--text-1);
    font-size: 0.78rem;
    line-height: 1.35;
  }
  .codex-request-details {
    display: flex;
    flex-wrap: wrap;
    gap: 0.3rem 0.7rem;
    margin: 0.1rem 0 0;
  }
  .codex-request-details div {
    display: flex;
    gap: 0.3rem;
    min-width: 0;
  }
  .codex-request-details dt {
    color: var(--text-faint);
    font-size: 0.68rem;
  }
  .codex-request-details dd {
    color: var(--text-muted);
    font-size: 0.68rem;
    margin: 0;
    overflow-wrap: anywhere;
  }
  .codex-request-description {
    color: var(--text-faint);
    font-size: 0.67rem;
    line-height: 1.35;
    margin: 0.05rem 0 0;
    max-width: 90ch;
  }
  .codex-request-preview {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-muted);
    background: transparent;
    font-size: 0.72rem;
  }
  .codex-request-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.3rem;
    justify-content: flex-end;
  }
  .codex-request-actions button {
    border: 1px solid var(--surface-3);
    background: var(--surface-0);
    color: var(--text-1);
    border-radius: var(--radius-sm);
    font: inherit;
    font-size: 0.72rem;
    padding: 0.25rem 0.42rem;
    cursor: pointer;
  }
  .codex-request-actions button:hover {
    border-color: var(--text-faint);
  }
  .codex-queue {
    display: grid;
    gap: 0.35rem;
    position: relative;
  }
  .codex-queue.drop-at-end::after {
    content: "";
    display: block;
    height: 0.16rem;
    margin-left: 0.15rem;
    border-radius: 999px;
    background: var(--accent, #6aa9ff);
  }
  .codex-plan-explanation {
    margin: 0 0 0.35rem;
    color: var(--text-muted);
    font-size: 0.72rem;
    line-height: 1.25;
  }
  .codex-plan-items {
    display: grid;
    gap: 0.2rem;
  }
  .codex-plan-item-layout {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 0.42rem;
    align-items: start;
    min-width: 0;
    color: var(--text-2);
    font-size: 0.76rem;
    line-height: 1.28;
  }
  .codex-plan-status {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1rem;
    color: var(--text-faint);
    font-size: 0.72rem;
    line-height: 1.28;
  }
  .codex-plan-status.done {
    color: var(--status-clean);
  }
  .codex-plan-status.active {
    color: var(--status-warn);
  }
  .codex-plan-step {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .codex-queue-motion {
    position: relative;
  }
  .codex-queue-motion.drop-before::before {
    content: "";
    position: absolute;
    left: 0.22rem;
    top: -0.24rem;
    bottom: auto;
    width: 0.22rem;
    height: calc(100% + 0.12rem);
    border-radius: 999px;
    background: var(--accent, #6aa9ff);
    box-shadow: 0 0 0 1px
      color-mix(in srgb, var(--accent, #6aa9ff) 35%, transparent);
  }
  .codex-queue-motion.dragging {
    opacity: 0.52;
  }
  .codex-queue-drag {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.1rem;
    min-height: 1.55rem;
    border: 0;
    background: transparent;
    color: var(--text-faint);
    cursor: grab;
    font: inherit;
    font-size: 0.72rem;
    line-height: 1;
    padding: 0;
  }
  .codex-queue-drag:active {
    cursor: grabbing;
  }
  .codex-queue-drag:hover {
    color: var(--text-2);
  }
  .codex-queue-drag:disabled {
    color: color-mix(in srgb, var(--text-faint) 55%, transparent);
    cursor: default;
  }
  .codex-queue-attachments {
    display: flex;
    gap: 0.3rem;
    margin-top: 0.35rem;
    overflow-x: auto;
  }
  .codex-queue-attachment {
    width: 3.5rem;
  }
  .codex-queue-photo {
    width: 3.5rem;
    padding: 3px;
  }
  .codex-queue-photo img {
    max-height: 2.7rem;
  }
  .codex-queue-actions {
    display: contents;
  }
  .codex-queue-actions button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.55rem;
    height: 1.55rem;
    border: 1px solid var(--surface-3);
    border-radius: var(--radius-sm);
    background: var(--surface-0);
    color: var(--text-1);
    font: inherit;
    font-size: 0.78rem;
    line-height: 1;
    padding: 0;
    cursor: pointer;
  }
  .codex-queue-actions button:hover:not(:disabled) {
    border-color: var(--text-faint);
  }
  .codex-queue-actions button:disabled {
    color: var(--text-faint);
    cursor: not-allowed;
  }
  .codex-queue-editing {
    color: var(--text-faint);
    font-size: 0.68rem;
    line-height: 1.55rem;
    text-transform: uppercase;
  }
  .codex-request-questions {
    display: grid;
    gap: 0.35rem;
    margin-top: 0.35rem;
  }
  .composer-input {
    width: 100%;
    box-sizing: border-box;
    flex: 1 1 auto;
    resize: none;
    min-height: 4.9rem;
    background: transparent;
    color: var(--text-1);
    border: 0;
    border-radius: 0;
    padding: 0.15rem 0 0;
    font: inherit;
    font-size: 0.85rem;
    line-height: 1.35;
  }
  .composer-input:focus {
    outline: none;
  }
  .composer-input::placeholder {
    color: var(--text-muted);
  }
  .composer-attachments {
    display: flex;
    align-items: flex-start;
    gap: 0.45rem;
    min-width: 0;
    overflow-x: auto;
    padding: 0.25rem 0.15rem 0.15rem;
  }
  .composer-attachment {
    position: relative;
    flex: 0 0 auto;
    width: 5.4rem;
  }
  .composer-attachment-open {
    display: block;
    width: 100%;
    min-width: 0;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--text-2);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .composer-photo-frame {
    box-sizing: border-box;
    width: 100%;
  }
  .composer-photo-frame img {
    max-height: 7.2rem;
  }
  .composer-photo-frame-uploading {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 4.8rem;
  }
  .composer-photo-frame-uploading-mark {
    width: 1.4rem;
    height: 1.4rem;
    border: 2px solid rgba(42, 37, 22, 0.18);
    border-top-color: rgba(42, 37, 22, 0.52);
    border-radius: 999px;
    animation: composer-upload-spin 850ms linear infinite;
  }
  @keyframes composer-upload-spin {
    to {
      transform: rotate(360deg);
    }
  }
  .composer-attachment-remove {
    position: absolute;
    top: -4px;
    right: -4px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.25rem;
    height: 1.25rem;
    border: 1px solid var(--surface-3);
    border-radius: 999px;
    background: var(--surface-0);
    color: var(--text-muted);
    font: inherit;
    font-size: 0.82rem;
    line-height: 1;
    cursor: pointer;
    opacity: 0;
    box-shadow: 0 4px 12px -8px rgba(0, 0, 0, 0.65);
    transition:
      color 120ms ease,
      background 120ms ease,
      border-color 120ms ease,
      opacity 120ms ease;
  }
  .composer-attachment:hover .composer-attachment-remove,
  .composer-attachment:focus-within .composer-attachment-remove {
    opacity: 1;
  }
  .composer-attachment-remove:hover {
    border-color: var(--text-faint);
    background: var(--surface-1);
    color: var(--error-text);
  }
  .composer-media-btn:hover {
    border-color: var(--text-faint);
  }
  .composer-attachment-status,
  .composer-attachment-error {
    flex: 0 0 auto;
    align-self: center;
    max-width: 12rem;
    overflow: hidden;
    color: var(--text-muted);
    font-size: 0.72rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .composer-attachment-error {
    color: var(--error-text);
  }
  .composer-media-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 1.45rem;
    height: 1.35rem;
    padding: 0 0.35rem;
    border: 1px solid rgba(42, 37, 22, 0.18);
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.45);
    color: #2a2516;
    font: inherit;
    font-size: 0.78rem;
    line-height: 1;
    cursor: pointer;
  }
  .composer-media-btn.danger {
    color: #9b2c2c;
  }
  /* Empty assistant bubble while waiting for the first SSE chunk.
     Muted color so the spinner reads as "thinking" rather than as
     a primary UI element; min-height so the bubble doesn't snap
     from spinner-sized to multi-line when the first chunk lands. */
  .ollama-waiting {
    color: var(--text-muted);
    min-height: 1.2rem;
    display: flex;
    align-items: center;
  }
  .composer-error {
    align-self: center;
    width: min(calc(100% - 1.6rem), 56rem);
    flex: 0 0 auto;
    margin: -0.35rem auto 0.45rem;
    box-sizing: border-box;
    color: var(--error-text);
    font-size: 0.68rem;
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .session.empty-chat-composer.has-composer-error .composer-error {
    margin-top: auto;
  }
  .composer-footer {
    position: absolute;
    right: 0.7rem;
    top: 50%;
    transform: translateY(-50%);
    display: flex;
    justify-content: flex-end;
    align-items: center;
    gap: 0.35rem;
    min-width: 0;
  }
  .composer-send-wrap {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 0.25rem;
  }
  .composer-indicators {
    position: absolute;
    right: 0.7rem;
    bottom: 0.42rem;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 0.25rem;
    min-height: 1.55rem;
    max-width: min(22rem, calc(100vw - 2rem));
  }
  .composer.wide-actions .composer-indicators {
    right: 0.7rem;
  }
  .composer-send {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 2.15rem;
    height: 2.15rem;
    background: var(--text-1);
    color: var(--surface-0);
    border: 1px solid var(--text-1);
    border-radius: 0.55rem;
    cursor: pointer;
    transition:
      background 0.1s ease,
      border-color 0.1s ease,
      color 0.1s ease;
    font-weight: 700;
  }
  .composer-send:hover:not(:disabled) {
    background: var(--text-2);
    border-color: var(--text-2);
  }
  .composer-action-icon {
    display: block;
    width: 1.05rem;
    height: 1.05rem;
    flex: 0 0 auto;
    fill: none;
    stroke: currentColor;
    stroke-width: 2.2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .composer-action-icon rect,
  .composer-action-icon circle {
    fill: currentColor;
    stroke: none;
  }
  .codex-queue-actions .composer-action-icon {
    width: 0.9rem;
    height: 0.9rem;
    stroke-width: 2;
  }
  .composer-send :global(.loading-spinner) {
    display: block;
  }
  .composer-steer {
    background: transparent;
    color: var(--text-1);
    border-color: var(--surface-3);
  }
  .composer-cancel-queue {
    background: transparent;
    color: var(--text-1);
    border-color: var(--surface-3);
  }
  .composer-steer:hover:not(:disabled) {
    background: var(--surface-3);
    border-color: var(--surface-3);
  }
  .composer-send:disabled {
    cursor: not-allowed;
  }
  /* In-flight send: keep the spinner readable (slightly muted text)
     instead of fading the button to near-invisible. */
  .composer-send.is-sending:disabled {
    color: var(--surface-0);
  }
  .composer-send:disabled:not(.is-sending) {
    color: var(--text-faint);
    background: var(--surface-1);
    border-color: var(--surface-3);
  }
  @media (max-width: 720px) {
    .composer-shell {
      width: calc(100% - 0.9rem);
      margin-inline: auto;
    }
    .composer {
      width: 100%;
      min-height: 5.8rem;
      margin-inline: 0;
      padding-right: 3.35rem;
    }
    .composer.wide-actions {
      padding-right: 7.25rem;
    }
    .composer-input {
      min-height: 4.4rem;
    }
  }
  /* `.loading-overlay` + `.spinner` retired — the shared
     LoadingOverlay component now renders both the chat read-mode
     load state and the TUI starting state, in matching chrome-free
     style. */
  .muted {
    color: var(--text-muted);
  }
  .small {
    font-size: 0.75rem;
  }

  /* ── TUI summary overlay ────────────────────────────────────── */
  /* The summary wrap reuses `.pinned-last-msg-wrap` for the base
     absolute-positioned overlay behavior (top:100%, opacity
     transition, pointer-events:none). Override justify-content to
     left-align the summary box (the last-user-message is right-
     aligned). */
  .tui-overlay-stack {
    flex-direction: column;
    align-items: flex-end;
    gap: 0.35rem;
  }
  /* Pills are interactive only once revealed (and the wrap itself never
     is), so the at-rest overlay can't swallow events over the TUI either. */
  .pinned-last-msg-wrap.revealed.tui-overlay-stack > * {
    pointer-events: auto;
  }
  .tui-overlay-icon {
    flex-shrink: 0;
    margin-top: 0.15rem;
    opacity: 0.5;
  }
  .tui-summary-box {
    position: relative;
    display: flex;
    align-items: flex-start;
    gap: 0.4rem;
    max-width: 50%;
    box-sizing: border-box;
    padding: 0.3rem 2rem 0.3rem 0.6rem;
    background: rgb(26, 26, 27);
    border: 1px solid color-mix(in srgb, var(--text-muted) 30%, transparent);
    border-radius: var(--radius-sm);
    font-size: 0.74rem;
    line-height: 1.5;
    color: var(--text-2);
    max-height: calc(4 * 1.5em + 0.6rem);
    overflow: hidden;
    transition:
      max-height 300ms 300ms ease,
      opacity 100ms ease;
  }
  .tui-summary-box:hover {
    max-height: 50vh;
    overflow: auto;
    transition:
      max-height 150ms ease,
      opacity 100ms ease;
  }
  .tui-summary-body {
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 4;
    -webkit-box-orient: vertical;
  }
  .tui-summary-box:hover .tui-summary-body {
    -webkit-line-clamp: unset;
    display: block;
  }
  .tui-summary-refreshing {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
  }
  .tui-summary-refresh {
    position: absolute;
    top: 0.25rem;
    right: 0.25rem;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: transparent;
    border: 0;
    color: var(--text-muted);
    padding: 0.15rem;
    border-radius: var(--radius-sm, 4px);
    cursor: pointer;
    opacity: 0.4;
    transition: opacity 120ms ease;
  }
  .tui-summary-box:hover .tui-summary-refresh {
    opacity: 1;
  }
  .tui-summary-refresh:hover {
    background: var(--surface-3, var(--surface-2));
    color: var(--text-1);
    opacity: 1;
  }
  .tui-summary-model {
    display: block;
    margin-top: 0.25rem;
    font-size: 0.65rem;
    font-family: ui-monospace, monospace;
    color: var(--text-faint);
  }
  .pinned-last-msg-text {
    min-width: 0;
  }
</style>
