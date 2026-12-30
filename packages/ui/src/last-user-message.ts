import {
  claudePromptExcerpt,
  CODEX_BROWSER_COMPLETION_MARKER,
  codexGitActivityLabel,
  codexStreamingActivityBlocks,
  isVisualObservedProcessOutput,
  visualPathPreviewTargets,
  visualSnapshotUidLabelsFromToolResult,
  visualToolIsTestCommand,
  visualToolResultProcessSessionId,
  type ContextCompactionDetails,
  type VisualFileEdit,
  type VisualFileEditSummary,
  type VisualObservedProcessOutput,
  type VisualToolPreviewContext,
  type VisualToolPreviewPart,
} from "@treetop/nicifier";

export {
  cleanVisualToolResultText,
  shouldShowLiveToolTimer,
  shouldShowLiveWorkTimer,
  visualFileEditCountBadge,
  visualFileEditSummaryForBlock,
  visualFileEditTotals,
  visualObservedProcessOutput,
  visualPathPreviewTargets,
  visualToolApprovalBadge,
  visualToolCallPayloadLanguage,
  visualToolCallPayloadText,
  visualToolCanStillRun,
  visualToolCommandResultBadges,
  visualToolCommandNicifierCoverage,
  visualToolConfigAssignments,
  visualToolConfigSummaryLabel,
  visualToolConfigTooltipText,
  visualToolEnvAssignments,
  visualToolEnvSummaryLabel,
  visualToolEnvTooltipText,
  visualToolExecutionLayers,
  visualToolFetchResultBadges,
  visualToolIconNameForPreview,
  visualToolInlineScript,
  visualToolInlineScriptLanguageLabel,
  visualToolInlineScriptPreviewText,
  visualToolLauncherLabel,
  visualToolMediaBlocks,
  visualToolPreviewParts,
  visualToolPreviewText,
  visualToolReadResultPreview,
  visualToolRemoteHostLabel,
  visualWorkAutoOpenActionGroupId,
  visualWorkDetailEntries,
  visualWorkDetailGroups,
  visualWorkOverview,
  visualSnapshotUidLabelsFromToolResult,
  visualToolTestResultBadges,
  type VisualToolPreviewContext,
  type VisualObservedProcessOutput,
  type VisualToolApprovalBadge,
  type VisualToolConfigAssignment,
  type VisualToolEnvAssignment,
  type VisualToolExecutionLayer,
  type VisualToolInlineScript,
  type VisualToolPreviewPart,
  type VisualToolResultBadge,
  type VisualToolContentPreview,
  type VisualWorkArtifact,
  type VisualWorkArtifactChange,
  type VisualWorkOverview,
  type VisualWorkTimeOverview,
} from "@treetop/nicifier";

export interface MessageBlock {
  type: string;
  text?: string;
  title?: string;
  questionId?: string;
  questionSecret?: boolean;
  questionOptions?: readonly { label: string; description?: string }[];
  streaming?: boolean;
  toolUseId?: string;
  toolName?: string;
  toolInput?: unknown;
  toolInvocations?: readonly {
    toolName: string;
    toolInput: unknown;
    observedFileEdits?: readonly import("@treetop/nicifier").VisualFileEdit[];
  }[];
  observedFileEdits?: readonly import("@treetop/nicifier").VisualFileEdit[];
  approvalPolicy?: string;
  approvalDecision?: string;
  sandboxPolicy?: string;
  explanation?: string;
  planItems?: VisualPlanItem[];
  goalObjective?: string;
  goalStatus?: string;
  goalTokensUsed?: number;
  goalTimeUsedSeconds?: number;
  goalUpdatedAt?: number;
  goalThreadId?: string;
  contextCategory?: string;
  contextCharacters?: number;
  compaction?: ContextCompactionDetails;
  subagentId?: string;
  subagentNickname?: string;
  subagentIsParent?: boolean;
  subagentAction?: "spawn" | "wait" | "notification";
  subagentStatus?: "running" | "completed" | "failed" | "unknown";
  subagentType?: string;
  subagentModel?: string;
  subagentEffort?: string;
  subagentMessage?: string;
  subagentResult?: string;
}

export interface VisualMediaBlock extends MessageBlock {
  type: "media";
  mediaKind: "image" | "file" | "artifact";
  path?: string;
  url?: string;
  title?: string;
  alt?: string;
  mimeType?: string;
}

export function visualMediaPathTarget(
  block: MessageBlock,
): Extract<VisualToolPreviewPart, { kind: "path" }> | undefined {
  if (block.type !== "media") return undefined;
  const media = block as VisualMediaBlock;
  if (!media.path) return undefined;
  return visualPathPreviewTargets([media.path])[0];
}

export type VisualPlanStatus = "pending" | "in_progress" | "completed" | string;

export interface VisualPlanItem {
  step: string;
  status: VisualPlanStatus;
}

export interface VisualPlan {
  explanation?: string;
  items: VisualPlanItem[];
  completed: number;
  total: number;
  inProgress: number;
}

export interface VisualGoal {
  objective: string;
  status: string;
  tokensUsed?: number;
  timeUsedSeconds?: number;
  updatedAt?: number;
  threadId?: string;
}

export interface TokenUsage {
  input: number;
  cachedInput: number;
  cacheWriteInput: number;
  cacheWriteInput1h?: number;
  output: number;
  reasoningOutput: number;
  total: number;
}

export interface Message<B extends MessageBlock = MessageBlock> {
  role: string;
  blocks: B[];
  timestamp?: string;
  id?: string;
  tokensUsed?: number;
  tokenUsage?: TokenUsage;
  model?: string;
  turnId?: string;
  intent?: "steer";
  optimisticAfterMessageId?: string;
  optimisticAfterMessageIndex?: number;
}

/** Questions are actionable only while they remain after the latest user
 * message. This keeps historical questions browseable in the transcript
 * without resurrecting them as pending composer interactions after reload. */
export function visualPendingQuestions<
  B extends MessageBlock,
  M extends Message<B>,
>(messages: readonly M[], answeredIds: ReadonlySet<string>): B[] {
  let latestUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      latestUserIndex = index;
      break;
    }
  }

  const seenIds = new Set<string>();
  const pending: B[] = [];
  for (let index = latestUserIndex + 1; index < messages.length; index += 1) {
    for (const block of messages[index]?.blocks ?? []) {
      if (block.type !== "question") continue;
      const id = block.questionId;
      if (id && (answeredIds.has(id) || seenIds.has(id))) continue;
      if (id) seenIds.add(id);
      pending.push(block);
    }
  }
  return pending;
}

/** Latest real conversation timestamp, excluding empty accounting/replay rows. */
export function latestSessionMessageActivityIso(
  messages: readonly Message[],
  indexedLastMessageIso?: string,
): string | undefined {
  let latest = indexedLastMessageIso;
  let latestMs = latest ? Date.parse(latest) : Number.NEGATIVE_INFINITY;
  if (!Number.isFinite(latestMs)) {
    latest = undefined;
    latestMs = Number.NEGATIVE_INFINITY;
  }
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (message.blocks.length === 0) continue;
    const timestamp = message.timestamp;
    if (!timestamp) continue;
    const timestampMs = Date.parse(timestamp);
    if (Number.isFinite(timestampMs) && timestampMs > latestMs) {
      latest = timestamp;
      latestMs = timestampMs;
    }
  }
  return latest;
}

// Keep one checkpoint just behind the mutable tail. Arrays and changed rows
// are replaced by the stream patchers. Always verify the prefix by identity:
// replay seeks, history prepends and canonical corrections can change any row.
function createMessageCheckpoint<T>(summarize: (messages: readonly Message[], previous: T | undefined, history: readonly Message[]) => T) {
  let previous: readonly Message[] = [];
  let length = 0;
  let summary: T | undefined;
  return (messages: readonly Message[]): T => {
    let shared = 0;
    const limit = Math.min(length, messages.length);
    while (shared < limit && messages[shared] === previous[shared]) shared++;
    if (shared !== length) {
      length = 0;
      summary = undefined;
    }
    const boundary = Math.max(0, Math.floor((messages.length - 1) / 128) * 128);
    if (boundary > length) {
      summary = summarize(messages.slice(length, boundary), summary, messages);
      length = boundary;
    }
    previous = messages;
    return summarize(messages.slice(length), summary, messages);
  };
}

export function createSessionActivityTracker() {
  const track = createMessageCheckpoint<{ sampled: number; latest?: string; latestConversationMs: number }>((messages, prefix) => {
    let sampled = prefix?.sampled ?? 0;
    let latest = prefix?.latest;
    let latestMs = latest ? Date.parse(latest) : -Infinity;
    let latestConversationMs = prefix?.latestConversationMs ?? -Infinity;
    for (const message of messages) {
      if (message.role !== "user" && message.role !== "assistant") continue;
      // Summary freshness considers even empty assistant records. The
      // activity indicator excludes them and also accepts an indexed time.
      const ms = message.timestamp ? Date.parse(message.timestamp) : NaN;
      if (ms > latestConversationMs) latestConversationMs = ms;
      if (ms > latestMs && message.blocks.length) {
        latestMs = ms;
        latest = message.timestamp;
      }
      if (message.blocks.some(block =>
        (block.type === "text" || block.type === "marker") && block.text?.trim()
      )) sampled++;
    }
    return { sampled, latest, latestConversationMs };
  });
  return (messages: readonly Message[], indexed?: string) => {
    const { sampled, latest, latestConversationMs } = track(messages);
    const indexedMs = indexed ? Date.parse(indexed) : NaN;
    return {
      sampled,
      latestConversationMs,
      latest: Number.isFinite(indexedMs) && (!latest || indexedMs >= Date.parse(latest)) ? indexed : latest,
    };
  };
}

export function createVisualMessageTracker() {
  const track = createMessageCheckpoint<{
    turns: number[];
    turn: number;
    goals: Message[];
    plan?: VisualPlan;
  }>((messages, prefix) => {
    const turns = prefix?.turns.slice() ?? [];
    let turn = prefix?.turn ?? -1;
    const goals = prefix?.goals.slice() ?? [];
    for (const message of messages) {
      if (message.role === "user") turn++;
      turns.push(Math.max(0, turn));
      if (message.blocks.some(block => block.type === "goal")) goals.push(message);
    }
    return { turns, turn, goals, plan: latestVisualPlan(messages) ?? prefix?.plan };
  });
  return (messages: readonly Message[]) => {
    const { turns, goals, plan } = track(messages);
    return { turns, plan, goal: latestVisualGoal(goals) };
  };
}

export interface VisualWorkEntry<
  B extends MessageBlock = MessageBlock,
  M extends Message<B> = Message<B>,
> {
  message: M;
  blocks: B[];
  messageIndex: number;
}

export type VisualTranscriptItem<
  B extends MessageBlock = MessageBlock,
  M extends Message<B> = Message<B>,
> =
  | {
      kind: "message";
      message: M;
      blocks: B[];
      messageIndex: number;
    }
  | {
      kind: "marker";
      entry: VisualWorkEntry<B, M>;
      markerBlock: B;
      markerKind: VisualMarkerKind;
      markerLabel: string;
    }
  | {
      kind: "work";
      entries: VisualWorkEntry<B, M>[];
      startedAt?: string;
      endedAt?: string;
      open?: boolean;
      terminalMarkerKind?: VisualMarkerKind;
      terminalMarkerLabel?: string;
    };

export type VisualMarkerKind =
  | "complete"
  | "started"
  | "compacted"
  | "warning"
  | "failed"
  | "aborted"
  | "browser-complete"
  | "git-action"
  | "other";

export interface VisualWorkDisplayEntry<
  B extends MessageBlock = MessageBlock,
  M extends Message<B> = Message<B>,
> {
  kind: "entry" | "marker";
  entry: VisualWorkEntry<B, M>;
  pairedResults?: VisualWorkEntry<B, M>[];
  pairedResult?: VisualWorkEntry<B, M>;
  pairedMedia?: B[];
  pairedToolUse?: VisualWorkEntry<B, M>;
  pairedSubagent?: B;
  markerBlock?: B;
  markerKind?: VisualMarkerKind;
  markerLabel?: string;
  previewContext?: VisualToolPreviewContext;
}

export interface VisualWorkSummary {
  steps: number;
  compactions: number;
  warnings: number;
  steerings: number;
  subagents: number;
}

export function visualWorkCountLines(summary: VisualWorkSummary): { primary: string; secondary: string | undefined } {
  const { steps, compactions, warnings, steerings, subagents } = summary;
  let primary: string | undefined;
  const secondaryParts: string[] = [];
  if (
    steps > 0 ||
    (steerings === 0 && compactions === 0 && warnings === 0 && subagents === 0)
  ) {
    primary = `${steps} ${steps === 1 ? "step" : "steps"}`;
  }
  if (subagents > 0) {
    secondaryParts.push(
      `${subagents} ${subagents === 1 ? "subagent" : "subagents"}`,
    );
  }
  if (steerings > 0) {
    secondaryParts.push(
      `${steerings} ${steerings === 1 ? "steering" : "steerings"}`,
    );
  }
  if (compactions > 0) {
    secondaryParts.push(
      `${compactions} ${compactions === 1 ? "compaction" : "compactions"}`,
    );
  }
  if (warnings > 0) {
    secondaryParts.push(
      `${warnings} ${warnings === 1 ? "warning" : "warnings"}`,
    );
  }
  if (!primary) primary = secondaryParts.shift() ?? "";
  return {
    primary,
    secondary:
      secondaryParts.length > 0 ? secondaryParts.join(", ") : undefined,
  };
}

export interface VisualTranscriptDeltaPatch<
  B extends MessageBlock = MessageBlock,
> {
  id: string;
  role: string;
  type: string;
  delta: string;
  blockFields?: Partial<B>;
  timestamp?: string;
  turnId?: string;
  maxTextChars?: number;
}

const VISUAL_DELTA_TRUNCATION_MARKER =
  "\n[… output truncated for display; full output remains in the session …]\n";

