<script context="module" lang="ts">
  import { marked } from "marked";
  import { markdownSessionDirectiveExtension } from "./markdown-code";

  marked.use(markdownSessionDirectiveExtension());
</script>

<script lang="ts">
  import ChevronIcon from "./ChevronIcon.svelte";
  import { onDestroy, tick } from "svelte";
  import { flip } from "svelte/animate";
  import { scale } from "svelte/transition";
  import DOMPurify from "dompurify";
  import { apiUrl } from "./api";
  import {
    isLocalFileMarkdownHref,
    resolveLocalFileMarkdownHref,
  } from "./open-url";
  import ChangedFilesTooltipBody from "./ChangedFilesTooltipBody.svelte";
  import Diff from "./Diff.svelte";
  import DiffLoader from "./DiffLoader.svelte";
  import { isPositiveDiffCount } from "./diff";
  import LoadingSpinner from "./LoadingSpinner.svelte";
  import AsyncQuestionCard from "./AsyncQuestionCard.svelte";
  import SparseArtifactTree from "./SparseArtifactTree.svelte";
  import Tooltip from "./Tooltip.svelte";
  import ToolIcon from "./ToolIcon.svelte";
  import { formatAbsoluteTimeTitle } from "./display-helpers";
  import type {
    AgentTranscriptBlock,
    ContextCompactionDetails,
    ModelsDevPricingSnapshot,
  } from "@treetop/nicifier";
  import {
    codexGitActivityLabel,
    isComputerUseToolName,
    visualComputerUseActions,
    visualToolInvocationBlocks,
    visualWorkWithSubagentUsage,
    type SessionAgentUsage,
  } from "@treetop/nicifier";
  import {
    buildVisualWorkDisplayEntries,
    buildVisibleVisualWorkDisplayEntries,
    cleanVisualToolResultText,
    cleanVisualUserText,
    formatVisualDurationSeconds,
    formatVisualWorkDuration,
    getVisualTranscriptItemKey,
    getVisualWorkDisplayEntryKey,
    visualFileEditCountBadge,
    visualFileEditPreview,
    visualCompactionDetails,
    visualFileEditSummaryForBlock,
    visualFileEditTotals,
    visualMediaPathTarget,
    visualObservedProcessOutput,
    visualObservedProcessOwnerToolUseBlock,
    visualPlanFromBlock,
    visualPathPreviewTargets,
    visualThinkingHasExpandableBody,
    visualThinkingSummary,
    shouldShowLiveToolTimer,
    shouldShowLiveWorkTimer,
    visualToolCallPayloadLanguage,
    visualToolCallPayloadText,
    visualToolApprovalBadge,
    visualToolConfigAssignments,
    visualToolConfigSummaryLabel,
    visualToolConfigTooltipText,
    visualToolEnvAssignments,
    visualToolEnvSummaryLabel,
    visualToolEnvTooltipText,
    visualToolExecutionLayers,
    visualToolFetchResultBadges,
    visualToolInlineScript,
    visualToolMediaBlocks,
    visualToolCanStillRun,
    visualToolCommandResultBadges,
    visualToolIconNameForPreview,
    visualToolPreviewParts,
    visualToolPreviewText,
    visualToolRemoteHostLabel,
    visualToolReadResultPreview,
    visualToolTestResultBadges,
    visualToolWaitForDurationLabel,
    visualWorkAutoOpenActionGroupId,
    visualWorkDetailEntries,
    visualWorkDetailGroups,
    visualWorkOverview,
    visualWorkCountLines,
    visualSubagentLabel,
    visualSubagentMetaFromBlock,
    visualSubagentMetaFromBlocks,
    visualWorkSubagents,
    visualWorkSummary,
    visualUserImageAttachments,
    type VisualFileEditSummary,
    type VisualPlanItem,
    type VisualMarkerKind,
    type VisualSubagentMeta,
    type VisualToolEnvAssignment,
    type VisualToolResultBadge,
    type VisualToolPreviewContext,
    type VisualTranscriptItem,
    type VisualWorkArtifact,
    type VisualWorkDisplayEntry,
    type VisualWorkEntry,
    type TokenUsage,
  } from "./last-user-message";
  import { markdownCodeBlockHtml } from "./markdown-code";
  import {
    captureScrollSnapshot,
    restoreScrollSnapshot,
    type ScrollSnapshotEntry,
  } from "./scroll-util";

  type Agent = "claude" | "codex" | "copilot" | "ollama";

  interface WorkChangedSummary {
    staged: string[];
    unstaged: string[];
    untracked: string[];
    stats: Record<string, { added: number; removed: number; binary: boolean }>;
    diffs?: Record<string, string>;
  }

  type VisualWorkOverview = ReturnType<typeof visualWorkOverview>;

  type WorkSummaryPillItem =
    | { kind: "changed"; key: string; pulseValue: number }
    | { kind: "response"; key: string; pulseValue: number }
    | {
        kind: "category";
        key: string;
        category: VisualWorkOverview["categories"][number];
        pulseValue: number;
      }
    | {
        kind: "language";
        key: string;
        language: VisualWorkOverview["languages"][number];
        pulseValue: number;
      }
    | { kind: "remote"; key: string; remoteHost: string }
    | { kind: "tool-percent"; key: string; pulseValue: number };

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
    toolInvocations?: AgentTranscriptBlock["toolInvocations"];
    toolUseId?: string;
    approvalPolicy?: string;
    approvalDecision?: string;
    sandboxPolicy?: string;
    explanation?: string;
    planItems?: VisualPlanItem[];
    tagName?: string;
    contextCategory?: string;
    contextCharacters?: number;
    contextRole?: "developer" | "system";
    contextPhase?: "set" | "changed" | "reapplied";
    contextPreviousCharacters?: number;
    contextDeltaCharacters?: number;
    contextDiff?: string;
    mediaKind?: "image" | "file" | "artifact";
    mimeType?: string;
    path?: string;
    url?: string;
    title?: string;
    alt?: string;
    hasAlpha?: boolean;
    compaction?: ContextCompactionDetails;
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
    intent?: "steer";
    author?: string;
    tokensUsed?: number;
    tokenUsage?: TokenUsage;
    model?: string;
  }

  marked.setOptions({ breaks: true, gfm: true });
  marked.use({
    tokenizer: {
      lheading() {
        return undefined;
      },
    },
    renderer: {
      link(token: { href: string; title?: string | null; text: string }) {
        const href = token.href ?? "";
        const title = ` title="${escapeAttr(token.title ? `${token.title}\n${href}` : href)}"`;
        const fileHref = isLocalFileMarkdownHref(href)
          ? ` data-supergit-file-href="${escapeAttr(href)}" role="link" tabindex="0"`
          : "";
        return `<a href="${escapeAttr(href)}"${fileHref}${title} target="_blank" rel="noopener noreferrer">${token.text}</a>`;
      },
      code(token: { text?: string; lang?: string | null }) {
        return markdownCodeBlockHtml(token.text ?? "", token.lang);
      },
    },
  });

  export let agent: Agent = "claude";
  export let pricingModel: string | undefined = undefined;
  export let modelsDevPricing: ModelsDevPricingSnapshot | undefined = undefined;
  export let daemonId: string | undefined = undefined;
  export let items: VisualTranscriptItem<NormalizedBlock, NormalizedMessage>[] =
    [];
  export let messageTurnIndexes: readonly number[] = [];
  export let subagentUsage: ReadonlyMap<string, SessionAgentUsage> = new Map();
  export let subagentUsageErrors: ReadonlyMap<string, string> = new Map();
  export let subagentUsageThrough: string | undefined = undefined;
  export let sessionId: string | undefined = undefined;
  $: nextRoundStarts = (() => {
    const starts = new Map<number, string | undefined>();
    let next: string | undefined;
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index]!;
      if (item.kind === "work") { starts.set(index, next); next = item.startedAt; }
    }
    return starts;
  })();
  export let transcriptSurface: "read" | "terminal" = "read";
  export let ollamaStreamingIdx: number | null = null;
  export let active = false;
  export let messagesEl: HTMLElement | null = null;
  export let sessionCwd = "";
  export let onMessagesEnter: () => void = () => {};
  export let onMessagesLeave: () => void = () => {};
  export let onMessagesWheel: (e: WheelEvent) => void = () => {};
  export let onMessagesKeyDown: (e: KeyboardEvent) => void = () => {};
  export let onMessagesPointerDown: () => void = () => {};
  export let onMessagesPointerUp: () => void = () => {};
  export let onMessagesScroll: () => void = () => {};
  export let loadingOlder = false;
  export let hiddenMessageCount = 0;
  export let onLiveWorkBodyScroll: (
    workKey: string,
    body: HTMLElement,
  ) => boolean = () => false;
  export let showLiveThinkingLine = false;
  export let messageMotionSources: Map<string, ComposerMotionRect> = new Map();
  export let onMessageMotionDone: (id: string) => void = () => {};
  export let onAnswerQuestion:
    | ((block: NormalizedBlock, answer: string) => void | Promise<void>)
    | undefined = undefined;
  export let questionReviewIds: ReadonlySet<string> = new Set();
  export let questionSubmittingIds: ReadonlySet<string> = new Set();
  export let questionAnswerDrafts: Readonly<Record<string, string>> = {};
  export let onQuestionAnswerChange:
    | ((block: NormalizedBlock, answer: string) => void)
    | undefined = undefined;

  export let answeredAsyncQuestionIds: ReadonlySet<string> = new Set();
  export let onOpenSubagent: (
    subagentId: string,
    surface: "read" | "terminal",
    meta: VisualSubagentMeta,
  ) => void = () => {};
  export let parentTask: VisualSubagentMeta | undefined = undefined;
  export let onOpenRemotePath: (
    remoteHost: string,
    path: string,
  ) => void | Promise<void> = () => {};

  function itemTurnIndex(
    item: VisualTranscriptItem<NormalizedBlock, NormalizedMessage>,
  ): number | undefined {
    const messageIndex =
      item.kind === "message"
        ? item.messageIndex
        : item.kind === "marker"
          ? item.entry.messageIndex
          : item.entries[0]?.messageIndex;
    return messageIndex === undefined
      ? undefined
      : messageTurnIndexes[messageIndex];
  }
  export let expandedThinkingWorkKeys = new Set<string>();
  export let openWorkFoldoutKeys = new Set<string>();
  export let openWorkEntryKeys = new Set<string>();

  let openWorkDetailKeys = new Set<string>();
  let openWorkActionGroupKeys = new Set<string>();
  let closedWorkActionGroupKeys = new Set<string>();
  let openWorkArtifactKeys = new Set<string>();

  const MEDIA_IMAGE_ROOT_MARGIN = "300px 0px";

  type TranscriptImageRequest = {
    src: string;
    root: HTMLElement | null;
    fileReady?: boolean;
  };

  function lazyTranscriptImage(
    node: HTMLImageElement,
    params: TranscriptImageRequest,
  ) {
    let observer: IntersectionObserver | null = null;
    let loadedSrc = "";
    let fileReady = params.fileReady;
    let startedBeforeCompletion = false;
    let unavailable = false;
    const setUnavailable = (value: boolean) => {
      unavailable = value;
      node.parentElement?.toggleAttribute("data-image-unavailable", value);
      const button = node.closest<HTMLButtonElement>(".media-image-open");
      if (button) button.disabled = value;
    };

    const stop = () => {
      observer?.disconnect();
      observer = null;
    };
    const load = (src: string, retry = false) => {
      stop();
      loadedSrc = src;
      startedBeforeCompletion = fileReady === false;
      setUnavailable(false);
      node.src = retry ? appendQueryParam(src, "retry", "1") : src;
    };
    const retryAfterCompletion = () => {
      if (!fileReady || !startedBeforeCompletion) return false;
      load(loadedSrc, true);
      return true;
    };
    const onError = () => {
      if (!retryAfterCompletion()) setUnavailable(true);
    };
    node.addEventListener("error", onError);
    const watch = (next: TranscriptImageRequest) => {
      stop();
      fileReady = next.fileReady;
      if (!next.src) {
        loadedSrc = "";
        startedBeforeCompletion = false;
        node.removeAttribute("src");
        setUnavailable(false);
        return;
      }
      if (loadedSrc === next.src && node.hasAttribute("src")) {
        if (unavailable) retryAfterCompletion();
        return;
      }
      loadedSrc = "";
      startedBeforeCompletion = false;
      node.removeAttribute("src");
      setUnavailable(false);
      if (typeof IntersectionObserver === "undefined") {
        load(next.src);
        return;
      }
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) load(next.src);
        },
        {
          root: next.root,
          rootMargin: MEDIA_IMAGE_ROOT_MARGIN,
          threshold: 0,
        },
      );
      observer.observe(node);
    };

    watch(params);
    return {
      update(next: TranscriptImageRequest) {
        watch(next);
      },
      destroy() {
        stop();
        node.removeEventListener("error", onError);
      },
    };
  }

  function pulseOnValueChange(node: HTMLElement, value: unknown) {
    let current = value;
    let timeout: ReturnType<typeof setTimeout> | null = null;

    return {
      update(next: unknown) {
        if (Object.is(next, current)) return;
        current = next;
        node.classList.remove("work-summary-value-changed");
        void node.offsetWidth;
        node.classList.add("work-summary-value-changed");
        if (timeout) clearTimeout(timeout);
        timeout = setTimeout(() => {
          node.classList.remove("work-summary-value-changed");
          timeout = null;
        }, 320);
      },
      destroy() {
        if (timeout) clearTimeout(timeout);
      },
    };
  }

  let liveNowIso = new Date().toISOString();
  let liveClock: ReturnType<typeof setInterval> | null = null;
  let openMediaBlocks: NormalizedBlock[] = [];
  let openMediaIndex = -1;
  let pendingDetailsScrollAnchor: DetailsScrollAnchor | null = null;
  const MARKDOWN_CACHE_LIMIT = 500;
  const markdownCache = new Map<string, string>();
  const TIME_TITLE_CACHE_LIMIT = 1000;
  const timeTitleCache = new Map<string, string>();
  let toolKeyValuePopover: ToolKeyValuePopoverState | null = null;
  let toolKeyValuePopoverCloseTimer: ReturnType<typeof setTimeout> | null =
    null;

  interface ComposerMotionRect {
    x: number;
    y: number;
    width: number;
    height: number;
  }

  interface DetailsScrollAnchor {
    summary: HTMLElement;
    container: HTMLElement | null;
    top: number;
    snapshot: ScrollSnapshotEntry[];
  }

  interface ToolKeyValuePopoverState {
    summary: string;
    tooltip: string;
    items: VisualToolEnvAssignment[];
    left: number;
    top?: number;
    bottom?: number;
    width: number;
    maxHeight: number;
  }

  $: openMediaBlock =
    openMediaIndex >= 0 ? openMediaBlocks[openMediaIndex] : undefined;
  $: openMediaSrc = openMediaBlock ? mediaSourceUrl(openMediaBlock) : undefined;
  $: hasOpenWork = items.some((item) => item.kind === "work" && item.open);
  $: shouldRunLiveClock = active || hasOpenWork || showLiveThinkingLine;
  $: liveThinkingAttachedToWork = items.some((item, index) =>
    isLiveTailWork(item, index),
  );
  $: {
    const liveKeys = new Set(
      items.flatMap((item, index) => {
        if (item.kind !== "work" || !item.open || item.endedAt) return [];
        const workKey = getVisualTranscriptItemKey(item, index);
        return buildVisibleVisualWorkDisplayEntries(item)
          .filter((displayEntry) => isThinkingWorkEntry(displayEntry.entry))
          .map((displayEntry) => workEntryRenderKey(workKey, displayEntry));
      }),
    );
    const next = new Set(
      [...expandedThinkingWorkKeys].filter((key) => liveKeys.has(key)),
    );
    if (next.size !== expandedThinkingWorkKeys.size) {
      expandedThinkingWorkKeys = next;
    }
  }

  $: {
    if (shouldRunLiveClock && !liveClock) {
      liveNowIso = new Date().toISOString();
      liveClock = setInterval(() => {
        liveNowIso = new Date().toISOString();
      }, 1000);
    } else if (!shouldRunLiveClock && liveClock) {
      clearInterval(liveClock);
      liveClock = null;
    }
  }

  onDestroy(() => {
    if (liveClock) clearInterval(liveClock);
    if (toolKeyValuePopoverCloseTimer) {
      clearTimeout(toolKeyValuePopoverCloseTimer);
    }
  });

  function clampNumber(value: number, min: number, max: number): number {
    if (max < min) return min;
    return Math.min(max, Math.max(min, value));
  }

  function cancelToolKeyValuePopoverClose(): void {
    if (!toolKeyValuePopoverCloseTimer) return;
    clearTimeout(toolKeyValuePopoverCloseTimer);
    toolKeyValuePopoverCloseTimer = null;
  }

  function scheduleToolKeyValuePopoverClose(): void {
    cancelToolKeyValuePopoverClose();
    toolKeyValuePopoverCloseTimer = setTimeout(() => {
      toolKeyValuePopover = null;
      toolKeyValuePopoverCloseTimer = null;
    }, 90);
  }

  function showToolKeyValuePopover(
    event: MouseEvent | FocusEvent,
    summary: string,
    tooltip: string,
    items: VisualToolEnvAssignment[],
  ): void {
    if (items.length === 0 || typeof window === "undefined") return;
    const target =
      event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    if (!target) return;
    cancelToolKeyValuePopoverClose();

    const rect = target.getBoundingClientRect();
    const viewportPadding = 12;
    const gap = 8;
    const width = Math.min(
      680,
      Math.max(360, window.innerWidth - viewportPadding * 2),
    );
    const left = clampNumber(
      rect.left,
      viewportPadding,
      window.innerWidth - width - viewportPadding,
    );
    const roomBelow = Math.max(
      0,
      window.innerHeight - rect.bottom - gap - viewportPadding,
    );
    const roomAbove = Math.max(0, rect.top - gap - viewportPadding);
    const placeBelow = roomBelow >= roomAbove || roomAbove < 180;
    const maxHeight = Math.max(
      140,
      Math.min(520, placeBelow ? roomBelow : roomAbove),
    );

    toolKeyValuePopover = {
      summary,
      tooltip,
      items,
      left,
      width,
      maxHeight,
      ...(placeBelow
        ? { top: rect.bottom + gap }
        : { bottom: window.innerHeight - rect.top + gap }),
    };
  }

  function toolKeyValuePopoverStyle(state: ToolKeyValuePopoverState): string {
    const vertical =
      state.top !== undefined
        ? `top: ${state.top}px;`
        : `bottom: ${state.bottom ?? 12}px;`;
    return `left: ${state.left}px; width: ${state.width}px; max-height: ${state.maxHeight}px; ${vertical}`;
  }

  function escapeAttr(s: string): string {
    return s
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  const DAEMON_IMAGE_URL =
    /^\/api\/(?:daemons\/[^/?#]+\/)?(?:image|session\/media|attachment)(?:[?#]|$)/;

  function md(text: string | undefined, cwd: string, daemonId?: string): string {
    if (!text) return "";
    const cacheKey = `${daemonId ?? ""}\u0000${cwd}\u0000${text}`;
    const cached = markdownCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const processed = text.replace(
      /\[Image:\s*source:\s*([^\]]+?\.(?:png|jpe?g|gif|webp|svg|bmp))\s*\]/gi,
      (_match, filePath) => {
        const url = apiUrl(
          `/api/image?path=${encodeURIComponent(filePath.trim())}&max=${TRANSCRIPT_THUMB_MAX_SIDE}`,
          daemonId,
        );
        return `![pasted image](${url})`;
      },
    );
    const html = DOMPurify.sanitize(
      marked.parse(processed, {
        async: false,
        walkTokens: processed.includes("![")
          ? (token) => {
              if (token.type !== "image" || DAEMON_IMAGE_URL.test(token.href)) return;
              const path = resolveLocalFileMarkdownHref(token.href, cwd);
              if (path) {
                token.href = apiUrl(
                  `/api/image?path=${encodeURIComponent(path)}`,
                  daemonId,
                );
              }
            }
          : undefined,
      }),
      { ADD_ATTR: ["data-supergit-file-href", "data-supergit-file-path", "data-supergit-file-range"] },
    );
    markdownCache.set(cacheKey, html);
    if (markdownCache.size > MARKDOWN_CACHE_LIMIT) {
      const first = markdownCache.keys().next().value;
      if (first !== undefined) markdownCache.delete(first);
    }
    return html;
  }

  function showMarkdownImageError(event: Event): void {
    const image = event.target;
    if (!(image instanceof HTMLImageElement)) return;
    const markdown = image.closest(".md");
    // Keep the root nodes owned by {@html} intact, including bare HTML images.
    if (!markdown || image.parentElement === markdown ||
        !DAEMON_IMAGE_URL.test(image.getAttribute("src") ?? "")) return;
    const label = image.ownerDocument.createElement("span");
    label.className = "markdown-image-unavailable";
    label.textContent = image.alt ? `Image unavailable · ${image.alt}` : "Image unavailable";
    image.replaceWith(label);
  }

  let mermaidLoader:
    | Promise<(typeof import("mermaid"))["default"]>
    | undefined;
  let mermaidRenderId = 0;

  function loadMermaid(): Promise<(typeof import("mermaid"))["default"]> {
    if (!mermaidLoader) {
      mermaidLoader = import("mermaid").then(({ default: mermaid }) => {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          suppressErrorRendering: true,
          theme: "dark",
          fontFamily:
            'ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
          flowchart: { htmlLabels: false },
        });
        return mermaid;
      });
    }
    return mermaidLoader;
  }

  async function hydrateMermaidDiagrams(root: HTMLElement): Promise<void> {
    const diagrams = [...root.querySelectorAll<HTMLElement>(
      ".mermaid-diagram",
    )].filter((diagram) => !diagram.dataset.mermaidStatus);
    if (diagrams.length === 0) return;
    for (const diagram of diagrams) {
      diagram.dataset.mermaidStatus = "rendering";
    }
    let mermaid: (typeof import("mermaid"))["default"];
    try {
      mermaid = await loadMermaid();
    } catch {
      for (const diagram of diagrams) {
        diagram.dataset.mermaidStatus = "error";
        diagram.textContent = "Couldn’t load diagram renderer";
      }
      return;
    }
    for (const diagram of diagrams) {
      const source = diagram.textContent ?? "";
      try {
        const { svg, bindFunctions } = await mermaid.render(
          `treetop-mermaid-${++mermaidRenderId}`,
          source,
        );
        if (!diagram.isConnected) continue;
        diagram.innerHTML = DOMPurify.sanitize(svg, {
          USE_PROFILES: { svg: true, svgFilters: true },
        });
        diagram.dataset.mermaidStatus = "rendered";
        bindFunctions?.(diagram);
      } catch {
        if (!diagram.isConnected) continue;
        diagram.dataset.mermaidStatus = "error";
        diagram.innerHTML = `<div class="mermaid-error">Couldn’t render diagram</div><pre><code>${escapeAttr(source)}</code></pre>`;
      }
    }
  }

  function mermaidDiagrams(
    node: HTMLElement,
    _markdown: string,
  ): { update: (markdown: string) => void; destroy: () => void } {
    let generation = 0;
    const schedule = () => {
      const scheduledGeneration = ++generation;
      queueMicrotask(() => {
        if (scheduledGeneration === generation) {
          void hydrateMermaidDiagrams(node);
        }
      });
    };
    schedule();
    return {
      update: schedule,
      destroy: () => {
        generation += 1;
      },
    };
  }

  function portal(node: HTMLElement): { destroy: () => void } {
    document.body.appendChild(node);
    return {
      destroy() {
        if (node.parentNode) node.parentNode.removeChild(node);
      },
    };
  }

  function isImageMediaBlock(block: NormalizedBlock): boolean {
    return block.type === "media" && block.mediaKind === "image";
  }

  function imageMediaBlocks(blocks: NormalizedBlock[]): NormalizedBlock[] {
    return blocks.filter(
      (block) => isImageMediaBlock(block) && !!mediaSourceUrl(block),
    );
  }

  function openMediaViewer(blocks: NormalizedBlock[], index: number): void {
    openMediaBlocks = blocks;
    openMediaIndex = index;
  }

  function closeMediaViewer(): void {
    openMediaBlocks = [];
    openMediaIndex = -1;
  }

  function openMediaByStep(step: number): void {
    if (openMediaBlocks.length === 0) return;
    openMediaIndex =
      (openMediaIndex + step + openMediaBlocks.length) % openMediaBlocks.length;
  }

  function onMediaModalKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMediaViewer();
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      openMediaByStep(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      openMediaByStep(1);
    }
  }

  function onMediaWindowKeydown(event: KeyboardEvent): void {
    if (!openMediaBlock) return;
    if (
      event.key !== "Escape" &&
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowRight"
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    if (event.key === "Escape") {
      closeMediaViewer();
    } else {
      openMediaByStep(event.key === "ArrowLeft" ? -1 : 1);
    }
  }

  async function copyToClipboard(text: string) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Clipboard permissions are best-effort in browser contexts.
    }
  }

  function handleMarkdownCopy(e: MouseEvent): void {
    const target = e.target as HTMLElement | null;
    const button = target?.closest<HTMLButtonElement>(".md-code-copy");
    if (!button) return;
    const frame = button.closest(".md-code-frame");
    const code = frame?.getAttribute("data-writing-body") ?? frame?.querySelector("pre code")?.textContent ?? "";
    if (!code) return;
    void copyToClipboard(code);
  }

  function markdownCopy(node: HTMLElement): { destroy: () => void } {
    node.addEventListener("click", handleMarkdownCopy);
    return {
      destroy() {
        node.removeEventListener("click", handleMarkdownCopy);
      },
    };
  }

  function handOffNestedWheel(e: WheelEvent): void {
    if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
    const strip = (e.currentTarget as HTMLElement | null)?.closest(
      ".sessions-strip",
    ) as HTMLElement | null;
    if (!strip) return;
    e.preventDefault();
    e.stopPropagation();
    strip.scrollLeft += e.deltaX;
  }

  function prefersReducedMotion(): boolean {
    return (
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  }

  function motionSourceForMessage(
    message: NormalizedMessage,
  ): ComposerMotionRect | undefined {
    if (message.role !== "user" || !message.id) return undefined;
    return messageMotionSources.get(message.id);
  }

  function flyActualMessageFromComposer(
    node: HTMLElement,
    params: { id?: string; source?: ComposerMotionRect },
  ) {
    let cancelled = false;

    function run(
      id: string | undefined,
      source: ComposerMotionRect | undefined,
    ) {
      if (!id || !source || prefersReducedMotion()) return;
      requestAnimationFrame(() => {
        if (cancelled) return;
        const target = node.getBoundingClientRect();
        if (target.width <= 0 || target.height <= 0) {
          onMessageMotionDone(id);
          return;
        }
        const dx = source.x - target.left;
        const dy = source.y - target.top;
        const sx = Math.max(0.72, Math.min(1, source.width / target.width));
        const sy = Math.max(0.72, Math.min(1, source.height / target.height));
        node.style.transformOrigin = "top left";
        node.style.willChange = "transform, opacity, filter";
        node
          .animate(
            [
              {
                opacity: 0.72,
                transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`,
                filter: "blur(0.2px)",
              },
              {
                opacity: 1,
                transform: "translate3d(0, 0, 0) scale(1, 1)",
                filter: "blur(0)",
              },
            ],
            {
              duration: 430,
              easing: "cubic-bezier(.16, 1, .3, 1)",
              fill: "both",
            },
          )
          .finished.catch(() => {})
          .finally(() => {
            node.style.transformOrigin = "";
            node.style.willChange = "";
            onMessageMotionDone(id);
          });
      });
    }

    run(params.id, params.source);

    return {
      update() {
        // This action is intentionally mount-only. New sends get new message ids,
        // and re-running on ordinary reactive updates would make bubbles jump.
      },
      destroy() {
        cancelled = true;
        if (params.id && params.source) onMessageMotionDone(params.id);
      },
    };
  }

  function inputPreview(input: unknown): string {
    if (input === undefined) return "";
    let s: string;
    if (typeof input === "string") s = input;
    else {
      try {
        s = JSON.stringify(input);
      } catch {
        s = String(input);
      }
    }
    s = s.replace(/\s+/g, " ").trim();
    return s.length > 200 ? s.slice(0, 200) + "…" : s;
  }

  type VisualPreviewPathPart = Extract<
    ReturnType<typeof visualToolPreviewParts>[number],
    { kind: "path" }
  >;

  function stripPreviewPathRange(path: string): string {
    return path.trim().replace(/:\d+(?:-\d+)?$/, "");
  }

  function isAbsolutePreviewPath(path: string): boolean {
    return (
      path.startsWith("/") ||
      path.startsWith("\\\\") ||
      /^[A-Za-z]:[\\/]/.test(path)
    );
  }

  function resolvePreviewPath(path: string): string {
    const clean = stripPreviewPathRange(path);
    if (!clean) return "";
    if (isAbsolutePreviewPath(clean) || !sessionCwd) return clean;
    const base = sessionCwd.replace(/[\\/]+$/g, "");
    return `${base}/${clean.replace(/^[\\/]+/g, "")}`;
  }

  async function openPreviewPath(
    part: VisualPreviewPathPart,
    remoteHost: string | undefined,
    event: MouseEvent,
  ): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    if (remoteHost) {
      const path = stripPreviewPathRange(part.path);
      if (path) await onOpenRemotePath(remoteHost, path);
      return;
    }
    const path = resolvePreviewPath(part.path);
    if (!path) return;
    await fetch(apiUrl("/api/open", daemonId), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, app: "files" }),
    }).catch(() => {});
  }

  async function openWorkArtifact(
    artifact: VisualWorkArtifact,
    event: MouseEvent,
  ): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    if (!artifact.path) return;
    const path = resolvePreviewPath(artifact.path);
    if (!path) return;
    await fetch(apiUrl("/api/open", daemonId), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, app: "files" }),
    }).catch(() => {});
  }

  function formatToolWallTime(seconds: number | undefined): string | undefined {
    if (seconds === undefined || !Number.isFinite(seconds)) return undefined;
    if (seconds <= 0) return undefined;
    if (seconds < 1) return `${Math.max(1, Math.round(seconds * 1000))}ms`;
    return formatVisualDurationSeconds(seconds);
  }

  function elapsedDurationSince(
    startedAt: string | undefined,
    nowIso: string,
  ): string | undefined {
    if (!startedAt) return undefined;
    const start = Date.parse(startedAt);
    const now = Date.parse(nowIso);
    if (Number.isNaN(start) || Number.isNaN(now)) return undefined;
    if (now - start < 1000) return undefined;
    return formatVisualWorkDuration(startedAt, nowIso);
  }

  function toolRunningDurationLabel(
    item: Extract<
      VisualTranscriptItem<NormalizedBlock, NormalizedMessage>,
      { kind: "work" }
    >,
    entry: VisualWorkEntry<NormalizedBlock, NormalizedMessage>,
    resultEntry:
      | VisualWorkEntry<NormalizedBlock, NormalizedMessage>
      | undefined,
    observedProcessOutput: ReturnType<typeof visualObservedProcessOutput>,
    nowIso: string,
  ): string | undefined {
    const resultBlock = workEntryToolResultBlock(resultEntry);
    const hasFinalResult = !!resultEntry && !resultBlock?.streaming;
    if (
      !shouldShowLiveToolTimer({
        active,
        open: item.open === true,
        endedAt: item.endedAt,
        hasFinalResult,
        canStillRun: visualToolCanStillRun(workEntryToolUseBlock(entry)),
      })
    ) {
      return undefined;
    }

    if (
      observedProcessOutput?.wallTimeSeconds !== undefined &&
      resultEntry?.message.timestamp
    ) {
      const resultAt = Date.parse(resultEntry.message.timestamp);
      if (!Number.isNaN(resultAt)) {
        const startedAt = new Date(
          resultAt - observedProcessOutput.wallTimeSeconds * 1000,
        ).toISOString();
        return elapsedDurationSince(startedAt, nowIso);
      }
    }

    if (hasFinalResult) return undefined;
    return elapsedDurationSince(entry.message.timestamp, nowIso);
  }

  function toolWaitForDurationLabel(
    item: Extract<
      VisualTranscriptItem<NormalizedBlock, NormalizedMessage>,
      { kind: "work" }
    >,
    toolBlock: NormalizedBlock | undefined,
    startedAt: string | undefined,
    resultEntry:
      | VisualWorkEntry<NormalizedBlock, NormalizedMessage>
      | undefined,
    nowIso: string,
  ): string | undefined {
    if (!toolBlock) return undefined;
    const resultBlock = workEntryToolResultBlock(resultEntry);
    const hasFinalResult = !!resultEntry && !resultBlock?.streaming;
    if (
      !shouldShowLiveToolTimer({
        active,
        open: item.open === true,
        endedAt: item.endedAt,
        hasFinalResult,
        canStillRun: visualToolCanStillRun(toolBlock),
      })
    ) {
      return undefined;
    }
    return visualToolWaitForDurationLabel(toolBlock, startedAt, nowIso);
  }

  function visualTextForBlock(text: string | undefined, role: string): string {
    return role === "user" ? cleanVisualUserText(text) : (text ?? "");
  }

  function isSteeredUserMessage(message: NormalizedMessage): boolean {
    return (
      message.role === "user" &&
      (message.intent === "steer" ||
        message.id === "codex-optimistic-user-steer" ||
        !!message.id?.startsWith("codex-optimistic-user-steer-"))
    );
  }

  function displayBlocksForMessage(
    blocks: NormalizedBlock[],
    role: string,
  ): NormalizedBlock[] {
    if (role !== "user") return blocks;
    const seenMedia = new Set<string>();
    const pushMedia = (block: NormalizedBlock): NormalizedBlock[] => {
      const media = block as NormalizedBlock & { path?: string; url?: string };
      const key = media.path || media.url || "";
      if (key && seenMedia.has(key)) return [];
      if (key) seenMedia.add(key);
      return [block];
    };
    const mediaBlocks = blocks
      .filter((block) => block.type === "media")
      .flatMap(pushMedia);
    const bodyBlocks = blocks
      .filter((block) => block.type !== "media")
      .flatMap((block): NormalizedBlock[] => {
        if (block.type !== "text") return [block];
        const attachments = visualUserImageAttachments(block.text).flatMap(
          (attachment): NormalizedBlock[] =>
            pushMedia({
              type: "media",
              mediaKind: "image",
              path: attachment.path,
              title: attachment.label,
              alt: attachment.label,
            }),
        );
        const text = cleanVisualUserText(block.text);
        return [...attachments, ...(text ? [{ ...block, text }] : [])];
      });
    return [...mediaBlocks, ...bodyBlocks];
  }

  function workEntryBlocksText(blocks: NormalizedBlock[]): string {
    return blocks
      .map((block) =>
        block.type === "tool_use"
          ? `${block.toolName ?? "tool"} ${inputPreview(block.toolInput)}`
          : block.type === "tool_result"
            ? cleanVisualToolResultText(block.text).body
            : (block.text ?? ""),
      )
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function isPlainAssistantWorkText(
    entry: VisualWorkEntry<NormalizedBlock, NormalizedMessage>,
  ): boolean {
    return (
      entry.message.role === "assistant" &&
      entry.blocks.some((block) => block.type === "text") &&
      entry.blocks.every((block) => block.type === "text" ||
        (block.type === "marker" && !!codexGitActivityLabel(block.text)))
    );
  }

  function roleLabel(role: string, author?: string): string {
    if (role !== "assistant") return role;
    if (author) return author;
    if (agent === "claude") return "Claude";
    if (agent === "codex") return "Codex";
    if (agent === "copilot") return "Copilot";
    if (agent === "ollama") return "Ollama";
    return "assistant";
  }

  function workEntryTitle(
    entry: VisualWorkEntry<NormalizedBlock, NormalizedMessage>,
  ): string {
    const first = entry.blocks[0];
    if (!first) return roleLabel(entry.message.role, entry.message.author);
    if (first.type === "thinking") {
      const thought = thinkingDisplay(first.text);
      return thought.title || thought.body || "Thinking";
    }
    if (first.type === "plan") return planTitle(first);
    if (first.type === "tool_use") return first.toolName || "Tool call";
    if (first.type === "tool_result") {
      const cleaned = cleanVisualToolResultText(first.text);
      return first.toolName ?? cleaned.title;
    }
    if (first.type === "subagent") {
      const subagent = visualSubagentMetaFromBlock(first);
      return subagent ? subagentTitle(subagent) : "Subagent";
    }
    if (first.type === "media") return mediaLabel(first);
    if (first.type === "ide_context") return first.tagName ?? "IDE context";
    if (first.type === "context_update") return contextUpdateLabel(first);
    if (first.type === "system_reminder") return first.tagName ?? "System reminder";
    if (first.type === "command") return first.tagName ?? "Command";
    const preview = workEntryBlocksText(entry.blocks);
    return preview || roleLabel(entry.message.role, entry.message.author);
  }

  function contextUpdateLabel(block: NormalizedBlock): string {
    const role = block.contextRole === "system" ? "System" : "Developer";
    return `${role} context ${block.contextPhase ?? "changed"}`;
  }

  function contextUpdateMeta(block: NormalizedBlock): string {
    const current = block.contextCharacters;
    const previous = block.contextPreviousCharacters;
    const delta = block.contextDeltaCharacters;
    const size = typeof current !== "number"
      ? undefined
      : typeof previous === "number" && block.contextPhase === "changed"
        ? `${previous.toLocaleString()} → ${current.toLocaleString()} chars${typeof delta === "number" ? ` (${delta >= 0 ? "+" : ""}${delta.toLocaleString()})` : ""}`
        : `${current.toLocaleString()} chars`;
    return [
      block.contextCategory,
      size,
    ]
      .filter(Boolean)
      .join(" · ");
  }

  function thinkingDisplay(text: string | undefined): {
    title: string;
    body: string;
  } {
    return visualThinkingSummary(text);
  }

  function planTitle(block: NormalizedBlock): string {
    const plan = visualPlanFromBlock(block);
    if (!plan) return "Todo";
    return `Todo ${plan.completed}/${plan.total}`;
  }

  function planPreview(block: NormalizedBlock): string {
    const plan = visualPlanFromBlock(block);
    if (!plan) return "";
    const active = plan.items.find((item) => item.status === "in_progress");
    return active?.step ?? plan.explanation ?? plan.items[0]?.step ?? "";
  }

  function planRawPayloadText(block: NormalizedBlock): string {
    const payload =
      block.toolInput ??
      ({
        ...(block.explanation ? { explanation: block.explanation } : {}),
        plan: block.planItems ?? [],
      } satisfies Record<string, unknown>);
    try {
      return JSON.stringify(payload, null, 2);
    } catch {
      return String(payload);
    }
  }

  function workEntryPlanBlock(
    entry: VisualWorkEntry<NormalizedBlock, NormalizedMessage>,
  ): NormalizedBlock | undefined {
    return entry.blocks.find((block) => block.type === "plan");
  }

  function planStatusIcon(status: string): string {
    if (status === "completed") return "✓";
    if (status === "in_progress") return "•";
    return "○";
  }

  function firstCollapsedLine(text: string | undefined): string {
    return (
      (text ?? "")
        .split("\n")
        .map((line) => line.trim())
        .find(Boolean) ?? ""
    );
  }

  function workEntryCollapsedPreview(
    entry: VisualWorkEntry<NormalizedBlock, NormalizedMessage>,
  ): string {
    const first = entry.blocks[0];
    if (!first) return "";
    if (first.type === "thinking") {
      const thought = thinkingDisplay(first.text);
      return thought.title || firstCollapsedLine(thought.body);
    }
    if (first.type === "tool_result") {
      return firstCollapsedLine(cleanVisualToolResultText(first.text).body);
    }
    if (first.type === "plan") return planPreview(first);
    if (first.type === "tool_use") return workEntryToolPreview(first);
    if (first.type === "subagent") {
      const subagent = visualSubagentMetaFromBlock(first);
      return subagent ? subagentPreview(subagent) : "";
    }
    if (first.type === "media") return mediaLabel(first);
    return firstCollapsedLine(workEntryBlocksText(entry.blocks));
  }

  function workEntryToolUseBlock(
    entry: VisualWorkEntry<NormalizedBlock, NormalizedMessage>,
  ): NormalizedBlock | undefined {
    return entry.blocks.find((block) => block.type === "tool_use");
  }

  function workEntryFileEditSummary(
    entry: VisualWorkEntry<NormalizedBlock, NormalizedMessage>,
  ): VisualFileEditSummary | undefined {
    return visualFileEditSummaryForBlock(workEntryToolUseBlock(entry));
  }

  function workEntryToolPreview(
    block: NormalizedBlock,
    context?: VisualToolPreviewContext,
  ): string {
    const text =
      visualToolPreviewText(block, context) || inputPreview(block.toolInput);
    return text.replace(/\s+/g, " ").trim();
  }

  function subagentTitle(meta: VisualSubagentMeta): string {
    const label = visualSubagentLabel(meta);
    if (meta.isParent) return `Parent ${label}`;
    if (meta.action === "spawn") return `Subagent ${label} started`;
    if (meta.action === "wait") return `Waiting for ${label}`;
    if (meta.status === "completed") return `${label} completed`;
    if (meta.status === "failed") return `${label} failed`;
    return `${label} active`;
  }

  function subagentPreview(meta: VisualSubagentMeta): string {
    return (meta.result || meta.task || "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function subagentMetadata(meta: VisualSubagentMeta): string {
    return [meta.model, meta.effort, meta.type].filter(Boolean).join(" · ");
  }

  function workSummarySubagents(
    entries: VisualWorkDisplayEntry<NormalizedBlock, NormalizedMessage>[],
  ): VisualSubagentMeta[] {
    return visualWorkSubagents(entries);
  }

  function openSubagent(meta: VisualSubagentMeta, event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (!meta.id) return;
    onOpenSubagent(meta.id, transcriptSurface, meta);
  }

  function resultBadgeSymbol(label: string): string | undefined {
    return label.match(/^([✓⚠✕])\d*$/)?.[1];
  }

  function resultBadgeCount(label: string): string | undefined {
    return label.match(/^[✓⚠✕](\d+)$/)?.[1];
  }

  function workEntryImageBlocks(
    entryBlocks: readonly NormalizedBlock[],
    block: NormalizedBlock | undefined,
    resultBlock?: NormalizedBlock | undefined,
    pairedMedia: readonly NormalizedBlock[] = [],
  ): NormalizedBlock[] {
    const synthesized = visualToolMediaBlocks(block, resultBlock).map(
      (media): NormalizedBlock => ({
        type: "media",
        mediaKind: media.mediaKind === "image" ? "image" : "artifact",
        path: media.path,
        url: media.url,
        title: media.title,
        alt: media.alt,
        mimeType: media.mimeType,
        toolName: media.toolName,
        toolUseId: media.toolUseId,
      }),
    );
    const images = [...entryBlocks, ...pairedMedia, ...synthesized]
      .filter((media) => media.type === "media" && media.mediaKind === "image");
    const sourcedPaths = new Set(images.flatMap(media => media.path && media.url ? [media.path] : []));
    const seen = new Set<string>();
    return images
      .filter((media) => {
        // Keep distinct captured versions of a reused path. A path-only tool
        // preview is redundant when the result carries its own image source.
        if (!media.url && media.path && sourcedPaths.has(media.path)) return false;
        const key = media.url ?? media.path ?? media.title ?? "image";
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  }

  function workEntryToolIconName(
    block: NormalizedBlock,
    preview: string,
  ): string | undefined {
    return visualToolIconNameForPreview(block, preview);
  }

  function toolUsesInlineCommandLabel(block: NormalizedBlock): boolean {
    if (!workEntryToolPreview(block)) return false;
    const name = (block.toolName ?? "").toLowerCase();
    return (
      name.includes("bash") ||
      name.includes("shell") ||
      name.includes("exec") ||
      name === "codex_tool_script" ||
      name === "clock.curr_time" ||
      name === "send_message_to_user_async" ||
      name === "sleep" ||
      (name === "wait" && workEntryToolPreview(block) === "Wait for background tool") ||
      name.includes("evaluate_script") ||
      name.includes("navigate_page") ||
      name.includes("new_page") ||
      name.includes("wait_for") ||
      name.includes("list_console_messages") ||
      name.includes("list_pages") ||
      name.includes("emulate") ||
      name.includes("take_screenshot") ||
      name.includes("take_snapshot")
    );
  }

  function workEntryToolResult(
    entry: VisualWorkEntry<NormalizedBlock, NormalizedMessage> | undefined,
  ): ReturnType<typeof cleanVisualToolResultText> | undefined {
    const block = entry?.blocks.find((b) => b.type === "tool_result");
    if (!block) return undefined;
    return cleanVisualToolResultText(block.text);
  }

  function workEntryToolResultBlock(
    entry: VisualWorkEntry<NormalizedBlock, NormalizedMessage> | undefined,
  ): NormalizedBlock | undefined {
    return entry?.blocks.find((b) => b.type === "tool_result");
  }

  function toolResultLabel(
    result: ReturnType<typeof cleanVisualToolResultText>,
    toolName?: string,
  ): string {
    const parts = [toolName ? `${toolDisplayName(toolName)} result` : result.title];
    const duration = formatToolWallTime(result.wallTimeSeconds);
    if (duration) parts.push(duration);
    return parts.join(" · ");
  }

  function toolDisplayName(toolName?: string): string {
    if (toolName && isComputerUseToolName(toolName)) return "Computer Use";
    if (toolName === "codex_tool_script") return "Tool script";
    return toolName ?? "tool";
  }

  function toolResultMeta(
    entry: VisualWorkEntry<NormalizedBlock, NormalizedMessage> | undefined,
    opts: { suppressNoOutput?: boolean } = {},
  ): string {
    const result = workEntryToolResult(entry);
    if (!result?.wrappedCodexChunk) return "";
    const parts: string[] = [];
    const duration = formatToolWallTime(result.wallTimeSeconds);
    if (duration) parts.push(duration);
    if (!result.body && !opts.suppressNoOutput) parts.push("no output");
    return parts.join(" · ");
  }

  function toolFetchResultBadges(
    toolUseBlock: NormalizedBlock | undefined,
    toolResultBlock: NormalizedBlock | undefined,
  ): ReturnType<typeof visualToolFetchResultBadges> {
    return visualToolFetchResultBadges(toolUseBlock, toolResultBlock);
  }

  function toolTestResultBadges(
    toolUseBlock: NormalizedBlock | undefined,
    toolResultBlock: NormalizedBlock | undefined,
  ): ReturnType<typeof visualToolTestResultBadges> {
    return visualToolTestResultBadges(toolUseBlock, toolResultBlock);
  }

  function toolCommandResultBadges(
    toolUseBlock: NormalizedBlock | undefined,
    toolResultBlock: NormalizedBlock | undefined,
  ): ReturnType<typeof visualToolCommandResultBadges> {
    return visualToolCommandResultBadges(toolUseBlock, toolResultBlock);
  }

  function workMarkerIcon(kind: VisualMarkerKind | undefined): string {
    if (kind === "complete") return "✓";
    if (kind === "compacted") return "⇥";
    if (kind === "warning") return "!";
    if (kind === "failed") return "!";
    if (kind === "aborted") return "!";
    return "•";
  }

  const TRANSCRIPT_THUMB_MAX_SIDE = 320;

  function appendQueryParam(path: string, key: string, value: string): string {
    const separator = path.includes("?") ? "&" : "?";
    return `${path}${separator}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
  }

  function mediaSourceUrl(
    block: NormalizedBlock,
    options: { thumbnail?: boolean } = {},
  ): string | undefined {
    // Explicit sources retain captured bytes even when the original file has
    // moved or been overwritten. Use the path when no explicit source exists.
    if (block.url?.startsWith("/api/")) {
      const path =
        options.thumbnail && block.url.startsWith("/api/session/media")
          ? appendQueryParam(
              block.url,
              "max",
              String(TRANSCRIPT_THUMB_MAX_SIDE),
            )
          : block.url;
      return apiUrl(path, daemonId);
    }
    if (block.url && !block.url.startsWith("file://")) return block.url;
    const imagePath = block.url?.startsWith("file://") ? block.url : block.path;
    if (imagePath && block.mediaKind === "image") {
      const path = `/api/image?path=${encodeURIComponent(imagePath)}`;
      return apiUrl(
        options.thumbnail
          ? appendQueryParam(path, "max", String(TRANSCRIPT_THUMB_MAX_SIDE))
          : path,
        daemonId,
      );
    }
    return block.url;
  }

  function mediaLabel(block: NormalizedBlock): string {
    return (
      block.title ??
      block.alt ??
      block.path?.split("/").pop() ??
      block.url ??
      block.mimeType ??
      "Artifact"
    );
  }

  function mediaPathTarget(
    block: NormalizedBlock,
  ): VisualPreviewPathPart | undefined {
    return visualMediaPathTarget(block);
  }

  function relTimeFromIso(iso: string): string {
    const s = Math.floor((Date.now() - Date.parse(iso)) / 1000);
    if (!Number.isFinite(s)) return "";
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    if (s < 86400) return `${Math.floor(s / 3600)}h`;
    if (s < 172800) return "yesterday";
    return `${Math.floor(s / 86400)}d`;
  }

  function absoluteTimeTitle(iso: string): string {
    const cached = timeTitleCache.get(iso);
    if (cached !== undefined) return cached;
    const formatted = formatAbsoluteTimeTitle(iso);
    timeTitleCache.set(iso, formatted);
    if (timeTitleCache.size > TIME_TITLE_CACHE_LIMIT) {
      const firstKey = timeTitleCache.keys().next().value;
      if (firstKey !== undefined) timeTitleCache.delete(firstKey);
    }
    return formatted;
  }

  function isLiveTailWork(
    item: VisualTranscriptItem<NormalizedBlock, NormalizedMessage>,
    index: number,
  ): boolean {
    return (
      showLiveThinkingLine &&
      index === items.length - 1 &&
      item.kind === "work" &&
      item.open === true &&
      !item.endedAt
    );
  }

  function isThinkingWorkEntry(
    entry: VisualWorkEntry<NormalizedBlock, NormalizedMessage>,
  ): boolean {
    return entry.blocks.some((block) => block.type === "thinking");
  }

  function workEntryHasExpandableContent(
    entry: VisualWorkEntry<NormalizedBlock, NormalizedMessage>,
  ): boolean {
    const subagent = entry.blocks
      .map((block) => visualSubagentMetaFromBlock(block))
      .find(Boolean);
    if (subagent) {
      return !!(
        subagent.task ||
        subagent.taskEncrypted ||
        subagent.result ||
        subagent.model ||
        subagent.effort ||
        subagent.type
      );
    }
    if (!isThinkingWorkEntry(entry)) return true;
    return entry.blocks.some(
      (block) =>
        block.type !== "thinking" ||
        visualThinkingHasExpandableBody(block.text),
    );
  }

  function forceOpenThinkingEntry(
    workKey: string,
    displayEntry: ReturnType<typeof buildVisualWorkDisplayEntries>[number],
    entry: VisualWorkEntry<NormalizedBlock, NormalizedMessage>,
  ): boolean {
    return (
      isThinkingWorkEntry(entry) &&
      workEntryHasExpandableContent(entry) &&
      expandedThinkingWorkKeys.has(workEntryRenderKey(workKey, displayEntry))
    );
  }

  function workEntryRenderKey(
    workKey: string,
    displayEntry: ReturnType<typeof buildVisualWorkDisplayEntries>[number],
  ): string {
    return JSON.stringify([workKey, getVisualWorkDisplayEntryKey(displayEntry)]);
  }

  let readerWorkTimelineKeys = new Set<string>();

  function retainWorkTimeline(workKey: string, retain: boolean): void {
    if (readerWorkTimelineKeys.has(workKey) === retain) return;
    const keys = new Set(readerWorkTimelineKeys);
    if (retain) keys.add(workKey);
    else keys.delete(workKey);
    readerWorkTimelineKeys = keys;
  }

  function setWorkFoldoutBodyRendered(workKey: string, open: boolean): void {
    if (open) {
      if (!openWorkFoldoutKeys.has(workKey)) {
        openWorkFoldoutKeys = new Set([...openWorkFoldoutKeys, workKey]);
      }
      return;
    }
    retainWorkTimeline(workKey, false);
    if (!openWorkFoldoutKeys.has(workKey)) return;
    const next = new Set(openWorkFoldoutKeys);
    next.delete(workKey);
    openWorkFoldoutKeys = next;
  }

  function scrollContainersForDetailsSummary(
    summary: HTMLElement,
  ): HTMLElement[] {
    const containers: HTMLElement[] = [];
    const workBody = summary.closest<HTMLElement>(".work-foldout-body");
    if (workBody) {
      containers.push(workBody);
    }
    if (messagesEl) {
      containers.push(messagesEl);
    }
    return containers;
  }

  function primaryScrollContainerForDetailsSummary(
    summary: HTMLElement,
  ): HTMLElement | null {
    const workBody = summary.closest<HTMLElement>(".work-foldout-body");
    if (workBody && workBody.scrollHeight > workBody.clientHeight + 1) {
      return workBody;
    }
    return messagesEl;
  }

  function captureDetailsScrollAnchor(summary: HTMLElement | null): void {
    if (!summary) return;
    const containers = scrollContainersForDetailsSummary(summary);
    if (containers.length === 0) return;
    pendingDetailsScrollAnchor = {
      summary,
      container: primaryScrollContainerForDetailsSummary(summary),
      top: summary.getBoundingClientRect().top,
      snapshot: captureScrollSnapshot(containers),
    };
  }

  function captureDetailsToggleIntent(event: Event): void {
    if (event instanceof KeyboardEvent) {
      if (event.key !== "Enter" && event.key !== " ") return;
    }
    const details = event.currentTarget as HTMLDetailsElement | null;
    const summary = (event.target as Element | null)?.closest<HTMLElement>(
      "summary",
    );
    if (!details || !summary || summary.parentElement !== details) return;
    captureDetailsScrollAnchor(summary);
  }

  function preserveDetailsToggleScroll(node: HTMLDetailsElement) {
    node.addEventListener("pointerdown", captureDetailsToggleIntent, true);
    node.addEventListener("click", captureDetailsToggleIntent, true);
    node.addEventListener("keydown", captureDetailsToggleIntent, true);
    return {
      destroy() {
        node.removeEventListener(
          "pointerdown",
          captureDetailsToggleIntent,
          true,
        );
        node.removeEventListener("click", captureDetailsToggleIntent, true);
        node.removeEventListener("keydown", captureDetailsToggleIntent, true);
      },
    };
  }

  function applyDetailsScrollAnchor(anchor: DetailsScrollAnchor): void {
    if (!anchor.summary.isConnected) return;
    restoreScrollSnapshot(anchor.snapshot);
    const delta = anchor.summary.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) < 0.5) return;
    if (!anchor.container?.isConnected) return;
    anchor.container.scrollTop += delta;
  }

  function restoreDetailsScrollAnchor(): void {
    const anchor = pendingDetailsScrollAnchor;
    pendingDetailsScrollAnchor = null;
    if (!anchor) return;
    void tick().then(() => {
      requestAnimationFrame(() => {
        applyDetailsScrollAnchor(anchor);
        requestAnimationFrame(() => applyDetailsScrollAnchor(anchor));
      });
    });
  }

  function onWorkFoldoutToggle(
    event: Event,
    workKey: string,
    autoOpen: boolean,
  ): void {
    const details = event.currentTarget as HTMLDetailsElement | null;
    if (!details) return;
    if (autoOpen && details.open) {
      restoreDetailsScrollAnchor();
      return;
    }
    setWorkFoldoutBodyRendered(workKey, details.open);
    restoreDetailsScrollAnchor();
  }

  function toggleWorkDetail(workKey: string): void {
    if (openWorkDetailKeys.has(workKey)) {
      const next = new Set(openWorkDetailKeys);
      next.delete(workKey);
      openWorkDetailKeys = next;
    } else {
      openWorkDetailKeys = new Set([...openWorkDetailKeys, workKey]);
    }
    restoreDetailsScrollAnchor();
  }

  function pinWorkActionGroupOpen(groupId: string): void {
    if (openWorkActionGroupKeys.has(groupId)) return;
    openWorkActionGroupKeys = new Set([...openWorkActionGroupKeys, groupId]);
    if (closedWorkActionGroupKeys.has(groupId)) {
      const nextClosed = new Set(closedWorkActionGroupKeys);
      nextClosed.delete(groupId);
      closedWorkActionGroupKeys = nextClosed;
    }
  }

  function onWorkActionGroupToggle(
    event: Event,
    groupId: string,
    autoOpen: boolean,
  ): void {
    const details = event.currentTarget as HTMLDetailsElement | null;
    if (!details) return;
    if (details.open) {
      if (!autoOpen) {
        pinWorkActionGroupOpen(groupId);
      } else if (closedWorkActionGroupKeys.has(groupId)) {
        const nextClosed = new Set(closedWorkActionGroupKeys);
        nextClosed.delete(groupId);
        closedWorkActionGroupKeys = nextClosed;
      }
    } else {
      const nextOpen = new Set(openWorkActionGroupKeys);
      nextOpen.delete(groupId);
      openWorkActionGroupKeys = nextOpen;
      closedWorkActionGroupKeys = new Set([
        ...closedWorkActionGroupKeys,
        groupId,
      ]);
    }
    restoreDetailsScrollAnchor();
  }

  function onWorkArtifactsToggle(event: Event, workKey: string): void {
    const details = event.currentTarget as HTMLDetailsElement | null;
    if (!details) return;
    if (details.open !== openWorkArtifactKeys.has(workKey)) {
      const keys = new Set(openWorkArtifactKeys);
      if (details.open) keys.add(workKey);
      else keys.delete(workKey);
      openWorkArtifactKeys = keys;
    }
    restoreDetailsScrollAnchor();
  }

  function workOverviewTimeLabel(overview: VisualWorkOverview): string {
    const elapsed = formatVisualDurationSeconds(overview.time.elapsedMs / 1000);
    return `${elapsed} elapsed · tools ${overview.time.toolWaitPercent}% · agent ${overview.time.agentPercent}%`;
  }

  function workOverviewTokenLabel(overview: VisualWorkOverview): string {
    if (overview.tokens.total <= 0) return "no tokens reported";
    const total = overview.tokens.total.toLocaleString();
    const perSecond =
      overview.tokens.perSecond > 0
        ? ` · ${overview.tokens.perSecond.toLocaleString()} output tok/s`
        : "";
    return `${total} new tokens (fresh input + output)${perSecond}`;
  }

  function workOverviewCostLabel(overview: VisualWorkOverview): string {
    const usd = overview.cost.totalUsd;
    const amount =
      usd === 0
        ? "0.00"
        : usd < 0.01
          ? usd.toFixed(4)
          : usd < 100
            ? usd.toFixed(2)
            : usd.toLocaleString(undefined, { maximumFractionDigits: 0 });
    return `$${amount}`;
  }

  function workOverviewCostTitle(overview: VisualWorkOverview): string {
    const parts = [
      `${workOverviewCostLabel(overview)} estimated token cost`,
      overview.usageScope ? `${overview.usageScope.ownCost.toFixed(2)} parent + ${overview.usageScope.childCost.toFixed(2)} children${overview.usageScope.missingIds.length ? " · child usage incomplete" : ""}` : "This agent only. Subagent usage is not included",
      `${overview.cost.pricedCheckpoints} priced ${overview.cost.pricedCheckpoints === 1 ? "checkpoint" : "checkpoints"}`,
    ];
    if (overview.cost.models.length > 0) {
      parts.push(overview.cost.models.join(", "));
    }
    if (overview.cost.sources.length > 0) {
      parts.push(`pricing: ${overview.cost.sources.join(", ")}`);
    }
    if (overview.cost.longContextCheckpoints > 0) {
      parts.push(
        `${overview.cost.longContextCheckpoints} long-context ${overview.cost.longContextCheckpoints === 1 ? "request" : "requests"}`,
      );
    }
    if (overview.cost.unpricedCheckpoints > 0) {
      parts.push(
        `${overview.cost.unpricedCheckpoints} ${overview.cost.unpricedCheckpoints === 1 ? "checkpoint" : "checkpoints"} not priced (model unavailable)`,
      );
    }
    return parts.join(" · ");
  }

  function workOverviewDiffTotals(
    overview: VisualWorkOverview,
  ): { additions: number; deletions: number } | undefined {
    const additions = overview.changedFiles.reduce(
      (total, file) => total + (file.additions ?? 0),
      0,
    );
    const deletions = overview.changedFiles.reduce(
      (total, file) => total + (file.deletions ?? 0),
      0,
    );
    return additions > 0 || deletions > 0 ? { additions, deletions } : undefined;
  }

  function workSummaryPillItems(
    overview: VisualWorkOverview,
    showInlineMeta: boolean,
  ): WorkSummaryPillItem[] {
    const pills: WorkSummaryPillItem[] = [];
    if (overview.changedFiles.length > 0) {
      pills.push({
        kind: "changed",
        key: "changed",
        pulseValue: overview.changedFiles.length,
      });
    }
    if (overview.responseCount > 0) {
      pills.push({
        kind: "response",
        key: "response",
        pulseValue: overview.responseCount,
      });
    }
    for (const category of overview.categories) {
      pills.push({
        kind: "category",
        key: `category:${category.category}`,
        category,
        pulseValue: category.count,
      });
    }
    for (const language of overview.languages) {
      pills.push({
        kind: "language",
        key: `language:${language.label}`,
        language,
        pulseValue: language.count,
      });
    }
    for (const remoteHost of overview.remoteHosts) {
      pills.push({
        kind: "remote",
        key: `remote:${remoteHost}`,
        remoteHost,
      });
    }
    if (showInlineMeta && overview.time.elapsedMs > 0) {
      pills.push({
        kind: "tool-percent",
        key: "tool-percent",
        pulseValue: overview.time.toolWaitPercent,
      });
    }
    return pills;
  }

  function workChangedSummaryForOverview(
    overview: VisualWorkOverview,
  ): WorkChangedSummary {
    const paths = overview.changedFiles.map((file) =>
      worktreeRelativePreviewPath(file.path),
    );
    const stats = Object.fromEntries(
      overview.changedFiles.map((file) => [
        worktreeRelativePreviewPath(file.path),
        {
          added: file.additions ?? 0,
          removed: file.deletions ?? 0,
          binary: false,
        },
      ]),
    );
    const diffs = Object.fromEntries(
      overview.changedFiles
        .filter((file) => file.diff !== undefined)
        .map((file) => [worktreeRelativePreviewPath(file.path), file.diff!]),
    );
    return { staged: [], unstaged: paths, untracked: [], stats, diffs };
  }

  function workChangedSummaryForFileEdits(
    summary: VisualFileEditSummary,
  ): WorkChangedSummary {
    const unstaged = summary.files
      .filter((file) => file.action !== "added")
      .map((file) => worktreeRelativePreviewPath(file.path));
    const untracked = summary.files
      .filter((file) => file.action === "added")
      .map((file) => worktreeRelativePreviewPath(file.path));
    const stats = Object.fromEntries(
      summary.files.map((file) => [
        worktreeRelativePreviewPath(file.path),
        {
          added: file.additions ?? 0,
          removed: file.deletions ?? 0,
          binary: false,
        },
      ]),
    );
    const diffs = Object.fromEntries(
      summary.files
        .filter((file) => file.raw !== undefined)
        .map((file) => [worktreeRelativePreviewPath(file.path), file.raw!]),
    );
    return { staged: [], unstaged, untracked, stats, diffs };
  }

  function fileEditPathTarget(
    file: VisualFileEditSummary["files"][number],
  ): VisualPreviewPathPart | undefined {
    const target = visualPathPreviewTargets([
      worktreeRelativePreviewPath(file.path),
    ])[0];
    if (!target) return undefined;
    return file.raw === undefined && file.preview === undefined
      ? {
          ...target,
          diffKind: file.action === "added" ? "untracked" : "workdir",
        }
      : target;
  }

  function fileEditActionLabel(
    action: VisualFileEditSummary["files"][number]["action"],
  ): string {
    if (action === "added") return "Created";
    if (action === "deleted") return "Deleted";
    if (action === "written") return "Wrote";
    return "Edited";
  }

  function workArtifactsForFileEdits(
    summary: VisualFileEditSummary,
  ): VisualWorkArtifact[] {
    return summary.files.map((file, index) => ({
      id: `edit:${index}:${file.path}`,
      kind: "file",
      action: "changed",
      label: worktreeRelativePreviewPath(file.path),
      path: file.path,
      additions: file.additions,
      deletions: file.deletions,
      diff: file.raw,
      preview: file.preview,
      previewTitle: file.previewTitle,
      diffKind:
        file.raw === undefined
          ? file.action === "added"
            ? "untracked"
            : "workdir"
          : undefined,
      fileAction: file.action,
    }));
  }

  function normalizedPreviewPath(path: string): string {
    return stripPreviewPathRange(path)
      .replace(/\\/g, "/")
      .replace(/\/+/g, "/");
  }

  function worktreeRelativePreviewPath(path: string): string {
    const clean = normalizedPreviewPath(path);
    const root = sessionCwd
      ?.replace(/\\/g, "/")
      .replace(/\/+/g, "/")
      .replace(/\/$/, "");
    if (!root) return clean;
    if (clean === root) return ".";
    return clean.startsWith(`${root}/`) ? clean.slice(root.length + 1) : clean;
  }

  function setWorkEntryBodyRendered(entryKey: string, open: boolean): void {
    if (open) {
      if (!openWorkEntryKeys.has(entryKey)) {
        openWorkEntryKeys = new Set([...openWorkEntryKeys, entryKey]);
      }
      return;
    }
    if (!openWorkEntryKeys.has(entryKey)) return;
    const next = new Set(openWorkEntryKeys);
    next.delete(entryKey);
    openWorkEntryKeys = next;
  }

  function syncWorkEntryOpenState(
    details: HTMLDetailsElement | null,
    item: Extract<
      VisualTranscriptItem<NormalizedBlock, NormalizedMessage>,
      { kind: "work" }
    >,
    workKey: string,
    displayEntry: ReturnType<typeof buildVisualWorkDisplayEntries>[number],
    entry: VisualWorkEntry<NormalizedBlock, NormalizedMessage>,
  ): void {
    if (!details) return;
    setWorkEntryBodyRendered(
      workEntryRenderKey(workKey, displayEntry),
      details.open,
    );
    restoreDetailsScrollAnchor();
    if (
      !details.open ||
      !item.open ||
      item.endedAt ||
      !isThinkingWorkEntry(entry)
    ) {
      return;
    }
    const thinkingKey = workEntryRenderKey(workKey, displayEntry);
    if (expandedThinkingWorkKeys.has(thinkingKey)) return;
    expandedThinkingWorkKeys = new Set([
      ...expandedThinkingWorkKeys,
      thinkingKey,
    ]);
  }

  interface WorkEntryBodyVisibilityParams {
    item: Extract<
      VisualTranscriptItem<NormalizedBlock, NormalizedMessage>,
      { kind: "work" }
    >;
    workKey: string;
    displayEntry: ReturnType<typeof buildVisualWorkDisplayEntries>[number];
    entry: VisualWorkEntry<NormalizedBlock, NormalizedMessage>;
  }

  function workEntryBodyVisibility(
    node: HTMLDetailsElement,
    params: WorkEntryBodyVisibilityParams,
  ) {
    let current = params;
    const sync = () =>
      syncWorkEntryOpenState(
        node,
        current.item,
        current.workKey,
        current.displayEntry,
        current.entry,
      );
    const onSummaryClick = (event: MouseEvent) => {
      const summary = (event.target as Element | null)?.closest("summary");
      if (summary?.parentElement !== node) return;
      requestAnimationFrame(sync);
    };
    node.addEventListener("toggle", sync);
    node.addEventListener("click", onSummaryClick);
    requestAnimationFrame(sync);
    return {
      update(next: WorkEntryBodyVisibilityParams) {
        current = next;
        requestAnimationFrame(sync);
      },
      destroy() {
        node.removeEventListener("toggle", sync);
        node.removeEventListener("click", onSummaryClick);
      },
    };
  }

  function onWorkEntryToggle(
    event: Event,
    item: Extract<
      VisualTranscriptItem<NormalizedBlock, NormalizedMessage>,
      { kind: "work" }
    >,
    workKey: string,
    displayEntry: ReturnType<typeof buildVisualWorkDisplayEntries>[number],
    entry: VisualWorkEntry<NormalizedBlock, NormalizedMessage>,
  ): void {
    const details = event.currentTarget as HTMLDetailsElement | null;
    syncWorkEntryOpenState(details, item, workKey, displayEntry, entry);
  }

  function visualBlockRenderKey(block: NormalizedBlock, index: number): string {
    return [
      index,
      block.type,
      block.questionId ?? "",
      block.toolUseId ?? "",
      block.toolName ?? "",
      block.path ?? block.url ?? "",
      block.mediaKind ?? "",
    ].join(":");
  }
</script>

<svelte:window on:keydown|capture={onMediaWindowKeydown} />

{#snippet renderThinkingIcon()}
  <svg
    class="thinking-icon"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path
      d="M9.5 2.75a3.25 3.25 0 0 0-3.18 3.93A3.5 3.5 0 0 0 5 13.42a3.2 3.2 0 0 0 .94 5.53A3.35 3.35 0 0 0 12 17V6a3.25 3.25 0 0 0-2.5-3.25Z"
    />
    <path
      d="M14.5 2.75a3.25 3.25 0 0 1 3.18 3.93A3.5 3.5 0 0 1 19 13.42a3.2 3.2 0 0 1-.94 5.53A3.35 3.35 0 0 1 12 17V6a3.25 3.25 0 0 1 2.5-3.25Z"
    />
    <path d="M8.25 8.25H12" />
    <path d="M15.75 8.25H12" />
    <path d="M7.75 13.25H12" />
    <path d="M16.25 13.25H12" />
  </svg>
{/snippet}

{#snippet renderLiveThinkingLine()}
  <div class="live-thinking-line" aria-live="polite">
    {@render renderThinkingIcon()}
    <span>Thinking</span>
    {@render renderLiveDots()}
  </div>
{/snippet}

{#snippet renderLiveDots()}
  <span class="live-thinking-dots" aria-hidden="true">
    <span>.</span><span>.</span><span>.</span>
  </span>
{/snippet}

{#snippet renderPlanCard(block: NormalizedBlock, extraClass = "")}
  {@const plan = visualPlanFromBlock(block)}
  {#if plan}
    <div class={`plan-block ${extraClass}`}>
      <div class="plan-title">{planTitle(block)}</div>
      {#if plan.explanation}
        <div class="plan-explanation-row">
          {@render renderThinkingIcon()}
          <div class="plan-explanation">{plan.explanation}</div>
        </div>
      {/if}
      <div class="plan-items">
        {#each plan.items as item, i (`${item.status}:${item.step}:${i}`)}
          <div class="plan-item" class:active={item.status === "in_progress"}>
            <span class="plan-status">{planStatusIcon(item.status)}</span>
            <span>{item.step}</span>
          </div>
        {/each}
      </div>
    </div>
  {/if}
{/snippet}

{#snippet renderToolResultBadge(badge: VisualToolResultBadge)}
  {@const symbol = resultBadgeSymbol(badge.label)}
  {@const count = resultBadgeCount(badge.label)}
  <span
    class="work-tool-result-badge"
    class:danger={badge.tone === "danger"}
    class:warning={badge.tone === "warning"}
    class:success={badge.tone === "success"}
    title={badge.title}
  >
    {#if symbol}
      <span class="work-tool-result-symbol" aria-hidden="true">{symbol}</span>
      {#if count}
        <span>{count}</span>
      {/if}
    {:else}
      {badge.label}
    {/if}
  </span>
{/snippet}

{#snippet renderToolKeyValueBadges(
  summary: string,
  tooltip: string,
  items: VisualToolEnvAssignment[],
  ariaPrefix: string,
)}
  {#if items.length > 0}
    <button
      type="button"
      class="tool-env-summary"
      title={tooltip}
      aria-label={`${ariaPrefix}: ${tooltip}`}
      on:mouseenter={(event) =>
        showToolKeyValuePopover(event, summary, tooltip, items)}
      on:focus={(event) =>
        showToolKeyValuePopover(event, summary, tooltip, items)}
      on:click={(event) =>
        showToolKeyValuePopover(event, summary, tooltip, items)}
      on:mouseleave={scheduleToolKeyValuePopoverClose}
      on:blur={scheduleToolKeyValuePopoverClose}
    >
      <span class="tool-env-summary-chip">{summary}</span>
    </button>
  {/if}
{/snippet}

{#snippet renderToolEnvBadges(block: NormalizedBlock)}
  {@render renderToolKeyValueBadges(
    visualToolEnvSummaryLabel(block),
    visualToolEnvTooltipText(block),
    visualToolEnvAssignments(block),
    "Environment adjustments",
  )}
{/snippet}

{#snippet renderToolConfigBadges(block: NormalizedBlock)}
  {@render renderToolKeyValueBadges(
    visualToolConfigSummaryLabel(block),
    visualToolConfigTooltipText(block),
    visualToolConfigAssignments(block),
    "Command flags",
  )}
{/snippet}

{#snippet renderToolApprovalBadge(block: NormalizedBlock)}
  {@const approval = visualToolApprovalBadge(block)}
  {#if approval}
    <span
      class={`work-tool-approval ${approval.tone}`}
      title={approval.title}
      aria-label={approval.title}
    >
      {approval.label}
    </span>
  {/if}
{/snippet}

{#snippet renderSubagentBadge(meta: VisualSubagentMeta)}
  <button
    type="button"
    class="work-subagent-badge"
    class:completed={meta.status === "completed"}
    class:failed={meta.status === "failed"}
    class:running={meta.status === "running"}
    title={meta.id
      ? `Open ${meta.isParent ? "parent" : "subagent"} ${visualSubagentLabel(meta)} (${meta.id})`
      : subagentTitle(meta)}
    disabled={!meta.id}
    on:click={(event) => openSubagent(meta, event)}
  >
    <ToolIcon name="spawn_agent" />
    <span>{visualSubagentLabel(meta)}</span>
  </button>
{/snippet}

{#snippet renderSubagentDetails(meta: VisualSubagentMeta)}
  <div class="subagent-detail-card">
    {#if subagentMetadata(meta)}
      <div class="subagent-detail-meta">{subagentMetadata(meta)}</div>
    {/if}
    {#if meta.task}
      <div class="subagent-detail-section">
        <span class="subagent-detail-label">Input</span>
        <div
          class="md"
          data-supergit-markdown-source={meta.task}
          use:mermaidDiagrams={meta.task}
        >{@html md(meta.task, sessionCwd, daemonId)}</div>
      </div>
    {:else if meta.taskEncrypted}
      <div class="subagent-detail-section muted">Task text is encrypted in this recording.</div>
    {/if}
    {#if meta.result}
      <div class="subagent-detail-section">
        <span class="subagent-detail-label">Output</span>
        <div
          class="md"
          data-supergit-markdown-source={meta.result}
          use:mermaidDiagrams={meta.result}
        >{@html md(meta.result, sessionCwd, daemonId)}</div>
      </div>
    {/if}
  </div>
{/snippet}

{#snippet renderPreviewPathButton(
  part: VisualPreviewPathPart,
  remoteHost: string | undefined,
)}
  <button
    type="button"
    class="work-preview-path"
    class:remote={!!remoteHost}
    data-supergit-file-path={!remoteHost ? part.path : undefined}
    data-supergit-file-range={!remoteHost && part.range ? part.range : undefined}
    data-supergit-link-target={remoteHost
      ? `${remoteHost}:${part.path}${part.range}`
      : undefined}
    title={remoteHost
      ? `Open ${part.path}${part.range} on ${remoteHost}`
      : `Open ${resolvePreviewPath(part.path)}`}
    aria-label={remoteHost
      ? `${part.text} on ${remoteHost}`
      : `Open ${part.text}`}
    on:click={(event) => openPreviewPath(part, remoteHost, event)}
  >
    {part.text}
  </button>
{/snippet}

{#snippet renderPreviewPathChip(
  part: VisualPreviewPathPart,
  remoteHost: string | undefined,
  contentPreview?: { title: string; body: string },
)}
  {#if part.diffKind && !remoteHost && sessionCwd}
    <Tooltip variant="wide" escapeClip>
      <span slot="trigger" class="work-preview-path-trigger">
        {@render renderPreviewPathButton(part, remoteHost)}
      </span>
      <span slot="content" class="visual-preview-diff-tooltip">
        <span class="visual-preview-diff-head">
          {part.path}
          {#if part.range}{part.range}{/if}
        </span>
        <DiffLoader
          worktreePath={sessionCwd}
          file={stripPreviewPathRange(part.path)}
          kind={part.diffKind}
          {daemonId}
        />
      </span>
    </Tooltip>
  {:else if contentPreview}
    <Tooltip variant="wide" escapeClip>
      <span slot="trigger" class="work-preview-path-trigger">
        {@render renderPreviewPathButton(part, remoteHost)}
      </span>
      <span slot="content" class="visual-preview-diff-tooltip">
        <span class="visual-preview-diff-head">{contentPreview.title}</span>
        <Diff text={contentPreview.body} compact />
      </span>
    </Tooltip>
  {:else}
    {@render renderPreviewPathButton(part, remoteHost)}
  {/if}
{/snippet}

{#snippet renderToolPreview(
  block: NormalizedBlock,
  preview: string,
  remoteHost: string | undefined,
  context?: VisualToolPreviewContext,
  resultBlock?: NormalizedBlock,
)}
  {@const parts = visualToolPreviewParts(block, context)}
  {@const contentPreview = visualToolReadResultPreview(block, resultBlock)}
  <div class="work-tool-preview" title={preview}>
    {#if parts.length > 0}
      {#each parts as part, i (`${part.kind}:${part.text}:${i}`)}
        {#if part.kind === "path"}
          {@render renderPreviewPathChip(part, remoteHost, contentPreview)}
        {:else if part.kind === "resource" && part.resourceKind === "url"}
          <a
            href={part.target}
            title={part.target}
            target="_blank"
            rel="noopener noreferrer">{part.text}</a
          >
        {:else}
          <span>{part.text}</span>
        {/if}
      {/each}
    {:else}
      {preview}
    {/if}
  </div>
{/snippet}

{#snippet renderWorkChangedSummary(
  overview: VisualWorkOverview,
)}
  <Tooltip variant="wide" escapeClip>
    <span slot="trigger" class="work-summary-chip dim">
      <ToolIcon name="apply_patch" />
      <span use:pulseOnValueChange={overview.changedFiles.length}>
        Changed {overview.changedFiles.length}
        {overview.changedFiles.length === 1 ? "file" : "files"}
      </span>
    </span>
    <span slot="content" class="work-changed-tooltip">
      <ChangedFilesTooltipBody
        summary={workChangedSummaryForOverview(overview)}
        artifacts={overview.artifacts.filter((artifact) => artifact.action === "changed")}
        worktreePath={sessionCwd}
        {daemonId}
        layout="tree"
        labels={{ unstaged: "changed" }}
      />
    </span>
  </Tooltip>
{/snippet}

{#snippet renderWorkOverviewPill(
  overview: VisualWorkOverview,
  pill: WorkSummaryPillItem,
)}
  {#if pill.kind === "changed"}
    {@render renderWorkChangedSummary(overview)}
  {:else if pill.kind === "response"}
    <span
      class="work-summary-chip"
      title={`${overview.responseCount} agent responses`}
    >
      <ToolIcon name="agent_response" />
      <span use:pulseOnValueChange={pill.pulseValue}>
        {overview.responseCount}
      </span>
    </span>
  {:else if pill.kind === "category"}
    <span
      class="work-summary-chip dim"
      title={`${pill.category.count} ${pill.category.label}${
        pill.category.count === 1 ? "" : "s"
      }`}
    >
      <ToolIcon name={pill.category.iconName} />
      <span use:pulseOnValueChange={pill.pulseValue}>
        {pill.category.count}
      </span>
    </span>
  {:else if pill.kind === "language"}
    <span
      class="work-summary-chip dim work-code-language-badge"
      title={`${pill.language.count} ${pill.language.label} script${
        pill.language.count === 1 ? "" : "s"
      }`}
    >
      <span>{pill.language.label}</span>
      {#if pill.language.count > 1}
        <span use:pulseOnValueChange={pill.pulseValue}>
          {pill.language.count}
        </span>
      {/if}
    </span>
  {:else if pill.kind === "remote"}
    {@render renderRemoteHostBadge(pill.remoteHost)}
  {:else if pill.kind === "tool-percent"}
    <span
      class="work-summary-chip dim numeric"
      title={`${overview.time.toolWaitPercent}% tool wait · ${overview.time.agentPercent}% agent`}
    >
      <span use:pulseOnValueChange={pill.pulseValue}>
        {overview.time.toolWaitPercent}%
      </span>
      <span>tools</span>
    </span>
  {/if}
{/snippet}

{#snippet renderWorkOverviewPills(
  overview: VisualWorkOverview,
  showInlineMeta = true,
  animatePills = false,
)}
  {#if animatePills}
    <span class="work-summary-pills">
      {#each workSummaryPillItems(overview, showInlineMeta) as pill (pill.key)}
        <span
          class="work-summary-pill-shell work-summary-pill-shell-motion"
          animate:flip={{ duration: 180 }}
          transition:scale={{ duration: 130, start: 0.92 }}
        >
          {@render renderWorkOverviewPill(overview, pill)}
        </span>
      {/each}
    </span>
  {:else}
    <span class="work-summary-pills">
      {#each workSummaryPillItems(overview, showInlineMeta) as pill (pill.key)}
        <span class="work-summary-pill-shell">
          {@render renderWorkOverviewPill(overview, pill)}
        </span>
      {/each}
    </span>
  {/if}
{/snippet}

{#snippet renderWorkOverviewRightMeta(overview: VisualWorkOverview)}
  {@const diffTotals = workOverviewDiffTotals(overview)}
  {@const hasCost = overview.cost.pricedCheckpoints > 0}
  {#if diffTotals || overview.tokens.total > 0 || hasCost || overview.time.elapsedMs > 0}
    <span class="work-summary-right-meta">
      {#if diffTotals}
        <span
          class="work-summary-diff-meta"
          title={`${diffTotals.additions} added · ${diffTotals.deletions} removed`}
        >
          {#if isPositiveDiffCount(diffTotals.additions)}<span class="work-file-add">+{diffTotals.additions}</span>{/if}
          {#if isPositiveDiffCount(diffTotals.deletions)}<span class="work-file-del">−{diffTotals.deletions}</span>{/if}
        </span>
      {/if}
      {#if overview.tokens.total > 0}
        <span
          class="work-tool-meta"
          title={`${overview.usageScope ? `${overview.usageScope.ownTokens.toLocaleString()} parent + ${overview.usageScope.childTokens.toLocaleString()} children. ${overview.usageScope.missingIds.length ? `${overview.usageScope.missingIds.length} child runs not included yet. ${overview.usageScope.missingIds.map(id => subagentUsageErrors.get(id)).filter(Boolean).join("; ")}` : "Includes child runs."}` : "This agent only. Subagent usage is not included."} New tokens = fresh input + output; cached input is separate. ${overview.tokens.total.toLocaleString()} new tokens · ${overview.tokens.freshInput.toLocaleString()} fresh input · ${overview.tokens.input.toLocaleString()} reported input · ${overview.tokens.cachedInput.toLocaleString()} cached${
            overview.tokens.cacheWriteInput > 0
              ? ` · ${overview.tokens.cacheWriteInput.toLocaleString()} cache write (included in fresh input)`
              : ""
          } · ${overview.tokens.output.toLocaleString()} output${
            overview.tokens.reasoningOutput > 0
              ? ` · ${overview.tokens.reasoningOutput.toLocaleString()} reasoning (included in output)`
              : ""
          } · ${overview.tokens.reportedTotal.toLocaleString()} reported total`}
        >
          {overview.tokens.total.toLocaleString()} tok{overview.usageScope?.missingIds.length ? " known" : ""}
        </span>
      {/if}
      {#if overview.usageScope?.missingIds.length}
        <span class="work-usage-pending" title={overview.usageScope.missingIds.map(id => subagentUsageErrors.get(id) ?? "Loading child usage").join("\n")}>
          +{overview.usageScope.missingIds.length} child{overview.usageScope.missingIds.length === 1 ? "" : "ren"} {overview.usageScope.missingIds.some(id => subagentUsageErrors.has(id)) ? "not loaded" : "loading"}
        </span>
      {/if}
      {#if overview.tokens.total > 0 && (hasCost || overview.time.elapsedMs > 0)}
        <span class="work-summary-meta-dot" aria-hidden="true">·</span>
      {/if}
      {#if hasCost}
        <span class="work-tool-meta" title={workOverviewCostTitle(overview)}>
          {workOverviewCostLabel(overview)}
        </span>
      {/if}
      {#if hasCost && overview.time.elapsedMs > 0}
        <span class="work-summary-meta-dot" aria-hidden="true">·</span>
      {/if}
      {#if overview.time.elapsedMs > 0}
        <span
          class="work-tool-meta"
          title={workOverviewTimeLabel(overview)}
        >
          {formatVisualDurationSeconds(overview.time.elapsedMs / 1000)}
        </span>
      {/if}
    </span>
  {/if}
{/snippet}

{#snippet renderRemoteHostBadge(remoteHost: string | undefined)}
  {#if remoteHost}
    <span class="work-remote-host" title={`Remote host ${remoteHost}`}>
      <svg
        class="work-remote-host-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <rect x="3" y="4" width="18" height="12" rx="2" />
        <path d="M8 20h8" />
        <path d="M12 16v4" />
      </svg>
      <span>{remoteHost}</span>
    </span>
  {/if}
{/snippet}

{#snippet renderImageAttachmentFrame(
  src: string,
  label: string,
  extraClass: string,
  hasAlpha = false,
  fileReady: boolean | undefined = undefined,
)}
  <span
    class={`image-frame ${extraClass}`.trim()}
    class:image-frame-alpha={hasAlpha}
    title={label}
  >
    <img
      use:lazyTranscriptImage={{ src, root: messagesEl, fileReady }}
      alt={label}
      draggable="false"
      loading="lazy"
      decoding="async"
    />
    <span class="media-photo-unavailable">Image unavailable</span>
  </span>
{/snippet}

{#snippet renderInlineMediaStrip(
  imageBlocks: NormalizedBlock[],
  extraClass: string,
  commandFinished: boolean | undefined = undefined,
)}
  {#if imageBlocks.length > 0}
    <span class={`block media-strip ${extraClass}`.trim()}>
      {#each imageBlocks as imageBlock, imageIndex (`${imageBlock.path ?? imageBlock.url ?? "image"}:${imageIndex}`)}
        {@const src = mediaSourceUrl(imageBlock, { thumbnail: true })}
        {#if src}
          <button
            type="button"
            class="media-image-open"
            data-supergit-image-path={imageBlock.path}
            title={`Open ${mediaLabel(imageBlock)}`}
            aria-label={`Open ${mediaLabel(imageBlock)}`}
            on:click|stopPropagation={() =>
              openMediaViewer(imageBlocks, imageIndex)}
          >
            {@render renderImageAttachmentFrame(
              src,
              imageBlock.alt ?? mediaLabel(imageBlock),
              "chat-photo-frame media-photo-frame",
              imageBlock.hasAlpha === true,
              imageBlock.path && !imageBlock.url ? commandFinished : undefined,
            )}
          </button>
        {/if}
      {/each}
    </span>
  {/if}
{/snippet}

{#snippet renderContextUpdate(
  block: NormalizedBlock,
  placement: "message" | "work",
)}
  <details
    class="context-update"
    class:block={placement === "message"}
    class:sys-reminder={placement === "message"}
    class:work-step-detail={placement === "work"}
  >
    <summary>
      <ChevronIcon />
      <span class="context-update-heading">
        <span class="tag-label">{contextUpdateLabel(block)}</span>
        <span class="context-update-meta">{contextUpdateMeta(block)}</span>
      </span>
    </summary>
    {#if block.contextPhase === "changed" && block.contextDiff}
      <div class="context-update-diff">
        <Diff
          text={block.contextDiff}
          label={block.contextCategory ?? "Context change"}
          copyText={block.contextDiff}
          copyable
          compact
        />
      </div>
    {:else if block.contextPhase === "reapplied"}
      <div class="context-update-unchanged">Content unchanged.</div>
    {:else}
      <pre>{block.text}</pre>
    {/if}
  </details>
{/snippet}

{#snippet renderAsyncQuestion(block: NormalizedBlock)}
  {@const answered =
    !!block.questionId && answeredAsyncQuestionIds.has(block.questionId)}
  <AsyncQuestionCard
    questionId={block.questionId}
    text={block.text}
    options={block.questionOptions ?? []}
    value={questionAnswerDrafts[block.questionId ?? ""] ?? ""}
    secret={block.questionSecret ?? false}
    disabled={questionSubmittingIds.has(block.questionId ?? "")}
    submitLabel={questionReviewIds.has(block.questionId ?? "")
      ? "Review answers"
      : "Send answer"}
    onChange={onQuestionAnswerChange
      ? (answer) => onQuestionAnswerChange?.(block, answer)
      : undefined}
    {answered}
    onAnswer={onAnswerQuestion
      ? (_questionId, answer) => onAnswerQuestion?.(block, answer)
      : undefined}
  />
{/snippet}

{#snippet renderMessageBlocks(
  blocks: NormalizedBlock[],
  m: NormalizedMessage,
  messageIndex: number,
)}
  {@const userImageBlocks = m.role === "user" ? imageMediaBlocks(blocks) : []}
  {#if userImageBlocks.length > 0}
    {@render renderInlineMediaStrip(userImageBlocks, "user-media-strip")}
  {/if}
  {#each blocks as b, blockIndex (visualBlockRenderKey(b, blockIndex))}
    {#if m.role === "user" && isImageMediaBlock(b) && mediaSourceUrl( b, { thumbnail: true }, )}
      <!-- Rendered once in the horizontal image strip above. -->
    {:else if b.type === "text"}
      {@const displayText = visualTextForBlock(b.text, m.role)}
      {#if messageIndex === ollamaStreamingIdx && !(b.text ?? "").length}
        <div class="block text md ollama-waiting">
          <LoadingSpinner size="0.9rem" label="Waiting for response" />
        </div>
      {:else if displayText}
        <div
          class="block text md"
          data-supergit-markdown-source={displayText}
          use:mermaidDiagrams={displayText}
        >
          {@html md(displayText, sessionCwd, daemonId)}
        </div>
      {/if}
    {:else if b.type === "thinking"}
      {@const thought = thinkingDisplay(b.text)}
      <div class="block thinking">
        {@render renderThinkingIcon()}
        <div class="thinking-copy">
          {#if thought.title}
            <div class="thinking-title">{thought.title}</div>
          {/if}
          {#if thought.body}
            <div
              class="tag-body md"
              data-supergit-markdown-source={thought.body}
              use:mermaidDiagrams={thought.body}
            >
              {@html md(thought.body, sessionCwd, daemonId)}
            </div>
          {/if}
        </div>
      </div>
    {:else if b.type === "plan"}
      {@render renderPlanCard(b)}
    {:else if b.type === "question"}
      {@render renderAsyncQuestion(b)}
    {:else if b.type === "subagent"}
      {@const subagent = visualSubagentMetaFromBlock(b)}
      {#if subagent}
        <div class="block subagent-block">
          <button
            type="button"
            class="work-tool-chip subagent-chip"
            class:clickable={!!subagent.id}
            disabled={!subagent.id}
            title={subagent.id ? `Open subagent ${subagent.id}` : undefined}
            on:click={(event) => openSubagent(subagent, event)}
          >
            <ToolIcon name="spawn_agent" />
            <span>{subagentTitle(subagent)}</span>
          </button>
          {#if subagentPreview(subagent)}
            <div
              class="subagent-preview md"
              data-supergit-markdown-source={subagentPreview(subagent)}
              use:mermaidDiagrams={subagentPreview(subagent)}
            >
              {@html md(subagentPreview(subagent), sessionCwd, daemonId)}
            </div>
          {/if}
        </div>
      {/if}
    {:else if b.type === "tool_use"}
      {@const remoteHost = visualToolRemoteHostLabel(b)}
      {@const subagent = visualSubagentMetaFromBlock(b)}
      {@const preview = isComputerUseToolName(b.toolName ?? "") || b.toolName === "codex_tool_script"
        ? workEntryToolPreview(b) : inputPreview(b.toolInput)}
      <div class="block tool-use">
        {#if subagent}
          {@render renderSubagentBadge(subagent)}
          <span class="tool-name">{subagentTitle(subagent)}</span>
          {#if subagentPreview(subagent)}
            <code class="tool-input" title={subagentPreview(subagent)}>
              {subagentPreview(subagent)}
            </code>
          {/if}
        {:else}
          <ToolIcon name={b.toolName} />
          {@render renderRemoteHostBadge(remoteHost)}
          {@render renderToolEnvBadges(b)}
          {@render renderToolConfigBadges(b)}
          <span class="tool-name">{toolDisplayName(b.toolName)}</span>
          <code class="tool-input" title={preview}>
            {preview}
          </code>
        {/if}
      </div>
    {:else if b.type === "tool_result"}
      {@const cleaned = cleanVisualToolResultText(b.text)}
      {#if cleaned.body || cleaned.wrappedCodexChunk}
        <div
          class="block tool-result md"
          class:tool-result-empty={!cleaned.body}
        >
          <span class="muted small">{toolResultLabel(cleaned, b.toolName)}</span
          >
          {#if cleaned.body}
            {@html markdownCodeBlockHtml(cleaned.body, "text")}
          {:else}
            <span class="tool-result-empty-text">no output</span>
          {/if}
        </div>
      {/if}
    {:else if b.type === "media"}
      {@const src = mediaSourceUrl(b, { thumbnail: true })}
      {@const pathTarget = mediaPathTarget(b)}
      <figure
        class="block media-block"
        class:media-image={b.mediaKind === "image"}
      >
        {#if b.mediaKind === "image" && src}
          <button
            type="button"
            class="media-image-open"
            data-supergit-image-path={b.path}
            title={`Open ${mediaLabel(b)}`}
            aria-label={`Open ${mediaLabel(b)}`}
            on:click={() => openMediaViewer([b], 0)}
          >
            {@render renderImageAttachmentFrame(
              src,
              b.alt ?? mediaLabel(b),
              m.role === "user"
                ? "chat-photo-frame media-photo-frame"
                : "media-photo-frame",
              b.hasAlpha === true,
            )}
          </button>
          {#if pathTarget}
            <figcaption>
              {@render renderPreviewPathChip(pathTarget, undefined)}
            </figcaption>
          {:else}
            <figcaption>{mediaLabel(b)}</figcaption>
          {/if}
        {:else}
          <div class="media-artifact">
            <span class="tag-label">{b.mediaKind ?? "artifact"}</span>
            {#if src}
              <a href={src} target="_blank" rel="noopener noreferrer">
                {mediaLabel(b)}
              </a>
            {:else}
              <span>{mediaLabel(b)}</span>
            {/if}
            {#if b.mimeType}
              <span class="muted small">{b.mimeType}</span>
            {/if}
          </div>
          {#if b.text}
            <div class="media-note">{b.text}</div>
          {/if}
        {/if}
      </figure>
    {:else if b.type === "ide_context"}
      <div class="block ide-context" title={b.tagName}>
        <span class="tag-label">IDE · {b.tagName ?? "context"}</span>
        <span class="tag-body">{b.text}</span>
      </div>
    {:else if b.type === "context_update"}
      {@render renderContextUpdate(b, "message")}
    {:else if b.type === "system_reminder"}
      <div class="block sys-reminder" title={b.tagName}>
        <span class="tag-label">system reminder</span>
        <span class="tag-body">{b.text}</span>
      </div>
    {:else if b.type === "command"}
      <div class="block command" title={b.tagName}>
        <span class="tag-label">{b.tagName ?? "command"}</span>
        <span class="tag-body">{b.text}</span>
      </div>
    {:else if b.type === "marker"}
      {@const gitActivity = codexGitActivityLabel(b.text)}
      {#if gitActivity}
        {@render renderGitActivityBadge(gitActivity)}
      {:else}
        <div class="block marker">{b.text}</div>
      {/if}
    {/if}
  {/each}
{/snippet}

{#snippet renderCollapsedFileEditSummary(summary: VisualFileEditSummary)}
  {@const preview = visualFileEditPreview(summary)}
  <span class="work-tool-chip icon-only file-edit">
    <span class="work-file-edits-icon" aria-hidden="true">✎</span>
  </span>
  {#if preview?.kind === "file"}
    {@const target = fileEditPathTarget(preview.file)}
    <span class="work-tool-preview work-file-edit-preview">
      <span>{fileEditActionLabel(preview.file.action)} </span>
      {#if target}
        {@render renderPreviewPathChip(
          target,
          undefined,
          preview.file.raw !== undefined
            ? { title: preview.file.path, body: preview.file.raw }
            : preview.file.preview !== undefined
              ? { title: preview.file.previewTitle ?? preview.file.path, body: preview.file.preview }
              : undefined,
        )}
      {:else}
        <span>{preview.file.path}</span>
      {/if}
    </span>
  {:else if preview?.kind === "tree"}
    <Tooltip variant="wide" escapeClip>
      <span
        slot="trigger"
        class="work-tool-preview work-file-edit-preview work-file-edit-tree-trigger"
      >
        {summary.title}
      </span>
      <span slot="content" class="work-changed-tooltip">
        <ChangedFilesTooltipBody
          summary={workChangedSummaryForFileEdits(preview.summary)}
          artifacts={workArtifactsForFileEdits(preview.summary)}
          worktreePath={sessionCwd}
          {daemonId}
          layout="tree"
          labels={{ unstaged: "changed" }}
        />
      </span>
    </Tooltip>
  {/if}
{/snippet}

{#snippet renderFileEditSummary(summary: VisualFileEditSummary)}
  <div class="work-file-edits">
    <SparseArtifactTree
      artifacts={workArtifactsForFileEdits(summary)}
      worktreePath={sessionCwd}
      {daemonId}
      onOpenPath={openWorkArtifact}
    />
  </div>
{/snippet}

{#snippet renderWorkEntryBlocks(blocks: NormalizedBlock[])}
  {#each blocks as b, blockIndex (visualBlockRenderKey(b, blockIndex))}
    {#if b.type === "text"}
      {#if b.text}
        <div
          class="work-step-text md"
          data-supergit-markdown-source={b.text}
          use:mermaidDiagrams={b.text}
        >
          {@html md(b.text, sessionCwd, daemonId)}
        </div>
      {/if}
    {:else if b.type === "thinking"}
      {@const thought = thinkingDisplay(b.text)}
      <div class="work-step-detail">
        {@render renderThinkingIcon()}
        <div class="thinking-copy">
          {#if thought.body}
            <div
              class="tag-body md"
              data-supergit-markdown-source={thought.body}
              use:mermaidDiagrams={thought.body}
            >
              {@html md(thought.body, sessionCwd, daemonId)}
            </div>
          {/if}
        </div>
      </div>
    {:else if b.type === "plan"}
      <div class="md work-tool-code">
        <div class="work-tool-output-label">
          {b.toolName ?? "update_plan"} input
        </div>
        {@html markdownCodeBlockHtml(planRawPayloadText(b), "json")}
      </div>
    {:else if b.type === "question"}
      {@render renderAsyncQuestion(b)}
    {:else if b.type === "subagent"}
      {@const subagent = visualSubagentMetaFromBlock(b)}
      {#if subagent}
        <div class="work-step-detail subagent-detail">
          <button
            type="button"
            class="work-tool-chip subagent-chip"
            class:clickable={!!subagent.id}
            disabled={!subagent.id}
            title={subagent.id ? `Open subagent ${subagent.id}` : undefined}
            on:click={(event) => openSubagent(subagent, event)}
          >
            <ToolIcon name="spawn_agent" />
            <span>{subagentTitle(subagent)}</span>
          </button>
          {#if subagentPreview(subagent)}
            <div
              class="tag-body md"
              data-supergit-markdown-source={subagentPreview(subagent)}
              use:mermaidDiagrams={subagentPreview(subagent)}
            >
              {@html md(subagentPreview(subagent), sessionCwd, daemonId)}
            </div>
          {/if}
        </div>
      {/if}
    {:else if b.type === "tool_use"}
      {@const inputCode = visualToolCallPayloadText(b)}
      {@const inlineScript = visualToolInlineScript(b)}
      {@const computerUseActions = visualComputerUseActions(b)}
      {@const batch = (b.toolInvocations?.length ?? 0) > 1 ? visualToolInvocationBlocks(b) : []}
      {@const subagent = visualSubagentMetaFromBlock(b)}
      {#if subagent}
        <div class="work-step-detail subagent-detail">
          {@render renderSubagentBadge(subagent)}
          <span>{subagentTitle(subagent)}</span>
          {#if subagent.task}
            <span class="tag-body">{subagent.task}</span>
          {/if}
        </div>
      {/if}
      {#if computerUseActions.length}
        <div class="md work-tool-code">
          <div class="work-tool-output-label">Computer Use actions</div>
          <ol>
            {#each computerUseActions as action}
              <li>{action}</li>
            {/each}
          </ol>
        </div>
      {/if}
      {#if batch.length}
        <div class="md work-tool-code">
          <div class="work-tool-output-label">Tool calls</div>
          <ol>
            {#each batch as call}
              <li>{visualToolPreviewText(call) || toolDisplayName(call.toolName)}</li>
            {/each}
          </ol>
        </div>
      {/if}
      {#if inputCode}
        <div class="md work-tool-code">
          <div class="work-tool-output-label">
            {toolDisplayName(b.toolName)} input
          </div>
          {@html markdownCodeBlockHtml(
            inputCode,
            visualToolCallPayloadLanguage(b),
          )}
        </div>
      {:else}
        <div class="work-tool-empty-text">
          {toolDisplayName(b.toolName)} input: no payload
        </div>
      {/if}
      {#if inlineScript}
        <div class="md work-tool-code work-tool-script">
          <div class="work-tool-output-label">
            {inlineScript.title}
          </div>
          {@html markdownCodeBlockHtml(
            inlineScript.code,
            inlineScript.language,
          )}
        </div>
      {/if}
    {:else if b.type === "tool_result"}
      {@const cleaned = cleanVisualToolResultText(b.text)}
      {#if cleaned.body || cleaned.wrappedCodexChunk}
        <div
          class="md work-tool-output"
          class:work-tool-output-empty={!cleaned.body}
        >
          <div class="work-tool-output-label">
            {toolResultLabel(cleaned, b.toolName)}
          </div>
          {#if cleaned.body}
            {@html markdownCodeBlockHtml(cleaned.body, "text")}
          {:else}
            <span class="work-tool-empty-text">no output</span>
          {/if}
        </div>
      {/if}
    {:else if b.type === "media"}
      {@const src = mediaSourceUrl(b, { thumbnail: true })}
      {@const pathTarget = mediaPathTarget(b)}
      <div class="work-step-detail work-media-detail">
        {#if b.mediaKind === "image" && src}
          <button
            type="button"
            class="media-image-open work-media-image-open"
            data-supergit-image-path={b.path}
            title={`Open ${mediaLabel(b)}`}
            aria-label={`Open ${mediaLabel(b)}`}
            on:click={() => openMediaViewer([b], 0)}
          >
            {@render renderImageAttachmentFrame(
              src,
              b.alt ?? mediaLabel(b),
              "media-photo-frame",
              b.hasAlpha === true,
            )}
          </button>
          {#if pathTarget}
            {@render renderPreviewPathChip(pathTarget, undefined)}
          {/if}
        {:else}
          <span class="tag-label">{b.mediaKind ?? "artifact"}</span>
          {#if src}
            <a href={src} target="_blank" rel="noopener noreferrer">
              {mediaLabel(b)}
            </a>
          {:else}
            <span>{mediaLabel(b)}</span>
          {/if}
        {/if}
      </div>
    {:else if b.type === "ide_context"}
      <div class="work-step-detail">
        <span class="tag-label">IDE · {b.tagName ?? "context"}</span>
        <span class="tag-body">{b.text}</span>
      </div>
    {:else if b.type === "context_update"}
      {@render renderContextUpdate(b, "work")}
    {:else if b.type === "system_reminder"}
      <div class="work-step-detail">
        <span class="tag-label">system reminder</span>
        <span class="tag-body">{b.text}</span>
      </div>
    {:else if b.type === "command"}
      <div class="work-step-detail">
        <span class="tag-label">{b.tagName ?? "command"}</span>
        <span class="tag-body">{b.text}</span>
      </div>
    {:else if b.type === "marker"}
      {@const gitActivity = codexGitActivityLabel(b.text)}
      {#if gitActivity}
        {@render renderGitActivityBadge(gitActivity)}
      {:else}
        <div class="work-step-detail">{b.text}</div>
      {/if}
    {/if}
  {/each}
{/snippet}


{#snippet renderGitActivityBadge(label: string)}
  <div class="work-marker-pill git-activity inline-git-activity" title={label} data-supergit-markdown-source={label}>
    {@render renderTimelineMarkerIcon("git-action")}
    <span>{label}</span>
  </div>
{/snippet}

{#snippet renderTimelineMarkerIcon(kind: VisualMarkerKind | undefined)}
  {#if kind === "browser-complete"}
    <ToolIcon name="computer_use" />
  {:else if kind === "git-action"}
    <ToolIcon name="git" />
  {:else}
    <span class="work-marker-icon" aria-hidden="true">{workMarkerIcon(kind)}</span>
  {/if}
{/snippet}

{#snippet renderWorkDisplayEntry(
  displayEntry: VisualWorkDisplayEntry<NormalizedBlock, NormalizedMessage>,
  item: Extract<
    VisualTranscriptItem<NormalizedBlock, NormalizedMessage>,
    { kind: "work" }
  >,
  workKey: string,
  visibleWorkEntries: VisualWorkDisplayEntry<NormalizedBlock, NormalizedMessage>[],
  fileEdits: VisualWorkOverview["fileEdits"],
)}
                        {@const entry = displayEntry.entry}
                        {#if isPlainAssistantWorkText(entry)}
                          <div
                            class="work-entry-inline"
                            data-visual-scroll-anchor={getVisualWorkDisplayEntryKey(
                              displayEntry,
                            )}
                          >
                            {@render renderWorkEntryBlocks(entry.blocks)}
                            {#each displayEntry.pairedResults ??
                              (displayEntry.pairedResult
                                ? [displayEntry.pairedResult]
                                : []) as pairedResult}
                              {@render renderWorkEntryBlocks(
                                pairedResult.blocks,
                              )}
                            {/each}
                          </div>
                        {:else if displayEntry.kind === "marker" && displayEntry.markerBlock}
                          {@const markerBlock = displayEntry.markerBlock}
                          {@const compactionDetails =
                            visualCompactionDetails(markerBlock)}
                          <div
                            class="work-marker-pill"
                            data-visual-scroll-anchor={getVisualWorkDisplayEntryKey(
                              displayEntry,
                            )}
                            class:complete={displayEntry.markerKind ===
                              "complete"}
                            class:started={displayEntry.markerKind ===
                              "started"}
                            class:compacted={displayEntry.markerKind ===
                              "compacted"}
                            class:warning={displayEntry.markerKind ===
                              "warning"}
                            class:failed={displayEntry.markerKind === "failed"}
                            class:aborted={displayEntry.markerKind ===
                              "aborted"}
                            class:browser-completion={displayEntry.markerKind === "browser-complete"}
                            class:git-activity={displayEntry.markerKind === "git-action"}
                            data-supergit-markdown-source={displayEntry.markerKind === "browser-complete" || displayEntry.markerKind === "git-action"
                              ? displayEntry.markerLabel : undefined}
                            title={[markerBlock.title ?? markerBlock.text, ...compactionDetails]
                              .filter(Boolean)
                              .join(" · ")}
                          >
                            {@render renderTimelineMarkerIcon(displayEntry.markerKind)}
                            <span>{displayEntry.markerLabel}</span>
                            {#if compactionDetails.length > 0}
                              <span class="marker-details">
                                {compactionDetails.join(" · ")}
                              </span>
                            {/if}
                            {#if entry.message.timestamp}
                              <span
                                class="muted small"
                                title={absoluteTimeTitle(
                                  entry.message.timestamp,
                                )}
                              >
                                {relTimeFromIso(entry.message.timestamp)}
                              </span>
                            {/if}
                          </div>
                        {:else}
                          {@const pairedToolUseBlock =
                            displayEntry.pairedToolUse
                              ? workEntryToolUseBlock(
                                  displayEntry.pairedToolUse,
                                )
                              : undefined}
                          {@const toolBlock =
                            workEntryToolUseBlock(entry) ?? pairedToolUseBlock}
                          {@const editSummary =
                            fileEdits.get(entry) ??
                            (displayEntry.pairedToolUse ? fileEdits.get(displayEntry.pairedToolUse) : undefined) ??
                            workEntryFileEditSummary(entry) ??
                            (displayEntry.pairedToolUse
                              ? workEntryFileEditSummary(
                                  displayEntry.pairedToolUse,
                                )
                              : undefined)}
                          {@const editTotals =
                            visualFileEditTotals(editSummary)}
                          {@const visibleResultEntry = entry.blocks.some(
                            (block) => block.type === "tool_result",
                          )
                            ? entry
                            : displayEntry.pairedResult}
                          {@const visibleResultBlock =
                            workEntryToolResultBlock(visibleResultEntry)}
                          {@const subagentMeta =
                            visualSubagentMetaFromBlocks(
                              toolBlock,
                              visibleResultBlock,
                              displayEntry.pairedSubagent,
                            ) ?? visualSubagentMetaFromBlock(entry.blocks[0])}
                          {@const observedProcessOutput =
                            visualObservedProcessOutput(
                              toolBlock,
                              visibleResultBlock,
                            )}
                          {@const observedProcessOwnerToolBlock =
                            visualObservedProcessOwnerToolUseBlock(
                              visibleWorkEntries,
                              observedProcessOutput,
                            )}
                          {@const toolElapsedDuration =
                            toolRunningDurationLabel(
                              item,
                              entry,
                              visibleResultEntry,
                              observedProcessOutput,
                              liveNowIso,
                            )}
                          {@const waitForDuration = toolWaitForDurationLabel(
                            item,
                            toolBlock,
                            entry.message.timestamp,
                            visibleResultEntry,
                            liveNowIso,
                          )}
                          {@const fetchResultBadges = toolFetchResultBadges(
                            toolBlock,
                            visibleResultBlock,
                          )}
                          {@const testResultBadges = toolTestResultBadges(
                            observedProcessOwnerToolBlock ?? toolBlock,
                            visibleResultBlock,
                          )}
                          {@const commandResultBadges = toolCommandResultBadges(
                            toolBlock,
                            visibleResultBlock,
                          )}
                          {@const editCountBadge =
                            visualFileEditCountBadge(editSummary)}
                          {@const resultMeta = toolResultMeta(
                            visibleResultEntry,
                            {
                              suppressNoOutput:
                                fetchResultBadges.length > 0 ||
                                testResultBadges.length > 0 ||
                                commandResultBadges.length > 0 ||
                                !!editCountBadge,
                            },
                          )}
                          {@const toolPreview = toolBlock
                            ? workEntryToolPreview(
                                toolBlock,
                                displayEntry.previewContext,
                              )
                            : ""}
                          {@const toolMediaBlocks = workEntryImageBlocks(
                            entry.blocks,
                            toolBlock,
                            visibleResultBlock,
                            displayEntry.pairedMedia,
                          )}
                          {@const entryBlock = entry.blocks[0]}
                          {@const questionBlock = entry.blocks.find(
                            (block) => block.type === "question",
                          )}
                          {@const planBlock = workEntryPlanBlock(entry)}
                          {@const resultBlock = workEntryToolResultBlock(entry)}
                          {@const collapsedTitle = workEntryTitle(entry)}
                          {@const collapsedPreview =
                            workEntryCollapsedPreview(entry)}
                          {@const entryRenderKey = workEntryRenderKey(
                            workKey,
                            displayEntry,
                          )}
                          {@const entryExpandable =
                            workEntryHasExpandableContent(entry)}
                          {#if isSteeredUserMessage(entry.message)}
                            <div
                              class="work-steering-user-message"
                              data-visual-scroll-anchor={entryRenderKey}
                            >
                              <div class="work-steering-user-bubble">
                                <span
                                  class="user-intent-chip steered"
                                  title="Sent as steering"
                                >
                                  steered
                                </span>
                                {@render renderMessageBlocks(
                                  displayBlocksForMessage(entry.blocks, "user"),
                                  entry.message,
                                  -1,
                                )}
                              </div>
                            </div>
                          {:else if !entryExpandable}
                            <div
                              class="work-entry work-entry-static"
                              data-visual-scroll-anchor={entryRenderKey}
                            >
                              <div class="work-entry-summary">
                                {#if subagentMeta}
                                  {@render renderSubagentBadge(subagentMeta)}
                                  <span class="work-tool-preview">
                                    {subagentTitle(subagentMeta)}
                                  </span>
                                {:else}
                                  <span
                                    class="work-tool-chip icon-only work-thinking-chip"
                                  >
                                    {@render renderThinkingIcon()}
                                  </span>
                                  <span
                                    class="work-tool-preview work-thinking-preview"
                                    title={collapsedPreview || collapsedTitle}
                                  >
                                    {collapsedPreview || collapsedTitle}
                                  </span>
                                {/if}
                                {#if entry.message.timestamp}
                                  <span
                                    class="muted small work-entry-time"
                                    title={absoluteTimeTitle(
                                      entry.message.timestamp,
                                    )}
                                  >
                                    {relTimeFromIso(entry.message.timestamp)}
                                  </span>
                                {/if}
                              </div>
                            </div>
                          {:else}
                            <details
                              class="work-entry"
                              class:work-entry-question={!!questionBlock}
                              data-visual-scroll-anchor={entryRenderKey}
                              open={forceOpenThinkingEntry(
                                workKey,
                                displayEntry,
                                entry,
                              ) || openWorkEntryKeys.has(entryRenderKey)}
                              use:preserveDetailsToggleScroll
                              use:workEntryBodyVisibility={{
                                item,
                                workKey,
                                displayEntry,
                                entry,
                              }}
                              on:toggle={(event) =>
                                onWorkEntryToggle(
                                  event,
                                  item,
                                  workKey,
                                  displayEntry,
                                  entry,
                                )}
                            >
                              <summary
                                on:click|capture={(event) =>
                                  captureDetailsScrollAnchor(
                                    event.currentTarget,
                                  )}
                              >
                                {#if questionBlock}
                                  <span
                                    class="work-tool-chip icon-only work-question-chip"
                                  >
                                    <span class="work-question-symbol" aria-hidden="true">?</span>
                                  </span>
                                  <span
                                    class="work-tool-preview work-question-preview"
                                    title={questionBlock.text ?? "Question"}
                                  >
                                    {questionBlock.text ?? "Question"}
                                  </span>
                                {:else if planBlock}
                                  <span class="work-tool-chip work-plan-chip">
                                    <span>{planTitle(planBlock)}</span>
                                  </span>
                                  {#if collapsedPreview}
                                    <span
                                      class="work-tool-preview"
                                      title={collapsedPreview}
                                    >
                                      {collapsedPreview}
                                    </span>
                                  {/if}
                                {:else if observedProcessOutput}
                                  <span class="work-tool-chip">
                                    <ToolIcon name="write_stdin" />
                                    <span>{observedProcessOutput.title}</span>
                                  </span>
                                  <Tooltip variant="wide" escapeClip>
                                    <span
                                      slot="trigger"
                                      class="work-tool-preview work-process-output-preview"
                                    >
                                      {observedProcessOutput.preview}
                                    </span>
                                    <span
                                      slot="content"
                                      class="visual-preview-diff-tooltip"
                                    >
                                      <span class="visual-preview-diff-head">
                                        {observedProcessOutput.title}
                                      </span>
                                      <Diff
                                        text={observedProcessOutput.preview}
                                        compact
                                      />
                                    </span>
                                  </Tooltip>
                                  {#if toolElapsedDuration || observedProcessOutput.wallTimeSeconds !== undefined}
                                    <span class="work-tool-meta">
                                      {toolElapsedDuration ??
                                        formatToolWallTime(
                                          observedProcessOutput.wallTimeSeconds,
                                        )}
                                    </span>
                                  {/if}
                                {:else if subagentMeta}
                                  <button
                                    type="button"
                                    class="work-tool-chip subagent-chip"
                                    class:clickable={!!subagentMeta.id}
                                    disabled={!subagentMeta.id}
                                    title={subagentMeta.id
                                      ? `Open subagent ${subagentMeta.id}`
                                      : undefined}
                                    on:click={(event) =>
                                      openSubagent(subagentMeta, event)}
                                  >
                                    <ToolIcon name="spawn_agent" />
                                    <span>{subagentTitle(subagentMeta)}</span>
                                  </button>
                                  {#if subagentPreview(subagentMeta)}
                                    <span
                                      class="work-tool-preview"
                                      title={subagentPreview(subagentMeta)}
                                    >
                                      {subagentPreview(subagentMeta)}
                                    </span>
                                  {/if}
                                  {#if resultMeta}
                                    <span class="work-tool-meta">
                                      {entryBlock?.type === "tool_result"
                                        ? `ended · ${resultMeta}`
                                        : resultMeta}
                                    </span>
                                  {/if}
                                {:else if toolBlock}
                                  {@const remoteHost =
                                    visualToolRemoteHostLabel(toolBlock)}
                                  {@const executionLayers =
                                    visualToolExecutionLayers(toolBlock)}
                                  {#if editSummary}
                                    {@render renderCollapsedFileEditSummary(
                                      editSummary,
                                    )}
                                  {:else}
                                    <span
                                      class="work-tool-chip"
                                      class:icon-only={toolUsesInlineCommandLabel(
                                        toolBlock,
                                      )}
                                    >
                                      <ToolIcon
                                        name={workEntryToolIconName(
                                          toolBlock,
                                          toolPreview,
                                        )}
                                      />
                                      {@render renderToolEnvBadges(toolBlock)}
                                      {@render renderToolConfigBadges(
                                        toolBlock,
                                      )}
                                      {#if !toolUsesInlineCommandLabel(toolBlock)}
                                        <span
                                          >{toolDisplayName(toolBlock.toolName)}</span
                                        >
                                      {/if}
                                    </span>
                                    {@render renderRemoteHostBadge(remoteHost)}
                                    {#each executionLayers as layer}
                                      <span
                                        class="work-tool-chip work-code-language-badge"
                                        title={layer.kind === "container"
                                          ? `Container ${layer.label}`
                                          : layer.kind === "package-manager"
                                            ? `Package runner ${layer.label}`
                                            : `Executed with ${layer.label}`}
                                      >
                                        <span>{layer.label}</span>
                                      </span>
                                    {/each}
                                  {/if}
                                  {#if editSummary}
                                    {#if isPositiveDiffCount(editTotals.additions)}
                                      <span class="work-file-add"
                                        >+{editTotals.additions}</span
                                      >
                                    {/if}
                                    {#if isPositiveDiffCount(editTotals.deletions)}
                                      <span class="work-file-del"
                                        >−{editTotals.deletions}</span
                                      >
                                    {/if}
                                    {#if editCountBadge}
                                      <span
                                        class="work-tool-meta"
                                        title={editCountBadge.title}
                                      >
                                        {editCountBadge.label}
                                      </span>
                                    {/if}
                                  {:else if toolPreview}
                                    {@render renderToolPreview(
                                      toolBlock,
                                      toolPreview,
                                      remoteHost,
                                      displayEntry.previewContext,
                                      visibleResultBlock,
                                    )}
                                  {/if}
                                  {@render renderToolApprovalBadge(toolBlock)}
                                  {#if (toolBlock.toolInvocations?.length ?? 0) > 1}
                                    {@const extraCalls = toolBlock.toolInvocations!.length - 1}
                                    <span class="work-tool-meta">+{extraCalls} {extraCalls === 1 ? "call" : "calls"}</span>
                                  {/if}
                                  {#each commandResultBadges as badge}
                                    <span
                                      class="work-tool-meta"
                                      title={badge.title}
                                    >
                                      {badge.label}
                                    </span>
                                  {/each}
                                  {#each fetchResultBadges as badge}
                                    {@render renderToolResultBadge(badge)}
                                  {/each}
                                  {#each testResultBadges as badge}
                                    {@render renderToolResultBadge(badge)}
                                  {/each}
                                  {#if waitForDuration}
                                    <span
                                      class="work-tool-meta"
                                      title="Elapsed wait time / timeout"
                                    >
                                      {waitForDuration}
                                    </span>
                                  {:else if toolElapsedDuration}
                                    <span class="work-tool-meta"
                                      >{toolElapsedDuration}</span
                                    >
                                  {:else if resultMeta}
                                    <span class="work-tool-meta">
                                      {entryBlock?.type === "tool_result"
                                        ? `ended · ${resultMeta}`
                                        : resultMeta}
                                    </span>
                                  {:else if entryBlock?.type === "tool_result"}
                                    <span class="work-tool-meta">ended</span>
                                  {/if}
                                {:else if entryBlock?.type === "thinking"}
                                  <span
                                    class="work-tool-chip icon-only work-thinking-chip"
                                  >
                                    {@render renderThinkingIcon()}
                                  </span>
                                  <span
                                    class="work-tool-preview work-thinking-preview"
                                    title={collapsedPreview || collapsedTitle}
                                  >
                                    {collapsedPreview || collapsedTitle}
                                  </span>
                                {:else if entryBlock?.type === "tool_result"}
                                  <span class="work-tool-chip">
                                    <ToolIcon
                                      name={resultBlock?.toolName ??
                                        "tool_result"}
                                    />
                                    <span>{collapsedTitle}</span>
                                  </span>
                                  {#if collapsedPreview}
                                    <span
                                      class="work-tool-preview"
                                      title={collapsedPreview}
                                    >
                                      {collapsedPreview}
                                    </span>
                                  {/if}
                                {:else if isSteeredUserMessage(entry.message)}
                                  <span
                                    class="work-tool-chip work-steering-chip"
                                  >
                                    <span>Steering</span>
                                  </span>
                                  {#if collapsedPreview}
                                    <span
                                      class="work-tool-preview"
                                      title={collapsedPreview}
                                    >
                                      {collapsedPreview}
                                    </span>
                                  {/if}
                                {:else}
                                  <span class="work-entry-title"
                                    >{collapsedTitle}</span
                                  >
                                  {#if collapsedPreview && collapsedPreview !== collapsedTitle}
                                    <span
                                      class="work-tool-preview"
                                      title={collapsedPreview}
                                    >
                                      {collapsedPreview}
                                    </span>
                                  {/if}
                                {/if}
                                {#if toolMediaBlocks.length > 0}
                                  {@render renderInlineMediaStrip(
                                    toolMediaBlocks,
                                    "work-tool-summary-media-strip",
                                    !!visibleResultBlock && !visibleResultBlock.streaming,
                                  )}
                                {/if}
                                {#if entry.message.timestamp}
                                  <span
                                    class="muted small work-entry-time"
                                    title={absoluteTimeTitle(
                                      entry.message.timestamp,
                                    )}
                                  >
                                    {relTimeFromIso(entry.message.timestamp)}
                                  </span>
                                {/if}
                              </summary>
                              {#if planBlock}
                                {@render renderPlanCard(
                                  planBlock,
                                  "work-plan-preview",
                                )}
                              {/if}
                              {#if forceOpenThinkingEntry(workKey, displayEntry, entry) || openWorkEntryKeys.has(entryRenderKey)}
                                <div
                                  class="work-entry-body"
                                  on:wheel|capture={handOffNestedWheel}
                                >
                                  {#if subagentMeta}
                                    {@render renderSubagentDetails(subagentMeta)}
                                  {:else if editSummary}
                                    {@render renderFileEditSummary(editSummary)}
                                    <details
                                      class="work-raw-tool-details"
                                      use:preserveDetailsToggleScroll
                                      on:toggle={restoreDetailsScrollAnchor}
                                    >
                                      <summary
                                        on:click|capture={(event) =>
                                          captureDetailsScrollAnchor(
                                            event.currentTarget,
                                          )}
                                      >
                                        <ChevronIcon />
                                        Raw tool input/output
                                      </summary>
                                      {#if displayEntry.pairedToolUse}
                                        {@render renderWorkEntryBlocks(
                                          displayEntry.pairedToolUse.blocks,
                                        )}
                                      {/if}
                                      {@render renderWorkEntryBlocks(
                                        entry.blocks,
                                      )}
                                      {#each displayEntry.pairedResults ??
                                        (displayEntry.pairedResult
                                          ? [displayEntry.pairedResult]
                                          : []) as pairedResult}
                                        {@render renderWorkEntryBlocks(
                                          pairedResult.blocks,
                                        )}
                                      {/each}
                                    </details>
                                  {:else}
                                    {#if displayEntry.pairedToolUse}
                                      {@render renderWorkEntryBlocks(
                                        displayEntry.pairedToolUse.blocks,
                                      )}
                                    {/if}
                                    {@render renderWorkEntryBlocks(
                                      entry.blocks,
                                    )}
                                    {#each displayEntry.pairedResults ??
                                      (displayEntry.pairedResult
                                        ? [displayEntry.pairedResult]
                                        : []) as pairedResult}
                                      {@render renderWorkEntryBlocks(
                                        pairedResult.blocks,
                                      )}
                                    {/each}
                                  {/if}
                                </div>
                              {/if}
                            </details>
                          {/if}
                        {/if}
{/snippet}
<!-- svelte-ignore a11y_no_noninteractive_element_interactions (Observe native scroll keys without changing the transcript's list semantics.) -->
<ul
  class="messages"
  class:terminal-transcript={transcriptSurface === "terminal"}
  bind:this={messagesEl}
  on:mouseenter={onMessagesEnter}
  on:mouseleave={onMessagesLeave}
  on:wheel|capture={handOffNestedWheel}
  on:wheel={onMessagesWheel}
  on:keydown={onMessagesKeyDown}
  on:pointerdown={onMessagesPointerDown}
  on:pointerup={onMessagesPointerUp}
  on:pointercancel={onMessagesPointerUp}
  on:scroll={onMessagesScroll}
  on:error|capture={showMarkdownImageError}
  use:markdownCopy
  data-supergit-session-cwd={sessionCwd}
  data-supergit-daemon-id={daemonId}
>
  {#if loadingOlder}
    <li
      class="visual-history-skeleton"
      role="status"
      aria-label={`Loading ${hiddenMessageCount.toLocaleString()} earlier messages`}
    >
      <span class="visual-history-skeleton-label">Loading earlier messages</span>
      {#each [72, 91, 63] as width}
        <span class="visual-history-skeleton-line" style={`--width:${width}%`}
        ></span>
      {/each}
    </li>
  {/if}
  {#if parentTask && (parentTask.task || parentTask.taskEncrypted)}
    <li class="msg role-system" data-visual-scroll-anchor={`parent-task:${parentTask.id}`} aria-label="Parent task">
      <details class="context-update block sys-reminder" open>
        <summary>
          <ChevronIcon />
          <span class="context-update-heading">
            <span class="tag-label">Task from parent</span>
            <span class="context-update-meta">{visualSubagentLabel(parentTask)}</span>
          </span>
        </summary>
        {@render renderSubagentDetails({ ...parentTask, result: undefined })}
      </details>
    </li>
  {/if}
  {#each items as item, itemIndex (getVisualTranscriptItemKey(item, itemIndex))}
    {#if item.kind === "work"}
      {@const workKey = getVisualTranscriptItemKey(item, itemIndex)}
      {@const workSummary = visualWorkSummary(item.entries)}
      {@const liveWorkOpen = shouldShowLiveWorkTimer({
        active,
        open: item.open === true,
        endedAt: item.endedAt,
      })}
      {@const readerTimelineOpen = readerWorkTimelineKeys.has(workKey)}
      {@const timelineOpen = item.open === true || readerTimelineOpen}
      {@const workFoldoutOpen =
        timelineOpen || openWorkFoldoutKeys.has(workKey)}
      {@const visibleWorkEntries = buildVisibleVisualWorkDisplayEntries(item)}
      {@const workDetailOpen = openWorkDetailKeys.has(workKey)}
      {@const shownWorkEntries = visualWorkDetailEntries(
        item,
        visibleWorkEntries,
        { full: workDetailOpen || readerTimelineOpen },
      )}
      {@const shownWorkGroups = visualWorkDetailGroups(
        shownWorkEntries,
        visibleWorkEntries,
      )}
      {@const autoOpenActionGroupId = visualWorkAutoOpenActionGroupId(
        shownWorkGroups,
        timelineOpen && !workDetailOpen,
      )}
      {@const ownWorkOverview = visualWorkOverview(item, visibleWorkEntries, {
        now: liveNowIso,
        model: pricingModel,
        modelsDev: modelsDevPricing,
      })}
      {@const summarySubagents = workSummarySubagents(visibleWorkEntries)}
      {@const workOverview = visualWorkWithSubagentUsage(ownWorkOverview, {
        childIds: [...subagentUsage.keys(), ...summarySubagents.filter(child => child.id && !child.isParent).map(child => child.id!)],
        usage: subagentUsage, start: item.startedAt, end: nextRoundStarts.get(itemIndex),
        through: subagentUsageThrough, parentId: sessionId, modelsDev: modelsDevPricing,
      })}
      {@const countLines = visualWorkCountLines(workSummary)}
      <li
        class="work-row"
        data-visual-scroll-anchor={workKey}
        data-visual-turn-index={itemTurnIndex(item)}
      >
        <details
          class="work-foldout"
          class:work-foldout-live={liveWorkOpen}
          class:work-foldout-reader={readerTimelineOpen}
          class:work-foldout-aborted={item.terminalMarkerKind === "aborted"}
          class:work-foldout-failed={item.terminalMarkerKind === "failed"}
          open={workFoldoutOpen}
          use:preserveDetailsToggleScroll
          on:toggle={(event) =>
            onWorkFoldoutToggle(event, workKey, item.open === true)}
        >
          <summary
            on:click|capture={(event) =>
              captureDetailsScrollAnchor(event.currentTarget)}
          >
            <span class="work-summary-heading">
            {#if item.terminalMarkerKind}
              <span class="work-summary-marker-icon" aria-hidden="true">
                {workMarkerIcon(item.terminalMarkerKind)}
              </span>
            {/if}
            {#if item.terminalMarkerLabel}
              <span class="work-duration-label single">
                {item.terminalMarkerLabel}
              </span>
            {:else if liveWorkOpen}
              {@render renderLiveDots()}
            {:else}
              <span class="work-complete-icon" aria-label="Completed">✓</span>
            {/if}
            <span class="work-count">
              <span>{countLines.primary}</span>
              {#if countLines.secondary}
                <span>{countLines.secondary}</span>
              {/if}
            </span>
            {#if summarySubagents.length > 0}
              <span class="work-summary-subagents">
                {#each summarySubagents as meta (meta.id ?? visualSubagentLabel(meta))}
                  {@render renderSubagentBadge(meta)}
                {/each}
              </span>
            {/if}
            </span>
            {@render renderWorkOverviewRightMeta(workOverview)}
            {@render renderWorkOverviewPills(workOverview, true, liveWorkOpen)}
          </summary>
          {#if workFoldoutOpen}
            <div
              class="work-foldout-body"
              data-work-key={workKey}
              on:wheel|capture={handOffNestedWheel}
              on:scroll={(event) => {
                const paused = onLiveWorkBodyScroll(
                  workKey,
                  event.currentTarget as HTMLElement,
                );
                // Keep the reader's bounded scrollport through completion.
                if (liveWorkOpen) retainWorkTimeline(workKey, paused);
              }}
            >
              <div class="work-overview">
                {#if workOverview.lines.length > 0}
                  <div class="work-overview-lines">
                    {#each workOverview.lines as line}
                      <div>{line}</div>
                    {/each}
                  </div>
                {:else}
                  <div class="work-overview-lines muted">
                    No summarized tool activity.
                  </div>
                {/if}
                <div class="work-overview-meta">
                  <span>{workOverviewTimeLabel(workOverview)}</span>
                  <span>{workOverviewTokenLabel(workOverview)}</span>
                  {#if workOverview.cost.pricedCheckpoints > 0}
                    <span title={workOverviewCostTitle(workOverview)}>
                      {workOverviewCostLabel(workOverview)}
                    </span>
                  {/if}
                  {#if workOverview.tokens.total > 0}
                    <span>
                      Total: fresh input {workOverview.tokens.freshInput.toLocaleString()} · cached {workOverview.tokens.cachedInput.toLocaleString()}{#if workOverview.tokens.cacheWriteInput > 0} · cache write {workOverview.tokens.cacheWriteInput.toLocaleString()} (included in fresh input){/if} · output {workOverview.tokens.output.toLocaleString()}{#if workOverview.tokens.reasoningOutput > 0} · reasoning {workOverview.tokens.reasoningOutput.toLocaleString()} (included in output){/if}
                    </span>
                  {/if}
                  {#if summarySubagents.length > 0}
                    <span>{workOverview.usageScope?.ownTokens.toLocaleString()} parent + {workOverview.usageScope?.childTokens.toLocaleString()} children new tokens{workOverview.usageScope?.missingIds.length ? " · child usage incomplete" : ""}</span>
                  {/if}
                </div>
                {#if workOverview.artifacts.length > 0}
                  {@const artifactsOpen = openWorkArtifactKeys.has(workKey)}
                  <details
                    class="work-artifacts"
                    open={artifactsOpen}
                    use:preserveDetailsToggleScroll
                    on:toggle={(event) => onWorkArtifactsToggle(event, workKey)}
                  >
                    <summary
                      on:click|capture={(event) =>
                        captureDetailsScrollAnchor(event.currentTarget)}
                    >
                      <ChevronIcon />
                      Artifacts {workOverview.artifacts.length}
                    </summary>
                    {#if artifactsOpen}
                      <SparseArtifactTree
                        artifacts={workOverview.artifacts}
                        worktreePath={sessionCwd}
                        {daemonId}
                        onOpenPath={openWorkArtifact}
                      />
                    {/if}
                  </details>
                {/if}
                <div
                  class="work-detail-list"
                  class:work-detail-list-live={timelineOpen && !workDetailOpen}
                >
                  <button
                    type="button"
                    class="work-detail-toggle"
                    aria-expanded={workDetailOpen}
                    on:click={(event) => {
                      captureDetailsScrollAnchor(event.currentTarget);
                      toggleWorkDetail(workKey);
                    }}
                  >
                    <ChevronIcon direction={workDetailOpen ? "down" : "right"} />
                    {#if workDetailOpen}
                      Showing all {visibleWorkEntries.length}
                      {visibleWorkEntries.length === 1 ? "step" : "steps"}
                    {:else if timelineOpen && shownWorkEntries.length > 0}
                      Showing timeline
                    {:else}
                      Show {visibleWorkEntries.length}
                      {visibleWorkEntries.length === 1 ? "step" : "steps"}
                    {/if}
                  </button>
                  {#if workDetailOpen || (timelineOpen && shownWorkEntries.length > 0)}
                    <div class="work-detail-entries">
                      {#each shownWorkGroups as workGroup (workGroup.id)}
                        {@const groupIsCollapsible = workGroup.kind === "actions"}
                        {@const groupOverview = visualWorkOverview(
                          item,
                          workGroup.overviewEntries,
                          {
                            now: liveNowIso,
                            timeScope: "entries",
                            fileEdits: workOverview.fileEdits,
                            model: pricingModel,
                            modelsDev: modelsDevPricing,
                          },
                        )}
                        {#if groupIsCollapsible}
                          {@const groupAutoOpen =
                            workGroup.id === autoOpenActionGroupId}
                          {@const groupOpen =
                            !closedWorkActionGroupKeys.has(workGroup.id) &&
                            (groupAutoOpen ||
                              openWorkActionGroupKeys.has(workGroup.id))}
                          <details
                            class="work-action-group"
                            data-work-action-group={workGroup.id}
                            open={groupOpen}
                            use:preserveDetailsToggleScroll
                            on:toggle={(event) =>
                              onWorkActionGroupToggle(
                                event,
                                workGroup.id,
                                groupAutoOpen,
                              )}
                            on:pointerdown|capture={() =>
                              groupOpen &&
                                pinWorkActionGroupOpen(workGroup.id)}
                            on:wheel|capture={() =>
                              groupOpen &&
                                pinWorkActionGroupOpen(workGroup.id)}
                          >
                            <summary
                              on:click|capture={(event) =>
                                captureDetailsScrollAnchor(
                                  event.currentTarget,
                                )}
                            >
                              <span class="work-action-group-summary-main">
                                {@render renderWorkOverviewPills(
                                  groupOverview,
                                )}
                              </span>
                              {@render renderWorkOverviewRightMeta(
                                groupOverview,
                              )}
                            </summary>
                            {#if groupOpen}
                              <div class="work-action-group-entries">
                                {#each workGroup.entries as displayEntry (getVisualWorkDisplayEntryKey(displayEntry))}
                                  {@render renderWorkDisplayEntry(
                                    displayEntry,
                                    item,
                                    workKey,
                                    visibleWorkEntries,
                                    workOverview.fileEdits,
                                  )}
                                {/each}
                              </div>
                            {/if}
                          </details>
                        {:else}
                          {#each workGroup.entries as displayEntry (getVisualWorkDisplayEntryKey(displayEntry))}
                            {@render renderWorkDisplayEntry(
                              displayEntry,
                              item,
                              workKey,
                              visibleWorkEntries,
                              workOverview.fileEdits,
                            )}
                          {/each}
                          {#if groupOverview.cost.pricedCheckpoints > 0}
                            <div class="work-response-cost-meta">
                              {@render renderWorkOverviewRightMeta(
                                groupOverview,
                              )}
                            </div>
                          {/if}
                        {/if}
                      {/each}
                      {#if isLiveTailWork(item, itemIndex)}
                        {@render renderLiveThinkingLine()}
                      {/if}
                    </div>
                  {/if}
                </div>
              </div>
            </div>
          {/if}
        </details>
      </li>
    {:else if item.kind === "marker"}
      {@const compactionDetails = visualCompactionDetails(item.markerBlock)}
      <li
        class="marker-row"
        data-visual-scroll-anchor={getVisualTranscriptItemKey(item, itemIndex)}
        data-visual-turn-index={itemTurnIndex(item)}
      >
        <div
          class="work-marker-pill transcript-marker-pill"
          class:complete={item.markerKind === "complete"}
          class:started={item.markerKind === "started"}
          class:compacted={item.markerKind === "compacted"}
          class:warning={item.markerKind === "warning"}
          class:failed={item.markerKind === "failed"}
          class:aborted={item.markerKind === "aborted"}
          class:browser-completion={item.markerKind === "browser-complete"}
          class:git-activity={item.markerKind === "git-action"}
          data-supergit-markdown-source={item.markerKind === "browser-complete" || item.markerKind === "git-action"
            ? item.markerLabel : undefined}
          title={[item.markerBlock.title ?? item.markerBlock.text, ...compactionDetails]
            .filter(Boolean)
            .join(" · ")}
        >
          {@render renderTimelineMarkerIcon(item.markerKind)}
          <span>{item.markerLabel}</span>
          {#if compactionDetails.length > 0}
            <span class="marker-details">
              {compactionDetails.join(" · ")}
            </span>
          {/if}
          {#if item.entry.message.timestamp}
            <span
              class="muted small"
              title={absoluteTimeTitle(item.entry.message.timestamp)}
            >
              {relTimeFromIso(item.entry.message.timestamp)}
            </span>
          {/if}
        </div>
      </li>
    {:else}
      {@const m = item.message}
      <li
        class="msg role-{m.role}"
        class:user-message={m.role === "user"}
        class:assistant-response={m.role === "assistant"}
        data-visual-scroll-anchor={getVisualTranscriptItemKey(item, itemIndex)}
        data-visual-turn-index={itemTurnIndex(item)}
        use:flyActualMessageFromComposer={{
          id: m.id,
          source: motionSourceForMessage(m),
        }}
      >
        <div class="msg-head">
          <span
            class="role"
            class:assistant={m.role === "assistant"}
            class:brand-claude={m.role === "assistant" && agent === "claude"}
            class:brand-codex={m.role === "assistant" && agent === "codex"}
            class:brand-ollama={m.role === "assistant" && agent === "ollama"}
            class:brand-copilot={m.role === "assistant" && agent === "copilot"}
          >
            {#if m.role === "assistant" && agent === "claude"}
              <img class="agent-icon" src="/agents/claude.svg" alt="" />
            {:else if m.role === "assistant" && agent === "codex"}
              <svg
                class="agent-icon agent-svg"
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
              >
                <path
                  d="M22.282 9.821a6 6 0 0 0-.516-4.91 6.05 6.05 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a6 6 0 0 0-3.998 2.9 6.05 6.05 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.05 6.05 0 0 0 6.515 2.9A6 6 0 0 0 13.26 24a6.06 6.06 0 0 0 5.772-4.206 6 6 0 0 0 3.997-2.9 6.06 6.06 0 0 0-.747-7.073M13.26 22.43a4.48 4.48 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.8.8 0 0 0 .392-.681v-6.737l2.02 1.168a.07.07 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494M3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.77.77 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646M2.34 7.896a4.5 4.5 0 0 1 2.366-1.973V11.6a.77.77 0 0 0 .388.677l5.815 3.354-2.02 1.168a.08.08 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855-5.833-3.387L15.119 7.2a.08.08 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667m2.01-3.023-.141-.085-4.774-2.782a.78.78 0 0 0-.785 0L9.409 9.23V6.897a.07.07 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.8.8 0 0 0-.393.681zm1.097-2.365 2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5Z"
                />
              </svg>
            {:else if m.role === "assistant" && agent === "ollama"}
              <img class="agent-icon" src="/agents/ollama.svg" alt="" />
            {/if}
            {roleLabel(m.role, m.author)}
          </span>
          {#if m.timestamp}
            <span class="muted small" title={absoluteTimeTitle(m.timestamp)}>
              {relTimeFromIso(m.timestamp)}
            </span>
          {/if}
        </div>
        {#if isSteeredUserMessage(m)}
          <span class="user-intent-chip steered" title="Sent as steering">
            steered
          </span>
        {/if}
        {@render renderMessageBlocks(
          displayBlocksForMessage(item.blocks, m.role),
          m,
          item.messageIndex,
        )}
      </li>
    {/if}
  {/each}
  {#if showLiveThinkingLine && !liveThinkingAttachedToWork}
    <li class="live-thinking-row">
      {@render renderLiveThinkingLine()}
    </li>
  {/if}
</ul>

{#if toolKeyValuePopover}
  <div
    use:portal
    class="tool-env-popover-fixed"
    role="tooltip"
    style={toolKeyValuePopoverStyle(toolKeyValuePopover)}
    on:mouseenter={cancelToolKeyValuePopoverClose}
    on:mouseleave={scheduleToolKeyValuePopoverClose}
  >
    <div class="tool-env-popover-title">{toolKeyValuePopover.summary}</div>
    <div class="tool-env-popover-list">
      {#each toolKeyValuePopover.items as item}
        <span
          class="tool-env-badge"
          title={item.unset ? `unset ${item.name}` : `${item.name}=${item.value}`}
        >
          <span class="tool-env-key">{item.name}</span>
          <span class="tool-env-value">{item.unset ? "Unset" : item.value}</span>
        </span>
      {/each}
    </div>
  </div>
{/if}

{#if openMediaBlock && openMediaSrc}
  <section
    use:portal
    class="attachment-media-scrim transcript-media-scrim"
    role="presentation"
    tabindex="-1"
    on:click={closeMediaViewer}
    on:keydown={onMediaModalKeydown}
  >
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <div
      class="attachment-media-modal attachment-media-modal-image"
      role="dialog"
      aria-modal="true"
      aria-label="Image attachment"
      tabindex="-1"
      on:click|stopPropagation
      on:dblclick|stopPropagation
    >
      <header class="attachment-media-head">
        <span class="attachment-media-title">{mediaLabel(openMediaBlock)}</span>
        {#if openMediaBlocks.length > 1}
          <button
            type="button"
            class="attachment-media-nav"
            aria-label="Previous image"
            title="Previous image"
            on:click={() => openMediaByStep(-1)}
          >
            <ChevronIcon kind="navigation" direction="left" />
          </button>
          <button
            type="button"
            class="attachment-media-nav"
            aria-label="Next image"
            title="Next image"
            on:click={() => openMediaByStep(1)}
          >
            <ChevronIcon kind="navigation" />
          </button>
          <span class="attachment-media-count">
            {openMediaIndex + 1} / {openMediaBlocks.length}
          </span>
        {/if}
        <button
          type="button"
          class="sticky-btn tiny"
          title="Close"
          aria-label="Close"
          on:click={closeMediaViewer}>×</button
        >
      </header>

      <div class="attachment-media-shell attachment-media-shell-image">
        <div class="attachment-media-body">
          {#key openMediaSrc}
            <span
              class="image-frame image-frame-media"
              class:image-frame-alpha={openMediaBlock.hasAlpha === true}
            >
              <img
                src={openMediaSrc}
                alt={openMediaBlock.alt ?? mediaLabel(openMediaBlock)}
                draggable="true"
                on:error={event =>
                  event.currentTarget.parentElement?.setAttribute("data-image-unavailable", "")}
              />
              <span class="media-photo-unavailable">Image unavailable</span>
            </span>
          {/key}
        </div>
      </div>
    </div>
  </section>
{/if}

<style>
  .muted {
    color: var(--text-muted);
  }
  .small {
    font-size: 0.75rem;
  }
  .messages {
    list-style: none;
    padding: 1.6rem 0.5rem 0.4rem;
    margin: 0;
    flex: 1 1 0;
    min-height: 0;
    max-height: none;
    overflow-x: hidden;
    overflow-y: auto;
    contain: layout paint style;
    container-type: size;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    overscroll-behavior: auto contain;
  }
  .visual-history-skeleton {
    display: grid;
    gap: 0.48rem;
    min-height: min(14rem, 38vh);
    padding: 1rem 0.7rem;
    box-sizing: border-box;
    color: var(--text-muted);
  }
  .visual-history-skeleton-label {
    font-size: 0.7rem;
  }
  .visual-history-skeleton-line {
    width: var(--width);
    height: 0.7rem;
    border-radius: 999px;
    background: linear-gradient(
      90deg,
      color-mix(in srgb, var(--surface-3) 62%, transparent),
      color-mix(in srgb, var(--text-muted) 18%, var(--surface-2)),
      color-mix(in srgb, var(--surface-3) 62%, transparent)
    );
    background-size: 220% 100%;
    animation: visual-history-skeleton-shimmer 1.4s ease-in-out infinite;
  }
  @keyframes visual-history-skeleton-shimmer {
    from {
      background-position: 100% 0;
    }
    to {
      background-position: -120% 0;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .visual-history-skeleton-line {
      animation: none;
    }
  }
  .messages.terminal-transcript {
    gap: 0.18rem;
    padding: 1.1rem 0.45rem 0.35rem;
    font-family: "SF Mono", "JetBrains Mono", Menlo, Consolas,
      "Liberation Mono", monospace;
    font-size: 12px;
    line-height: 1.15;
  }
  .messages.terminal-transcript :global(*) {
    border-radius: 0 !important;
  }
  .messages.terminal-transcript .msg,
  .messages.terminal-transcript .msg.user-message,
  .messages.terminal-transcript .msg.assistant-response {
    align-self: stretch;
    width: auto;
    max-width: none;
    padding: 0.2rem 0.25rem;
    border: 0;
    background: transparent;
    font: inherit;
  }
  .messages.terminal-transcript .msg-head {
    display: flex;
    margin-bottom: 0.12rem;
  }
  .messages.terminal-transcript .msg.user-message {
    align-items: stretch;
  }
  .messages.terminal-transcript .msg.user-message .block.text {
    padding: 0;
    border: 0;
    background: transparent;
  }
  .messages.terminal-transcript .block,
  .messages.terminal-transcript .md,
  .messages.terminal-transcript .md :global(*) {
    font-family: inherit;
    line-height: inherit;
  }
  .messages.terminal-transcript .md :global(p) {
    margin: 0 0 1.15em;
  }
  .messages.terminal-transcript .md :global(p:last-child) {
    margin-bottom: 0;
  }
  .messages.terminal-transcript .role,
  .messages.terminal-transcript .role.assistant {
    font-family: inherit;
    font-size: 0.72rem;
    letter-spacing: 0;
    text-transform: none;
  }
  .messages.terminal-transcript .work-foldout > summary {
    border: 0;
    background: transparent;
    padding-inline: 0;
  }
  .messages.terminal-transcript .work-foldout-body,
  .messages.terminal-transcript .work-entry-body {
    border-left-color: color-mix(in srgb, var(--text-muted) 28%, transparent);
  }
  .messages.terminal-transcript .work-tool-chip,
  .messages.terminal-transcript .work-marker-pill,
  .messages.terminal-transcript .user-intent-chip,
  .messages.terminal-transcript .md :global(code),
  .messages.terminal-transcript .md :global(.md-code-frame) {
    background: color-mix(in srgb, var(--surface-2) 64%, transparent);
  }
  .messages.terminal-transcript .user-intent-chip {
    border-radius: 0;
    font-family: inherit;
  }
  .msg {
    align-self: stretch;
    padding: 0.45rem 0.6rem;
    border-radius: var(--radius-sm);
    background: var(--surface-0);
    border: 1px solid var(--surface-2);
    font-size: 0.82rem;
  }
  .msg.user-message {
    align-self: flex-end;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 0.35rem;
    width: fit-content;
    max-width: 80%;
    padding: 0;
    background: transparent;
    border-color: transparent;
  }
  .msg.user-message .msg-head {
    display: none;
  }
  .user-intent-chip {
    align-self: flex-end;
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.1rem 0.42rem;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--accent) 54%, transparent);
    background: color-mix(in srgb, var(--accent) 12%, transparent);
    color: color-mix(in srgb, var(--accent) 76%, var(--text));
    font-size: 0.66rem;
    font-weight: 700;
    line-height: 1.15;
    text-transform: uppercase;
    letter-spacing: 0;
  }
  .msg.user-message .block.text,
  .work-steering-user-bubble .block.text {
    padding: 0.45rem 0.7rem;
    border-radius: 0.5rem;
    background: color-mix(in srgb, var(--surface-3) 62%, var(--surface-1));
    border: 1px solid color-mix(in srgb, var(--surface-3) 80%, transparent);
    text-align: left;
  }
  .msg.user-message .media-block,
  .work-steering-user-bubble .media-block {
    margin: 0;
    max-width: min(16rem, 100%);
  }
  .msg.user-message .media-photo-frame img,
  .work-steering-user-bubble .media-photo-frame img {
    max-height: 7.2rem;
  }
  .msg.user-message .media-block figcaption,
  .work-steering-user-bubble .media-block figcaption {
    display: none;
  }
  .msg.assistant-response {
    background: transparent;
    border-color: transparent;
    padding-inline: 0.25rem;
  }
  .msg.assistant-response .msg-head {
    margin-bottom: 0.15rem;
  }
  .msg-head {
    display: flex;
    gap: 0.5rem;
    align-items: baseline;
    margin-bottom: 0.3rem;
  }
  .role {
    text-transform: uppercase;
    letter-spacing: 0.05em;
    font-size: 0.7rem;
    color: var(--text-muted);
    font-weight: 600;
  }
  .role.assistant {
    text-transform: none;
    letter-spacing: 0;
    font-size: 0.8rem;
  }
  .role.brand-claude {
    color: var(--chip-orange-text);
  }
  .role .agent-icon {
    width: 1em;
    height: 1em;
    vertical-align: -0.12em;
    margin-right: 0.35em;
  }
  .role .agent-icon.agent-svg {
    display: inline-block;
  }
  .role.brand-codex {
    color: var(--chip-codex-text);
  }
  .role.brand-ollama {
    color: var(--chip-ollama-text);
  }
  .role.brand-copilot {
    color: var(--chip-default-text);
  }
  .block.text {
    word-break: break-word;
  }
  .work-row {
    align-self: stretch;
    list-style: none;
    padding: 0;
    margin: 0.15rem 0;
    min-width: 0;
  }
  .work-foldout,
  .work-entry {
    border-radius: var(--radius-sm);
    min-width: 0;
    max-width: 100%;
  }
  .work-foldout > summary,
  .work-entry > summary,
  .work-entry > .work-entry-summary {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
    max-width: 100%;
    box-sizing: border-box;
    list-style: none;
    color: var(--text-muted);
    user-select: none;
  }
  .work-foldout > summary,
  .work-entry > summary {
    cursor: pointer;
  }
  .work-foldout > summary {
    display: grid;
    grid-template-columns: minmax(0, 1fr) fit-content(65%);
    align-items: center;
    width: 100%;
    max-width: 100%;
    flex-wrap: wrap;
    overflow: visible;
    padding: 0.5rem 0.65rem;
    border: 1px solid color-mix(in srgb, var(--surface-3) 65%, transparent);
    border-radius: 1rem;
    background: color-mix(in srgb, var(--surface-1) 75%, transparent);
    font-size: 0.72rem;
    line-height: 1.2;
    font-variant-numeric: tabular-nums;
    font-feature-settings: "tnum";
  }
  .work-summary-heading {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.35rem 0.5rem;
    min-width: 0;
  }
  .work-foldout > summary::before { display: none; }
  .work-foldout > summary > .work-summary-pills {
    grid-column: 1 / -1;
    width: 100%;
  }
  .work-foldout > summary > .work-summary-right-meta {
    flex-wrap: wrap;
    overflow: visible;
    row-gap: 0.2rem;
  }
  .work-foldout > summary > .work-summary-right-meta > * {
    overflow: visible;
    text-overflow: clip;
  }
  .work-usage-pending { font-size: 0.65rem; color: var(--text-muted); }
  .work-duration-label,
  .work-count {
    display: inline-flex;
    flex-direction: column;
    align-items: flex-start;
    justify-content: center;
    gap: 0.02rem;
    white-space: nowrap;
  }
  .work-duration-label.single {
    display: inline;
  }
  .work-complete-icon {
    display: inline-grid;
    place-items: center;
    flex: 0 0 auto;
    width: 1rem;
    height: 1rem;
    border-radius: 999px;
    background: color-mix(in srgb, var(--success, #7fd88f) 16%, transparent);
    color: var(--success, #7fd88f);
    font-size: 0.7rem;
    font-weight: 700;
    line-height: 1;
  }
  .work-foldout > summary:hover {
    color: var(--text-1);
    border-color: var(--surface-3);
  }
  .work-foldout[open] > summary {
    color: var(--text-1);
  }
  .work-foldout.work-foldout-aborted > summary {
    border-color: color-mix(
      in srgb,
      var(--danger, #e5707a) 34%,
      var(--surface-3)
    );
    background: color-mix(in srgb, var(--danger, #e5707a) 10%, transparent);
    color: color-mix(in srgb, var(--danger, #e5707a) 72%, var(--text-1));
  }
  .work-foldout.work-foldout-failed > summary {
    border-color: color-mix(
      in srgb,
      var(--error-text, #ffaaaa) 42%,
      var(--surface-3)
    );
    background: color-mix(in srgb, var(--error-bg, #3f1f1f) 48%, transparent);
    color: var(--error-text, #ffaaaa);
  }
  .work-summary-marker-icon {
    display: inline-grid;
    place-items: center;
    width: 0.92rem;
    height: 0.92rem;
    border-radius: 999px;
    background: color-mix(in srgb, currentColor 16%, transparent);
    font-size: 0.66rem;
    line-height: 1;
  }
  .work-foldout > summary::-webkit-details-marker,
  .work-entry > summary::-webkit-details-marker {
    display: none;
  }
  .work-entry > summary::before,
  .work-entry > .work-entry-summary::before {
    content: "";
    display: inline-block;
    flex: 0 0 0rem;
    width: 0.5rem;
    text-align: center;
    line-height: 1;
    color: var(--text-faint);
    font-size: 0.7rem;
    transition: transform 0.15s ease-out;
  }
  .work-foldout[open] > summary::before,
  .work-entry[open] > summary::before {
    transform: rotate(90deg);
  }
  .work-count {
    color: var(--text-faint);
    font-family: ui-monospace, monospace;
    font-size: 0.68rem;
    font-variant-numeric: tabular-nums;
    font-feature-settings: "tnum";
  }
  .work-summary-subagents {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    flex: 1 1 auto;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
  }
  .work-subagent-badge {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    max-width: 9rem;
    min-width: 0;
    height: 1.16rem;
    padding: 0 0.34rem;
    border: 1px solid color-mix(in srgb, var(--accent) 26%, var(--surface-3));
    border-radius: 999px;
    background: color-mix(in srgb, var(--surface-2) 48%, transparent);
    color: var(--text-2);
    font: inherit;
    font-size: 0.66rem;
    line-height: 1;
    cursor: pointer;
  }
  .work-subagent-badge:disabled {
    cursor: default;
  }
  .work-subagent-badge:hover:not(:disabled) {
    border-color: color-mix(in srgb, var(--accent) 54%, var(--surface-3));
    color: var(--text-1);
  }
  .work-subagent-badge.completed {
    border-color: color-mix(
      in srgb,
      var(--success, #7fd88f) 38%,
      var(--surface-3)
    );
  }
  .work-subagent-badge.failed {
    border-color: color-mix(
      in srgb,
      var(--danger, #e5707a) 44%,
      var(--surface-3)
    );
  }
  .work-subagent-badge :global(svg) {
    flex: 0 0 auto;
    width: 0.78rem;
    height: 0.78rem;
  }
  .work-subagent-badge span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .work-foldout-body {
    display: grid;
    gap: 0.25rem;
    margin: 0.55rem 0 0.15rem 1.05rem;
    padding-left: 0.65rem;
    border-left: 1px solid color-mix(in srgb, var(--surface-3) 45%, transparent);
    min-width: 0;
    max-width: calc(100% - 1.7rem);
  }
  .work-foldout-live > .work-foldout-body,
  .work-foldout-reader > .work-foldout-body {
    /* Use the transcript's allocated height, leaving room for the round
       summary and thinking indicator while retaining nested tail-follow. */
    max-height: max(4rem, calc(100cqh - 6rem));
    overflow-x: hidden;
    overflow-y: auto;
    padding-right: 0.35rem;
    overscroll-behavior-x: contain;
    overscroll-behavior-y: auto;
  }
  .work-overview {
    display: grid;
    gap: 0.45rem;
    min-width: 0;
    color: var(--text-2);
    font-size: 0.76rem;
    line-height: 1.42;
  }
  .work-overview-lines {
    display: grid;
    gap: 0.16rem;
    min-width: 0;
  }
  .work-overview-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem 0.65rem;
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
  }
  .work-artifacts {
    min-width: 0;
  }
  .work-summary-pills {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.18rem;
    flex: 1 1 10rem;
    min-width: 0;
    max-width: 100%;
    overflow: visible;
  }
  .work-summary-pill-shell {
    display: inline-flex;
    align-items: center;
    flex: 0 0 auto;
    min-width: 0;
    max-width: 100%;
  }
  .work-summary-pill-shell-motion {
    will-change: transform;
  }
  .work-summary-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.22rem;
    flex: 0 0 auto;
    max-width: 14rem;
    min-width: 0;
    padding: 0.05rem 0.32rem 0.07rem;
    border: 1px solid color-mix(in srgb, var(--surface-3) 52%, transparent);
    border-radius: 999px;
    background: color-mix(in srgb, var(--surface-2) 55%, transparent);
    color: var(--text-2);
    font-size: 0.69rem;
    line-height: 1.1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    transition:
      border-color 130ms ease,
      background 130ms ease,
      color 130ms ease,
      transform 130ms ease;
  }
  .work-summary-chip.dim {
    color: var(--text-muted);
  }
  .work-summary-chip.numeric {
    font-variant-numeric: tabular-nums;
  }
  .work-summary-value-changed {
    display: inline-block;
    animation: work-summary-value-pop 320ms cubic-bezier(0.2, 0.9, 0.2, 1);
  }
  @keyframes work-summary-value-pop {
    0% {
      color: var(--text-muted);
      transform: translateY(0) scale(1);
    }
    38% {
      color: var(--text-1);
      transform: translateY(-0.06rem) scale(1.22);
    }
    100% {
      color: inherit;
      transform: translateY(0) scale(1);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .work-summary-pill-shell-motion {
      will-change: auto;
    }
    .work-summary-chip {
      transition: none;
    }
    .work-summary-value-changed {
      animation: none;
    }
  }
  .work-changed-tooltip {
    min-width: min(32rem, calc(100vw - 3rem));
  }
  .work-artifacts > summary,
  .work-detail-toggle {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    width: fit-content;
    max-width: 100%;
    padding: 0.08rem 0.22rem;
    border-radius: 999px;
    color: var(--text-muted);
    font: inherit;
    font-size: 0.74rem;
    line-height: 1.25;
    cursor: pointer;
  }
  .work-artifacts > summary {
    list-style: none;
  }
  .work-artifacts > summary::-webkit-details-marker {
    display: none;
  }
  .work-detail-toggle {
    border: 0;
    background: transparent;
  }
  .work-detail-list {
    display: grid;
    gap: 0.35rem;
    min-width: 0;
  }
  .work-detail-entries {
    display: grid;
    gap: 0.25rem;
    min-width: 0;
  }
  .work-action-group {
    min-width: 0;
  }
  .work-action-group > summary {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 0.3rem;
    width: calc(100% - 1.25rem);
    max-width: 100%;
    min-height: 1.5rem;
    margin-left: 0.7rem;
    padding: 0.08rem 0.22rem;
    border-radius: 999px;
    color: var(--text-muted);
    font-size: 0.74rem;
    line-height: 1.2;
    cursor: pointer;
  }
  .work-artifacts > summary:hover,
  .work-action-group > summary:hover,
  .work-detail-toggle:hover {
    background: color-mix(in srgb, var(--surface-2) 42%, transparent);
    color: var(--text-1);
  }
  .work-action-group-summary-main {
    display: inline-flex;
    align-items: center;
    min-width: 0;
    overflow: hidden;
  }
  .work-summary-right-meta {
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    gap: 0.45rem;
    flex: 0 0 auto;
    margin-left: auto;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    color: var(--text-faint);
  }
  .work-summary-right-meta > * {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .work-summary-meta-dot {
    opacity: 0.7;
  }
  .work-summary-diff-meta {
    display: inline-flex;
    align-items: baseline;
    gap: 0.34rem;
    min-width: 0;
    max-width: 100%;
    font-variant-numeric: tabular-nums;
  }
  .work-action-group-entries {
    display: grid;
    gap: 0.22rem;
    min-width: 0;
    margin-left: 0.7rem;
    padding-left: 0.55rem;
    border-left: 1px solid
      color-mix(in srgb, var(--surface-3) 52%, transparent);
  }
  .work-action-group:not([open]) > summary .work-summary-pills {
    max-width: 100%;
  }
  .work-entry {
    padding: 0;
    background: transparent;
    border: 0;
    min-width: 0;
  }
  .work-entry-inline {
    color: var(--text-2);
    font-size: 0.78rem;
    line-height: 1.45;
    min-width: 0;
    max-width: 100%;
  }
  .work-response-cost-meta {
    display: flex;
    justify-content: flex-end;
    min-width: 0;
    padding: 0 0.22rem;
    font-size: 0.74rem;
  }
  .work-steering-user-message {
    display: flex;
    justify-content: flex-end;
    min-width: 0;
    max-width: 100%;
    padding: 0.12rem 0;
  }
  .work-steering-user-bubble {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 0.35rem;
    width: fit-content;
    max-width: 80%;
    min-width: 0;
    font-size: 0.82rem;
    line-height: normal;
  }
  .work-steering-user-bubble .media-strip {
    justify-content: flex-end;
  }
  .messages.terminal-transcript .work-steering-user-message {
    display: block;
    padding: 0.2rem 0.25rem;
  }
  .messages.terminal-transcript .work-steering-user-bubble {
    display: block;
    max-width: none;
    width: auto;
  }
  .messages.terminal-transcript .work-steering-user-bubble .block.text {
    padding: 0;
    border: 0;
    background: transparent;
  }
  .marker-row {
    display: flex;
    justify-content: center;
    margin: 0.7rem 0 0.4rem;
  }
  .work-marker-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    margin-left: 1rem;
    width: fit-content;
    max-width: 100%;
    padding: 0.16rem 0.46rem 0.18rem;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--surface-3) 48%, transparent);
    background: color-mix(in srgb, var(--surface-2) 48%, transparent);
    color: var(--text-muted);
    font-size: 0.74rem;
    line-height: 1.2;
    padding-left: 0.25rem;
    margin-left: 1.25rem;
    margin-top: 0.5rem;
    margin-bottom: 0.5rem;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas,
      "Liberation Mono", "Courier New", monospace;
    font-size: 0.7rem;
  }
  .marker-details {
    color: color-mix(in srgb, currentColor 78%, var(--text-muted));
    font-size: 0.78rem;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .transcript-marker-pill {
    padding-inline: 0.62rem;
    font-size: 0.78rem;
  }
  .work-marker-pill.complete {
    border-color: color-mix(in srgb, var(--ok) 38%, var(--surface-3));
    background: color-mix(in srgb, var(--ok) 13%, transparent);
    color: color-mix(in srgb, var(--ok) 78%, var(--text-1));
  }
  .work-marker-pill.browser-completion,
  .work-marker-pill.git-activity {
    color: var(--text-1);
    overflow-wrap: anywhere;
  }
  .work-marker-pill.inline-git-activity {
    margin-inline: 0 0.35rem;
  }
  .work-marker-pill.started {
    color: var(--text-faint);
  }
  .work-marker-pill.compacted {
    border-color: color-mix(
      in srgb,
      var(--accent, #6aa9ff) 28%,
      var(--surface-3)
    );
    background: color-mix(in srgb, var(--accent, #6aa9ff) 9%, transparent);
    color: color-mix(in srgb, var(--accent, #6aa9ff) 62%, var(--text-1));
  }
  .work-marker-pill.warning {
    border-color: color-mix(
      in srgb,
      var(--warning, #e8a735) 38%,
      var(--surface-3)
    );
    background: color-mix(in srgb, var(--warning, #e8a735) 11%, transparent);
    color: color-mix(in srgb, var(--warning, #e8a735) 76%, var(--text-1));
  }
  .work-marker-pill.aborted {
    border-color: color-mix(
      in srgb,
      var(--danger, #e5707a) 34%,
      var(--surface-3)
    );
    background: color-mix(in srgb, var(--danger, #e5707a) 10%, transparent);
    color: color-mix(in srgb, var(--danger, #e5707a) 72%, var(--text-1));
  }
  .work-marker-pill.failed {
    border-color: color-mix(
      in srgb,
      var(--error-text, #ffaaaa) 42%,
      var(--surface-3)
    );
    background: color-mix(in srgb, var(--error-bg, #3f1f1f) 48%, transparent);
    color: var(--error-text, #ffaaaa);
  }
  .work-marker-icon {
    display: inline-grid;
    place-items: center;
    width: 0.95rem;
    height: 0.95rem;
    border-radius: 999px;
    background: color-mix(in srgb, currentColor 16%, transparent);
    font-size: 0.68rem;
    line-height: 1;
  }
  .work-entry > summary,
  .work-entry > .work-entry-summary {
    justify-content: flex-start;
    min-height: 1.7rem;
    padding: 0.15rem 0.2rem;
    border-radius: 0.45rem;
    font-size: 0.76rem;
    line-height: 1.25;
  }
  .work-entry > summary:hover {
    background: color-mix(in srgb, var(--surface-1) 48%, transparent);
    color: var(--text-1);
  }
  .work-entry > summary > span:not(.work-tool-chip):first-child,
  .work-entry
    > .work-entry-summary
    > span:not(.work-tool-chip):first-child {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .work-entry-title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .work-tool-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    flex: 0 0 auto;
    padding: 0.1rem 0.38rem 0.12rem;
    border: 1px solid color-mix(in srgb, var(--surface-3) 55%, transparent);
    border-radius: 999px;
    background: color-mix(in srgb, var(--surface-2) 64%, transparent);
    color: var(--text-2);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas,
      "Liberation Mono", "Courier New", monospace;
    font-size: 0.74rem;
    line-height: 1.15;
  }
  button.work-tool-chip {
    appearance: none;
    cursor: default;
  }
  button.work-tool-chip.clickable {
    cursor: pointer;
  }
  button.work-tool-chip.clickable:hover {
    border-color: color-mix(in srgb, var(--accent) 42%, var(--surface-3));
    color: var(--text-1);
  }
  .subagent-chip {
    border-color: color-mix(in srgb, var(--accent) 24%, var(--surface-3));
  }
  .subagent-block {
    display: grid;
    gap: 0.45rem;
    justify-items: start;
  }
  .subagent-preview {
    color: var(--text-2);
  }
  .subagent-detail {
    align-items: flex-start;
  }
  .subagent-detail-card {
    display: grid;
    gap: 0.55rem;
    min-width: 0;
  }
  .subagent-detail-meta,
  .subagent-detail-label {
    color: var(--text-muted);
    font-size: 0.68rem;
  }
  .subagent-detail-section {
    display: grid;
    gap: 0.25rem;
    min-width: 0;
  }
  .subagent-detail-section :global(.md) {
    min-width: 0;
    color: var(--text-2);
  }
  .work-tool-chip.icon-only {
    padding: 0.14rem 0.32rem;
  }
  .work-tool-chip.icon-only.file-edit,
  .work-tool-chip.icon-only.work-thinking-chip {
    justify-content: center;
    width: 1.52rem;
    height: 1.52rem;
    padding: 0;
  }
  .work-tool-chip.file-edit {
    color: var(--text-muted);
  }
  .work-thinking-chip {
    color: var(--text-2);
  }
  .work-entry-question > summary {
    border: 1px solid
      color-mix(in srgb, var(--warning, #e0a34b) 34%, var(--surface-3));
    background: color-mix(
      in srgb,
      var(--warning, #e0a34b) 8%,
      transparent
    );
  }
  .work-entry-question > summary:hover,
  .work-entry-question[open] > summary {
    border-color: color-mix(
      in srgb,
      var(--warning, #e0a34b) 56%,
      var(--surface-3)
    );
    background: color-mix(
      in srgb,
      var(--warning, #e0a34b) 13%,
      transparent
    );
  }
  .work-question-chip {
    border-color: color-mix(
      in srgb,
      var(--warning, #e0a34b) 52%,
      var(--surface-3)
    );
    color: var(--warning, #e0a34b);
    background: color-mix(
      in srgb,
      var(--warning, #e0a34b) 12%,
      var(--surface-2)
    );
  }
  .work-question-symbol {
    font-size: 0.76rem;
    font-weight: 800;
    line-height: 1;
  }
  .work-question-preview {
    color: color-mix(
      in srgb,
      var(--warning, #e0a34b) 58%,
      var(--text-1)
    );
    font-weight: 650;
  }
  .work-thinking-chip .thinking-icon {
    width: 0.86rem;
    height: 0.86rem;
    margin: 0;
  }
  .work-tool-chip.file-edit .work-file-edits-icon {
    display: inline-grid;
    place-items: center;
    width: 0.86rem;
    height: 0.86rem;
    color: currentColor;
    font-size: 0.78rem;
    line-height: 1;
  }
  .work-tool-chip span {
    flex: 0 0 auto;
    white-space: nowrap;
  }
  .work-code-language-badge {
    gap: 0.24rem;
    max-width: 7.5rem;
    min-width: 0;
    height: 1.24rem;
    padding: 0 0.34rem;
    border-color: color-mix(in srgb, var(--surface-3) 46%, transparent);
    background: color-mix(in srgb, var(--surface-1) 42%, transparent);
    color: var(--text-faint);
    font-size: 0.62rem;
    line-height: 1;
  }
  .work-code-language-badge :global(svg) {
    flex: 0 0 auto;
    width: 0.78rem;
    height: 0.78rem;
  }
  .work-code-language-badge span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .work-remote-host {
    display: inline-flex;
    align-items: center;
    gap: 0.24rem;
    flex: 0 0 auto;
    max-width: none;
    min-width: max-content;
    height: 1.24rem;
    padding: 0 0.34rem;
    border: 1px solid color-mix(in srgb, var(--surface-3) 46%, transparent);
    border-radius: 999px;
    background: color-mix(in srgb, var(--surface-1) 42%, transparent);
    color: var(--text-faint);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas,
      "Liberation Mono", "Courier New", monospace;
    font-size: 0.62rem;
    line-height: 1;
    white-space: nowrap;
  }
  .work-tool-result-badge {
    display: inline-flex;
    align-items: center;
    gap: 0.22rem;
    flex: 0 0 auto;
    padding: 0.06rem 0.32rem 0.08rem;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--surface-3) 42%, transparent);
    background: color-mix(in srgb, var(--surface-1) 38%, transparent);
    color: var(--text-faint);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas,
      "Liberation Mono", "Courier New", monospace;
    font-size: 0.64rem;
    line-height: 1.1;
    white-space: nowrap;
  }
  .work-tool-result-symbol {
    font-size: 1.5em;
    line-height: 0.72;
    transform: translateY(0.02em);
  }
  .work-tool-result-badge.danger {
    border-color: color-mix(
      in srgb,
      var(--error-text, #ffaaaa) 38%,
      var(--surface-3)
    );
    background: color-mix(in srgb, var(--error-bg, #3f1f1f) 44%, transparent);
    color: var(--error-text, #ffaaaa);
  }
  .work-tool-result-badge.warning {
    border-color: color-mix(in srgb, #f0c36a 42%, var(--surface-3));
    background: color-mix(in srgb, #5a3e13 40%, transparent);
    color: #f0c36a;
  }
  .work-tool-result-badge.success {
    border-color: color-mix(in srgb, #8bd37f 38%, var(--surface-3));
    background: color-mix(in srgb, #173b22 42%, transparent);
    color: #9ee493;
  }
  .work-remote-host-icon {
    flex: 0 0 auto;
    width: 0.78rem;
    height: 0.78rem;
  }
  .work-remote-host span {
    flex: 0 0 auto;
    overflow: visible;
    text-overflow: clip;
    white-space: nowrap;
  }
  .tool-env-summary {
    display: inline-flex;
    align-items: center;
    flex: 0 0 auto;
    min-width: 0;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: default;
    outline: none;
  }
  .tool-env-summary-chip {
    display: inline-flex;
    align-items: center;
    flex: 0 0 auto;
    white-space: nowrap;
    color: var(--text-muted);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas,
      "Liberation Mono", "Courier New", monospace;
    font-size: 0.7rem;
    line-height: 1.1;
  }
  .tool-env-summary:focus-visible .tool-env-summary-chip {
    color: var(--text-2);
  }
  .tool-env-popover-fixed {
    position: fixed;
    z-index: 3200;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.34rem;
    overflow: auto;
    padding: 0.46rem;
    border: 1px solid color-mix(in srgb, var(--surface-3) 72%, transparent);
    border-radius: 0.58rem;
    background: color-mix(in srgb, var(--surface-2) 96%, black 4%);
    box-shadow: 0 0.65rem 1.8rem rgba(0, 0, 0, 0.34);
    color: var(--text-muted);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas,
      "Liberation Mono", "Courier New", monospace;
    font-size: 0.66rem;
    line-height: 1.25;
  }
  .tool-env-popover-title {
    color: var(--text-3);
    font-size: 0.62rem;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
  .tool-env-popover-list {
    display: grid;
    gap: 0.24rem;
    min-width: 0;
  }
  .tool-env-badge {
    display: inline-flex;
    align-items: stretch;
    flex: 0 0 auto;
    max-width: 11rem;
    overflow: hidden;
    border: 1px solid color-mix(in srgb, var(--surface-3) 70%, transparent);
    border-radius: 0.38rem;
    background: color-mix(in srgb, var(--surface-1) 78%, transparent);
    color: var(--text-muted);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas,
      "Liberation Mono", "Courier New", monospace;
    font-size: 0.64rem;
    line-height: 1.1;
    white-space: nowrap;
  }
  .tool-env-key,
  .tool-env-value {
    display: inline-block;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    padding: 0.11rem 0.24rem 0.12rem;
  }
  .work-tool-chip .tool-env-key,
  .work-tool-chip .tool-env-value {
    flex-basis: auto;
  }
  .tool-env-key {
    flex: 0 1 auto;
    max-width: 5.5rem;
    color: var(--text-2);
    background: color-mix(in srgb, var(--surface-3) 42%, transparent);
    border-right: 1px solid
      color-mix(in srgb, var(--surface-3) 58%, transparent);
    font-weight: 650;
  }
  .tool-env-value {
    flex: 1 1 auto;
    max-width: 5.5rem;
    color: var(--text-faint);
  }
  .tool-env-popover-fixed .tool-env-badge {
    display: grid;
    grid-template-columns: minmax(7rem, 0.42fr) minmax(0, 1fr);
    width: 100%;
    max-width: none;
    white-space: normal;
  }
  .tool-env-popover-fixed .tool-env-key,
  .tool-env-popover-fixed .tool-env-value {
    max-width: none;
    overflow: visible;
    text-overflow: clip;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .tool-env-popover-fixed .tool-env-key {
    align-content: start;
  }
  .tool-env-popover-fixed .tool-env-value {
    word-break: break-word;
  }
  .work-thinking-preview {
    font-family: inherit;
    font-size: 0.74rem;
  }
  .work-tool-preview {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-faint);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas,
      "Liberation Mono", "Courier New", monospace;
    font-size: 0.7rem;
  }
  .work-tool-preview a {
    color: inherit;
    text-underline-offset: 0.12em;
  }
  .work-tool-preview a:hover,
  .work-tool-preview a:focus-visible {
    color: var(--text-1);
  }
  .messages :global(.work-preview-path) {
    display: inline;
    max-width: 100%;
    margin: 0 -0.06rem;
    padding: 0.07rem 0.16rem 0.08rem;
    border: 1px solid transparent;
    border-radius: 999px;
    background: transparent;
    color: inherit;
    font: inherit;
    line-height: inherit;
    text-align: left;
    white-space: inherit;
    cursor: pointer;
  }
  .work-preview-path-trigger {
    display: inline;
  }
  .messages :global(.work-preview-path:hover),
  .messages :global(.work-preview-path:focus-visible) {
    background: color-mix(in srgb, var(--text-muted) 10%, transparent);
    color: var(--text-1);
    outline: none;
  }
  :global(.visual-preview-diff-tooltip) {
    display: block;
    min-width: min(34rem, 80vw);
    max-width: min(46rem, 88vw);
  }
  :global(.visual-preview-diff-head) {
    display: flex;
    align-items: baseline;
    gap: 0.35rem;
    min-width: 0;
    margin: 0 0 0.35rem;
    color: var(--text-2);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas,
      "Liberation Mono", "Courier New", monospace;
    font-size: 0.7rem;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  :global(.visual-preview-diff-tooltip .diff) {
    max-height: min(22rem, 44vh);
    border: none;
    border-radius: 0;
    background: transparent;
    overscroll-behavior: contain;
  }
  .work-file-edit-preview {
    color: var(--text-faint);
  }
  .work-thinking-preview {
    color: var(--text-faint);
  }
  .work-tool-meta {
    flex: 0 0 auto;
    min-width: max-content;
    overflow: visible;
    text-overflow: clip;
    white-space: nowrap;
    color: var(--text-faint);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas,
      "Liberation Mono", "Courier New", monospace;
    font-size: 0.7rem;
  }
  .work-tool-approval {
    flex: 0 0 auto;
    min-width: max-content;
    padding: 0.08rem 0.42rem;
    border: 1px solid color-mix(in srgb, var(--surface-4) 55%, transparent);
    border-radius: 999px;
    color: var(--text-faint);
    background: color-mix(in srgb, var(--surface-2) 70%, transparent);
    font-size: 0.66rem;
    font-weight: 650;
    line-height: 1.25;
    white-space: nowrap;
  }
  .work-tool-approval.approved {
    border-color: color-mix(in srgb, var(--success, #58d68d) 45%, transparent);
    color: color-mix(in srgb, var(--success, #58d68d) 82%, white 18%);
    background: color-mix(in srgb, var(--success, #58d68d) 12%, transparent);
  }
  .work-tool-approval.denied {
    border-color: color-mix(in srgb, var(--danger, #ff6b7a) 45%, transparent);
    color: color-mix(in srgb, var(--danger, #ff6b7a) 82%, white 18%);
    background: color-mix(in srgb, var(--danger, #ff6b7a) 12%, transparent);
  }
  .work-entry-time {
    display: none;
    flex: 0 0 auto;
  }
  .work-entry[open] > summary .work-entry-time {
    display: inline;
  }
  .work-entry-body {
    display: grid;
    gap: 0.35rem;
    min-width: 0;
    max-width: 100%;
    margin: 0.25rem 0 0.45rem 0.9rem;
    padding-left: 0.55rem;
    border-left: 1px solid color-mix(in srgb, var(--surface-3) 35%, transparent);
    color: var(--text-2);
    font-size: 0.78rem;
    line-height: 1.45;
  }
  .work-tool-media-strip {
    margin: 0.25rem 0 0.45rem 3.05rem;
  }
  .work-tool-media-strip .media-image-open {
    width: 5.2rem;
    flex: 0 0 auto;
  }
  .work-file-edits {
    display: grid;
    gap: 0.45rem;
    min-width: 0;
    color: var(--text-2);
  }
  .work-file-edits-icon {
    color: var(--text-faint);
    font-family: ui-monospace, monospace;
    line-height: 1;
  }
  .work-raw-tool-details > summary {
    list-style: none;
    cursor: pointer;
  }
  .work-raw-tool-details > summary::-webkit-details-marker {
    display: none;
  }
  .work-file-add,
  .work-file-del {
    flex: 0 0 auto;
    font-family: ui-monospace, monospace;
    font-size: 0.78rem;
  }
  .work-file-add {
    color: var(--ok, #31d078);
  }
  .work-file-del {
    color: var(--bad, #ff5a5a);
  }
  .work-raw-tool-details {
    display: grid;
    gap: 0.35rem;
    min-width: 0;
    margin-top: 0.15rem;
  }
  .work-raw-tool-details > summary {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    width: fit-content;
    color: var(--text-faint);
    font-size: 0.72rem;
  }
  .work-raw-tool-details > summary:hover {
    color: var(--text-muted);
  }
  .work-step-text,
  .work-step-detail,
  .work-tool-code,
  .work-tool-output {
    min-width: 0;
    max-width: 100%;
  }
  .work-step-detail {
    display: flex;
    align-items: baseline;
    gap: 0.45rem;
    color: var(--text-muted);
  }
  .work-step-detail .tag-body {
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--text-2);
  }
  .work-tool-code,
  .work-tool-output {
    display: grid;
    gap: 0.22rem;
  }
  .work-tool-output-label {
    color: var(--text-muted);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas,
      "Liberation Mono", "Courier New", monospace;
    font-size: 0.7rem;
    line-height: 1.2;
  }
  .work-tool-empty-text,
  .tool-result-empty-text {
    color: var(--text-faint);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas,
      "Liberation Mono", "Courier New", monospace;
    font-size: 0.74rem;
  }
  .work-foldout-body .md :global(.md-code-frame),
  .work-entry-body .md :global(.md-code-frame) {
    max-width: 100%;
    margin: 0.08rem 0;
  }
  .work-tool-code :global(.md-code-frame),
  .work-tool-output :global(.md-code-frame),
  .block.tool-result :global(.md-code-frame) {
    display: flex;
    flex-direction: column;
    max-height: min(26rem, 46vh);
  }
  .work-foldout-body .md :global(pre),
  .work-entry-body .md :global(pre) {
    max-width: 100%;
    font-size: 0.78rem;
  }
  .work-tool-code :global(pre),
  .work-tool-output :global(pre),
  .block.tool-result :global(pre) {
    flex: 1 1 auto;
    min-height: 0;
    max-height: 22rem;
    overflow: auto;
  }
  .work-foldout-body .md :global(p),
  .work-entry-body .md :global(p) {
    margin: 0.2em 0;
  }
  .md :global(p) {
    margin: 0.35em 0 0.55em;
  }
  .md :global(p:first-child) {
    margin-top: 0;
  }
  .md :global(p:last-child) {
    margin-bottom: 0;
  }
  .md :global(code) {
    background: color-mix(in srgb, var(--surface-2) 86%, transparent);
    border: 1px solid color-mix(in srgb, var(--surface-3) 72%, transparent);
    padding: 0.08em 0.35em;
    border-radius: 0.32rem;
    font-family: ui-monospace, monospace;
    font-size: 0.86em;
    color: var(--text-1);
  }
  .md :global(.md-code-frame) {
    margin: 0.65em 0;
    overflow: hidden;
    content-visibility: auto;
    contain-intrinsic-size: auto 8rem;
    border: 1px solid color-mix(in srgb, var(--surface-3) 72%, transparent);
    border-radius: 0.7rem;
    background: color-mix(in srgb, var(--surface-2) 86%, transparent);
  }
  .md :global(.md-code-head) {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 1.45rem;
    padding: 0.22rem 0.5rem 0.02rem;
    color: var(--text-muted);
    font-family: ui-monospace, monospace;
    font-size: 0.72rem;
  }
  .md :global(.md-directive-body) {
    padding: 0.4rem 0.65rem 0.65rem;
  }
  .md :global(.md-directive-meta) {
    padding: 0.2rem 0.65rem;
    color: var(--text-muted);
    font-size: 0.78em;
    overflow-wrap: anywhere;
  }
  .md :global(.md-code-lang) {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .md :global(.mermaid-diagram) {
    box-sizing: border-box;
    width: 100%;
    min-height: 5rem;
    margin: 0.65em 0;
    padding: 0.75rem;
    overflow: auto;
    border: 1px solid color-mix(in srgb, var(--surface-3) 72%, transparent);
    border-radius: 0.7rem;
    background: color-mix(in srgb, var(--surface-2) 52%, transparent);
  }
  .md :global(.mermaid-diagram[data-mermaid-status="rendering"]) {
    display: grid;
    place-items: center;
    color: var(--text-muted);
    font-size: 0.78rem;
  }
  .md
    :global(
      .mermaid-diagram[data-mermaid-status="rendering"]::after
    ) {
    content: "Rendering diagram…";
  }
  .md
    :global(
      .mermaid-diagram[data-mermaid-status="rendering"] .mermaid-source
    ) {
    display: none;
  }
  .md :global(.mermaid-source) {
    margin: 0;
    white-space: pre-wrap;
  }
  .md :global(.mermaid-diagram svg) {
    display: block;
    width: auto;
    min-width: min(100%, 24rem);
    max-width: 100%;
    height: auto;
    margin: 0 auto;
  }
  .md :global(.mermaid-error) {
    margin-bottom: 0.45rem;
    color: var(--error-text);
    font-size: 0.78rem;
  }
  .md :global(.mermaid-diagram pre) {
    margin: 0;
  }
  .md :global(.md-code-copy) {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.32rem;
    height: 1.16rem;
    min-width: 1.32rem;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 0.35rem;
    background: transparent;
    color: var(--text-muted);
    font: inherit;
    font-size: 0;
    cursor: pointer;
  }
  .md :global(.md-code-copy::before),
  .md :global(.md-code-copy::after) {
    content: "";
    position: absolute;
    width: 0.42rem;
    height: 0.52rem;
    border: 1.25px solid currentColor;
    border-radius: 0.11rem;
  }
  .md :global(.md-code-copy::before) {
    transform: translate(-0.08rem, 0.06rem);
  }
  .md :global(.md-code-copy::after) {
    transform: translate(0.09rem, -0.08rem);
    background: color-mix(in srgb, var(--surface-2) 86%, transparent);
  }
  .md :global(.md-code-copy:hover) {
    border-color: var(--surface-3);
    background: color-mix(in srgb, var(--surface-1) 80%, transparent);
    color: var(--text-1);
  }
  .md :global(pre) {
    margin: 0;
    padding: 0.22rem 0.65rem 0.62rem;
    overflow-x: auto;
    background: transparent;
    font-family: ui-monospace, monospace;
    font-size: 0.86em;
    line-height: 1.5;
  }
  .md :global(pre code) {
    display: block;
    border: 0;
    border-radius: 0;
    background: transparent;
    padding: 0;
    color: var(--text-1);
    font-size: inherit;
  }
  .md :global(ul),
  .md :global(ol) {
    padding-left: 1.4em;
    margin: 0.4em 0;
  }
  .md :global(li) {
    margin: 0.15em 0;
  }
  .md :global(h1),
  .md :global(h2),
  .md :global(h3),
  .md :global(h4) {
    margin: 0.6em 0 0.3em;
    font-weight: 600;
    line-height: 1.3;
  }
  .md :global(h1) {
    font-size: 1.15em;
  }
  .md :global(h2) {
    font-size: 1.05em;
  }
  .md :global(h3),
  .md :global(h4) {
    font-size: 1em;
  }
  .md :global(blockquote) {
    border-left: 2px solid var(--surface-3);
    padding-left: 0.65em;
    color: var(--text-muted);
    margin: 0.4em 0;
  }
  .md :global(a) {
    color: var(--brand);
    text-decoration: none;
  }
  .md :global(a:hover) {
    text-decoration: underline;
  }
  .md :global(hr) {
    border: 0;
    border-top: 1px solid var(--surface-2);
    margin: 0.5em 0;
  }
  .md :global(img) {
    max-width: 100%;
    max-height: 30vh;
    width: auto;
    height: auto;
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    display: block;
    margin: 0.4em 0;
    font-size: 0.78em;
    color: var(--text-muted);
  }
  .md :global(.markdown-image-unavailable) {
    color: var(--text-muted);
    font-size: 0.78em;
  }
  .md :global(table) {
    border-collapse: collapse;
    margin: 0.4em 0;
  }
  .md :global(th),
  .md :global(td) {
    border: 1px solid var(--surface-2);
    padding: 0.25em 0.5em;
    text-align: left;
  }
  .md :global(th) {
    background: var(--surface-2);
    font-weight: 600;
  }
  .block.tool-use {
    margin-top: 0.3rem;
    display: flex;
    gap: 0.45rem;
    align-items: center;
    font-family: ui-monospace, monospace;
    font-size: 0.78rem;
    color: var(--text-3);
    min-width: 0;
  }
  .tool-name {
    color: var(--text-2);
    flex: 0 0 auto;
  }
  .block.tool-use .tool-env-summary {
    margin-right: -0.1rem;
  }
  .tool-input {
    color: var(--text-muted);
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .block.tool-result {
    margin-top: 0.3rem;
  }
  .block.tool-result .muted {
    display: block;
    margin-bottom: 0.2rem;
  }
  .media-block {
    margin: 0.35rem 0 0;
    max-width: min(100%, 34rem);
  }
  .media-strip {
    display: flex;
    align-items: flex-end;
    flex-wrap: nowrap;
    gap: 0.45rem;
    max-width: min(100%, 34rem);
    overflow-x: auto;
    overflow-y: hidden;
  }
  .work-tool-summary-media-strip {
    flex: 0 0 auto;
    max-width: 7rem;
    margin-left: auto;
    gap: 0.3rem;
  }
  .user-media-strip {
    justify-content: flex-end;
  }
  .media-block a {
    color: var(--brand);
    text-decoration: none;
  }
  .media-image-open {
    display: block;
    min-width: 0;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: inherit;
    cursor: zoom-in;
  }
  .user-media-strip .media-image-open {
    max-width: 10rem;
    max-height: 8rem;
    flex: 0 0 auto;
  }
  .work-tool-summary-media-strip .media-image-open {
    width: 7rem;
    max-width: 100%;
    max-height: 8rem;
    flex: 0 1 7rem;
  }
  .work-tool-summary-media-strip .media-photo-frame img {
    max-height: 8rem;
  }
  .media-block a:hover,
  .media-image-open:hover {
    text-decoration: underline;
  }
  .media-photo-frame {
    box-sizing: border-box;
  }
  .media-photo-frame img {
    max-height: 9rem;
  }
  .media-photo-unavailable,
  .image-frame:global([data-image-unavailable]) img {
    display: none;
  }
  .image-frame:global([data-image-unavailable]) {
    background: transparent;
    border-color: var(--surface-3);
    box-shadow: none;
  }
  .image-frame:global([data-image-unavailable]) .media-photo-unavailable {
    display: block;
    padding: 0.3rem 0.4rem;
    color: var(--text-muted);
    font: 0.65rem/1.2 system-ui, sans-serif;
    text-align: center;
  }
  .chat-photo-frame {
    box-sizing: border-box;
    width: 100%;
  }
  .chat-photo-frame img {
    max-height: 7.2rem;
  }
  .media-block figcaption {
    margin-top: 0.2rem;
    font-size: 0.72rem;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .media-artifact {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
    padding: 0.25rem 0.5rem;
    border-radius: var(--radius-sm);
    background: rgba(160, 160, 160, 0.06);
    color: var(--text-muted);
    font-size: 0.76rem;
  }
  .media-artifact > a,
  .media-artifact > span:not(.tag-label) {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .media-note {
    margin-top: 0.2rem;
    color: var(--text-faint);
    font-size: 0.72rem;
  }
  .block.ide-context,
  .block.sys-reminder,
  .block.command {
    display: flex;
    gap: 0.5rem;
    align-items: baseline;
    margin-top: 0.25rem;
    padding: 0.25rem 0.5rem;
    border-radius: var(--radius-sm);
    font-size: 0.72rem;
    line-height: 1.4;
  }
  .tag-label {
    flex: 0 0 auto;
    font-family: ui-monospace, monospace;
    text-transform: lowercase;
    font-weight: 600;
    color: var(--text-muted);
  }
  .tag-body {
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .block.ide-context {
    background: rgba(37, 99, 235, 0.08);
  }
  .block.ide-context .tag-label {
    color: var(--chip-default-text);
  }
  .block.sys-reminder {
    background: rgba(217, 119, 6, 0.08);
  }
  .block.sys-reminder .tag-label {
    color: var(--chip-orange-text);
  }
  .context-update {
    display: block;
    min-width: 0;
  }
  .context-update > summary {
    display: flex;
    align-items: flex-start;
    gap: 0.35rem;
    min-width: 0;
    cursor: pointer;
    list-style: none;
  }
  .context-update > summary::-webkit-details-marker {
    display: none;
  }
  .context-update-heading {
    display: flex;
    flex: 1 1 auto;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.2rem 0.5rem;
    min-width: 0;
  }
  .context-update-meta {
    color: var(--text-faint);
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
  }
  .context-update > pre {
    max-height: 22rem;
    margin: 0.45rem 0 0;
    padding: 0.5rem;
    overflow: auto;
    border-radius: var(--radius-sm);
    background: var(--bg-hover, #222);
    color: var(--text-muted);
    font: inherit;
    font-family: ui-monospace, monospace;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .context-update-diff,
  .context-update-unchanged {
    min-width: 0;
    margin-top: 0.45rem;
  }
  .context-update-unchanged {
    color: var(--text-faint);
  }
  .block.command {
    background: rgba(22, 163, 74, 0.08);
  }
  .block.command .tag-label {
    color: var(--chip-green-text);
  }
  .block.thinking {
    display: flex;
    gap: 0.5rem;
    align-items: flex-start;
    margin-top: 0.25rem;
    padding: 0.25rem 0.5rem;
    background: rgba(160, 160, 160, 0.06);
    border-radius: var(--radius-sm);
    color: var(--text-2);
    font-size: 0.78rem;
    line-height: 1.4;
  }
  .live-thinking-row {
    list-style: none;
    margin: 0.15rem 0 0;
  }
  .live-thinking-line {
    display: inline-flex;
    align-items: center;
    gap: 0.42rem;
    min-width: 0;
    color: var(--text-2);
    font-size: 0.82rem;
    line-height: 1.35;
  }
  .live-thinking-line .thinking-icon {
    width: 0.95rem;
    height: 0.95rem;
    margin-top: 0;
    color: var(--text-1);
  }
  .live-thinking-dots {
    display: inline-flex;
    width: 1.1em;
    overflow: hidden;
  }
  .live-thinking-dots span {
    animation: live-thinking-dot 1.25s infinite;
    opacity: 0.18;
  }
  .live-thinking-dots span:nth-child(2) {
    animation-delay: 0.16s;
  }
  .live-thinking-dots span:nth-child(3) {
    animation-delay: 0.32s;
  }
  @keyframes live-thinking-dot {
    0%,
    55%,
    100% {
      opacity: 0.18;
      transform: translateY(0);
    }
    25% {
      opacity: 1;
      transform: translateY(-0.05rem);
    }
  }
  .plan-block {
    display: grid;
    gap: 0.35rem;
    margin-top: 0.25rem;
    padding: 0.34rem 0.55rem;
    border-radius: var(--radius-sm);
    background: rgba(160, 160, 160, 0.06);
    color: var(--text-2);
    font-size: 0.78rem;
    line-height: 1.35;
  }
  .plan-title {
    color: var(--text-1);
    font-weight: 650;
  }
  .plan-explanation {
    color: var(--text-muted);
  }
  .plan-explanation-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: start;
    gap: 0.45rem;
    min-width: 0;
  }
  .plan-explanation-row .thinking-icon {
    width: 0.86rem;
    height: 0.86rem;
    margin-top: 0.08rem;
    color: var(--text-2);
  }
  .plan-items {
    display: grid;
    gap: 0.16rem;
  }
  .plan-item {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 0.42rem;
    min-width: 0;
  }
  .plan-item.active {
    color: var(--text-1);
  }
  .plan-status {
    color: var(--text-faint);
    font-size: 0.82em;
  }
  .work-plan-chip {
    border-color: color-mix(in srgb, var(--accent) 28%, var(--surface-3));
    color: var(--text-1);
  }
  .work-plan-preview {
    margin: 0.08rem 0 0.4rem 1.15rem;
    max-width: min(44rem, calc(100% - 1.15rem));
    background: transparent;
    border-left: 1px solid color-mix(in srgb, var(--surface-3) 35%, transparent);
    border-radius: 0;
    padding: 0.1rem 0 0.1rem 0.72rem;
  }
  .thinking-icon {
    flex: 0 0 auto;
    width: 1rem;
    height: 1rem;
    margin-top: 0.1rem;
    color: var(--text-muted);
    opacity: 0.9;
  }
  .thinking-copy {
    min-width: 0;
    display: grid;
    gap: 0.18rem;
  }
  .thinking-title {
    color: var(--text-1);
    font-weight: 650;
    font-style: normal;
  }
  .block.thinking .tag-body {
    color: var(--text-2);
    overflow: visible;
    text-overflow: clip;
    white-space: normal;
    flex: 1;
  }
  .thinking-copy .tag-body {
    white-space: normal;
    overflow: visible;
    text-overflow: clip;
    overflow-wrap: anywhere;
    font-style: normal;
  }
  .thinking-copy .tag-body :global(p) {
    margin: 0 0 0.45rem;
  }
  .thinking-copy .tag-body :global(p:last-child) {
    margin-bottom: 0;
  }
  .work-step-detail .thinking-copy .tag-body {
    color: var(--text-2);
  }
  .work-step-detail .thinking-icon {
    margin-top: 0.18rem;
  }
  .block.marker {
    margin-top: 0.2rem;
    font-style: italic;
    font-size: 0.75rem;
    color: var(--text-faint);
  }
  .ollama-waiting {
    color: var(--text-muted);
    min-height: 1.2rem;
    display: flex;
    align-items: center;
  }
</style>
