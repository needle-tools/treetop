import type {
  VisualFileEdit,
  VisualFileEditSummary,
  VisualMediaBlock,
  VisualTokenUsage as TokenUsage,
  VisualToolBlock as MessageBlock,
} from "./core/index.js";
import {
  cleanVisualToolResultText,
  isComputerUseToolName,
  visualFileEditSummaryForBlock,
  visualFileEditTotals,
  visualToolInlineScriptLanguageLabel,
  visualToolMediaBlocks,
  visualToolArtifactContentPreview,
  visualToolIconNameForPreview,
  visualToolPreviewParts,
  visualToolPreviewText,
  visualToolRemoteHostLabel,
  visualArtifactPathKind,
  visualToolExecutionLayers,
  visualFileEditWithCapturedRead,
  type VisualCapturedFileRead,
} from "./tool-preview.js";
import {
  estimateModelTokenCost,
  type ModelsDevPricingSnapshot,
} from "./model-pricing.js";
import { codexGitActivityLabel } from "./codex-transcript.js";

interface VisualWorkEntryLike {
  message: {
    role: string;
    timestamp?: string;
    model?: string;
    tokensUsed?: number;
    tokenUsage?: TokenUsage;
  };
  blocks: MessageBlock[];
  messageIndex: number;
}

interface VisualWorkDisplayEntryLike {
  kind: "entry" | "marker";
  entry: VisualWorkEntryLike;
  pairedResult?: VisualWorkEntryLike;
  pairedToolUse?: VisualWorkEntryLike;
  markerKind?: string;
}

interface VisualWorkItemLike {
  startedAt?: string;
  endedAt?: string;
  open?: boolean;
}

export interface VisualWorkTimeOverview {
  elapsedMs: number;
  toolWaitMs: number;
  agentMs: number;
  toolWaitPercent: number;
  agentPercent: number;
}

export interface VisualWorkArtifact {
  id: string;
  kind: "file" | "image" | "remote" | "container" | "git" | "symbolic" | "other";
  action: "referenced" | "used" | "changed" | "produced";
  label: string;
  path?: string;
  title?: string;
  additions?: number;
  deletions?: number;
  diff?: string;
  preview?: string;
  previewTitle?: string;
  diffKind?: "workdir" | "staged" | "untracked";
  fileAction?: VisualFileEdit["action"];
  contentTokenCount?: number;
  contentTokenCountEstimated?: boolean;
  contentLineCount?: number;
  contentLineCountEstimated?: boolean;
  changes?: VisualWorkArtifactChange[];
}

export interface VisualWorkArtifactChange {
  action: VisualWorkArtifact["action"];
  label: string;
  path?: string;
  title?: string;
  additions?: number;
  deletions?: number;
  diff?: string;
  preview?: string;
  previewTitle?: string;
  diffKind?: "workdir" | "staged" | "untracked";
  fileAction?: VisualFileEdit["action"];
  contentTokenCount?: number;
  contentTokenCountEstimated?: boolean;
  contentLineCount?: number;
  contentLineCountEstimated?: boolean;
}

export interface VisualWorkCategoryCount {
  category: string;
  label: string;
  iconName: string;
  count: number;
}

export interface VisualWorkLanguageCount {
  label: string;
  count: number;
}

export interface VisualWorkChangedFile {
  path: string;
  label: string;
  additions?: number;
  deletions?: number;
  diff?: string;
}

export interface VisualWorkTokenOverview {
  agent: number;
  tool: number;
  input: number;
  cachedInput: number;
  cacheWriteInput: number;
  freshInput: number;
  output: number;
  reasoningOutput: number;
  generatedOutput: number;
  reportedTotal: number;
  total: number;
  perSecond: number;
  agentPerSecond: number;
  toolPerSecond: number;
}

export interface VisualWorkOverview {
  usageScope?: import("./subagent-usage.js").VisualUsageScope;
  lines: string[];
  artifacts: VisualWorkArtifact[];
  fileEdits: ReadonlyMap<VisualWorkEntryLike, VisualFileEditSummary>;
  time: VisualWorkTimeOverview;
  tokenCount: number;
  tokens: VisualWorkTokenOverview;
  cost: VisualWorkCostOverview;
  actionCount: number;
  responseCount: number;
  categories: VisualWorkCategoryCount[];
  languages: VisualWorkLanguageCount[];
  changedFiles: VisualWorkChangedFile[];
  remoteHosts: string[];
}

export interface VisualWorkCostOverview {
  totalUsd: number;
  pricedCheckpoints: number;
  unpricedCheckpoints: number;
  longContextCheckpoints: number;
  models: string[];
  sources: string[];
}

export interface VisualWorkDetailOptions {
  full: boolean;
}

export interface VisualWorkOverviewOptions {
  now?: string | number | Date;
  timeScope?: "item" | "entries";
  model?: string;
  modelsDev?: ModelsDevPricingSnapshot;
  /** Reuse before-state resolution from the enclosing round in narrower action groups. */
  fileEdits?: VisualWorkOverview["fileEdits"];
}

export interface VisualWorkDetailGroup<T extends VisualWorkDisplayEntryLike> {
  id: string;
  kind: "actions" | "response" | "status" | "user";
  entries: T[];
  /** Includes non-rendered token checkpoints attributed to this visible step. */
  overviewEntries: T[];
}

interface ToolTimingInterval {
  start: number;
  end: number;
}

function firstBlockOfType(
  entry: VisualWorkEntryLike | undefined,
  type: string,
): MessageBlock | undefined {
  return entry?.blocks.find((block) => block.type === type);
}

function isoMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isoString(value: number): string {
  return new Date(value).toISOString();
}

function basename(path: string): string {
  const cleaned = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return cleaned.split("/").filter(Boolean).pop() ?? path;
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set([...values].filter(Boolean))].sort((a, b) =>
    a.localeCompare(b),
  );
}

function plural(count: number, singular: string): string {
  return count === 1 ? singular : `${singular}s`;
}

function joinPreview(values: readonly string[], limit = 4): string {
  if (values.length <= limit) return values.join(", ");
  return `${values.slice(0, limit).join(", ")}, +${values.length - limit}`;
}

function toolDisplayEntries(
  entries: readonly VisualWorkDisplayEntryLike[],
): VisualWorkDisplayEntryLike[] {
  return entries.filter(
    (entry) =>
      !!firstBlockOfType(entry.entry, "tool_use") ||
      !!firstBlockOfType(entry.pairedToolUse, "tool_use") ||
      !!firstBlockOfType(entry.entry, "tool_result") ||
      !!firstBlockOfType(entry.pairedResult, "tool_result"),
  );
}