function boundedVisualDeltaText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  if (maxChars <= VISUAL_DELTA_TRUNCATION_MARKER.length) {
    return text.slice(-maxChars);
  }
  const available = maxChars - VISUAL_DELTA_TRUNCATION_MARKER.length;
  const headChars = Math.floor(available / 4);
  const tailChars = available - headChars;
  return (
    text.slice(0, headChars) +
    VISUAL_DELTA_TRUNCATION_MARKER +
    text.slice(-tailChars)
  );
}

export type { VisualFileEdit, VisualFileEditSummary } from "@treetop/nicifier";

export type VisualFileEditPreview =
  | { kind: "file"; file: VisualFileEdit }
  | { kind: "tree"; summary: VisualFileEditSummary };

export function visualFileEditPreview(
  summary: VisualFileEditSummary,
): VisualFileEditPreview | undefined {
  if (summary.files.length === 0) return undefined;
  if (summary.files.length === 1) {
    return { kind: "file", file: summary.files[0]! };
  }
  return { kind: "tree", summary };
}

export interface VisualSubagentMeta {
  id?: string;
  nickname?: string;
  isParent?: boolean;
  action: "spawn" | "wait" | "notification";
  status: "running" | "completed" | "failed" | "unknown";
  type?: string;
  model?: string;
  effort?: string;
  task?: string;
  taskEncrypted?: boolean;
  result?: string;
}

function recordFromUnknown(
  value: unknown,
): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringFromUnknown(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function visibleSubagentText(value: unknown): string | undefined {
  const text = stringFromUnknown(value);
  if (!text) return undefined;
  if (/^gAAAAA[A-Za-z0-9_-]{80,}={0,2}$/.test(text)) return undefined;
  return text;
}

function encryptedSubagentTask(value: unknown): { taskEncrypted: true } | {} {
  return stringFromUnknown(value) && !visibleSubagentText(value) ? { taskEncrypted: true } : {};
}

function normalizedSubagentToolName(
  toolName: string | undefined,
): "spawn_agent" | "wait_agent" | undefined {
  const normalized = (toolName ?? "").toLowerCase();
  if (normalized.split(/[.:/]/).includes("spawn_agent")) return "spawn_agent";
  if (normalized.split(/[.:/]/).includes("wait_agent")) return "wait_agent";
  if (normalized.endsWith("spawn_agent")) return "spawn_agent";
  if (normalized.endsWith("wait_agent")) return "wait_agent";
  return undefined;
}

export function visualSubagentMetaFromBlocks(
  toolUseBlock: MessageBlock | undefined,
  resultBlock?: MessageBlock | undefined,
  activityBlock?: MessageBlock | undefined,
): VisualSubagentMeta | undefined {
  const activity = visualSubagentMetaFromBlock(activityBlock);
  const direct =
    visualSubagentMetaFromToolResult(toolUseBlock, resultBlock) ??
    visualSubagentMetaFromBlock(resultBlock) ??
    visualSubagentMetaFromBlock(toolUseBlock) ??
    activity;
  if (!direct) return undefined;
  const input = recordFromUnknown(toolUseBlock?.toolInput);
  return {
    ...direct,
    id: direct.id ?? activity?.id,
    status: activity && activity.status !== "unknown" ? activity.status : direct.status,
    result: activity?.result ?? direct.result,
    ...(direct.isParent || activity?.isParent ? { isParent: true } : {}),
    nickname:
      direct.nickname ??
      activity?.nickname ??
      stringFromUnknown(input?.task_name) ??
      stringFromUnknown(input?.target),
    type: direct.type ?? activity?.type ?? stringFromUnknown(input?.agent_type),
    model: activity?.model ?? direct.model ?? stringFromUnknown(input?.model),
    effort:
      activity?.effort ??
      direct.effort ??
      stringFromUnknown(input?.reasoning_effort),
    task: visibleSubagentText(direct.task ?? input?.message),
    ...encryptedSubagentTask(input?.message),
  };
}

function visualSubagentMetaFromToolResult(
  toolUseBlock: MessageBlock | undefined,
  resultBlock: MessageBlock | undefined,
): VisualSubagentMeta | undefined {
  const toolName = normalizedSubagentToolName(
    toolUseBlock?.toolName ?? resultBlock?.toolName,
  );
  if (
    resultBlock?.type !== "tool_result" ||
    !toolName ||
    typeof resultBlock.text !== "string"
  ) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(resultBlock.text);
  } catch {
    return undefined;
  }
  const record = recordFromUnknown(parsed);
  if (!record) return undefined;
  if (toolName === "spawn_agent") {
    return {
      id: stringFromUnknown(record.agent_id),
      nickname: stringFromUnknown(record.nickname),
      action: "spawn",
      status: "running",
    };
  }
  const status = recordFromUnknown(record.status);
  if (!status) {
    return undefined;
  }
  const entries = Object.entries(status);
  if (entries.length !== 1) {
    return undefined;
  }
  const [id, rawState] = entries[0]!;
  const state = recordFromUnknown(rawState);
  const completed = state ? stringFromUnknown(state.completed) : undefined;
  const failed = state
    ? (stringFromUnknown(state.failed) ?? stringFromUnknown(state.error))
    : undefined;
  return {
    id,
    action: "wait",
    status: completed ? "completed" : failed ? "failed" : "unknown",
    result: completed ?? failed ?? resultBlock.text,
  };
}

export function visualSubagentMetaFromBlock(
  block: MessageBlock | undefined,
): VisualSubagentMeta | undefined {
  if (!block) return undefined;
  if (block.type === "subagent") {
    return {
      id: block.subagentId,
      nickname: block.subagentNickname,
      ...(block.subagentIsParent ? { isParent: true } : {}),
      action: block.subagentAction ?? "notification",
      status: block.subagentStatus ?? "unknown",
      type: block.subagentType,
      model: block.subagentModel,
      effort: block.subagentEffort,
      task: visibleSubagentText(block.subagentMessage),
      ...encryptedSubagentTask(block.subagentMessage),
      result: block.subagentResult ?? (block.subagentMessage ? undefined : block.text),
    };
  }
  const toolName = normalizedSubagentToolName(block.toolName);
  if (!toolName) {
    return undefined;
  }
  const input = recordFromUnknown(block.toolInput);
  const targets = Array.isArray(input?.targets)
    ? input.targets.filter(
        (target): target is string => typeof target === "string",
      )
    : [];
  const id = block.subagentId ?? stringFromUnknown(input?.agent_id) ?? targets[0];
  if (toolName === "wait_agent" && !id) return undefined;
  return {
    id,
    nickname:
      block.subagentNickname ??
      (toolName === "spawn_agent"
        ? stringFromUnknown(input?.task_name)
        : undefined),
    action:
      block.subagentAction ?? (toolName === "spawn_agent" ? "spawn" : "wait"),
    status:
      block.subagentStatus ??
      (toolName === "spawn_agent" ? "running" : "unknown"),
    type: block.subagentType ?? stringFromUnknown(input?.agent_type),
    model: block.subagentModel ?? stringFromUnknown(input?.model),
    effort: block.subagentEffort ?? stringFromUnknown(input?.reasoning_effort),
    task: visibleSubagentText(block.subagentMessage ?? input?.message),
    ...encryptedSubagentTask(block.subagentMessage ?? input?.message),
    result: block.subagentResult,
  };
}

/** Merge subagent lifecycle/tool rows by the stable child thread id. Activity
 * rows can carry the id for an earlier collaboration tool through toolUseId. */
export function visualWorkSubagents<
  B extends MessageBlock,
  M extends Message<B>,
>(entries: readonly VisualWorkDisplayEntry<B, M>[]): VisualSubagentMeta[] {
  const subagentIdByToolUseId = new Map<string, string>();
  const blocksFor = (entry: VisualWorkDisplayEntry<B, M>): B[] => [
    ...entry.entry.blocks,
    ...(entry.pairedToolUse?.blocks ?? []),
    ...(entry.pairedResult?.blocks ?? []),
    ...(entry.pairedSubagent ? [entry.pairedSubagent] : []),
  ];
  for (const entry of entries) {
    for (const block of blocksFor(entry)) {
      const meta = visualSubagentMetaFromBlock(block);
      if (meta?.id && block.toolUseId) {
        subagentIdByToolUseId.set(block.toolUseId, meta.id);
      }
    }
  }

  const byKey = new Map<string, VisualSubagentMeta>();
  for (const displayEntry of entries) {
    if (displayEntry.kind !== "entry") continue;
    const toolUse = blocksFor(displayEntry).find(
      (block) => block.type === "tool_use",
    );
    const result = blocksFor(displayEntry).find(
      (block) => block.type === "tool_result",
    );
    const directBlock = blocksFor(displayEntry).find(
      (block) => block.type === "subagent",
    );
    const meta =
      visualSubagentMetaFromBlocks(toolUse, result, directBlock) ??
      visualSubagentMetaFromBlock(directBlock);
    if (!meta || meta.isParent) continue;
    const toolUseId =
      toolUse?.toolUseId ?? result?.toolUseId ?? directBlock?.toolUseId;
    const id =
      meta.id ??
      (toolUseId ? subagentIdByToolUseId.get(toolUseId) : undefined);
    const key = id ?? `${meta.action}:${visualSubagentLabel(meta)}`;
    const existing = byKey.get(key);
    byKey.set(key, {
      ...existing,
      ...meta,
      ...(id ? { id } : {}),
      status: meta.status === "unknown" ? existing?.status ?? meta.status : meta.status,
      nickname: existing?.nickname ?? meta.nickname,
      type: existing?.type ?? meta.type,
      model: meta.model ?? existing?.model,
      effort: meta.effort ?? existing?.effort,
      task: existing?.task ?? meta.task,
      result: meta.result ?? existing?.result,
    });
  }
  return [...byKey.values()];
}

/** Current child-agent roster for a rendered transcript window. Each child is
 * represented once, with its latest lifecycle state and richest known spawn /
 * completion metadata. */
export function visualTranscriptSubagents<
  B extends MessageBlock,
  M extends Message<B>,
>(items: readonly VisualTranscriptItem<B, M>[]): VisualSubagentMeta[] {
  const byKey = new Map<string, VisualSubagentMeta>();
  for (const item of items) {
    if (item.kind !== "work") continue;
    let workSubagents = visualTranscriptSubagentWorkCache.get(item);
    if (!workSubagents) {
      workSubagents = visualWorkSubagents(
        buildVisualWorkDisplayEntries(item.entries),
      );
      visualTranscriptSubagentWorkCache.set(item, workSubagents);
    }
    for (const meta of workSubagents) {
      const key = meta.id ?? `${meta.action}:${visualSubagentLabel(meta)}`;
      const existing = byKey.get(key);
      byKey.set(key, {
        ...existing,
        ...meta,
        status: meta.status === "unknown" ? existing?.status ?? meta.status : meta.status,
        nickname: existing?.nickname ?? meta.nickname,
        type: existing?.type ?? meta.type,
        model: meta.model ?? existing?.model,
        effort: meta.effort ?? existing?.effort,
        task: existing?.task ?? meta.task,
        result: meta.result ?? existing?.result,
      });
    }
  }
  return [...byKey.values()];
}

const visualTranscriptSubagentWorkCache = new WeakMap<
  object,
  VisualSubagentMeta[]
>();

/** The roster belongs to the session, not its virtual render window. Only
 * collaboration rows enter visual grouping; ordinary streamed text keeps the
 * previous roster identity and never rebuilds offscreen transcript work.
 * Like the visual grouping caches, this consumes immutable message snapshots:
 * live upserts, delta patches, and transcript patches replace changed messages. */
export function createVisualSubagentTracker() {
  let previous: readonly Message[] = [];
  let roster: VisualSubagentMeta[] = [];
  const classifications = new WeakMap<Message, { relevant: boolean; callIds: string[]; pairedIds: string[] }>();
  function classify(message: Message) {
    let classification = classifications.get(message);
    if (!classification) {
      classification = { relevant: false, callIds: [], pairedIds: [] };
      for (const block of message.blocks) {
        if (block.type === "subagent" || normalizedSubagentToolName(block.toolName)) {
          classification.relevant = true;
          if (block.toolUseId) classification.callIds.push(block.toolUseId);
        } else if (block.toolUseId) {
          classification.pairedIds.push(block.toolUseId);
        }
      }
      classifications.set(message, classification);
    }
    return classification;
  }
  const track = createMessageCheckpoint<{ callIds: Set<string>; relevant: Message[]; length: number }>((messages, prefix, history) => {
    const callIds = new Set(prefix?.callIds);
    for (const message of messages) {
      for (const id of classify(message).callIds) callIds.add(id);
    }
    // A later tool declaration can identify an earlier orphan result.
    const length = (prefix?.length ?? 0) + messages.length;
    const reuse = prefix && prefix.callIds.size === callIds.size;
    const candidates = prefix && !reuse ? history.slice(0, length) : messages;
    const relevant = candidates.filter((message) => {
      const classification = classify(message);
      return classification.relevant || classification.pairedIds.some((id) => callIds.has(id));
    });
    return { callIds, length, relevant: reuse ? prefix.relevant.concat(relevant) : relevant };
  });
  return (messages: readonly Message[]): VisualSubagentMeta[] => {
    const { relevant } = track(messages);
    if (relevant.length === previous.length && relevant.every((message, index) => message === previous[index])) return roster;
    previous = relevant;
    roster = visualWorkSubagents(buildVisualWorkDisplayEntries(relevant.flatMap((message, messageIndex) => {
      const subagents = message.blocks.filter((block) => block.type === "subagent");
      return subagents.length > 1
        ? subagents.map((block) => ({ message, messageIndex, blocks: [block] }))
        : [{ message, messageIndex, blocks: message.blocks }];
    })));
    return roster;
  };
}

export function visualSubagentLabel(meta: VisualSubagentMeta): string {
  return (
    meta.nickname || meta.type || (meta.id ? meta.id.slice(0, 8) : "agent")
  );
}

export function visualPlanFromPayload(input: unknown): VisualPlan | undefined {
  if (!input || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  const rawItems = Array.isArray(record.plan)
    ? record.plan
    : Array.isArray(record.planItems)
      ? record.planItems
      : Array.isArray(record.items)
        ? record.items
        : undefined;
  if (!rawItems) return undefined;
  const items = rawItems
    .map((item): VisualPlanItem | null => {
      if (!item || typeof item !== "object") return null;
      const row = item as Record<string, unknown>;
      const step = typeof row.step === "string" ? row.step.trim() : "";
      if (!step) return null;
      const status =
        typeof row.status === "string" && row.status.trim()
          ? row.status.trim()
          : "pending";
      return { step, status };
    })
    .filter((item): item is VisualPlanItem => item !== null);
  if (items.length === 0) return undefined;
  const explanation =
    typeof record.explanation === "string" && record.explanation.trim()
      ? record.explanation.trim()
      : undefined;
  const completed = items.filter((item) => item.status === "completed").length;
  const inProgress = items.filter(
    (item) => item.status === "in_progress",
  ).length;
  return {
    explanation,
    items,
    completed,
    total: items.length,
    inProgress,
  };
}

export function visualPlanFromBlock(
  block: MessageBlock | undefined,
): VisualPlan | undefined {
  if (!block) return undefined;
  if (block.type === "plan") {
    return visualPlanFromPayload({
      explanation: block.explanation,
      planItems: block.planItems,
    });
  }
  return undefined;
}

export function latestVisualPlan(
  messages: readonly Message[],
): VisualPlan | undefined {
  for (
    let messageIndex = messages.length - 1;
    messageIndex >= 0;
    messageIndex -= 1
  ) {
    const message = messages[messageIndex];
    if (!message) continue;
    for (
      let blockIndex = message.blocks.length - 1;
      blockIndex >= 0;
      blockIndex -= 1
    ) {
      const plan = visualPlanFromBlock(message.blocks[blockIndex]);
      if (plan) return plan;
    }
  }
  return undefined;
}

export function latestVisualGoal(
  messages: readonly Message[],
): VisualGoal | undefined {
  let objective: string | undefined;
  let status: string | undefined;
  let tokensUsed: number | undefined;
  let timeUsedSeconds: number | undefined;
  let updatedAt: number | undefined;
  let threadId: string | undefined;
  for (
    let messageIndex = messages.length - 1;
    messageIndex >= 0;
    messageIndex -= 1
  ) {
    const message = messages[messageIndex];
    if (!message) continue;
    for (
      let blockIndex = message.blocks.length - 1;
      blockIndex >= 0;
      blockIndex -= 1
    ) {
      const block = message.blocks[blockIndex];
      if (!block || block.type !== "goal") continue;
      objective ??= block.goalObjective?.trim() || undefined;
      status ??= block.goalStatus?.trim() || undefined;
      tokensUsed ??= block.goalTokensUsed;
      timeUsedSeconds ??= block.goalTimeUsedSeconds;
      updatedAt ??= block.goalUpdatedAt;
      threadId ??= block.goalThreadId;
      if (objective && status) {
        return {
          objective,
          status,
          tokensUsed,
          timeUsedSeconds,
          updatedAt,
          threadId,
        };
      }
    }
  }
  if (!objective && !status) return undefined;
  return {
    objective: objective ?? "Active thread goal",
    status: status ?? "active",
    tokensUsed,
    timeUsedSeconds,
    updatedAt,
    threadId,
  };
}

const BURST_GAP_MS = 30_000;

function isInternalUserMessageText(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed.startsWith("<turn_aborted>") ||
    /^<send_user_message_question_reply(?:\s|>)/.test(trimmed)
  );
}

export function extractUserText(m: Message): string {
  const text = (m.blocks ?? [])
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text!)
    .join("\n")
    .trim();
  return isInternalUserMessageText(text) ? "" : text;
}

/** A plain text excerpt for rows moving through the dashboard. Never
 * project a full turn or render Markdown just to paint a passing row. */
export function sessionScrollPreview(messages: readonly Message[], indexedPrompt?: string) {
  function excerpt(raw: string, user: boolean): string {
    const clipped = raw.length > 600;
    const prefix = clipped ? raw.slice(0, 599) : raw;
    if (user && isInternalUserMessageText(prefix)) return "";
    const text = user ? cleanVisualUserText(claudePromptExcerpt(prefix)) : prefix.trim();
    return text && clipped ? text + "…" : text;
  }
  let reply = "";
  for (let i = messages.length - 1; i >= Math.max(0, messages.length - 24); i--) {
    const message = messages[i]!;
    if (message.role !== "user" && (reply || message.role !== "assistant")) continue;
    const user = message.role === "user";
    for (const block of message.blocks) {
      if (block.type !== "text" || !block.text) continue;
      const text = excerpt(block.text, user);
      if (!text) continue;
      if (user) return { prompt: text, reply };
      reply = text;
      break;
    }
  }
  return { prompt: excerpt(indexedPrompt ?? "", true), reply };
}

export function lastUserMessageBurst(msgs: Message[]): string | undefined {
  if (!msgs || msgs.length === 0) return undefined;
  const collected: string[] = [];
  let prevTs: number | null = null;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m || m.role !== "user") continue;
    const text = extractUserText(m);
    if (text.length === 0) continue;
    const tsRaw = m.timestamp ? Date.parse(m.timestamp) : NaN;
    const ts = Number.isNaN(tsRaw) ? null : tsRaw;
    if (collected.length > 0 && prevTs !== null && ts !== null) {
      if (prevTs - ts > BURST_GAP_MS) break;
    }
    collected.unshift(text);
    if (ts !== null) prevTs = ts;
  }
  if (collected.length === 0) return undefined;
  return collected.join("\n");
}

export function lastUserMessageWithContext(
  msgs: Message[],
  burst: string | undefined,
): string | undefined {
  if (!burst) return undefined;
  if (burst.length >= 10 && burst.includes(" ")) return burst;
  if (!msgs) return burst;
  let pastBurst = false;
  let prevTs: number | null = null;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m || m.role !== "user") continue;
    const text = extractUserText(m);
    if (text.length === 0) continue;
    const tsRaw = m.timestamp ? Date.parse(m.timestamp) : NaN;
    const ts = Number.isNaN(tsRaw) ? null : tsRaw;
    if (!pastBurst) {
      if (prevTs !== null && ts !== null && prevTs - ts > BURST_GAP_MS) {
        pastBurst = true;
      } else {
        if (ts !== null) prevTs = ts;
        continue;
      }
    }
    if (pastBurst) return `${text}\n[…]\n${burst}`;
  }
  return burst;
}

const CODEX_IMAGE_ENVELOPE_RE = /<image\b[^>]*>\s*/gi;
const CODEX_REQUEST_BODY_RE = /(?:^|\n)## My request for Codex:\s*\n?/;
const CODEX_FILE_MENTION_IMAGE_RE =
  /(?:^|\n)(?:##\s*)?([^\n:]+?\.(?:png|jpe?g|webp|gif)):\s*\n?([^\n]+\.(?:png|jpe?g|webp|gif))/gi;

function codexImageEnvelopeAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe =
    /([A-Za-z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\[[^\]]+\]|[^\s>]+))/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(raw)) !== null) {
    attrs[(match[1] ?? "").toLowerCase()] =
      match[2] ?? match[3] ?? match[4] ?? "";
  }
  return attrs;
}

function codexImageEnvelopeLabel(rawName: string | undefined): string {
  const trimmed = rawName?.trim() ?? "";
  if (!trimmed) return "Image";
  const bracketed = trimmed.match(/^\[(.+)\]$/);
  return bracketed?.[1]?.trim() || trimmed;
}