function toolUseEntry(
  entry: VisualWorkDisplayEntryLike,
): VisualWorkEntryLike | undefined {
  return firstBlockOfType(entry.entry, "tool_use")
    ? entry.entry
    : entry.pairedToolUse;
}

function toolResultEntry(
  entry: VisualWorkDisplayEntryLike,
): VisualWorkEntryLike | undefined {
  return firstBlockOfType(entry.entry, "tool_result")
    ? entry.entry
    : entry.pairedResult;
}

function toolUseBlock(
  entry: VisualWorkDisplayEntryLike,
): MessageBlock | undefined {
  return (
    firstBlockOfType(entry.entry, "tool_use") ??
    firstBlockOfType(entry.pairedToolUse, "tool_use")
  );
}

// Reuse the projected blocks so command analysis caches can key on identity.
const projectedToolInvocations = new WeakMap<MessageBlock, readonly MessageBlock[]>();

function toolUseBlocks(entry: VisualWorkDisplayEntryLike): readonly MessageBlock[] {
  const block = toolUseBlock(entry);
  return block ? visualToolInvocationBlocks(block) : [];
}

export function visualToolInvocationBlocks(block: MessageBlock): readonly MessageBlock[] {
  if (!block.toolInvocations?.length) return [block];
  const cached = projectedToolInvocations.get(block);
  if (cached) return cached;
  const invocations = block.toolInvocations.map((invocation): MessageBlock => ({
    type: "tool_use",
    toolName: invocation.toolName,
    toolInput: invocation.toolInput,
    observedFileEdits: invocation.observedFileEdits,
    toolUseId: block.toolUseId,
  }));
  projectedToolInvocations.set(block, invocations);
  return invocations;
}

function toolResultBlock(
  entry: VisualWorkDisplayEntryLike,
): MessageBlock | undefined {
  return (
    firstBlockOfType(entry.entry, "tool_result") ??
    firstBlockOfType(entry.pairedResult, "tool_result")
  );
}

function inferToolCategory(toolBlock: MessageBlock | undefined): string {
  const name = (toolBlock?.toolName ?? "").toLowerCase();
  if (isComputerUseToolName(name)) return "computer_use";
  if (name === "codex_tool_script") return "codex_tool_script";
  const preview = visualToolPreviewText(toolBlock).toLowerCase();
  if (visualFileEditSummaryForBlock(toolBlock)) return "edit";
  if (name.includes("image") || preview.includes("image")) return "image";
  if (name.includes("browser") || name.includes("page")) return "browser";
  if (
    preview.startsWith("read logs") ||
    preview.startsWith("read ") ||
    preview.startsWith("view image")
  )
    return "read";
  if (
    preview.startsWith("search ") ||
    preview.startsWith("find ") ||
    preview.includes(' for "')
  )
    return "search";
  if (
    preview.startsWith("check git") ||
    preview.startsWith("review diff") ||
    preview.startsWith("stage ") ||
    preview.startsWith("commit ") ||
    /^git\b/.test(preview)
  )
    return "git";
  if (preview.startsWith("run ") || preview.includes(" test")) return "test";
  if (
    preview.startsWith("create ") ||
    preview.startsWith("delete ") ||
    preview.startsWith("copy ") ||
    preview.startsWith("move ")
  )
    return "file";
  if (preview.includes("docker") || preview.includes("container"))
    return "docker";
  if (
    preview.includes("PostgreSQL") ||
    preview.includes("MySQL") ||
    preview.includes("MariaDB") ||
    preview.includes("SQLite")
  )
    return "database";
  return "command";
}

function categoryLabel(category: string): string {
  switch (category) {
    case "thinking":
      return "thinking";
    case "edit":
      return "edit";
    case "read":
      return "read";
    case "search":
      return "search";
    case "git":
      return "git check";
    case "test":
      return "test";
    case "browser":
      return "browser action";
    case "computer_use":
      return "computer use action";
    case "codex_tool_script":
      return "tool script";
    case "docker":
      return "docker action";
    case "database":
      return "database query";
    case "file":
      return "file operation";
    case "image":
      return "image operation";
    default:
      return "command";
  }
}

function categoryIconName(category: string): string {
  switch (category) {
    case "thinking":
      return "thinking";
    case "edit":
      return "apply_patch";
    case "read":
      return "read";
    case "search":
      return "search";
    case "git":
      return "git";
    case "test":
      return "test";
    case "browser":
      return "list_pages";
    case "computer_use":
      return "computer_use";
    case "codex_tool_script":
      return "codex_tool_script";
    case "docker":
      return "docker";
    case "database":
      return "database";
    case "file":
      return "filesystem_create";
    case "image":
      return "image_generation_call";
    default:
      return "exec_command";
  }
}