export function cleanVisualUserText(text: string | undefined): string {
  if (!text) return "";
  const requestMatch = text.match(CODEX_REQUEST_BODY_RE);
  const requestText =
    requestMatch?.index !== undefined
      ? text.slice(requestMatch.index + requestMatch[0].length)
      : text;
  return requestText
    .replace(CODEX_IMAGE_ENVELOPE_RE, "")
    .replace(/\s*\[Image\s+#\d+\]\s*/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export interface VisualUserImageAttachment {
  label: string;
  path: string;
}

export function visualUserImageAttachments(
  text: string | undefined,
): VisualUserImageAttachment[] {
  if (!text) return [];
  const attachments = Array.from(
    text.matchAll(CODEX_IMAGE_ENVELOPE_RE),
    (match) => {
      const attrs = codexImageEnvelopeAttrs(match[0] ?? "");
      return {
        label: codexImageEnvelopeLabel(attrs.name),
        path: attrs.path ?? attrs.file_path ?? attrs.src ?? attrs.url ?? "",
      };
    },
  ).filter((attachment) => attachment.path.trim().length > 0);
  for (const match of text.matchAll(CODEX_FILE_MENTION_IMAGE_RE)) {
    const label = match[1]?.trim() || "Image";
    const path = match[2]?.trim() || "";
    if (path) attachments.push({ label, path });
  }
  const seen = new Set<string>();
  return attachments.filter((attachment) => {
    const key = attachment.path.trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function formatVisualWorkDuration(
  startedAt: string | undefined,
  endedAt: string | undefined,
): string | undefined {
  if (!startedAt || !endedAt) return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) {
    return undefined;
  }
  const totalSeconds = Math.max(0, Math.floor((end - start) / 1000));
  return formatVisualDurationSeconds(totalSeconds);
}

export function formatVisualDurationSeconds(
  totalSeconds: number,
): string | undefined {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return undefined;
  totalSeconds = Math.floor(totalSeconds);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (days > 0) {
    const parts = [`${days}d`];
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0) parts.push(`${minutes}m`);
    if (seconds > 0) parts.push(`${seconds}s`);
    return parts.join(" ");
  }
  if (hours > 0) {
    const parts = [`${hours}hr`];
    if (minutes > 0) parts.push(`${minutes}m`);
    if (seconds > 0) parts.push(`${seconds}s`);
    return parts.join(" ");
  }
  if (minutes > 0) {
    return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

/** Compact, provider-backed facts shown beside a context-compaction marker. */
export function visualCompactionDetails(block: MessageBlock): string[] {
  const details = block.compaction;
  if (!details) return [];
  const result: string[] = [];
  if (Number.isFinite(details.beforeTokens) && Number.isFinite(details.afterTokens)) {
    result.push(
      `${Math.round(details.beforeTokens!).toLocaleString()} → ${Math.round(details.afterTokens!).toLocaleString()} tok`,
    );
  }
  if (Number.isFinite(details.durationMs) && details.durationMs! >= 0) {
    const duration = formatVisualDurationSeconds(details.durationMs! / 1000);
    if (duration) result.push(duration);
  }
  return result;
}

export function visualToolWaitForDurationLabel(
  block: MessageBlock | undefined,
  startedAt: string | undefined,
  nowIso: string,
): string | undefined {
  if (!block || block.type !== "tool_use") return undefined;
  const toolName = (block.toolName ?? "").toLowerCase();
  if (toolName !== "wait_for" && !toolName.endsWith(".wait_for")) {
    return undefined;
  }
  const timeoutSeconds = waitForTimeoutSeconds(block.toolInput);
  if (timeoutSeconds === undefined) return undefined;
  if (!startedAt) return undefined;
  const start = Date.parse(startedAt);
  const now = Date.parse(nowIso);
  if (Number.isNaN(start) || Number.isNaN(now) || now < start) {
    return undefined;
  }
  const elapsedSeconds = Math.max(0, Math.floor((now - start) / 1000));
  const elapsed = formatVisualDurationSeconds(elapsedSeconds);
  if (!elapsed) return undefined;
  return `${elapsed} / ${formatWaitTimeoutSeconds(timeoutSeconds)}`;
}

function waitForTimeoutSeconds(input: unknown): number | undefined {
  if (!input || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>).timeout;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return value > 1000 ? Math.ceil(value / 1000) : Math.ceil(value);
}

function formatWaitTimeoutSeconds(seconds: number): string {
  return `${Math.max(1, Math.ceil(seconds))}s`;
}

function cleanThinkingTitle(text: string): string {
  const fragments = markdownTitleFragments(text);
  if (fragments) return fragments.join(", ");
  return text
    .trim()
    .replace(/^(?:\*\*|__)(.*?)(?:\*\*|__)$/s, "$1")
    .replace(/^(?:\*|_)(.*?)(?:\*|_)$/s, "$1")
    .trim();
}

function markdownTitleFragments(text: string): string[] | null {
  const lines = text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return null;
  const fragments: string[] = [];
  for (const line of lines) {
    const lineFragments = markdownTitleLineFragments(line);
    if (!lineFragments) return null;
    fragments.push(...lineFragments);
  }
  if (fragments.length < 2) return null;
  return fragments;
}

function markdownTitleLineFragments(text: string): string[] | null {
  const raw = text.trim();
  if (!raw) return null;
  const fragments: string[] = [];
  const pattern = /(\*\*|__)(.*?)\1/gs;
  let lastIndex = 0;
  for (const match of raw.matchAll(pattern)) {
    const between = raw.slice(lastIndex, match.index).trim();
    if (between) return null;
    const fragment = (match[2] ?? "").trim();
    if (fragment) fragments.push(fragment);
    lastIndex = (match.index ?? 0) + match[0].length;
  }
  if (raw.slice(lastIndex).trim()) return null;
  if (!fragments.length) return null;
  return fragments;
}

export function visualThinkingSummary(text: string | undefined): {
  title: string;
  body: string;
} {
  const raw = (text ?? "").replace(/\r\n/g, "\n").trim();
  const cleaned = raw.replace(/^thinking(?:\s*[:—–-]\s*|\s+)/i, "").trim();
  if (!cleaned) return { title: "", body: "" };
  const cleanedTitleFragments = markdownTitleFragments(cleaned);
  if (cleanedTitleFragments) {
    return { title: cleanedTitleFragments.join(", "), body: "" };
  }
  const [firstLine = "", ...rest] = cleaned.split("\n");
  const title = cleanThinkingTitle(firstLine);
  const body = rest.join("\n").trim();
  if (markdownTitleFragments(firstLine) && title) return { title, body };
  if (title && body && title.length <= 96) return { title, body };
  if (title && !body && title.length <= 96) return { title, body: "" };
  return { title: "", body: cleaned };
}

export function visualThinkingHasExpandableBody(
  text: string | undefined,
): boolean {
  return visualThinkingSummary(text).body.length > 0;
}

function hasBlockType(
  entry: VisualWorkEntry | undefined,
  type: string,
): boolean {
  return !!entry && entry.blocks.some((block) => block.type === type);
}

function blockToolUseIds(entry: VisualWorkEntry | undefined): string[] {
  if (!entry) return [];
  return entry.blocks
    .map((block) => block.toolUseId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

function firstToolUseName(
  entry: VisualWorkEntry | undefined,
): string | undefined {
  return entry?.blocks.find(
    (block) =>
      block.type === "tool_use" &&
      typeof block.toolName === "string" &&
      block.toolName.length > 0,
  )?.toolName;
}

function firstToolUseBlock(
  entry: VisualWorkEntry | undefined,
): MessageBlock | undefined {
  return entry?.blocks.find((block) => block.type === "tool_use");
}

function firstToolResultBlock(
  entry: VisualWorkEntry | undefined,
): MessageBlock | undefined {
  return entry?.blocks.find((block) => block.type === "tool_result");
}

export function visualObservedProcessOwnerToolUseBlock<
  B extends MessageBlock,
  M extends Message<B>,
>(
  entries: readonly VisualWorkDisplayEntry<B, M>[],
  observedProcessOutput: VisualObservedProcessOutput | undefined,
): B | undefined {
  const sessionId = observedProcessOutput?.processSessionId;
  if (sessionId === undefined) return undefined;
  for (const displayEntry of entries) {
    const resultBlock =
      firstToolResultBlock(displayEntry.pairedResult) ??
      firstToolResultBlock(displayEntry.entry);
    if (!resultBlock) continue;
    if (visualToolResultProcessSessionId(resultBlock) !== sessionId) continue;
    const toolUseBlock =
      firstToolUseBlock(displayEntry.entry) ??
      firstToolUseBlock(displayEntry.pairedToolUse);
    if (!toolUseBlock || !visualToolIsTestCommand(toolUseBlock)) continue;
    return toolUseBlock as B;
  }
  return undefined;
}

function isObservedProcessOutputPair(
  toolUseEntry: VisualWorkEntry | undefined,
  resultEntry: VisualWorkEntry | undefined,
): boolean {
  return isVisualObservedProcessOutput(
    firstToolUseBlock(toolUseEntry),
    firstToolResultBlock(resultEntry),
  );
}

const QUICK_TOOL_RESULT_COLLAPSE_MS = 1000;

function visualEntryTimestampMs(
  entry: VisualWorkEntry | undefined,
): number | undefined {
  const timestamp = entry?.message.timestamp;
  if (!timestamp) return undefined;
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function shouldCollapseToolResultPair(
  toolUseEntry: VisualWorkEntry | undefined,
  resultEntry: VisualWorkEntry | undefined,
  pairedByToolUseId: boolean,
  adjacent: boolean,
): boolean {
  if (isObservedProcessOutputPair(toolUseEntry, resultEntry)) return false;
  // Partial output updates its own tool call. An adjacent command result has
  // no intervening activity that needs a separate completion row for context.
  if (
    pairedByToolUseId &&
    (firstToolResultBlock(resultEntry)?.streaming ||
      (adjacent && firstToolUseName(toolUseEntry) === "exec_command"))
  ) {
    return true;
  }
  if (!pairedByToolUseId && !adjacent) return false;
  const startMs = visualEntryTimestampMs(toolUseEntry);
  const resultMs = visualEntryTimestampMs(resultEntry);
  if (startMs === undefined || resultMs === undefined) {
    return adjacent;
  }
  return Math.abs(resultMs - startMs) <= QUICK_TOOL_RESULT_COLLAPSE_MS;
}

function firstSubagentBlock<B extends MessageBlock>(
  entry: VisualWorkEntry<B> | undefined,
): B | undefined {
  return entry?.blocks.find((block) => block.type === "subagent");
}

function isSameSubagentCompletion(
  left: VisualSubagentMeta | undefined,
  right: VisualSubagentMeta | undefined,
): boolean {
  if (!left || !right) return false;
  if (left.action !== "wait" || right.action !== "notification") return false;
  if (left.status !== "completed" && left.status !== "failed") return false;
  if (right.status !== left.status) return false;
  if (left.id && right.id && left.id !== right.id) return false;
  if (left.result && right.result && left.result !== right.result) return false;
  return true;
}

function isRedundantSubagentNotification(
  toolUseEntry: VisualWorkEntry | undefined,
  resultEntry: VisualWorkEntry | undefined,
  notificationEntry: VisualWorkEntry | undefined,
): boolean {
  const resultMeta = visualSubagentMetaFromBlocks(
    firstToolUseBlock(toolUseEntry),
    firstToolResultBlock(resultEntry),
  );
  const notificationMeta = visualSubagentMetaFromBlock(
    firstSubagentBlock(notificationEntry),
  );
  return isSameSubagentCompletion(resultMeta, notificationMeta);
}

// Preserve block identity when a rebuilt projection fills in the tool name.
const namedToolResultBlocks = new WeakMap<MessageBlock, MessageBlock>();

function withToolResultName<B extends MessageBlock, M extends Message<B>>(
  entry: VisualWorkEntry<B, M>,
  toolName: string | undefined,
): VisualWorkEntry<B, M> {
  if (!toolName) return entry;
  if (
    !entry.blocks.some(
      (block) => block.type === "tool_result" && !block.toolName,
    )
  ) {
    return entry;
  }
  const blocks = entry.blocks.map((block) => {
    if (block.type !== "tool_result" || block.toolName) return block;
    const cached = namedToolResultBlocks.get(block);
    if (cached?.toolName === toolName) return cached as B;
    const named = { ...block, toolName };
    namedToolResultBlocks.set(block, named);
    return named;
  });
  return {
    ...entry,
    blocks,
    message: { ...entry.message, blocks },
  };
}

function visualMarkerBlock<B extends MessageBlock>(
  entry: VisualWorkEntry<B> | undefined,
): B | undefined {
  return entry?.blocks.length === 1 && entry.blocks[0]?.type === "marker"
    ? entry.blocks[0]
    : undefined;
}

export function visualMarkerLabel(text: string | undefined, title?: string): string {
  if (text === CODEX_BROWSER_COMPLETION_MARKER) return title || "Browser work completed";
  const gitActivity = codexGitActivityLabel(text);
  if (gitActivity) return gitActivity;
  const cleaned = (text ?? "").replace(/^\[|\]$/g, "").trim();
  if (/context window exceeded|context window full/i.test(cleaned)) {
    return "Context window full";
  }
  if (/(?:codex\s+)?turn failed/i.test(cleaned)) return "Turn failed";
  if (/(?:codex\s+)?task complete/i.test(cleaned)) return "Task complete";
  if (/(?:codex\s+)?task started/i.test(cleaned)) return "Task started";
  if (/(?:codex\s+)?context compacted/i.test(cleaned))
    return "Context compacted";
  if (/^(?:warning|retrying):/i.test(cleaned)) return cleaned;
  if (/(?:codex\s+)?turn aborted/i.test(cleaned)) return "Turn aborted";
  return cleaned || "Marker";
}

export function visualMarkerKind(text: string | undefined): VisualMarkerKind {
  if (text === CODEX_BROWSER_COMPLETION_MARKER) return "browser-complete";
  if (codexGitActivityLabel(text)) return "git-action";
  const cleaned = text ?? "";
  if (/context window exceeded|context window full/i.test(cleaned)) {
    return "failed";
  }
  if (/(?:codex\s+)?turn failed/i.test(cleaned)) return "failed";
  if (/(?:codex\s+)?task complete/i.test(cleaned)) return "complete";
  if (/(?:codex\s+)?task started/i.test(cleaned)) return "started";
  if (/(?:codex\s+)?context compacted/i.test(cleaned)) return "compacted";
  if (/\[(?:warning|retrying):/i.test(cleaned)) return "warning";
  if (/(?:codex\s+)?turn aborted/i.test(cleaned)) return "aborted";
  return "other";
}

function isTerminalVisualMarkerKind(
  kind: VisualMarkerKind | undefined,
): boolean {
  return kind === "complete" || kind === "aborted" || kind === "failed";
}

function isAssistantRoleLabelOnlyBlocks<B extends MessageBlock>(
  message: Message<B> | undefined,
  blocks: readonly B[],
): boolean {
  if (message?.role !== "assistant") return false;
  if (blocks.length === 0) return false;
  if (blocks.some((block) => block.type !== "text")) return false;
  const text = blocks
    .map((block) => block.text?.trim() ?? "")
    .filter(Boolean)
    .join("\n")
    .trim();
  return /^(codex|claude|ollama)$/i.test(text);
}

function isAssistantRoleLabelOnlyEntry<
  B extends MessageBlock,
  M extends Message<B>,
>(entry: VisualWorkEntry<B, M>): boolean {
  return isAssistantRoleLabelOnlyBlocks(entry.message, entry.blocks);
}

export function buildVisualWorkDisplayEntries<
  B extends MessageBlock,
  M extends Message<B>,
>(entries: readonly VisualWorkEntry<B, M>[]): VisualWorkDisplayEntry<B, M>[] {
  const toolUseByResult = new Map<number, VisualWorkEntry<B, M>>();
  const toolUseIndexByResult = new Map<number, number>();
  const resultsByToolUse = new Map<number, VisualWorkEntry<B, M>[]>();
  const mediaByToolUse = new Map<number, B[]>();
  const toolUseById = new Map<string, number>();
  const pairedToolUses = new Set<number>();
  const collapsedMediaIndexes = new Set<number>();
  const collapsedResultIndexes = new Set<number>();
  const collapsedSubagentNotificationIndexes = new Set<number>();
  const subagentActivityByToolUseIndex = new Map<number, B>();

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (hasBlockType(entry, "tool_use")) {
      for (const id of blockToolUseIds(entry)) {
        if (!toolUseById.has(id)) toolUseById.set(id, index);
      }
    }
    if (!hasBlockType(entry, "tool_result")) continue;

    let pairedToolUseIndex: number | undefined;
    let pairedByToolUseId = false;
    const resultToolUseIds = blockToolUseIds(entry);
    for (const id of resultToolUseIds) {
      const candidate = toolUseById.get(id);
      if (candidate !== undefined) {
        pairedToolUseIndex = candidate;
        pairedByToolUseId = true;
        break;
      }
    }
    if (resultToolUseIds.length === 0) {
      const adjacentCandidate = index - 1;
      if (
        hasBlockType(entries[adjacentCandidate], "tool_use") &&
        !pairedToolUses.has(adjacentCandidate)
      ) {
        pairedToolUseIndex = adjacentCandidate;
      }
    }
    if (pairedToolUseIndex === undefined) continue;

    toolUseByResult.set(index, entries[pairedToolUseIndex]!);
    toolUseIndexByResult.set(index, pairedToolUseIndex);
    const namedResult = withToolResultName(
      entry,
      firstToolUseName(entries[pairedToolUseIndex]),
    );
    const pairedResults = resultsByToolUse.get(pairedToolUseIndex) ?? [];
    pairedResults.push(namedResult);
    resultsByToolUse.set(pairedToolUseIndex, pairedResults);
    const embeddedMedia = entry.blocks.filter(
      (block) => block.type === "media",
    );
    if (embeddedMedia.length > 0) {
      const media = mediaByToolUse.get(pairedToolUseIndex) ?? [];
      media.push(...embeddedMedia);
      mediaByToolUse.set(pairedToolUseIndex, media);
    }
    pairedToolUses.add(pairedToolUseIndex);
    if (
      shouldCollapseToolResultPair(
        entries[pairedToolUseIndex],
        entry,
        pairedByToolUseId,
        pairedToolUseIndex === index - 1,
      )
    ) {
      collapsedResultIndexes.add(index);
    }
  }

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (
      entry.blocks.length === 0 ||
      entry.blocks.some((block) => block.type !== "media")
    ) {
      continue;
    }
    let pairedBlocks = 0;
    for (const block of entry.blocks) {
      const toolUseIndex = block.toolUseId
        ? toolUseById.get(block.toolUseId)
        : undefined;
      if (toolUseIndex === undefined) continue;
      const media = mediaByToolUse.get(toolUseIndex) ?? [];
      media.push(block);
      mediaByToolUse.set(toolUseIndex, media);
      pairedBlocks += 1;
    }
    if (pairedBlocks === entry.blocks.length) {
      collapsedMediaIndexes.add(index);
    }
  }

  for (let index = 1; index < entries.length; index += 1) {
    if (!hasBlockType(entries[index]!, "subagent")) continue;
    const activityBlock = firstSubagentBlock(entries[index]);
    if (
      activityBlock?.toolUseId &&
      toolUseById.has(activityBlock.toolUseId) &&
      visualSubagentMetaFromBlock(activityBlock)?.action === "spawn"
    ) {
      subagentActivityByToolUseIndex.set(
        toolUseById.get(activityBlock.toolUseId)!,
        activityBlock,
      );
      collapsedSubagentNotificationIndexes.add(index);
      continue;
    }
    const previousIndex = index - 1;
    if (
      isRedundantSubagentNotification(
        toolUseByResult.get(previousIndex),
        entries[previousIndex],
        entries[index],
      )
    ) {
      collapsedSubagentNotificationIndexes.add(index);
    }
  }

  const out: VisualWorkDisplayEntry<B, M>[] = [];
  let snapshotUidLabels: ReadonlyMap<string, string> | undefined;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (isAssistantRoleLabelOnlyEntry(entry)) {
      continue;
    }
    const markerBlock = visualMarkerBlock(entry);
    if (markerBlock) {
      out.push({
        kind: "marker",
        entry,
        markerBlock,
        markerKind: visualMarkerKind(markerBlock.text),
        markerLabel: visualMarkerLabel(markerBlock.text, markerBlock.title),
      });
      continue;
    }
    if (
      hasBlockType(entry, "tool_use") &&
      isObservedProcessOutputPair(entry, resultsByToolUse.get(index)?.at(-1))
    ) {
      continue;
    }
    if (collapsedResultIndexes.has(index)) {
      continue;
    }
    if (collapsedMediaIndexes.has(index)) {
      continue;
    }
    if (collapsedSubagentNotificationIndexes.has(index)) {
      continue;
    }
    const pairedToolUse = toolUseByResult.get(index);
    const pairedResults = hasBlockType(entry, "tool_use")
      ? (resultsByToolUse.get(index) ?? [])
      : undefined;
    const pairedMedia = mediaByToolUse.get(
      hasBlockType(entry, "tool_use")
        ? index
        : (toolUseIndexByResult.get(index) ?? -1),
    );
    const displayEntry: VisualWorkDisplayEntry<B, M> = {
      kind: "entry",
      entry: pairedToolUse
        ? withToolResultName(entry, firstToolUseName(pairedToolUse))
        : entry,
      pairedResults,
      pairedResult: pairedResults?.at(-1),
      pairedMedia,
      pairedSubagent: subagentActivityByToolUseIndex.get(
        hasBlockType(entry, "tool_use")
          ? index
          : (toolUseIndexByResult.get(index) ?? -1),
      ),
      pairedToolUse,
      previewContext: snapshotUidLabels ? { snapshotUidLabels } : undefined,
    };
    out.push(displayEntry);

    const snapshotLabels = visualSnapshotUidLabelsFromToolResult(
      firstToolUseBlock(displayEntry.pairedToolUse ?? displayEntry.entry),
      firstToolResultBlock(displayEntry.pairedResult) ??
        firstToolResultBlock(displayEntry.entry),
    );
    if (snapshotLabels) {
      snapshotUidLabels = snapshotLabels;
    }
  }
  return out;
}

// Work items are immutable snapshots, including replacement block metadata.
const visibleWorkDisplayCache = new WeakMap<object, VisualWorkDisplayEntry[]>();

export function buildVisibleVisualWorkDisplayEntries<
  B extends MessageBlock,
  M extends Message<B>,
>(
  item: Extract<VisualTranscriptItem<B, M>, { kind: "work" }>,
): VisualWorkDisplayEntry<B, M>[] {
  const cached = visibleWorkDisplayCache.get(item);
  if (cached) return cached as VisualWorkDisplayEntry<B, M>[];
  const entries = buildVisualWorkDisplayEntries(item.entries);

  const visible = entries.filter((entry) => {
    if (entry.kind !== "marker") return true;
    if (terminalMarkerContinuesLater(item.entries, entry.entry)) return false;
    if (!item.terminalMarkerKind || !item.terminalMarkerLabel) return true;
    return !(
      entry.markerKind === item.terminalMarkerKind &&
      entry.markerLabel === item.terminalMarkerLabel
    );
  });
  visibleWorkDisplayCache.set(item, visible);
  return visible;
}

function isResponseBlock(block: MessageBlock): boolean {
  return block.type === "text" || block.type === "media";
}

function belongsInFinalResponse(block: MessageBlock): boolean {
  return isResponseBlock(block) || (block.type === "marker" && !!codexGitActivityLabel(block.text));
}

function isGeneratedMediaBlock(block: MessageBlock): boolean {
  return (
    block.type === "media" &&
    typeof block.toolName === "string" &&
    /image.*(?:call|generation)/i.test(block.toolName)
  );
}

function mediaBlockKey(block: MessageBlock): string {
  const anyBlock = block as MessageBlock & {
    path?: string;
    url?: string;
    inlineDataHash?: string;
    title?: string;
  };
  return [
    anyBlock.path ?? "",
    anyBlock.url ?? "",
    anyBlock.inlineDataHash ?? "",
    anyBlock.title ?? "",
    block.text ?? "",
    block.toolUseId ?? "",
  ].join("\u0000");
}

function generatedMediaBlocksForFinalResponse<B extends MessageBlock>(
  workEntries: readonly VisualWorkEntry<B>[],
  responseBlocks: readonly B[],
): B[] {
  const existing = new Set(
    responseBlocks.filter((block) => block.type === "media").map(mediaBlockKey),
  );
  const out: B[] = [];
  for (const entry of workEntries) {
    for (const block of entry.blocks) {
      if (!isGeneratedMediaBlock(block)) continue;
      const key = mediaBlockKey(block);
      if (existing.has(key)) continue;
      existing.add(key);
      out.push(block);
    }
  }
  return out;
}

function isAssistantResponseEntry<B extends MessageBlock, M extends Message<B>>(
  entry: VisualWorkEntry<B, M>,
): boolean {
  return (
    entry.message.role === "assistant" && entry.blocks.some(isResponseBlock)
  );
}

function hasTurnMarker<B extends MessageBlock, M extends Message<B>>(
  entries: readonly VisualWorkEntry<B, M>[],
  kind: VisualMarkerKind,
): boolean {
  return entries.some((entry) =>
    entry.blocks.some(
      (block) =>
        block.type === "marker" && visualMarkerKind(block.text) === kind,
    ),
  );
}

export function visualWorkSummary<B extends MessageBlock, M extends Message<B>>(
  entries: readonly VisualWorkEntry<B, M>[],
): VisualWorkSummary {
  let compactions = 0;
  let warnings = 0;
  let steerings = 0;
  const subagentIdByToolUseId = new Map<string, string>();
  for (const entry of entries) {
    for (const block of entry.blocks) {
      const meta = visualSubagentMetaFromBlock(block);
      if (meta?.id && block.toolUseId) {
        subagentIdByToolUseId.set(block.toolUseId, meta.id);
      }
    }
  }
  const subagents = new Set<string>();
  let lifecycleMarkers = 0;
  let accountingCheckpoints = 0;
  for (const entry of entries) {
    if (userMessageIntent(entry.message) === "steer") {
      steerings += 1;
      continue;
    }
    const markerBlock = visualMarkerBlock(entry);
    const markerKind = visualMarkerKind(markerBlock?.text);
    if (
      markerKind === "started" ||
      markerKind === "complete" ||
      markerKind === "aborted" ||
      markerKind === "failed" ||
      markerKind === "browser-complete" ||
      markerKind === "git-action"
    ) {
      lifecycleMarkers += 1;
      continue;
    }
    if (markerKind === "compacted") {
      compactions += 1;
    }
    if (markerKind === "warning") {
      warnings += 1;
    }
    if (
      entry.blocks.length === 0 &&
      entry.message.tokenUsage &&
      Number.isFinite(entry.message.tokenUsage.total) &&
      entry.message.tokenUsage.total > 0
    ) {
      accountingCheckpoints += 1;
      continue;
    }
    for (const block of entry.blocks) {
      const meta = visualSubagentMetaFromBlock(block);
      if (!meta) continue;
      subagents.add(
        meta.id ??
          (block.toolUseId
            ? (subagentIdByToolUseId.get(block.toolUseId) ?? block.toolUseId)
            : `${entry.messageIndex}`),
      );
    }
  }
  return {
    steps:
      entries.length -
      compactions -
      warnings -
      steerings -
      lifecycleMarkers -
      accountingCheckpoints -
      subagents.size,
    compactions,
    warnings,
    steerings,
    subagents: subagents.size,
  };
}

function standaloneMarkerEntry<B extends MessageBlock, M extends Message<B>>(
  entry: VisualWorkEntry<B, M>,
): VisualTranscriptItem<B, M> | undefined {
  const markerBlock = visualMarkerBlock(entry);
  if (!markerBlock) return undefined;
  const markerKind = visualMarkerKind(markerBlock.text);
  if (markerKind !== "compacted" && markerKind !== "browser-complete" && markerKind !== "git-action") return undefined;
  return {
    kind: "marker",
    entry,
    markerBlock,
    markerKind,
    markerLabel: visualMarkerLabel(markerBlock.text, markerBlock.title),
  };
}

function terminalWorkMarker<B extends MessageBlock, M extends Message<B>>(
  entries: readonly VisualWorkEntry<B, M>[],
): Pick<
  Extract<VisualTranscriptItem<B, M>, { kind: "work" }>,
  "terminalMarkerKind" | "terminalMarkerLabel"
> {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry) continue;
    const markerBlock = visualMarkerBlock(entry);
    const kind = visualMarkerKind(markerBlock?.text);
    if (kind === "aborted" || kind === "failed") {
      if (terminalMarkerContinuesLater(entries, entry)) continue;
      return {
        terminalMarkerKind: kind,
        terminalMarkerLabel: visualMarkerLabel(markerBlock?.text),
      };
    }
  }
  return {};
}

function isOptimisticUserMessage<B extends MessageBlock>(
  message: Message<B> | undefined,
): boolean {
  return (
    message?.role === "user" &&
    typeof message.id === "string" &&
    message.id.startsWith("codex-optimistic-user-")
  );
}

export function userMessageIntent<B extends MessageBlock>(
  message: Message<B> | undefined,
): "steer" | undefined {
  if (!message || message.role !== "user") return undefined;
  if (message.intent === "steer") return "steer";
  if (message.id === "codex-optimistic-user-steer") return "steer";
  if (message.id?.startsWith("codex-optimistic-user-steer-")) return "steer";
  return undefined;
}

function hasSteeringEligibleWork<B extends MessageBlock, M extends Message<B>>(
  entries: readonly VisualWorkEntry<B, M>[],
): boolean {
  return entries.some(
    (entry) =>
      entry.message.role !== "user" &&
      entry.blocks.some((block) => block.type !== "marker"),
  );
}

function entryTerminalMarkerKind<B extends MessageBlock, M extends Message<B>>(
  entry: VisualWorkEntry<B, M>,
): VisualMarkerKind | undefined {
  const kind = visualMarkerKind(visualMarkerBlock(entry)?.text);
  return kind === "aborted" || kind === "failed" || kind === "complete"
    ? kind
    : undefined;
}

function terminalMarkerContinuesLater<
  B extends MessageBlock,
  M extends Message<B>,
>(
  entries: readonly VisualWorkEntry<B, M>[],
  markerEntry: VisualWorkEntry<B, M>,
): boolean {
  const markerIndex = entries.indexOf(markerEntry);
  if (markerIndex < 0 || !entryTerminalMarkerKind(markerEntry)) return false;
  return entries
    .slice(markerIndex + 1)
    .some((entry) => userMessageIntent(entry.message) === "steer");
}

function terminalMarkerForMergedWork<
  B extends MessageBlock,
  M extends Message<B>,
>(
  entries: readonly VisualWorkEntry<B, M>[],
): Pick<
  Extract<VisualTranscriptItem<B, M>, { kind: "work" }>,
  "terminalMarkerKind" | "terminalMarkerLabel"
> {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry) continue;
    const kind = entryTerminalMarkerKind(entry);
    if (!kind) continue;
    if (terminalMarkerContinuesLater(entries, entry)) continue;
    return {
      terminalMarkerKind: kind,
      terminalMarkerLabel: visualMarkerLabel(visualMarkerBlock(entry)?.text),
    };
  }
  return {};
}

function isBoundaryMarkerOnlyWork<B extends MessageBlock, M extends Message<B>>(
  entries: readonly VisualWorkEntry<B, M>[],
): boolean {
  return (
    entries.length > 0 &&
    entries.every(
      (entry) =>
        entry.blocks.length > 0 &&
        entry.blocks.every((block) => {
          if (block.type !== "marker") return false;
          const kind = visualMarkerKind(block.text);
          return kind === "started" || kind === "complete";
        }),
    )
  );
}

function withUserMessageIntent<B extends MessageBlock, M extends Message<B>>(
  message: M,
  intent: "steer" | undefined,
): M {
  if (!intent || message.intent === intent) return message;
  return { ...message, intent } as M;
}

function coalesceAdjacentVisualWorkItems<
  B extends MessageBlock,
  M extends Message<B>,
>(items: VisualTranscriptItem<B, M>[]): VisualTranscriptItem<B, M>[] {
  const out: VisualTranscriptItem<B, M>[] = [];
  for (const item of items) {
    const previous = out[out.length - 1];
    if (item.kind === "work" && previous?.kind === "work") {
      const entries = [...previous.entries, ...item.entries];
      const terminalMarker = terminalMarkerForMergedWork(entries);
      out[out.length - 1] = {
        kind: "work",
        entries,
        startedAt: previous.startedAt ?? item.startedAt,
        endedAt: item.endedAt ?? previous.endedAt,
        open: item.open,
        ...terminalMarker,
      };
      continue;
    }
    out.push(item);
  }
  return out;
}

function userMessageFingerprint<B extends MessageBlock>(
  message: Message<B>,
): string {
  return message.blocks
    .map((block) => {
      if (block.type === "text") {
        return `text:${cleanVisualUserText(block.text)}`;
      }
      const anyBlock = block as B & {
        path?: string;
        url?: string;
        mediaKind?: string;
      };
      if (block.type === "media") {
        return [
          "media",
          anyBlock.mediaKind ?? "",
          anyBlock.path || anyBlock.url || "",
        ].join(":");
      }
      return `${block.type}:${block.text ?? ""}`;
    })
    .join("\n");
}

function sameUserMessageContent<B extends MessageBlock>(
  a: Message<B>,
  b: Message<B>,
): boolean {
  return (
    a.role === "user" &&
    b.role === "user" &&
    userMessageFingerprint(a) === userMessageFingerprint(b)
  );
}

function canonicalUserMessageMatchesOptimistic<B extends MessageBlock>(
  message: Message<B>,
  messageIndex: number,
  optimistic: Message<B>,
  anchorIndex = optimistic.optimisticAfterMessageIndex,
): boolean {
  if (isOptimisticUserMessage(message)) return false;
  if (!sameUserMessageContent(message, optimistic)) return false;
  if (
    optimistic.turnId &&
    message.turnId &&
    optimistic.turnId !== message.turnId
  ) {
    return false;
  }
  return typeof anchorIndex !== "number" || messageIndex > anchorIndex;
}

function optimisticMatchAnchorIndex<B extends MessageBlock>(
  messages: readonly Message<B>[],
  optimistic: Message<B>,
): number | undefined {
  if (optimistic.optimisticAfterMessageId) {
    const index = messages.findIndex(
      (message) => message.id === optimistic.optimisticAfterMessageId,
    );
    if (index >= 0) return index;
  }
  return optimistic.optimisticAfterMessageIndex;
}

function matchOptimisticUserMessages<
  B extends MessageBlock,
  M extends Message<B>,
>(
  messages: readonly M[],
  overlays: readonly Message<B>[],
): Map<Message<B>, number> {
  const matches = new Map<Message<B>, number>();
  const usedIndexes = new Set<number>();
  for (const overlay of overlays) {
    if (!isOptimisticUserMessage(overlay)) continue;
    const anchorIndex = optimisticMatchAnchorIndex(messages, overlay);
    const index = messages.findIndex(
      (message, messageIndex) =>
        !usedIndexes.has(messageIndex) &&
        canonicalUserMessageMatchesOptimistic(
          message,
          messageIndex,
          overlay,
          anchorIndex,
        ),
    );
    if (index < 0) continue;
    usedIndexes.add(index);
    matches.set(overlay, index);
  }
  return matches;
}

export function withoutDuplicateOptimisticUserMessages<
  B extends MessageBlock,
  M extends Message<B>,
>(messages: readonly M[]): M[] {
  const out: M[] = [];
  for (const message of messages) {
    const previous = out.at(-1);
    if (
      previous &&
      sameUserMessageContent(previous, message) &&
      isOptimisticUserMessage(previous) !== isOptimisticUserMessage(message) &&
      (!previous.turnId || !message.turnId || previous.turnId === message.turnId)
    ) {
      if (
        isOptimisticUserMessage(previous) &&
        !isOptimisticUserMessage(message)
      ) {
        out[out.length - 1] = withUserMessageIntent(
          message,
          userMessageIntent(previous),
        );
      } else if (
        !isOptimisticUserMessage(previous) &&
        isOptimisticUserMessage(message)
      ) {
        out[out.length - 1] = withUserMessageIntent(
          previous,
          userMessageIntent(message),
        );
      }
      continue;
    }
    out.push(message);
  }
  return out;
}

export function withOptimisticUserMessageIntent<
  B extends MessageBlock,
  M extends Message<B>,
>(
  messages: readonly M[],
  overlays: readonly Message<B>[],
  matches = matchOptimisticUserMessages(messages, overlays),
): M[] {
  if (overlays.length === 0) return [...messages];
  return messages.map((message, messageIndex) => {
    if (message.role !== "user" || isOptimisticUserMessage(message)) {
      return message;
    }
    const optimistic = overlays.find(
      (overlay) =>
        isOptimisticUserMessage(overlay) &&
        userMessageIntent(overlay) &&
        matches.get(overlay) === messageIndex,
    );
    return withUserMessageIntent(message, userMessageIntent(optimistic));
  });
}

export function hasCanonicalUserMessageMatchingOptimistic<
  B extends MessageBlock,
  M extends Message<B>,
>(
  messages: readonly M[],
  optimistic: Message<B>,
  overlays: readonly Message<B>[] = [optimistic],
): boolean {
  if (!isOptimisticUserMessage(optimistic)) return false;
  return matchOptimisticUserMessages(messages, overlays).has(optimistic);
}

/** Replace a locally sent row at its established position when app-server
 * acknowledges it after output has already streamed. App-server history may
 * subsequently refine ordering using its canonical item sequence. */
export function canonicalUserMessageInsertionIndex<
  B extends MessageBlock,
  M extends Message<B>,
>(
  messages: readonly M[],
  incoming: M,
  overlays: readonly M[],
): number {
  if (incoming.role !== "user") return messages.length;
  const matches = matchOptimisticUserMessages(
    [...messages, incoming],
    overlays,
  );
  let previousOverlayAnchor = -1;
  for (const overlay of overlays) {
    const match = matches.get(overlay);
    if (match === messages.length) {
      if (overlay.intent !== "steer" && incoming.turnId) {
        const firstInTurn = messages.findIndex(
          (message) => message.turnId === incoming.turnId,
        );
        if (firstInTurn >= 0) return firstInTurn;
      }
      return (
        Math.max(
          previousOverlayAnchor,
          optimisticInsertionIndex(messages, overlay),
        ) + 1
      );
    }
    if (match !== undefined) {
      previousOverlayAnchor = Math.max(previousOverlayAnchor, match);
    }
  }
  return messages.length;
}

export function mergeVisualSessionMessages<
  B extends MessageBlock,
  M extends Message<B>,
>(messages: readonly M[], overlays: readonly M[]): M[] {
  if (overlays.length === 0) return messages as M[];
  const matches = matchOptimisticUserMessages(messages, overlays);
  const messagesWithIntent = withOptimisticUserMessageIntent(
    messages,
    overlays,
    matches,
  );
  const overlaysByAnchor = new Map<number, M[]>();
  let previousOverlayAnchor = -1;
  for (const overlay of overlays) {
    const match = matches.get(overlay);
    if (match !== undefined) {
      previousOverlayAnchor = Math.max(previousOverlayAnchor, match);
      continue;
    }
    const anchor = Math.max(
      previousOverlayAnchor,
      optimisticInsertionIndex(messagesWithIntent, overlay),
    );
    previousOverlayAnchor = anchor;
    const list = overlaysByAnchor.get(anchor) ?? [];
    list.push(overlay);
    overlaysByAnchor.set(anchor, list);
  }
  const merged: M[] = [];
  const beforeFirst = overlaysByAnchor.get(-1);
  if (beforeFirst) merged.push(...beforeFirst);
  messagesWithIntent.forEach((message, index) => {
    merged.push(message);
    const anchored = overlaysByAnchor.get(index);
    if (anchored) merged.push(...anchored);
  });
  return merged;
}

function visualTranscriptTailBlockKey(block: MessageBlock): string {
  const media = block as MessageBlock & { path?: string; url?: string };
  return [
    block.type,
    block.toolUseId ?? "",
    block.toolName ?? "",
    block.text?.length ?? 0,
    media.path ?? media.url ?? "",
    block.planItems
      ?.map((item) => `${item.status}:${item.step.length}`)
      .join(",") ?? "",
  ].join(":");
}

/** A bounded signature for scroll-tail decisions. Historical rows cannot
 * affect whether a new tail update should follow, so never walk the full
 * transcript here. */
export function visualTranscriptTailKey<
  B extends MessageBlock,
  M extends Message<B>,
>(messages: readonly M[]): string {
  const tail = messages.slice(-4);
  return `${messages.length}|${tail
    .map((message) =>
      [
        message.id ?? "",
        message.role,
        message.timestamp ?? "",
        message.blocks.map(visualTranscriptTailBlockKey).join(","),
      ].join("#"),
    )
    .join("|")}`;
}

/** Absolute user-turn index for every normalized message. Messages before the
 * first user request belong to the first turn so callers never need a sentinel
 * row in synchronized transcript navigation. */
export function visualMessageTurnIndexes<M extends Message>(
  messages: readonly M[],
): number[] {
  let turnIndex = -1;
  return messages.map((message) => {
    if (message.role === "user") turnIndex += 1;
    return Math.max(0, turnIndex);
  });
}

function optimisticInsertionIndex<B extends MessageBlock, M extends Message<B>>(
  messages: readonly M[],
  overlay: M,
): number {
  if (overlay.turnId && overlay.intent !== "steer") {
    const firstMessageInTurn = messages.findIndex(
      (message) => message.turnId === overlay.turnId,
    );
    if (firstMessageInTurn >= 0) return firstMessageInTurn - 1;
  }
  // A normal send starts a new turn. Until app-server returns its turn id,
  // keep it after the complete live projection instead of pinning it to the
  // row that happened to be last at click time. Completion reconciliation can
  // still append the prior turn's final reply or usage rows in that interval.
  if (overlay.intent !== "steer") return messages.length - 1;
  if (typeof overlay.optimisticAfterMessageId === "string") {
    const byId = messages.findIndex(
      (message) => message.id === overlay.optimisticAfterMessageId,
    );
    if (byId >= 0) return byId;
  }
  if (
    typeof overlay.optimisticAfterMessageIndex === "number" &&
    Number.isFinite(overlay.optimisticAfterMessageIndex)
  ) {
    return Math.max(
      -1,
      Math.min(
        messages.length - 1,
        Math.trunc(overlay.optimisticAfterMessageIndex),
      ),
    );
  }
  return messages.length - 1;
}

export function applyVisualTranscriptDeltaPatches<
  B extends MessageBlock,
  M extends Message<B>,
>(
  messages: readonly M[],
  patches: readonly VisualTranscriptDeltaPatch<B>[],
  onChangeStart?: (index: number) => void,
): M[] {
  const out = [...messages];
  let firstChanged = messages.length;
  // A single streaming update normally targets the very last message.
  // Index once for batches (including newly appended IDs).
  const indexById = patches.length > 1 ? new Map<string, number>() : undefined;
  if (indexById) {
    out.forEach((message, index) => {
      if (message.id) indexById.set(message.id, index);
    });
  }

  for (const patch of patches) {
    if (!patch.delta) continue;
    const blockFields = (patch.blockFields ?? {}) as Partial<B>;
    const existingIndex = indexById
      ? (indexById.get(patch.id) ?? -1)
      : patch.id ? out.findLastIndex((message) => message.id === patch.id) : -1;
    if (existingIndex < 0) {
      const text =
        patch.maxTextChars === undefined
          ? patch.delta
          : boundedVisualDeltaText(patch.delta, patch.maxTextChars);
      const block = {
        ...blockFields,
        type: patch.type,
        text,
      } as B;
      const message = {
        id: patch.id,
        role: patch.role,
        timestamp: patch.timestamp,
        turnId: patch.turnId,
        blocks: [block],
      } as M;
      indexById?.set(patch.id, out.length);
      out.push(message);
      continue;
    }

    firstChanged = Math.min(firstChanged, existingIndex);
    const message = out[existingIndex];
    if (!message) continue;
    const current = message.blocks[0];
    const base: B =
      current && current.type === patch.type
        ? current
        : ({ ...blockFields, type: patch.type, text: "" } as B);
    const appendedText = (base.text ?? "") + patch.delta;
    const block = {
      ...base,
      ...(!base.toolName && blockFields.toolName
        ? { toolName: blockFields.toolName }
        : {}),
      ...(!base.toolUseId && blockFields.toolUseId
        ? { toolUseId: blockFields.toolUseId }
        : {}),
      ...(patch.type === "text" && blockFields.streaming !== undefined
        ? { streaming: blockFields.streaming }
        : {}),
      text:
        patch.maxTextChars === undefined
          ? appendedText
          : boundedVisualDeltaText(appendedText, patch.maxTextChars),
    } as B;
    out[existingIndex] = {
      ...message,
      ...(!message.turnId && patch.turnId ? { turnId: patch.turnId } : {}),
      blocks: [block],
    } as M;
  }

  onChangeStart?.(firstChanged);
  return out;
}

function timestampMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

function stableJson(value: unknown): string {
  if (value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function messageKey<B extends MessageBlock, M extends Message<B>>(
  message: M,
  messageIndex: number,
): string {
  return [
    message.id ?? "",
    messageIndex,
    message.role,
    message.timestamp ?? "",
  ].join(":");
}

function sameBlockContent(a: MessageBlock, b: MessageBlock): boolean {
  if (a === b) return true;
  const keys = Object.keys(a) as Array<keyof MessageBlock>;
  if (keys.length !== Object.keys(b).length) return false;
  // Blocks are immutable. Compare every field, including media and lifecycle
  // metadata, without hashing large patches, image URLs, or tool payloads.
  // Replaced nested objects conservatively refresh their row.
  return keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
}

function messageMetadataSignature<
  B extends MessageBlock,
  M extends Message<B>,
>(message: M): string {
  return [
    message.tokensUsed ?? "",
    stableJson(message.tokenUsage),
    message.model ?? "",
    message.turnId ?? "",
    message.intent ?? "",
    message.optimisticAfterMessageId ?? "",
    message.optimisticAfterMessageIndex ?? "",
  ].join("\u0000");
}

function sameEntryContent<B extends MessageBlock, M extends Message<B>>(
  a: VisualWorkEntry<B, M>,
  b: VisualWorkEntry<B, M>,
): boolean {
  if (a === b || sameEntryReferences(a, b)) return true;
  return (
    getVisualWorkEntryKey(a) === getVisualWorkEntryKey(b) &&
    messageMetadataSignature(a.message) === messageMetadataSignature(b.message) &&
    a.blocks.length === b.blocks.length &&
    a.blocks.every((block, index) => sameBlockContent(block, b.blocks[index]!))
  );
}

function sameItemContent<B extends MessageBlock, M extends Message<B>>(
  a: VisualTranscriptItem<B, M>,
  b: VisualTranscriptItem<B, M>,
): boolean {
  if (a.kind === "message" && b.kind === "message") return sameEntryContent(a, b);
  if (a.kind === "marker" && b.kind === "marker") {
    return (
      sameEntryContent(a.entry, b.entry) &&
      sameBlockContent(a.markerBlock, b.markerBlock) &&
      a.markerKind === b.markerKind &&
      a.markerLabel === b.markerLabel
    );
  }
  if (a.kind !== "work" || b.kind !== "work") return false;
  return (
    a.startedAt === b.startedAt &&
    a.endedAt === b.endedAt &&
    a.open === b.open &&
    a.terminalMarkerKind === b.terminalMarkerKind &&
    a.terminalMarkerLabel === b.terminalMarkerLabel &&
    a.entries.length === b.entries.length &&
    a.entries.every((entry, index) =>
      sameEntryContent(entry, b.entries[index]!),
    )
  );
}

function sameBlockReferences<B extends MessageBlock>(
  a: readonly B[],
  b: readonly B[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameEntryReferences<B extends MessageBlock, M extends Message<B>>(
  a: VisualWorkEntry<B, M>,
  b: VisualWorkEntry<B, M>,
): boolean {
  return (
    a.message === b.message &&
    a.messageIndex === b.messageIndex &&
    sameBlockReferences(a.blocks, b.blocks)
  );
}

function sameItemReferences<B extends MessageBlock, M extends Message<B>>(
  a: VisualTranscriptItem<B, M>,
  b: VisualTranscriptItem<B, M>,
): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "message" && b.kind === "message") {
    return (
      a.message === b.message &&
      a.messageIndex === b.messageIndex &&
      sameBlockReferences(a.blocks, b.blocks)
    );
  }
  if (a.kind === "marker" && b.kind === "marker") {
    return (
      sameEntryReferences(a.entry, b.entry) &&
      a.markerBlock === b.markerBlock &&
      a.markerKind === b.markerKind &&
      a.markerLabel === b.markerLabel
    );
  }
  if (a.kind !== "work" || b.kind !== "work") return false;
  if (
    a.startedAt !== b.startedAt ||
    a.endedAt !== b.endedAt ||
    a.open !== b.open ||
    a.terminalMarkerKind !== b.terminalMarkerKind ||
    a.terminalMarkerLabel !== b.terminalMarkerLabel ||
    a.entries.length !== b.entries.length
  ) {
    return false;
  }
  for (let i = 0; i < a.entries.length; i += 1) {
    if (!sameEntryReferences(a.entries[i]!, b.entries[i]!)) return false;
  }
  return true;
}

export function getVisualWorkEntryKey<
  B extends MessageBlock,
  M extends Message<B>,
>(entry: VisualWorkEntry<B, M>): string {
  return `entry:${messageKey(entry.message, entry.messageIndex)}`;
}

export function getVisualTranscriptItemKey<
  B extends MessageBlock,
  M extends Message<B>,
>(item: VisualTranscriptItem<B, M>, fallbackIndex = 0): string {
  if (item.kind === "message") {
    return `message:${messageKey(item.message, item.messageIndex)}`;
  }
  if (item.kind === "marker") {
    return [
      "marker",
      getVisualWorkEntryKey(item.entry),
      item.markerKind,
      item.markerLabel,
    ].join(":");
  }
  const first = item.entries[0];
  return [
    "work",
    item.startedAt ?? "",
    first ? getVisualWorkEntryKey(first) : `empty:${fallbackIndex}`,
  ].join(":");
}

export function getVisualWorkDisplayEntryKey<
  B extends MessageBlock,
  M extends Message<B>,
>(displayEntry: VisualWorkDisplayEntry<B, M>): string {
  // The completed snapshot can correct the timestamp of a streamed item.
  // Remounting it temporarily shrinks the timeline and clamps native scroll
  // even when its final height is identical. Keep data comparison separate.
  const { message, messageIndex } = displayEntry.entry;
  if (message.id) return [displayEntry.kind, "entry", message.id, messageIndex, message.role].join(":");
  // Older transcript rows without IDs still need a distinguishing timestamp.
  return [
    displayEntry.kind,
    getVisualWorkEntryKey(displayEntry.entry),
  ].join(":");
}

export function reuseStableVisualTranscriptItems<
  B extends MessageBlock,
  M extends Message<B>,
>(
  previous: readonly VisualTranscriptItem<B, M>[],
  next: readonly VisualTranscriptItem<B, M>[],
): VisualTranscriptItem<B, M>[] {
  if (previous.length === 0) return [...next];
  const previousByKey = new Map<string, VisualTranscriptItem<B, M>>();
  previous.forEach((item, index) => {
    previousByKey.set(getVisualTranscriptItemKey(item, index), item);
  });

  return next.map((item, index) => {
    const key = getVisualTranscriptItemKey(item, index);
    const previousItem = previousByKey.get(key);
    if (!previousItem) return item;
    if (sameItemReferences(previousItem, item)) return previousItem;
    if (sameItemContent(previousItem, item)) {
      return previousItem;
    }
    if (item.kind !== "work" || previousItem.kind !== "work") {
      return item;
    }

    let previousEntriesByKey: Map<string, VisualWorkEntry<B, M>> | undefined;
    let reusedAny = false;
    const entries = item.entries.map((entry, position) => {
      const aligned = previousItem.entries[position];
      if (aligned && sameEntryReferences(aligned, entry)) {
        reusedAny = true;
        return aligned;
      }
      if (!previousEntriesByKey) {
        previousEntriesByKey = new Map();
        for (const old of previousItem.entries) {
          previousEntriesByKey.set(getVisualWorkEntryKey(old), old);
        }
      }
      const previousEntry = previousEntriesByKey.get(getVisualWorkEntryKey(entry));
      if (previousEntry && sameEntryContent(previousEntry, entry)) {
        reusedAny = true;
        return previousEntry;
      }
      return entry;
    });
    return reusedAny ? { ...item, entries } : item;
  });
}

const streamingActivityCache = new WeakMap<MessageBlock, readonly MessageBlock[] | null>();

function displayBlocks<B extends MessageBlock>(
  message: Message<B> | undefined,
): B[] {
  const blocks: B[] = [];
  for (const block of message?.blocks ?? []) {
    if (block.type === "goal") continue;
    if (message?.role === "assistant" && block.type === "text" && block.streaming && block.text) {
      let projected = streamingActivityCache.get(block);
      if (projected === undefined) {
        projected = codexStreamingActivityBlocks(block.text)?.map(activity => ({
          ...block,
          type: activity.type,
          text: activity.text,
          title: activity.title,
        })) ?? null;
        streamingActivityCache.set(block, projected);
      }
      if (projected) {
        blocks.push(...projected as readonly B[]);
        continue;
      }
    }
    blocks.push(block);
  }
  return isAssistantRoleLabelOnlyBlocks(message, blocks) ? [] : blocks;
}

export function buildVisualTranscriptItems<
  B extends MessageBlock,
  M extends Message<B>,
>(
  messages: readonly M[],
  opts: { active?: boolean; messageIndexOffset?: number } = {},
): VisualTranscriptItem<B, M>[] {
  const out: VisualTranscriptItem<B, M>[] = [];
  let messageIndex = 0;
  let pendingTurnPrefixEntries: VisualWorkEntry<B, M>[] = [];
  let pendingTurnStartedAt: string | undefined;
  let previousTurnAcceptsSteering: boolean = false;
  const messageIndexOffset = opts.messageIndexOffset ?? 0;

  function isTokenOnlyUsageMessage(message: M | undefined): boolean {
    return (
      message?.role === "assistant" &&
      (hasReportedTokenUsage(message) ||
        (typeof message.tokensUsed === "number" &&
          Number.isFinite(message.tokensUsed) &&
          message.tokensUsed > 0)) &&
      displayBlocks(message).length === 0
    );
  }

  function hasReportedTokenUsage(message: M | undefined): boolean {
    const usage = message?.tokenUsage;
    return (
      !!usage &&
      typeof usage.total === "number" &&
      Number.isFinite(usage.total) &&
      usage.total > 0
    );
  }

  function pushMessage(entry: VisualWorkEntry<B, M>): void {
    out.push({
      kind: "message",
      message: entry.message,
      blocks: entry.blocks,
      messageIndex: entry.messageIndex,
    });
  }

  function pushMarker(entry: VisualWorkEntry<B, M>): boolean {
    const marker = standaloneMarkerEntry(entry);
    if (!marker) return false;
    out.push(marker);
    return true;
  }

  function nextDisplayMessageRole(startIndex: number): string | undefined {
    for (let i = startIndex; i < messages.length; i += 1) {
      const next = messages[i];
      if (!next) continue;
      const nextBlocks = displayBlocks(next);
      if (nextBlocks.length === 0) continue;
      if (
        next.role === "system" &&
        nextBlocks.every(
          (block) => block.type === "context_update",
        )
      ) {
        continue;
      }
      return next.role;
    }
    return undefined;
  }

  function nextDisplayUserMessage(startIndex: number): M | undefined {
    for (let i = startIndex; i < messages.length; i += 1) {
      const next = messages[i];
      if (!next || displayBlocks(next).length === 0) continue;
      if (next.role === "user") return next;
    }
    return undefined;
  }

  function nextDisplayUserIntent(startIndex: number): "steer" | undefined {
    return userMessageIntent(nextDisplayUserMessage(startIndex));
  }

  function hasExplicitSteerIntent(message: M | undefined): boolean {
    if (!message || message.role !== "user") return false;
    return userMessageIntent(message) === "steer";
  }

  function pushTurnWorkAndResponse(
    rawEntries: VisualWorkEntry<B, M>[],
    userTimestamp: string | undefined,
    active: boolean,
    nextUserTimestamp?: string,
    forceWorkUntilTerminal: boolean = false,
  ): void {
    let entries: VisualWorkEntry<B, M>[] = [];
    let segmentStartedAt = userTimestamp;
    let lastCompactionMs: number | undefined;
    let forceWorkSegment = forceWorkUntilTerminal;

    for (let index = 0; index < rawEntries.length; index++) {
      const entry = rawEntries[index]!;
      const markerBlock = visualMarkerBlock(entry);
      const markerKind = visualMarkerKind(markerBlock?.text);
      if (isTerminalVisualMarkerKind(markerKind)) {
        entries.push(entry);
        if (terminalMarkerContinuesLater(rawEntries, entry)) continue;
        // The last usage notification can arrive after completion. Include
        // it in this work summary without moving the turn's end time.
        while (isTokenOnlyUsageMessage(rawEntries[index + 1]?.message)) {
          entries.push(rawEntries[++index]!);
        }
        pushWorkAndResponse(
          entries,
          segmentStartedAt,
          false,
          entry.message.timestamp,
          forceWorkSegment && markerKind !== "complete",
        );
        entries = [];
        segmentStartedAt = entry.message.timestamp;
        forceWorkSegment = false;
        continue;
      }
      if (markerKind !== "compacted") {
        entries.push(entry);
        continue;
      }
      const markerMs = timestampMs(entry.message.timestamp);
      if (
        markerMs !== undefined &&
        lastCompactionMs !== undefined &&
        Math.abs(markerMs - lastCompactionMs) < 1000
      ) {
        continue;
      }
      lastCompactionMs = markerMs;
      entries.push(entry);
    }

    pushWorkAndResponse(
      entries,
      segmentStartedAt,
      active,
      active ? undefined : nextUserTimestamp,
      forceWorkSegment,
    );
  }

  function pushWorkAndResponse(
    entries: VisualWorkEntry<B, M>[],
    userTimestamp: string | undefined,
    active: boolean,
    forcedEndedAt?: string,
    forceWorkOnly: boolean = false,
  ): void {
    const terminalMarker = terminalWorkMarker(entries);
    const hasResponse = entries.some(isAssistantResponseEntry);
    if (active || forceWorkOnly || !hasResponse) {
      if (entries.length > 0) {
        if (isBoundaryMarkerOnlyWork(entries)) return;
        const firstWorkTs = entries.find((entry) =>
          timestampMs(entry.message.timestamp),
        )?.message.timestamp;
        const shouldKeepOpen =
          !forcedEndedAt || hasTurnMarker(entries, "complete");
        out.push({
          kind: "work",
          entries,
          startedAt: userTimestamp ?? firstWorkTs,
          endedAt: forcedEndedAt,
          open: shouldKeepOpen ? true : undefined,
          ...terminalMarker,
        });
      }
      return;
    }

    const finalResponseIndex = entries.findLastIndex((entry) =>
      isAssistantResponseEntry(entry),
    );
    const finalResponse = entries[finalResponseIndex]!;
    const workEntries: VisualWorkEntry<B, M>[] = [];
    entries.forEach((entry, entryIndex) => {
      const blocks =
        entryIndex === finalResponseIndex
          ? entry.blocks.filter((block) => !belongsInFinalResponse(block))
          : entry.blocks;
      if (blocks.length > 0 || isTokenOnlyUsageMessage(entry.message)) {
        workEntries.push({ ...entry, blocks });
      }
    });
    const responseBlocks = finalResponse.blocks.filter(belongsInFinalResponse);
    const generatedMediaBlocks = generatedMediaBlocksForFinalResponse(
      workEntries,
      responseBlocks,
    );

    if (workEntries.length > 0) {
      if (isBoundaryMarkerOnlyWork(workEntries)) {
        out.push({
          kind: "message",
          message: finalResponse.message,
          blocks: [...generatedMediaBlocks, ...responseBlocks],
          messageIndex: finalResponse.messageIndex,
        });
        return;
      }
      const firstWorkTs = workEntries.find((entry) =>
        timestampMs(entry.message.timestamp),
      )?.message.timestamp;
      out.push({
        kind: "work",
        entries: workEntries,
        startedAt: userTimestamp ?? firstWorkTs,
        endedAt: forcedEndedAt ?? finalResponse.message.timestamp,
        ...terminalWorkMarker(workEntries),
      });
    }

    out.push({
      kind: "message",
      message: finalResponse.message,
      blocks: [...generatedMediaBlocks, ...responseBlocks],
      messageIndex: finalResponse.messageIndex,
    });
  }

  while (messageIndex < messages.length) {
    const message = messages[messageIndex]!;
    const absoluteMessageIndex = messageIndex + messageIndexOffset;
    const blocks = displayBlocks(message);
    if (blocks.length === 0) {
      messageIndex += 1;
      continue;
    }
    if (message.role !== "user") {
      if (message.turnId) {
        const turnId = message.turnId;
        const turnStartedAt = message.timestamp;
        const turnEntries: VisualWorkEntry<B, M>[] = [];
        while (
          messageIndex < messages.length &&
          messages[messageIndex]?.role !== "user" &&
          messages[messageIndex]?.turnId === turnId
        ) {
          const turnMessage = messages[messageIndex]!;
          const turnBlocks = displayBlocks(turnMessage);
          if (
            turnBlocks.length > 0 ||
            isTokenOnlyUsageMessage(turnMessage)
          ) {
            turnEntries.push({
              message: turnMessage,
              blocks: turnBlocks,
              messageIndex: messageIndex + messageIndexOffset,
            });
          }
          messageIndex += 1;
        }
        pushTurnWorkAndResponse(
          turnEntries,
          turnStartedAt,
          opts.active === true && messageIndex >= messages.length,
          messages[messageIndex]?.timestamp,
        );
        continue;
      }
      const entry = {
        message,
        blocks,
        messageIndex: absoluteMessageIndex,
      };
      const markerBlock = blocks.find((block) => block.type === "marker");
      if (
        markerBlock &&
        visualMarkerKind(markerBlock.text) === "started" &&
        nextDisplayMessageRole(messageIndex + 1) === "user"
      ) {
        pendingTurnPrefixEntries.push(entry);
        messageIndex += 1;
        continue;
      }
      if (nextDisplayUserIntent(messageIndex + 1) === "steer") {
        pendingTurnPrefixEntries.push(entry);
        messageIndex += 1;
        continue;
      }
      if (
        previousTurnAcceptsSteering &&
        hasExplicitSteerIntent(nextDisplayUserMessage(messageIndex + 1))
      ) {
        pendingTurnPrefixEntries.push(entry);
        messageIndex += 1;
        continue;
      }
      const pushedMarker = pushMarker(entry);
      if (!pushedMarker)
        pushMessage({ message, blocks, messageIndex: absoluteMessageIndex });
      messageIndex += 1;
      continue;
    }

    const explicitSteer = userMessageIntent(message) === "steer";
    const turnWasAlreadyOpen: boolean =
      explicitSteer ||
      (previousTurnAcceptsSteering && hasExplicitSteerIntent(message));
    const messageForDisplay = withUserMessageIntent(
      message,
      explicitSteer || turnWasAlreadyOpen ? "steer" : undefined,
    );
    if (!turnWasAlreadyOpen) {
      out.push({
        kind: "message",
        message: messageForDisplay,
        blocks,
        messageIndex: absoluteMessageIndex,
      });
    }
    previousTurnAcceptsSteering = false;
    const userTimestamp = message.timestamp;
    const userTurnId = message.turnId;
    const turnStartedAt = pendingTurnStartedAt ?? userTimestamp;
    const turnEntries: VisualWorkEntry<B, M>[] = turnWasAlreadyOpen
      ? [
          ...pendingTurnPrefixEntries,
          {
            message: messageForDisplay,
            blocks,
            messageIndex: absoluteMessageIndex,
          },
        ]
      : pendingTurnPrefixEntries;
    pendingTurnPrefixEntries = [];
    pendingTurnStartedAt = undefined;
    messageIndex += 1;
    while (
      messageIndex < messages.length &&
      messages[messageIndex]?.role !== "user" &&
      (!userTurnId ||
        !messages[messageIndex]?.turnId ||
        messages[messageIndex]?.turnId === userTurnId)
    ) {
      const turnMessage = messages[messageIndex]!;
      const turnBlocks = displayBlocks(turnMessage);
      if (turnBlocks.length === 0) {
        if (isTokenOnlyUsageMessage(turnMessage)) {
          turnEntries.push({
            message: turnMessage,
            blocks: [],
            messageIndex: messageIndex + messageIndexOffset,
          });
        }
        messageIndex += 1;
        continue;
      }
      const markerBlock = turnBlocks.find((block) => block.type === "marker");
      if (
        markerBlock &&
        visualMarkerKind(markerBlock.text) === "started" &&
        nextDisplayMessageRole(messageIndex + 1) === "user"
      ) {
        pendingTurnPrefixEntries = [
          {
            message: turnMessage,
            blocks: turnBlocks,
            messageIndex: messageIndex + messageIndexOffset,
          },
        ];
        messageIndex += 1;
        break;
      }
      turnEntries.push({
        message: turnMessage,
        blocks: turnBlocks,
        messageIndex: messageIndex + messageIndexOffset,
      });
      messageIndex += 1;
    }
    const nextMessage = messages[messageIndex];
    const sameTurnSteer =
      !!userTurnId &&
      nextMessage?.role === "user" &&
      nextMessage.turnId === userTurnId &&
      hasExplicitSteerIntent(nextMessage);
    const turnStillOpen: boolean =
      sameTurnSteer ||
      ((turnWasAlreadyOpen || hasTurnMarker(turnEntries, "started")) &&
        !hasTurnMarker(turnEntries, "complete") &&
        !hasTurnMarker(turnEntries, "aborted")) ||
      (nextDisplayUserIntent(messageIndex) === "steer" &&
        hasTurnMarker(turnEntries, "started"));
    const acceptsSteering: boolean =
      turnStillOpen &&
      (turnWasAlreadyOpen || hasSteeringEligibleWork(turnEntries));
    if (
      acceptsSteering &&
      nextMessage?.role === "user" &&
      hasExplicitSteerIntent(nextMessage)
    ) {
      pendingTurnPrefixEntries = turnEntries;
      pendingTurnStartedAt = turnStartedAt;
      previousTurnAcceptsSteering = true;
      continue;
    }
    pushTurnWorkAndResponse(
      turnEntries,
      turnStartedAt,
      opts.active === true && messageIndex >= messages.length,
      messages[messageIndex]?.timestamp,
      turnWasAlreadyOpen,
    );
    previousTurnAcceptsSteering = false;
  }

  return coalesceAdjacentVisualWorkItems(out);
}

export interface VisualTranscriptMessageWindow<
  M extends Message<MessageBlock>,
> {
  messages: M[];
  messageIndexOffset: number;
  hiddenMessageCount: number;
  totalMessageCount: number;
}

export function visualTranscriptMessageWindow<
  B extends MessageBlock,
  M extends Message<B>,
>(
  messages: readonly M[],
  opts: { minMessages: number; minUserTurns?: number },
): VisualTranscriptMessageWindow<M> {
  const totalMessageCount = messages.length;
  const minMessages = Math.max(1, Math.trunc(opts.minMessages) || 1);
  if (totalMessageCount <= minMessages) {
    return {
      messages: [...messages],
      messageIndexOffset: 0,
      hiddenMessageCount: 0,
      totalMessageCount,
    };
  }

  let start = Math.max(0, totalMessageCount - minMessages);
  const tailHasTurnIdentity = messages
    .slice(start)
    .some((message) => !!message.turnId);
  if (tailHasTurnIdentity) {
    const boundaryTurnId = messages[start]?.turnId;
    if (boundaryTurnId) {
      while (start > 0 && messages[start - 1]?.turnId === boundaryTurnId) {
        start -= 1;
      }
    }
  } else {
    start = lastTurnStartIndexAtOrBefore(messages, start) ?? start;
  }

  const minUserTurns = Math.max(0, Math.trunc(opts.minUserTurns ?? 2) || 0);
  if (minUserTurns > 0) {
    if (tailHasTurnIdentity) {
      const seenTurnIds = new Set<string>();
      let turnStart = totalMessageCount;
      for (let index = totalMessageCount - 1; index >= 0; index -= 1) {
        const turnId = messages[index]?.turnId;
        if (turnId && !seenTurnIds.has(turnId)) {
          if (seenTurnIds.size >= minUserTurns) break;
          seenTurnIds.add(turnId);
        }
        if (seenTurnIds.size > 0) turnStart = index;
      }
      start = Math.min(start, turnStart);
    } else {
      let seenUserTurns = 0;
      for (let index = totalMessageCount - 1; index >= 0; index -= 1) {
        if (!isTurnStartingUserMessage(messages[index])) continue;
        seenUserTurns += 1;
        if (seenUserTurns >= minUserTurns) {
          start = Math.min(start, lastTurnStartIndexAtOrBefore(messages, index)!);
          break;
        }
      }
    }
  }

  return {
    messages: messages.slice(start),
    messageIndexOffset: start,
    hiddenMessageCount: start,
    totalMessageCount,
  };
}

export function visualTranscriptReaderWindow<
  B extends MessageBlock,
  M extends Message<B>,
>(
  messages: readonly M[],
  opts: {
    minMessages: number;
    minUserTurns?: number;
    paused: boolean;
    retainedStartMessage?: M;
  },
): VisualTranscriptMessageWindow<M> {
  let minMessages = opts.minMessages;
  const retained = opts.paused ? opts.retainedStartMessage : undefined;
  if (retained) {
    const retainedIndex = messages.findIndex(
      (message) =>
        message === retained ||
        (!!retained.id && !!message.id && message.id === retained.id),
    );
    if (retainedIndex >= 0) {
      minMessages = Math.max(minMessages, messages.length - retainedIndex);
    }
  }
  return visualTranscriptMessageWindow(messages, {
    minMessages,
    minUserTurns: opts.minUserTurns,
  });
}

function commonMessagePrefixLength<
  B extends MessageBlock,
  M extends Message<B>,
>(a: readonly M[], b: readonly M[]): number {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a[index] === b[index]) index += 1;
  return index;
}

function hintedCommonMessagePrefixLength<
  B extends MessageBlock,
  M extends Message<B>,
>(
  a: readonly M[],
  b: readonly M[],
  changeStartHint: number | undefined,
): number | undefined {
  if (changeStartHint === undefined || !Number.isFinite(changeStartHint)) {
    return undefined;
  }
  const index = Math.max(
    0,
    Math.min(Math.trunc(changeStartHint), a.length, b.length),
  );
  if (index === 0) return 0;
  if (a[0] !== b[0]) return undefined;
  if (a[index - 1] !== b[index - 1]) return undefined;
  return index;
}

function isTurnStartingUserMessage<B extends MessageBlock>(
  message: Message<B> | undefined,
): boolean {
  return (
    message?.role === "user" &&
    userMessageIntent(message) !== "steer" &&
    displayBlocks(message).length > 0
  );
}

function lastTurnStartIndexAtOrBefore<
  B extends MessageBlock,
  M extends Message<B>,
>(messages: readonly M[], index: number): number | undefined {
  for (let i = Math.min(index, messages.length - 1); i >= 0; i -= 1) {
    if (!isTurnStartingUserMessage(messages[i])) continue;
    // The full parser assigns a preceding task-start marker to this request.
    // Keep that prefix when replaying the turn, including across invisible
    // goal/context records. A steering row is never a new turn boundary.
    for (let j = i - 1; j >= 0; j -= 1) {
      const message = messages[j];
      const blocks = displayBlocks(message);
      if (
        !blocks.length ||
        (message?.role === "system" &&
          blocks.every((block) => block.type === "context_update"))
      )
        continue;
      return message?.role === "system" &&
        blocks.some(
          (block) =>
            block.type === "marker" &&
            visualMarkerKind(block.text) === "started",
        )
        ? j
        : i;
    }
    return i;
  }
  return undefined;
}

function itemIsBeforeMessageIndex<B extends MessageBlock, M extends Message<B>>(
  item: VisualTranscriptItem<B, M>,
  messageIndex: number,
): boolean {
  if (item.kind === "message") return item.messageIndex < messageIndex;
  if (item.kind === "marker") return item.entry.messageIndex < messageIndex;
  return item.entries.every((entry) => entry.messageIndex < messageIndex);
}

export function updateVisualTranscriptItems<
  B extends MessageBlock,
  M extends Message<B>,
>(opts: {
  previousMessages: readonly M[];
  previousItems: readonly VisualTranscriptItem<B, M>[];
  previousActive?: boolean;
  messages: readonly M[];
  active?: boolean;
  changeStartHint?: number;
  messageIndexOffset?: number;
  /** Absolute base used by previousItems, before any history prepend. */
  previousMessageIndexOffset?: number;
}): VisualTranscriptItem<B, M>[] {
  const messageIndexOffset = Math.max(
    0,
    Math.trunc(opts.messageIndexOffset ?? 0),
  );
  if (opts.previousItems.length === 0) {
    return buildVisualTranscriptItems(opts.messages, {
      active: opts.active,
      messageIndexOffset,
    });
  }
  if (
    opts.previousActive !== opts.active ||
    (opts.previousMessageIndexOffset ?? 0) !== messageIndexOffset
  ) {
    return reuseStableVisualTranscriptItems(
      opts.previousItems,
      buildVisualTranscriptItems(opts.messages, {
        active: opts.active,
        messageIndexOffset,
      }),
    );
  }

  const commonPrefix =
    hintedCommonMessagePrefixLength(
      opts.previousMessages,
      opts.messages,
      opts.changeStartHint,
    ) ?? commonMessagePrefixLength(opts.previousMessages, opts.messages);
  const appendOrTailUpdate =
    commonPrefix > 0 &&
    commonPrefix <= opts.messages.length &&
    commonPrefix >= opts.previousMessages.length - 1;
  if (!appendOrTailUpdate) {
    return reuseStableVisualTranscriptItems(
      opts.previousItems,
      buildVisualTranscriptItems(opts.messages, {
        active: opts.active,
        messageIndexOffset,
      }),
    );
  }

  const checkpoint =
    lastTurnStartIndexAtOrBefore(
      opts.messages,
      Math.max(0, commonPrefix - 1),
    ) ?? 0;
  // A canonical pre-user marker can be owned by the preceding turn. It is
  // not a self-contained parser checkpoint; replay the supplied window so
  // the full parser retains that ownership. Legacy untyped markers are local.
  const checkpointMessage = opts.messages[checkpoint];
  const rebuildStart =
    checkpointMessage?.role !== "user" && checkpointMessage?.turnId
      ? 0
      : checkpoint;
  const absoluteRebuildStart = rebuildStart + messageIndexOffset;
  const prefixItems = opts.previousItems.filter((item) =>
    itemIsBeforeMessageIndex(item, absoluteRebuildStart),
  );
  const tailItems = buildVisualTranscriptItems<B, M>(
    opts.messages.slice(rebuildStart),
    {
      active: opts.active,
      messageIndexOffset: absoluteRebuildStart,
    },
  );

  return reuseStableVisualTranscriptItems(opts.previousItems, [
    ...prefixItems,
    ...tailItems,
  ]);
}