function actionCategoryCounts(
  entries: readonly VisualWorkDisplayEntryLike[],
): VisualWorkCategoryCount[] {
  const counts = new Map<string, number>();
  const thinkingCount = entries.filter(
    (entry) => !!firstBlockOfType(entry.entry, "thinking"),
  ).length;
  if (thinkingCount > 0) {
    counts.set("thinking", thinkingCount);
  }
  for (const entry of toolDisplayEntries(entries)) {
    for (const toolBlock of toolUseBlocks(entry)) {
      const category = inferToolCategory(toolBlock);
      counts.set(category, (counts.get(category) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([category, count]) => ({
      category,
      count,
      label: categoryLabel(category),
      iconName: categoryIconName(category),
    }));
}

function toolCategoryCounts(
  entries: readonly VisualWorkDisplayEntryLike[],
): VisualWorkCategoryCount[] {
  const counts = new Map<string, number>();
  for (const entry of toolDisplayEntries(entries)) {
    for (const toolBlock of toolUseBlocks(entry)) {
      const category = inferToolCategory(toolBlock);
      counts.set(category, (counts.get(category) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([category, count]) => ({
      category,
      count,
      label: categoryLabel(category),
      iconName: categoryIconName(category),
    }));
}

function languageCounts(
  entries: readonly VisualWorkDisplayEntryLike[],
): VisualWorkLanguageCount[] {
  const counts = new Map<string, number>();
  for (const entry of toolDisplayEntries(entries)) {
    for (const toolBlock of toolUseBlocks(entry)) {
      const label = visualToolInlineScriptLanguageLabel(toolBlock);
      if (!label) continue;
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([label, count]) => ({ label, count }));
}

function numericField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, value)
    : undefined;
}

function tokenRate(tokens: number, elapsed: number): number {
  if (tokens <= 0 || elapsed <= 0) return 0;
  return Math.round((tokens / (elapsed / 1000)) * 10) / 10;
}

function tokenUsageFromEntry(
  entry: VisualWorkDisplayEntryLike,
): TokenUsage | undefined {
  const usage = entry.entry.message.tokenUsage;
  if (
    usage &&
    Number.isFinite(usage.total) &&
    usage.total > 0
  ) {
    return usage;
  }
  const output = numericField(entry.entry.message.tokensUsed);
  if (output !== undefined && output > 0) {
    return {
      input: 0,
      cachedInput: 0,
      cacheWriteInput: 0,
      output,
      reasoningOutput: 0,
      total: output,
    };
  }
  if (!isAgentResponseEntry(entry)) return undefined;
  const blockOutput = entry.entry.blocks.reduce(
    (sum, block) =>
      sum +
      (numericField((block as { tokensUsed?: unknown }).tokensUsed) ?? 0),
    0,
  );
  if (blockOutput <= 0) return undefined;
  return {
    input: 0,
    cachedInput: 0,
    cacheWriteInput: 0,
    output: blockOutput,
    reasoningOutput: 0,
    total: blockOutput,
  };
}

function tokenOverview(
  entries: readonly VisualWorkDisplayEntryLike[],
  time: VisualWorkTimeOverview,
): VisualWorkTokenOverview {
  // Command-output "Original token count" describes tool payload size, not
  // model usage. Keep token accounting on reported model usage only. Codex
  // reports cached input as part of input, so the headline uses fresh input
  // plus generated output; raw reported totals stay available for tooltips.
  const tool = 0;
  const totals = entries.reduce(
    (acc, entry) => {
      const usage = tokenUsageFromEntry(entry);
      if (!usage) return acc;
      acc.input += usage.input;
      acc.cachedInput += usage.cachedInput;
      acc.cacheWriteInput += usage.cacheWriteInput;
      acc.output += usage.output;
      acc.reasoningOutput += usage.reasoningOutput;
      acc.total += usage.total;
      return acc;
    },
    {
      input: 0,
      cachedInput: 0,
      cacheWriteInput: 0,
      output: 0,
      reasoningOutput: 0,
      total: 0,
    },
  );
  const freshInput = Math.max(0, totals.input - totals.cachedInput);
  // Codex reports reasoning_output_tokens as a subset of output_tokens.
  const generatedOutput = totals.output;
  const total = freshInput + generatedOutput;
  const agent = total;
  return {
    agent,
    tool,
    input: totals.input,
    cachedInput: totals.cachedInput,
    cacheWriteInput: totals.cacheWriteInput,
    freshInput,
    output: totals.output,
    reasoningOutput: totals.reasoningOutput,
    generatedOutput,
    reportedTotal: totals.total,
    total,
    perSecond: tokenRate(totals.output, time.elapsedMs),
    agentPerSecond: tokenRate(agent, time.elapsedMs),
    toolPerSecond: tokenRate(tool, time.elapsedMs),
  };
}

function costOverview(
  entries: readonly VisualWorkDisplayEntryLike[],
  defaultModel: string | undefined,
  modelsDev: ModelsDevPricingSnapshot | undefined,
): VisualWorkCostOverview {
  let totalUsd = 0;
  let pricedCheckpoints = 0;
  let unpricedCheckpoints = 0;
  let longContextCheckpoints = 0;
  const models = new Set<string>();
  const sources = new Set<string>();
  for (const entry of entries) {
    const usage = tokenUsageFromEntry(entry);
    if (!usage) continue;
    const cost = estimateModelTokenCost(
      usage,
      entry.entry.message.model ?? defaultModel,
      entry.entry.message.timestamp,
      { modelsDev },
    );
    if (!cost) {
      unpricedCheckpoints += 1;
      continue;
    }
    totalUsd += cost.totalUsd;
    pricedCheckpoints += 1;
    if (cost.longContext) longContextCheckpoints += 1;
    models.add(cost.model);
    sources.add(cost.source);
  }
  return {
    totalUsd,
    pricedCheckpoints,
    unpricedCheckpoints,
    longContextCheckpoints,
    models: [...models],
    sources: [...sources],
  };
}

export function visualWorkDisplayEntryIsAgentResponse(
  entry: VisualWorkDisplayEntryLike,
): boolean {
  return isAgentResponseEntry(entry);
}

function isAgentResponseEntry(entry: VisualWorkDisplayEntryLike): boolean {
  if (entry.kind !== "entry") return false;
  if (
    firstBlockOfType(entry.entry, "tool_use") ||
    firstBlockOfType(entry.entry, "tool_result") ||
    entry.entry.blocks.some(block => block.type === "marker" && !codexGitActivityLabel(block.text)) ||
    firstBlockOfType(entry.entry, "thinking") ||
    firstBlockOfType(entry.entry, "plan") ||
    firstBlockOfType(entry.entry, "subagent")
  ) {
    return false;
  }
  return (
    entry.entry.message.role === "assistant" &&
    entry.entry.blocks.some(
      (block) => block.type === "text" && !!block.text?.trim(),
    )
  );
}

// Projections replace a result block when new output arrives. Clock ticks
// and unrelated deltas can reuse its parsed metadata without reading stdout.
const toolResultWallTimes = new WeakMap<MessageBlock, number>();

function resultWallTimeMs(result: MessageBlock): number {
  const cached = toolResultWallTimes.get(result);
  if (cached !== undefined) return cached;
  const ms = (cleanVisualToolResultText(result.text).wallTimeSeconds ?? 0) * 1000;
  toolResultWallTimes.set(result, ms);
  return ms;
}

function toolTimingInterval(
  item: VisualWorkItemLike,
  entry: VisualWorkDisplayEntryLike,
  nowMs: number,
): ToolTimingInterval | undefined {
  const useEntry = toolUseEntry(entry);
  if (!useEntry) return undefined;
  const resultEntry = toolResultEntry(entry);
  const result = toolResultBlock(entry);
  const startMs = isoMs(useEntry.message.timestamp);
  const resultMs = isoMs(resultEntry?.message.timestamp);
  const wallMs =
    result?.type === "tool_result"
      ? resultWallTimeMs(result)
      : undefined;

  if (resultMs !== undefined && wallMs !== undefined) {
    return {
      start:
        startMs !== undefined
          ? Math.min(startMs, resultMs)
          : Math.max(0, resultMs - wallMs),
      end:
        wallMs > 0 && startMs !== undefined
          ? Math.max(resultMs, startMs + wallMs)
          : resultMs,
    };
  }
  if (startMs === undefined) return undefined;
  if (resultMs !== undefined) return { start: startMs, end: resultMs };
  if (item.open === true && item.endedAt === undefined) {
    return { start: startMs, end: nowMs };
  }
  return undefined;
}

function mergeIntervals(
  intervals: readonly ToolTimingInterval[],
): ToolTimingInterval[] {
  const sorted = intervals
    .filter((interval) => interval.end > interval.start)
    .sort((a, b) => a.start - b.start);
  const merged: ToolTimingInterval[] = [];
  for (const interval of sorted) {
    const previous = merged[merged.length - 1];
    if (!previous || interval.start > previous.end) {
      merged.push({ ...interval });
      continue;
    }
    previous.end = Math.max(previous.end, interval.end);
  }
  return merged;
}

function toolWaitMs(
  item: VisualWorkItemLike,
  entries: readonly VisualWorkDisplayEntryLike[],
  nowMs: number,
): number {
  return mergeIntervals(
    entries
      .map((entry) => toolTimingInterval(item, entry, nowMs))
      .filter((interval): interval is ToolTimingInterval => !!interval),
  ).reduce((sum, interval) => sum + interval.end - interval.start, 0);
}

function elapsedMs(
  item: VisualWorkItemLike,
  entries: readonly VisualWorkDisplayEntryLike[],
  nowMs: number,
): number {
  const starts = [
    isoMs(item.startedAt),
    ...entries.map((entry) => isoMs(entry.entry.message.timestamp)),
  ].filter((value): value is number => value !== undefined);
  const ends = [
    isoMs(item.endedAt),
    ...entries.flatMap((entry) => [
      isoMs(entry.entry.message.timestamp),
      isoMs(entry.pairedResult?.message.timestamp),
    ]),
  ].filter((value): value is number => value !== undefined);
  const start = starts.length > 0 ? Math.min(...starts) : nowMs;
  const end =
    item.open === true && item.endedAt === undefined
      ? nowMs
      : ends.length > 0
        ? Math.max(...ends)
        : start;
  return Math.max(0, end - start);
}

function entryTimeBounds(
  entries: readonly VisualWorkDisplayEntryLike[],
): { start: number; end: number } | undefined {
  const times = entries
    .flatMap((entry) => [
      isoMs(entry.entry.message.timestamp),
      isoMs(entry.pairedToolUse?.message.timestamp),
      isoMs(entry.pairedResult?.message.timestamp),
    ])
    .filter((value): value is number => value !== undefined);
  if (times.length === 0) return undefined;
  return { start: Math.min(...times), end: Math.max(...times) };
}

function itemScopedToEntries(
  item: VisualWorkItemLike,
  entries: readonly VisualWorkDisplayEntryLike[],
): VisualWorkItemLike {
  const bounds = entryTimeBounds(entries);
  if (!bounds) return item;
  const hasUnresolvedTool =
    item.open === true &&
    entries.some((entry) => !!toolUseEntry(entry) && !toolResultEntry(entry));
  return {
    startedAt: isoString(bounds.start),
    endedAt: hasUnresolvedTool ? undefined : isoString(bounds.end),
    open: hasUnresolvedTool,
  };
}

function workTimeOverview(
  item: VisualWorkItemLike,
  entries: readonly VisualWorkDisplayEntryLike[],
  nowMs: number,
): VisualWorkTimeOverview {
  const elapsed = elapsedMs(item, entries, nowMs);
  const wait = Math.min(elapsed, toolWaitMs(item, entries, nowMs));
  const agent = Math.max(0, elapsed - wait);
  const toolWaitPercent = elapsed > 0 ? Math.round((wait / elapsed) * 100) : 0;
  return {
    elapsedMs: elapsed,
    toolWaitMs: wait,
    agentMs: agent,
    toolWaitPercent,
    agentPercent: elapsed > 0 ? 100 - toolWaitPercent : 0,
  };
}

function addArtifact(
  artifacts: VisualWorkArtifact[],
  artifact: Omit<VisualWorkArtifact, "id">,
): void {
  if (artifact.kind === "file" && artifact.path) {
    const targetKind = visualArtifactPathKind(artifact.path);
    if (targetKind === "stream") return;
    if (targetKind !== "file") artifact = {
      ...artifact,
      kind: targetKind === "url" ? "remote" : "symbolic",
      label: artifact.path,
      title: `${targetKind === "url" ? "URL" : "Unresolved shell path"}: ${artifact.path}`,
      path: undefined,
    };
  }
  const stablePath = artifact.path
    ? artifact.path.replace(/\\/g, "/").replace(/\/+$/, "")
    : "";
  const id = [
    artifact.kind,
    stablePath || artifact.title || artifact.label,
  ].join("\u0000");
  const change: VisualWorkArtifactChange = {
    action: artifact.action,
    label: artifact.label,
    path: artifact.path,
    title: artifact.title,
    additions: artifact.additions,
    deletions: artifact.deletions,
    diff: artifact.diff?.trim() || artifact.diff,
    preview: artifact.preview?.trim() || artifact.preview,
    previewTitle: artifact.previewTitle,
    diffKind: artifact.diffKind,
    fileAction: artifact.fileAction,
    contentTokenCount: artifact.contentTokenCount,
    contentTokenCountEstimated: artifact.contentTokenCountEstimated,
    contentLineCount: artifact.contentLineCount,
    contentLineCountEstimated: artifact.contentLineCountEstimated,
  };
  artifacts.push({ ...artifact, id, changes: [change] });
}

function preferredArtifactAction(
  a: VisualWorkArtifact["action"],
  b: VisualWorkArtifact["action"],
): VisualWorkArtifact["action"] {
  const rank: Record<VisualWorkArtifact["action"], number> = {
    referenced: 0,
    used: 1,
    changed: 2,
    produced: 3,
  };
  return rank[b] > rank[a] ? b : a;
}

function mergeArtifactDiff(
  left: string | undefined,
  right: string | undefined,
): string | undefined {
  if (!left) return right || undefined;
  if (!right || left === right) return left;
  return `${left}\n${right}`;
}

function mergeArtifact(
  current: VisualWorkArtifact,
  next: VisualWorkArtifact,
): VisualWorkArtifact {
  // A merged value is already trimmed. Calling trim again on each growing
  // preview can flatten the full concatenated string for every captured read.
  const alreadyMerged = (current.changes?.length ?? 0) > 1;
  const currentDiff = alreadyMerged ? current.diff : current.diff?.trim();
  const currentPreview = alreadyMerged ? current.preview : current.preview?.trim();
  const nextDiff = next.diff?.trim();
  const newDiff = !!nextDiff && nextDiff !== currentDiff;
  return {
    ...current,
    action: preferredArtifactAction(current.action, next.action),
    label: next.label || current.label,
    path: next.path ?? current.path,
    title: next.title ?? current.title,
    additions:
      current.additions === undefined
        ? next.additions
        : next.additions === undefined
          ? current.additions
          : newDiff
            ? current.additions + next.additions
            : Math.max(current.additions, next.additions),
    deletions:
      current.deletions === undefined
        ? next.deletions
        : next.deletions === undefined
          ? current.deletions
          : newDiff
            ? current.deletions + next.deletions
            : Math.max(current.deletions, next.deletions),
    diff: mergeArtifactDiff(currentDiff, nextDiff),
    preview: mergeArtifactDiff(currentPreview, next.preview?.trim()),
    previewTitle: next.previewTitle ?? current.previewTitle,
    diffKind: next.diffKind ?? current.diffKind,
    fileAction: next.fileAction ?? current.fileAction,
    contentTokenCount:
      current.contentTokenCount === undefined
        ? next.contentTokenCount
        : next.contentTokenCount === undefined
          ? current.contentTokenCount
          : current.contentTokenCount + next.contentTokenCount,
    contentTokenCountEstimated:
      current.contentTokenCountEstimated === true ||
      next.contentTokenCountEstimated === true,
    contentLineCount:
      current.contentLineCount === undefined
        ? next.contentLineCount
        : next.contentLineCount === undefined
          ? current.contentLineCount
          : current.contentLineCount + next.contentLineCount,
    contentLineCountEstimated:
      current.contentLineCountEstimated === true ||
      next.contentLineCountEstimated === true,
    changes: [...(current.changes ?? []), ...(next.changes ?? [])],
  };
}

function isShellSyntaxFragment(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (/^[|&;(){}[\]<>]+$/.test(trimmed)) return true;
  return [
    "|",
    "||",
    "&&",
    ";",
    "head",
    "tail",
    "sed",
    "rg",
    "grep",
    "awk",
    "jq",
    "sort",
    "xargs",
  ].includes(trimmed);
}

function looksLikeArtifactPath(path: string, label: string): boolean {
  const clean = path.trim();
  if (isShellSyntaxFragment(clean)) return false;
  if (clean.startsWith("/") || clean.startsWith("./") || clean.startsWith("../"))
    return true;
  if (clean.includes("\\") || clean.includes("/")) return true;
  if (/:\d+(?:-\d+)?$/.test(label)) return true;
  return /\.[A-Za-z0-9][A-Za-z0-9_-]{0,12}(?::\d+(?:-\d+)?)?$/.test(clean);
}

interface CapturedRead extends VisualCapturedFileRead {
  availableAfter: number;
}

function capturedFileKey(block: MessageBlock, path: string): string | undefined {
  const input = block.toolInput && typeof block.toolInput === "object" ? block.toolInput as Record<string, unknown> : undefined;
  const command = typeof block.toolInput === "string" ? block.toolInput : input?.cmd ?? input?.command;
  // A command-local cwd change cannot be resolved from the session's default cwd.
  if (typeof command === "string" && /(?:^|[;&|\n'"])\s*cd\s/.test(command)) return undefined;
  const suppliedCwd = input?.cwd ?? input?.workdir;
  const cwd = typeof suppliedCwd === "string" ? suppliedCwd : "";
  const clean = path.replace(/:\d+(?:-\d+)?$/, "").replace(/\\/g, "/");
  const full = clean.startsWith("/") || /^[A-Za-z]:\//.test(clean) ? clean : `${cwd ? `${cwd}/` : ""}${clean}`;
  const parts: string[] = [];
  for (const part of full.split("/")) {
    if (part === ".") continue;
    if (part === ".." && parts.length && parts.at(-1) !== ".." && parts.at(-1) !== "") parts.pop();
    else parts.push(part);
  }
  const containers = visualToolExecutionLayers(block).filter(layer => layer.kind === "container").map(layer => layer.label);
  // Display labels alone do not prove identical SSH ports, container mounts, etc.
  if (visualToolRemoteHostLabel(block) || containers.length) return undefined;
  return parts.join("/");
}

function artifactsForEntry(
  entry: VisualWorkDisplayEntryLike,
  capturedReads: Map<string, CapturedRead>,
  fileEdits: Map<VisualWorkEntryLike, VisualFileEditSummary>,
  enclosingEdits?: VisualWorkOverview["fileEdits"],
): VisualWorkArtifact[] {
  // Long-running results may remain as a second display row while still
  // pointing back to their original tool use. The artifact belongs to that
  // one tool lifecycle; deriving it again from the result row would duplicate
  // its read/write provenance without there having been a second operation.
  if (
    entry.pairedToolUse &&
    firstBlockOfType(entry.entry, "tool_result")
  ) {
    return [];
  }
  const artifacts: VisualWorkArtifact[] = [];
  const primaryToolBlock = toolUseBlock(entry);
  const resultBlock = toolResultBlock(entry);
  const toolBlocks = toolUseBlocks(entry);
  const entryEdits: VisualFileEdit[] = [];
  const artifactInputs = toolBlocks.map((toolBlock) => {
    const previewText = visualToolPreviewText(toolBlock);
    const icon = visualToolIconNameForPreview(toolBlock, previewText);
    const readsArtifacts = icon === "read" || icon === "search";
    const readPreview = visualToolArtifactContentPreview(toolBlock, resultBlock);
    const originalEdits = visualFileEditSummaryForBlock(toolBlock);
    const editSummary = originalEdits && { ...originalEdits, files: originalEdits.files.map(file => {
      const key = capturedFileKey(toolBlock, file.path);
      const before = key ? capturedReads.get(key) : undefined;
      const resolved = enclosingEdits?.get(entry.entry)?.files.find(value => value.path === file.path)
        ?? visualFileEditWithCapturedRead(file, before && before.availableAfter < entry.entry.messageIndex ? before : undefined);
      if (key) capturedReads.delete(key);
      else capturedReads.clear();
      return resolved;
    }) };
    if (editSummary) entryEdits.push(...editSummary.files);
    const editedPaths = new Set(editSummary?.files.map((file) => file.path) ?? []);
    const previewParts = visualToolPreviewParts(toolBlock);
    for (const part of previewParts) {
      if (part.kind !== "git-ref") continue;
      addArtifact(artifacts, {
        kind: "git",
        action: "referenced",
        label: part.text,
        title: `${part.operation}${part.remote ? ` ${part.remote}` : ""} ${part.ref}`,
      });
    }
    const pathParts = previewParts.filter(
      (part) =>
        part.kind === "resource" || (part.kind === "path" &&
        looksLikeArtifactPath(part.path, part.text) &&
        !editedPaths.has(part.path)),
    );
    let capturedRead = false;
    if (
      readPreview && /^Read (?!logs\b)/i.test(readPreview.title) &&
      toolBlocks.length === 1 && pathParts.length === 1 && pathParts[0]?.kind === "path"
    ) {
      const part = pathParts[0];
      const key = capturedFileKey(toolBlock, part.path);
      if (key && resultBlock) {
        const result = cleanVisualToolResultText(resultBlock.text, true);
        if (result.exitCode === undefined || result.exitCode === 0) {
          capturedReads.set(key, {
            body: result.body,
            startLine: Number(part.range.match(/^:(\d+)/)?.[1] ?? 1),
            availableAfter: toolResultEntry(entry)?.messageIndex ?? entry.entry.messageIndex,
          });
          capturedRead = true;
        }
      }
    }
    // Unknown intervening commands may mutate the file (including git operations).
    if (!editSummary && !capturedRead) capturedReads.clear();
    return { readsArtifacts, readPreview, editSummary, editedPaths, pathParts };
  });
  if (entryEdits.length) fileEdits.set(entry.entry, visualFileEditSummaryForBlock({ type: "tool_use", observedFileEdits: entryEdits })!);
  const contentTargetCount = artifactInputs.reduce(
    (sum, input) => sum + (input.readPreview ? input.pathParts.length : 0),
    0,
  );
  let contentTargetIndex = 0;

  for (const { readsArtifacts, readPreview, editSummary, editedPaths, pathParts } of artifactInputs) {
    if (editSummary) {
      for (const file of editSummary.files) {
        const contentTokenCount =
          file.writtenTokenCountEstimate && file.writtenTokenCountEstimate > 0
            ? file.writtenTokenCountEstimate
            : undefined;
        addArtifact(artifacts, {
          kind: "file",
          action: "changed",
          label: basename(file.path),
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
          contentTokenCount,
          contentTokenCountEstimated:
            contentTokenCount === undefined ? undefined : true,
        });
      }
    }
    for (const part of pathParts) {
      if (part.kind !== "path" && part.kind !== "resource") continue;
      const path = part.kind === "resource" ? part.target : part.path;
      if (editedPaths.has(path)) continue;
      const targetIndex = readPreview ? contentTargetIndex++ : -1;
      const contentTokenCount = readPreview
        ? allocateCapturedContent(
            readPreview.tokenCount ?? Math.ceil(readPreview.body.length / 4),
            targetIndex,
            contentTargetCount,
          )
        : undefined;
      const contentLineCount = readPreview
        ? allocateCapturedContent(
            readPreview.lineCount,
            targetIndex,
            contentTargetCount,
          )
        : undefined;
      addArtifact(artifacts, {
        kind: "file",
        action: readsArtifacts ? "used" : "referenced",
        label: part.text,
        path,
        preview: readPreview?.body,
        previewTitle: readPreview?.title,
        contentTokenCount,
        contentTokenCountEstimated:
          contentTokenCount === undefined ? undefined : true,
        contentLineCount,
        contentLineCountEstimated:
          contentLineCount === undefined ? undefined : contentTargetCount > 1,
      });
    }
  }
  const mediaBlocks = new Map<string, { media: VisualMediaBlock; tool: MessageBlock | undefined }>();
  for (const toolBlock of toolBlocks) {
    for (const media of visualToolMediaBlocks(toolBlock, resultBlock)) {
      mediaBlocks.set(mediaArtifactIdentity(media), { media, tool: toolBlock });
    }
  }
  for (const source of [entry.entry, entry.pairedResult]) {
    for (const block of source?.blocks ?? []) {
      if (block.type !== "media") continue;
      const media = block as VisualMediaBlock;
      const identity = mediaArtifactIdentity(media);
      if (!mediaBlocks.has(identity)) {
        mediaBlocks.set(identity, { media, tool: primaryToolBlock });
      }
    }
  }
  for (const { media, tool } of mediaBlocks.values()) {
    addArtifact(artifacts, mediaArtifact(media, tool));
  }
  for (const path of producedArtifactPaths(resultBlock)) {
    addArtifact(artifacts, {
      kind: imageArtifactPath(path) ? "image" : "file",
      action: "produced",
      label: basename(path),
      path,
      title: path,
    });
  }
  return artifacts;
}

function mediaArtifactIdentity(media: VisualMediaBlock): string {
  return media.path ?? media.url ?? `${media.mediaKind}\u0000${media.title ?? media.alt ?? "media"}`;
}

function imageArtifactPath(path: string): boolean {
  return /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$/i.test(path);
}

const producedPathsByResult = new WeakMap<MessageBlock, readonly string[]>();

function producedArtifactPaths(
  resultBlock: MessageBlock | undefined,
): readonly string[] {
  if (!resultBlock || resultBlock.type !== "tool_result") return [];
  const cached = producedPathsByResult.get(resultBlock);
  if (cached) return cached;
  const body = cleanVisualToolResultText(resultBlock.text).body;
  const paths = new Set<string>();
  for (const line of body.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:Saved|Exported|Wrote|Written)\s+(.+?)\s*$/i);
    const path = match?.[1]?.replace(/^['"]|['"]$/g, "").trim();
    if (path && looksLikeArtifactPath(path, basename(path))) paths.add(path);
  }
  const uniquePaths = [...paths];
  producedPathsByResult.set(resultBlock, uniquePaths);
  return uniquePaths;
}

function allocateCapturedContent(
  total: number,
  index: number,
  count: number,
): number {
  if (count <= 1) return total;
  const base = Math.floor(total / count);
  return base + (index < total % count ? 1 : 0);
}

function mediaArtifact(
  media: VisualMediaBlock,
  toolBlock: MessageBlock | undefined,
): Omit<VisualWorkArtifact, "id"> {
  const toolName = (toolBlock?.toolName ?? "").toLowerCase();
  const title = (media.title ?? "").toLowerCase();
  const produced =
    title === "output image" ||
    title === "generated image" ||
    title === "screenshot" ||
    toolName.includes("screenshot") ||
    toolName.includes("generation");
  return {
    kind: "image",
    action: produced ? "produced" : "used",
    label:
      (media.title ?? media.path)
        ? basename(media.title ?? media.path!)
        : "image",
    path: media.path,
    title: media.title ?? media.path,
  };
}

function commandSummaryLine(
  entries: readonly VisualWorkDisplayEntryLike[],
): string | undefined {
  const categories = toolCategoryCounts(entries);
  const total = categories.reduce((sum, category) => sum + category.count, 0);
  if (total === 0) return undefined;
  const parts = categories
    .map(
      (category) =>
        `${category.count} ${plural(category.count, category.label)}`,
    );
  return `Ran ${total} ${plural(total, "tool")}: ${parts.join(", ")}`;
}

function changedFileSummary(
  entries: readonly VisualWorkDisplayEntryLike[],
  fileEdits?: ReadonlyMap<VisualWorkEntryLike, VisualFileEditSummary>,
): VisualWorkChangedFile[] {
  const files = new Map<
    string,
    {
      path: string;
      additions: number;
      deletions: number;
      sawAdd: boolean;
      sawDel: boolean;
      diffs: string[];
    }
  >();
  for (const entry of entries) {
    const resolved = fileEdits?.get(entry.entry);
    for (const summary of resolved ? [resolved] : toolUseBlocks(entry).map(visualFileEditSummaryForBlock)) {
      if (!summary) continue;
      for (const file of summary.files) {
        const existing = files.get(file.path) ?? {
          path: file.path,
          additions: 0,
          deletions: 0,
          sawAdd: false,
          sawDel: false,
          diffs: [],
        };
        if (file.additions !== undefined) {
          existing.additions += file.additions;
          existing.sawAdd = true;
        }
        if (file.deletions !== undefined) {
          existing.deletions += file.deletions;
          existing.sawDel = true;
        }
        if (file.raw?.trim()) existing.diffs.push(file.raw.trim());
        files.set(file.path, existing);
      }
    }
  }
  const changed = [...files.values()];
  return changed
    .sort((a, b) => basename(a.path).localeCompare(basename(b.path)))
    .map((file) => ({
      path: file.path,
      label: basename(file.path),
      additions: file.sawAdd ? file.additions : undefined,
      deletions: file.sawDel ? file.deletions : undefined,
      diff: file.diffs.length > 0 ? file.diffs.join("\n") : undefined,
    }));
}

function editSummaryLine(
  entries: readonly VisualWorkDisplayEntryLike[],
  changed = changedFileSummary(entries),
): string | undefined {
  if (changed.length === 0) return undefined;
  const additions = changed.reduce(
    (sum, file) => sum + (file.additions ?? 0),
    0,
  );
  const deletions = changed.reduce(
    (sum, file) => sum + (file.deletions ?? 0),
    0,
  );
  const labels = uniqueSorted(changed.map((file) => file.label));
  const counts = changed.some(
    (file) => file.additions !== undefined || file.deletions !== undefined,
  )
    ? ` (+${additions} −${deletions})`
    : "";
  return `Changed ${changed.length} ${plural(changed.length, "file")}${counts}: ${joinPreview(labels)}`;
}

function remoteHosts(
  entries: readonly VisualWorkDisplayEntryLike[],
): string[] {
  return uniqueSorted(
    entries
      .flatMap((entry) => toolUseBlocks(entry))
      .map((block) => visualToolRemoteHostLabel(block))
      .filter((host): host is string => !!host),
  );
}

function remoteSummaryLine(
  entries: readonly VisualWorkDisplayEntryLike[],
): string | undefined {
  const hosts = remoteHosts(entries);
  if (hosts.length === 0) return undefined;
  return `Accessed SSH: ${joinPreview(hosts)}`;
}

function artifactSummary(
  entries: readonly VisualWorkDisplayEntryLike[],
  enclosingEdits?: VisualWorkOverview["fileEdits"],
): { artifacts: VisualWorkArtifact[]; fileEdits: ReadonlyMap<VisualWorkEntryLike, VisualFileEditSummary> } {
  const capturedReads = new Map<string, CapturedRead>();
  const fileEdits = new Map<VisualWorkEntryLike, VisualFileEditSummary>();
  const artifacts = entries.flatMap(entry => artifactsForEntry(entry, capturedReads, fileEdits, enclosingEdits));
  const deduped = new Map<string, VisualWorkArtifact>();
  for (const artifact of artifacts) {
    const existing = deduped.get(artifact.id);
    deduped.set(
      artifact.id,
      existing ? mergeArtifact(existing, artifact) : artifact,
    );
  }
  return { artifacts: [...deduped.values()], fileEdits };
}

// The shared visual projection replaces arrays/messages on change. Keep its
// content summaries across clock ticks; durations and token rates stay live.
const workOverviewCache = new WeakMap<readonly VisualWorkDisplayEntryLike[], {
  model: string | undefined;
  modelsDev: ModelsDevPricingSnapshot | undefined;
  fileEdits: VisualWorkOverview["fileEdits"] | undefined;
  overview: VisualWorkOverview;
}>();

// Streaming rebuilds the group arrays, but completed entries remain immutable.
// Hold only the edits used by this group, never the entire enclosing round.
const completedGroups = new WeakMap<VisualWorkEntryLike, {
  entries: readonly VisualWorkDisplayEntryLike[];
  edits: (VisualFileEditSummary | undefined)[];
  open: boolean | undefined;
  model: string | undefined;
  modelsDev: ModelsDevPricingSnapshot | undefined;
  overview: VisualWorkOverview;
}>();

export function visualWorkOverview(
  item: VisualWorkItemLike,
  entries: readonly VisualWorkDisplayEntryLike[],
  options: VisualWorkOverviewOptions = {},
): VisualWorkOverview {
  const first = options.timeScope === "entries" && entries[0]?.entry;
  if (first) {
    const group = completedGroups.get(first);
    if (
      group && group.open === item.open &&
      group.model === options.model && group.modelsDev === options.modelsDev &&
      group.entries.length === entries.length &&
      entries.every((current, index) => {
        const previous = group.entries[index]!;
        return current.entry === previous.entry && current.kind === previous.kind &&
          current.markerKind === previous.markerKind &&
          current.pairedToolUse === previous.pairedToolUse &&
          current.pairedResult === previous.pairedResult &&
          group.edits[index] === options.fileEdits?.get(current.entry);
      })
    ) return group.overview;
  }
  const scopedItem = first ? itemScopedToEntries(item, entries) : item;
  const cached = workOverviewCache.get(entries);
  if (!cached || cached.model !== options.model || cached.modelsDev !== options.modelsDev || cached.fileEdits !== options.fileEdits) {
    const overview = computeVisualWorkOverview(scopedItem, entries, options);
    if (first && scopedItem !== item && !scopedItem.open) {
      completedGroups.set(first, {
        entries, edits: entries.map(({ entry }) => options.fileEdits?.get(entry)),
        open: item.open, model: options.model, modelsDev: options.modelsDev, overview,
      });
    }
    workOverviewCache.set(entries, { model: options.model, modelsDev: options.modelsDev, fileEdits: options.fileEdits, overview });
    return overview;
  }
  const now = options.now instanceof Date ? options.now.getTime()
    : typeof options.now === "string" ? Date.parse(options.now)
    : options.now ?? Date.now();
  const time = workTimeOverview(scopedItem, entries, Number.isFinite(now) ? now : Date.now());
  const tokens = cached.overview.tokens;
  return { ...cached.overview, time, tokens: {
    ...tokens,
    perSecond: tokenRate(tokens.output, time.elapsedMs),
    agentPerSecond: tokenRate(tokens.agent, time.elapsedMs),
    toolPerSecond: tokenRate(tokens.tool, time.elapsedMs),
  } };
}

function computeVisualWorkOverview(
  item: VisualWorkItemLike,
  entries: readonly VisualWorkDisplayEntryLike[],
  options: VisualWorkOverviewOptions = {},
): VisualWorkOverview {
  const nowMs =
    options.now instanceof Date
      ? options.now.getTime()
      : typeof options.now === "number"
        ? options.now
        : typeof options.now === "string"
          ? Date.parse(options.now)
          : Date.now();
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const time = workTimeOverview(item, entries, safeNowMs);
  const tokens = tokenOverview(entries, time);
  const cost = costOverview(entries, options.model, options.modelsDev);
  const categories = actionCategoryCounts(entries);
  const languages = languageCounts(entries);
  const { artifacts, fileEdits } = artifactSummary(entries, options.fileEdits);
  const changedFiles = changedFileSummary(entries, fileEdits);
  const hosts = remoteHosts(entries);
  const lines = [
    editSummaryLine(entries, changedFiles),
    commandSummaryLine(entries),
    remoteSummaryLine(entries),
  ].filter((line): line is string => !!line);
  return {
    lines,
    artifacts,
    fileEdits,
    time,
    tokenCount: tokens.total,
    tokens,
    cost,
    actionCount: categories.reduce((sum, category) => sum + category.count, 0),
    responseCount: entries.filter(isAgentResponseEntry).length,
    categories,
    languages,
    changedFiles,
    remoteHosts: hosts,
  };
}

const workDetailEntriesCache = new WeakMap<readonly VisualWorkDisplayEntryLike[], VisualWorkDisplayEntryLike[]>();
const workDetailGroupsCache = new WeakMap<readonly VisualWorkDisplayEntryLike[], {
  allEntries: readonly VisualWorkDisplayEntryLike[];
  groups: VisualWorkDetailGroup<VisualWorkDisplayEntryLike>[];
}>();

export function visualWorkDetailEntries<T extends VisualWorkDisplayEntryLike>(
  item: VisualWorkItemLike,
  entries: readonly T[],
  options: VisualWorkDetailOptions,
): T[] {
  if (!options.full && item.open !== true) return [];
  const cached = workDetailEntriesCache.get(entries);
  if (cached) return cached as T[];
  const renderable = entries.filter(isRenderableDetailEntry);
  workDetailEntriesCache.set(entries, renderable);
  if (options.full) return renderable;
  if (item.open !== true) return [];
  return renderable;
}

function visualWorkDisplayEntryGroupKey(
  entry: VisualWorkDisplayEntryLike,
): string {
  return String(entry.entry.messageIndex);
}

function isRenderableDetailEntry(entry: VisualWorkDisplayEntryLike): boolean {
  if (entry.kind === "marker") return true;
  return entry.entry.blocks.length > 0;
}

export function visualWorkDetailGroups<T extends VisualWorkDisplayEntryLike>(
  entries: readonly T[],
  allEntries: readonly T[] = entries,
): VisualWorkDetailGroup<T>[] {
  const cached = workDetailGroupsCache.get(entries);
  if (cached?.allEntries === allEntries) return cached.groups as VisualWorkDetailGroup<T>[];
  const groups: VisualWorkDetailGroup<T>[] = [];
  let pendingActions: T[] = [];

  function flushActions(): void {
    if (pendingActions.length === 0) return;
    const first = pendingActions[0]!;
    groups.push({
      // A growing group keeps its mounted details and reader state. Including
      // the last action replaces every existing entry on each streamed append.
      id: `actions:${visualWorkDisplayEntryGroupKey(first)}`,
      kind: "actions",
      entries: pendingActions,
      overviewEntries: [...pendingActions],
    });
    pendingActions = [];
  }

  for (const entry of entries) {
    const kind = entry.entry.message.role === "user" ? "user"
      : entry.markerKind === "browser-complete" || entry.markerKind === "git-action" ? "status"
      : isAgentResponseEntry(entry) ? "response" : undefined;
    if (!kind) {
      pendingActions.push(entry);
      continue;
    }
    flushActions();
    groups.push({
      id: `${kind}:${visualWorkDisplayEntryGroupKey(entry)}`,
      kind,
      entries: [entry],
      overviewEntries: [entry],
    });
  }
  flushActions();
  const visibleEntries = new Set(entries);
  for (const hiddenEntry of allEntries) {
    if (visibleEntries.has(hiddenEntry) || !tokenUsageFromEntry(hiddenEntry)) {
      continue;
    }
    let target = groups[0];
    for (const group of groups) {
      const lastIndex = group.entries.at(-1)?.entry.messageIndex ?? -Infinity;
      if (lastIndex <= hiddenEntry.entry.messageIndex) target = group;
    }
    if (!target) continue;
    target.overviewEntries.push(hiddenEntry);
    target.overviewEntries.sort(
      (a, b) => a.entry.messageIndex - b.entry.messageIndex,
    );
  }
  workDetailGroupsCache.set(entries, { allEntries, groups });
  return groups;
}

export function visualWorkAutoOpenActionGroupId<
  T extends VisualWorkDisplayEntryLike,
>(
  groups: readonly VisualWorkDetailGroup<T>[],
  autoOpen: boolean,
): string | undefined {
  if (!autoOpen) return undefined;
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index];
    if (group?.kind === "actions") return group.id;
  }
  return undefined;
}
