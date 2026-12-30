import { apiUrl } from "./api";
import { writable } from "svelte/store";
import type { TerminalProgramStatus } from "../../daemon/src/terminals/types";

export interface CodexCliState {
  source: string;
  sessionId: string;
  working: boolean;
}

/** Full snapshots replace one daemon's state on every reconnect. */
export const codexCliStates = writable<Record<string, CodexCliState[]>>({});
export function replaceCodexCliStates(
  states: CodexCliState[],
  daemonId?: string,
): void {
  codexCliStates.update((current) => ({
    ...current,
    [daemonId ?? ""]: states,
  }));
}
export function isCodexCliWorking(
  states: Record<string, CodexCliState[]>,
  source: string,
  sessionId?: string,
  daemonId?: string,
): boolean {
  return (states[daemonId ?? ""] ?? []).some(
    (s) =>
      (s.source === source || (!!sessionId && s.sessionId === sessionId)) &&
      s.working,
  );
}
export function resolveTerminalWorking(
  agent: string,
  outputWorking: boolean,
  cliWorking: boolean,
  awaitingInput = false,
  programStatus?: TerminalProgramStatus | null,
): boolean {
  if (programStatus) return programStatus.state === "working";
  return !awaitingInput && (agent === "codex" ? cliWorking : outputWorking);
}
import {
  canonicalCodexToolName,
  codexActivityTextBlocks,
  codexComputerUseToolName,
  asyncQuestionBlocksFromPayload,
  codexSubagentActivityFields,
  codexCollabAgentToolCallFields,
  contextTokenSnapshotFromUsageRecord,
  codexUsageForCheckpoint,
  codexTokenUsageFromRecord as codexTokenUsageFromObject,
  codexInterAgentMessageBlock,
  nicifyCommand,
  parseCodexToolScriptInvocations,
  primaryCodexToolScriptInvocation,
  type AgentTranscriptBlock,
  type CodexSubagentActivityFields,
} from "@treetop/nicifier";

export interface CodexAppEvent {
  kind: "notification" | "request";
  id?: string | number;
  method: string;
  params: Record<string, unknown>;
  threadId?: string;
  turnId?: string;
  receivedAt: string;
  seq?: number;
}

export type CodexRequestAction =
  | "accept"
  | "acceptForSession"
  | "acceptAlways"
  | "acceptWithExecpolicyAmendment"
  | "applyNetworkPolicyAmendment"
  | "decline"
  | "cancel";

export interface CodexRequestPresentation {
  title: string;
  preview: string;
  structured: boolean;
  riskLevel?: string;
  description?: string;
  details: Array<{ label: string; value: string }>;
}

export interface CodexQuestionRequestSummary {
  questionRequests: CodexAppEvent[];
  otherRequests: CodexAppEvent[];
  questionCount: number;
}

export interface CodexQuestionRequestTarget {
  request: CodexAppEvent;
  questionId: string;
}

const CODEX_USER_INTERACTION_REQUESTS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/tool/requestUserInput",
  "mcpServer/elicitation/request",
  "item/permissions/requestApproval",
  "applyPatchApproval",
  "execCommandApproval",
]);

export function codexRequestNeedsUserInteraction(method: string): boolean {
  return CODEX_USER_INTERACTION_REQUESTS.has(method);
}

/** An open turn may be paused on approval; only show working motion while
 * Codex can continue without user input. */
export function codexVisibleWorking(
  turnActive: boolean,
  awaitingInput: boolean,
): boolean {
  return turnActive && !awaitingInput;
}

export function codexIsUserInputRequest(request: CodexAppEvent): boolean {
  return request.method === "item/tool/requestUserInput";
}

export function codexQuestionRequestSummary(
  requests: readonly CodexAppEvent[],
): CodexQuestionRequestSummary {
  const questionRequests: CodexAppEvent[] = [];
  const otherRequests: CodexAppEvent[] = [];
  let questionCount = 0;
  for (const request of requests) {
    if (!codexIsUserInputRequest(request)) {
      otherRequests.push(request);
      continue;
    }
    questionRequests.push(request);
    const questions = request.params.questions;
    const count = Array.isArray(questions)
      ? questions.filter(
          (question) => !!question && typeof question === "object",
        ).length
      : 0;
    questionCount += Math.max(1, count);
  }
  return { questionRequests, otherRequests, questionCount };
}

export function codexQuestionRequestTarget(
  requests: readonly CodexAppEvent[],
  transcriptQuestionId: string,
): CodexQuestionRequestTarget | undefined {
  for (const request of requests) {
    if (!codexIsUserInputRequest(request)) continue;
    const requestId = String(
      request.id ?? request.seq ?? request.receivedAt,
    );
    const prefix = `${requestId}:`;
    if (!transcriptQuestionId.startsWith(prefix)) continue;
    return {
      request,
      questionId: transcriptQuestionId.slice(prefix.length),
    };
  }
  return undefined;
}

export function codexAsyncQuestionAnswerText(
  question: string | undefined,
  answer: string,
): string {
  const prompt = question?.trim();
  return prompt ? `Regarding “${prompt}”: ${answer}` : answer;
}

export function codexRequestPresentation(
  request: CodexAppEvent,
): CodexRequestPresentation {
  const params = request.params ?? {};
  if (request.method === "mcpServer/elicitation/request") {
    const meta = codexObjectField(params, "_meta") ?? {};
    const connector =
      stringField(meta, "connector_name") ??
      stringField(params, "serverName") ??
      "MCP server";
    const details = Array.isArray(meta.tool_params_display)
      ? meta.tool_params_display.flatMap((value) => {
          if (!value || typeof value !== "object") return [];
          const item = value as Record<string, unknown>;
          const label =
            stringField(item, "display_name") ?? stringField(item, "name");
          const displayValue = stringField(item, "value");
          return label && displayValue ? [{ label, value: displayValue }] : [];
        })
      : [];
    const url = stringField(params, "url");
    if (url && !details.some((detail) => detail.value === url)) {
      details.push({ label: "URL", value: url });
    }
    return {
      title: `${connector} request`,
      preview:
        stringField(params, "message") ??
        stringField(params, "title") ??
        `${connector} is requesting permission.`,
      structured: true,
      ...(stringField(meta, "riskLevel")
        ? { riskLevel: stringField(meta, "riskLevel") }
        : {}),
      ...(stringField(meta, "subtitle")
        ? { description: stringField(meta, "subtitle") }
        : stringField(params, "description")
          ? { description: stringField(params, "description") }
          : {}),
      details,
    };
  }

  if (
    request.method === "item/commandExecution/requestApproval" ||
    request.method === "execCommandApproval"
  ) {
    const command = codexApprovalCommand(params);
    if (command) {
      const nicified = nicifyCommand(command);
      const cwd = stringField(params, "cwd");
      return {
        title: "Command approval",
        preview: nicified.text || command,
        structured: true,
        ...(stringField(params, "reason")
          ? { description: stringField(params, "reason") }
          : {}),
        details: [
          { label: "Command", value: command },
          ...(cwd ? [{ label: "Folder", value: cwd }] : []),
        ],
      };
    }
  }

  const direct =
    params.command ??
    params.reason ??
    params.cwd ??
    params.grantRoot ??
    params.itemId ??
    params.permission;
  let preview: string;
  if (Array.isArray(params.commandActions) && params.commandActions.length) {
    preview = codexRequestInputPreview(params.commandActions);
  } else if (typeof direct === "string") {
    preview = direct;
  } else if (Array.isArray(direct)) {
    preview = direct.join(" ");
  } else {
    try {
      preview = JSON.stringify(params);
    } catch {
      preview = request.method;
    }
  }
  return {
    title: request.method.includes("commandExecution")
      ? "Command approval"
      : request.method.includes("fileChange")
        ? "File-change approval"
        : request.method.includes("permissions")
          ? "Permission request"
          : request.method.includes("requestUserInput")
            ? "Input requested"
            : "Codex request",
    preview,
    structured: false,
    details: [],
  };
}

function codexApprovalCommand(params: Record<string, unknown>): string | undefined {
  const direct = params.command;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  if (Array.isArray(direct)) {
    const argv = direct.filter((part): part is string => typeof part === "string");
    const shellCommandIndex = argv.findIndex(
      (part, index) => (part === "-c" || part === "-lc") && index + 1 < argv.length,
    );
    if (shellCommandIndex >= 0) return argv[shellCommandIndex + 1]!.trim();
    if (argv.length) return argv.join(" ").trim();
  }
  if (!Array.isArray(params.commandActions)) return undefined;
  const commands = params.commandActions.flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const command = stringField(value as Record<string, unknown>, "command");
    return command ? [command] : [];
  });
  return [...new Set(commands)].join(" ; ") || undefined;
}

function codexRequestInputPreview(input: unknown): string {
  let preview: string;
  try {
    preview = typeof input === "string" ? input : JSON.stringify(input);
  } catch {
    preview = String(input);
  }
  preview = preview.replace(/\s+/g, " ").trim();
  return preview.length > 200 ? `${preview.slice(0, 200)}…` : preview;
}

export function codexRequestResponseResult(
  request: CodexAppEvent,
  action: CodexRequestAction,
  answers: Record<string, unknown> = {},
): Record<string, unknown> {
  if (request.method === "mcpServer/elicitation/request") {
    const elicitationAction =
      action === "acceptForSession" || action === "acceptAlways"
        ? "accept"
        : action;
    const persistence =
      action === "acceptForSession"
        ? "session"
        : action === "acceptAlways"
          ? "always"
          : undefined;
    return {
      action: elicitationAction,
      content:
        elicitationAction === "accept"
          ? codexMcpRequestHasFormFields(request)
            ? answers
            : null
          : null,
      _meta: persistence ? { persist: persistence } : null,
    };
  }
  if (
    request.method === "execCommandApproval" ||
    request.method === "applyPatchApproval"
  ) {
    return {
      decision:
        action === "accept"
          ? "approved"
          : action === "acceptForSession"
            ? "approved_for_session"
            : action === "decline"
              ? { denied: { rejection: "User declined" } }
              : "abort",
    };
  }
  if (request.method === "item/permissions/requestApproval") {
    return action === "accept" || action === "acceptForSession"
      ? {
          permissions: request.params.permissions ?? {},
          scope: action === "acceptForSession" ? "session" : "turn",
        }
      : { permissions: {}, scope: "turn" };
  }
  if (request.method === "item/tool/requestUserInput") return { answers };
  if (
    request.method === "item/commandExecution/requestApproval" ||
    request.method === "item/fileChange/requestApproval"
  ) {
    if (action === "acceptWithExecpolicyAmendment") {
      if (request.method !== "item/commandExecution/requestApproval") {
        throw new Error(`${request.method} does not support command policy amendments`);
      }
      return {
        decision: {
          acceptWithExecpolicyAmendment: {
            execpolicy_amendment: codexProposedExecpolicyAmendment(request),
          },
        },
      };
    }
    if (action === "applyNetworkPolicyAmendment") {
      if (request.method !== "item/commandExecution/requestApproval") {
        throw new Error(`${request.method} does not support network policy amendments`);
      }
      return {
        decision: {
          applyNetworkPolicyAmendment: codexOfferedDecisionValue(
            request,
            "applyNetworkPolicyAmendment",
          ),
        },
      };
    }
    if (action === "acceptAlways") {
      throw new Error(`${request.method} does not support permanent approval`);
    }
    return { decision: action };
  }
  throw new Error(`${request.method} is not a user-interaction request`);
}

function codexProposedExecpolicyAmendment(request: CodexAppEvent): unknown {
  const offered = codexOfferedDecisionValue(
    request,
    "acceptWithExecpolicyAmendment",
  );
  if (offered?.proposed_execpolicy_amendment !== undefined) {
    return offered.proposed_execpolicy_amendment;
  }
  return request.params.proposedExecpolicyAmendment ?? [];
}

function codexOfferedDecisionValue(
  request: CodexAppEvent,
  key: string,
): Record<string, unknown> | null {
  const available = request.params.availableDecisions;
  if (Array.isArray(available)) {
    for (const decision of available) {
      if (!decision || typeof decision !== "object") continue;
      const value = codexObjectField(decision as Record<string, unknown>, key);
      if (value) return value;
    }
  }
  return null;
}

export function codexRequestAllowsAction(
  request: CodexAppEvent,
  action: CodexRequestAction,
): boolean {
  if (request.method !== "item/commandExecution/requestApproval") {
    return (
      action !== "acceptWithExecpolicyAmendment" &&
      action !== "applyNetworkPolicyAmendment"
    );
  }
  const available = request.params.availableDecisions;
  if (!Array.isArray(available) || available.length === 0) return true;
  if (action === "acceptWithExecpolicyAmendment") {
    return available.some(
      (decision) =>
        !!decision &&
        typeof decision === "object" &&
        "acceptWithExecpolicyAmendment" in decision,
    );
  }
  if (action === "applyNetworkPolicyAmendment") {
    return !!codexOfferedDecisionValue(request, action);
  }
  if (action === "acceptAlways") return false;
  return available.includes(action);
}

function codexMcpRequestHasFormFields(request: CodexAppEvent): boolean {
  const schema = codexObjectField(request.params, "requestedSchema");
  const properties = schema ? codexObjectField(schema, "properties") : null;
  return !!properties && Object.keys(properties).length > 0;
}

export function codexRequestSupportsPersistence(
  request: CodexAppEvent,
  persistence: "session" | "always",
): boolean {
  if (request.method === "mcpServer/elicitation/request") {
    const meta = codexObjectField(request.params, "_meta");
    const advertised = meta?.persist;
    return Array.isArray(advertised)
      ? advertised.includes(persistence)
      : advertised === persistence;
  }
  if (persistence === "always") return false;
  return (
    request.method === "item/commandExecution/requestApproval" ||
    request.method === "item/fileChange/requestApproval" ||
    request.method === "item/permissions/requestApproval" ||
    request.method === "execCommandApproval" ||
    request.method === "applyPatchApproval"
  );
}

export interface CodexLiveToolUse {
  id: string;
  toolName: string;
  toolInput: unknown;
  toolUseId: string;
  inputQuality: number;
  toolInvocations?: CodexAppHistoryBlock["toolInvocations"];
  approvalPolicy?: string;
  approvalDecision?: string;
  sandboxPolicy?: string;
  mediaBlock?: CodexAppHistoryBlock;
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

export interface CodexLiveToolResult {
  id: string;
  toolName: string;
  text: string;
  toolUseId: string;
  mediaBlocks?: CodexAppHistoryBlock[];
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

export interface CodexLiveMarker {
  id: string;
  text: string;
  compaction?: CodexAppHistoryBlock["compaction"];
}

export interface CodexLiveNormalizeContext {
  parentThreadId?: string;
  toolNames?: Map<string, string>;
  toolInputs?: Map<string, unknown>;
  toolScriptStore?: Map<string, string>;
  toolScriptItems?: Map<string, { source: string; invocation: CodexWrappedToolInvocation }>;
  toolStartedAt?: Map<string, string>;
  userMessageIdsByTurn?: Map<string, Set<string>>;
  previousTotalTokenUsage?: CodexAppTokenUsage;
  tokenUsageEpoch?: number;
  tokenUsageByItem?: Map<string, { usage: CodexAppTokenUsage; ranges?: CodexUsageRange[] }>;
  latestContextTokens?: number;
  compactionStartedAtMs?: Map<string, number>;
  pendingCompactionMarker?: CodexLiveMarker & { timestamp?: string };
  pendingCompactionBlock?: CodexAppHistoryBlock;
  model?: string;
}

function codexLiveToolNameMap(
  context: CodexLiveNormalizeContext,
): Map<string, string> {
  context.toolNames ??= new Map<string, string>();
  return context.toolNames;
}

function codexLiveToolInputMap(
  context: CodexLiveNormalizeContext,
): Map<string, unknown> {
  context.toolInputs ??= new Map<string, unknown>();
  return context.toolInputs;
}

function codexLiveUserMessageIntent(
  context: CodexLiveNormalizeContext,
  turnId: string | undefined,
  itemId: string | undefined,
): "steer" | undefined {
  if (!turnId || !itemId) return undefined;
  context.userMessageIdsByTurn ??= new Map<string, Set<string>>();
  const ids = context.userMessageIdsByTurn.get(turnId) ?? new Set<string>();
  ids.add(itemId);
  context.userMessageIdsByTurn.set(turnId, ids);
  return ids.values().next().value === itemId ? undefined : "steer";
}

export interface CodexAppHistoryBlock extends AgentTranscriptBlock {
  streaming?: boolean;
}
export interface CodexAppHistoryMessage {
  role: "user" | "assistant" | "system" | "tool";
  blocks: CodexAppHistoryBlock[];
  timestamp?: string;
  id?: string;
  tokensUsed?: number;
  tokenUsage?: CodexAppTokenUsage;
  /** App-server cumulative ranges owned by this usage-only row. */
  tokenUsageRanges?: CodexUsageRange[];
  model?: string;
  turnId?: string;
  intent?: "steer";
}

export interface CodexAppTokenUsage {
  input: number;
  cachedInput: number;
  cacheWriteInput: number;
  output: number;
  reasoningOutput: number;
  total: number;
}

interface CodexUsageRange {
  start: CodexAppTokenUsage;
  end: CodexAppTokenUsage;
  epoch?: number;
}

const codexUsageKeys = ["input", "cachedInput", "cacheWriteInput", "output", "reasoningOutput", "total"] as const;

function codexUsageDifference(end: CodexAppTokenUsage, start: CodexAppTokenUsage): CodexAppTokenUsage {
  const result = { ...end };
  for (const key of codexUsageKeys) result[key] = Math.max(0, end[key] - start[key]);
  return result;
}

function codexUsageRange(context: CodexLiveNormalizeContext, before: CodexAppTokenUsage | undefined, usage: CodexAppTokenUsage): CodexUsageRange[] | undefined {
  const end = context.previousTotalTokenUsage;
  if (!end || end === before) return undefined;
  return [{ start: codexUsageDifference(end, usage), end, epoch: context.tokenUsageEpoch ?? 0 }];
}

function codexRememberUsageTotal(context: CodexLiveNormalizeContext, total: CodexAppTokenUsage): void {
  if (context.previousTotalTokenUsage && total.total < context.previousTotalTokenUsage.total) {
    context.tokenUsageEpoch = (context.tokenUsageEpoch ?? 0) + 1;
  }
  context.previousTotalTokenUsage = total;
}

/** Page-local reset counters need stable item identities before they can be
 * compared with the observed stream, both for projection and future deltas. */
function codexUsageEpochAnchors(
  history: readonly { id?: string; turnId?: string; blocks: unknown[]; tokenUsageRanges?: CodexUsageRange[] }[],
  observedRanges: (id: string) => readonly CodexUsageRange[] | undefined,
): Map<string | undefined, Map<number, number | null>> {
  const result = new Map<string | undefined, Map<number, number | null>>();
  for (const message of history) {
    const historical = message.tokenUsageRanges?.at(-1);
    const observed = message.id ? observedRanges(message.id)?.at(-1) : undefined;
    if (message.blocks.length || historical?.epoch === undefined || observed?.epoch === undefined) continue;
    const epochs = result.get(message.turnId) ?? new Map<number, number | null>();
    const previous = epochs.get(historical.epoch);
    epochs.set(historical.epoch, previous === undefined || previous === observed.epoch ? observed.epoch : null);
    result.set(message.turnId, epochs);
  }
  return result;
}

export type CodexEventStreamState = "connecting" | "live" | "reconnecting";

interface EventSourceLike {
  onopen: (() => void) | null;
  onerror: (() => void) | null;
  addEventListener(type: string, fn: (evt: MessageEvent) => void): void;
  close(): void;
}

type EventSourceConstructor = new (url: string) => EventSourceLike;

export interface CodexAppEventSubscriber {
  /** Render bursts of item snapshots together on the next frame. */
  batchItems?: boolean;
  onEvent?: (event: CodexAppEvent) => void;
  onState?: (state: CodexEventStreamState) => void;
}

export interface CodexAppThreadPage {
  thread: unknown;
  model?: unknown;
  nextCursor?: unknown;
}

export interface CodexAppSessionTransport {
  readThread(request?: {
    threadId: string;
    cwd: string;
    limit: number;
    cursor: string | null;
  }): Promise<CodexAppThreadPage>;
  subscribe(threadId: string, subscriber: CodexAppEventSubscriber): () => void;
}

export type CodexEventVisualDelivery = "ignore" | "batched-delta" | "immediate";

export const CODEX_LIVE_OUTPUT_LIMIT = 128 * 1024;
const DEFAULT_DEFERRED_EVENT_BYTES = 128 * 1024 * 1024;
const DEFERRED_DELTA_CHUNK_CHARS = 64 * 1024;

const CODEX_OUTPUT_TRUNCATION_MARKER =
  "\n[… output truncated for display; full output remains in the session …]\n";

export function boundedCodexLiveOutput(
  text: string,
  maxChars = CODEX_LIVE_OUTPUT_LIMIT,
): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  if (maxChars <= CODEX_OUTPUT_TRUNCATION_MARKER.length) {
    return text.slice(-maxChars);
  }
  const available = maxChars - CODEX_OUTPUT_TRUNCATION_MARKER.length;
  const headChars = Math.floor(available / 4);
  const tailChars = available - headChars;
  return (
    text.slice(0, headChars) +
    CODEX_OUTPUT_TRUNCATION_MARKER +
    text.slice(-tailChars)
  );
}

export function codexOutputDeltaNeedsToolUse(
  messages: readonly {
    id?: string;
    blocks: readonly { type: string }[];
  }[],
  toolUse: Pick<CodexLiveToolUse, "id">,
): boolean {
  return !messages.some(
    (message) =>
      message.id === toolUse.id &&
      message.blocks.some((block) => block.type === "tool_use"),
  );
}

export function codexEventVisualDelivery(
  event: Pick<CodexAppEvent, "kind" | "method">,
): CodexEventVisualDelivery {
  if (event.kind === "request") return "immediate";
  switch (event.method) {
    case "account/rateLimits/updated":
    case "turn/diff/updated":
    case "item/reasoning/summaryPartAdded":
    case "item/fileChange/patchUpdated":
      return "ignore";
    case "item/agentMessage/delta":
    case "item/plan/delta":
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta":
    case "command/exec/outputDelta":
    case "process/outputDelta":
    case "item/commandExecution/outputDelta":
    case "item/fileChange/outputDelta":
      return "batched-delta";
    default:
      return "immediate";
  }
}

type DeferredEventEntry =
  | { kind: "event"; event: CodexAppEvent }
  | {
      kind: "delta";
      event: CodexAppEvent;
      deltas: string[];
      chars: number;
    };

/**
 * Holds only the visual events missed by one already-mounted offscreen pane.
 * Adjacent streaming deltas for the same item are replay-equivalent, so keep
 * them in bounded chunks rather than retaining one parsed JSON object per
 * token. Completed snapshots and usage are projected immediately elsewhere.
 */
export class CodexDeferredEventBuffer {
  private entries: DeferredEventEntry[] = [];
  private passingReply?: Extract<DeferredEventEntry, { kind: "delta" }>;
  private lastDeltaByThread?: Map<string, DeferredEventEntry>;
  private bytes = 0;
  private complete = true;

  constructor(private readonly maxBytes = DEFAULT_DEFERRED_EVENT_BYTES) {}

  get hasEvents(): boolean {
    return !this.complete || this.entries.length > 0;
  }

  push(event: CodexAppEvent, independentThreads = false): void {
    if (!this.complete) return;
    if (Number.isFinite(this.maxBytes)) {
      this.bytes += JSON.stringify(event).length;
      if (this.bytes > this.maxBytes) {
        this.clear();
        this.complete = false;
        return;
      }
    }

    const delta =
      codexEventVisualDelivery(event) === "batched-delta" &&
      typeof event.params.delta === "string"
        ? event.params.delta
        : undefined;
    // A daemon can interleave many conversations in one SSE batch. Only
    // thread-scoped subscribers see these deltas as adjacent. A snapshot
    // or other non-delta closes the run for everyone.
    const stream = independentThreads && delta !== undefined
      ? eventThreadId(event) : undefined;
    if (!stream) this.lastDeltaByThread?.clear();
    const previous = stream ? this.lastDeltaByThread?.get(stream) : this.entries.at(-1);
    if (
      delta !== undefined &&
      previous?.kind === "delta" &&
      previous.event.method === event.method &&
      eventThreadId(previous.event) === eventThreadId(event) &&
      eventTurnId(previous.event) === eventTurnId(event) &&
      codexEventItemId(previous.event) === codexEventItemId(event) &&
      previous.chars + delta.length <= DEFERRED_DELTA_CHUNK_CHARS
    ) {
      previous.deltas.push(delta);
      previous.chars += delta.length;
      return;
    }
    if (delta !== undefined) {
      const entry: DeferredEventEntry = {
        kind: "delta",
        event,
        deltas: [delta],
        chars: delta.length,
      };
      this.entries.push(entry);
      // A parallel tool may keep streaming after the latest text. Keep a
      // pointer so sampling the pane never walks a long command history.
      if (event.method === "item/agentMessage/delta") {
        this.passingReply = entry;
      } else if (this.passingReply && (
        !eventTurnId(event) || eventTurnId(event) !== eventTurnId(this.passingReply.event) ||
        !eventThreadId(event) || eventThreadId(event) !== eventThreadId(this.passingReply.event)
      )) {
        this.passingReply = undefined;
      }
      if (stream) (this.lastDeltaByThread ??= new Map()).set(stream, entry);
      return;
    }
    this.passingReply = undefined;
    this.entries.push({ kind: "event", event });
  }

  /** Sample only the current run of assistant text. Never consume events,
   * cross item boundaries or surface reasoning and command output. */
  previewAgentText(completedItemIds: ReadonlySet<string>): string {
    const last = this.passingReply;
    if (!last || codexEventDeltaSupersededByCompletedItem(last.event, completedItemIds)) return "";
    let tail = "";
    for (let i = last.deltas.length - 1; i >= 0 && tail.length < 600; i--) {
      tail = last.deltas[i]!.slice(-600) + tail;
    }
    return (last.chars > 600 ? "…" + tail.slice(-599) : tail).trim();
  }

  drain(): { complete: boolean; events: CodexAppEvent[] } {
    const complete = this.complete;
    const entries = this.entries;
    this.clear();
    if (!complete) return { complete: false, events: [] };
    return {
      complete: true,
      events: entries.map((entry) =>
        entry.kind === "event"
          ? entry.event
          : {
              ...entry.event,
              params: {
                ...entry.event.params,
                delta: entry.deltas.join(""),
              },
            },
      ),
    };
  }

  clear(): void {
    this.lastDeltaByThread?.clear();
    this.passingReply = undefined;
    this.entries = [];
    this.bytes = 0;
    this.complete = true;
  }
}

interface HubSubscriber extends CodexAppEventSubscriber {
  threadId: string | undefined;
}

export function codexEventThreadIdForSession(opts: {
  agent: string;
  mode: string;
  sessionId: string | undefined;
  liveCodexApp: boolean;
}): string | undefined {
  if (opts.agent !== "codex") return undefined;
  if (opts.mode !== "read") return undefined;
  if (!opts.liveCodexApp) return undefined;
  return opts.sessionId || undefined;
}

export function codexAppHistoryKey(
  threadId: string | undefined,
  cwd: string | undefined,
): string {
  return threadId && cwd ? `${threadId}\0${cwd}` : "";
}

export const CODEX_APP_HISTORY_TURNS_PAGE_SIZE = 4;

export function codexAppHistoryRetryDelayMs(
  failureCount: number,
  error: string,
): number {
  const attempt = Math.max(1, Math.floor(failureCount));
  const baseMs = error.includes("already has an active writer") ? 15_000 : 1_000;
  return Math.min(30_000, baseMs * 2 ** (attempt - 1));
}

export function codexAppHistoryFailureMessage(
  error: string,
  hasHistory = false,
): string {
  return error.includes("already has an active writer")
    ? "This conversation is currently open elsewhere."
    : hasHistory
      ? "Couldn't load more of this conversation."
      : "Couldn't load this conversation.";
}

export function shouldLoadCodexAppThreadHistory(opts: {
  visualAppSurface: boolean;
  threadId: string | undefined;
  cwd: string | undefined;
  hasSession: boolean;
  loadedHistoryKey: string;
  loadingHistoryKey: string;
  failedHistoryKey?: string;
  failedHistoryKeys?: ReadonlySet<string>;
}): boolean {
  if (!opts.visualAppSurface || !opts.hasSession) return false;
  const key = codexAppHistoryKey(opts.threadId, opts.cwd);
  if (!key) return false;
  return (
    key !== opts.loadedHistoryKey &&
    key !== opts.loadingHistoryKey &&
    key !== opts.failedHistoryKey &&
    !opts.failedHistoryKeys?.has(key)
  );
}

export function shouldRunCodexAppLiveSurface(opts: {
  visualAppSurface: boolean;
  mode: "read" | "terminal";
  nearViewport: boolean;
}): boolean {
  return opts.visualAppSurface && opts.mode === "read" && opts.nearViewport;
}

export function shouldSubscribeCodexAppLiveState(opts: {
  visualAppSurface: boolean;
  mode: "read" | "terminal";
}): boolean {
  return opts.visualAppSurface && opts.mode === "read";
}

export function shouldUseCodexAppHistorySource(opts: {
  liveSurfaceActive: boolean;
  transcriptSource: string | undefined;
}): boolean {
  return opts.liveSurfaceActive;
}

export function shouldApplyCodexAppHistoryResponse(opts: {
  sourceActive: boolean;
  requestedThreadId: string;
  requestedCwd: string;
  currentThreadId: string | undefined;
  currentCwd: string | undefined;
}): boolean {
  return (
    opts.sourceActive &&
    codexAppHistoryKey(opts.requestedThreadId, opts.requestedCwd) ===
      codexAppHistoryKey(opts.currentThreadId, opts.currentCwd)
  );
}

export function shouldApplyCodexAppMutation(opts: {
  sourceActive: boolean;
  subscribedThreadId: string;
  eventThreadId: string | undefined;
  currentThreadId: string | undefined;
}): boolean {
  return (
    opts.sourceActive &&
    opts.currentThreadId === opts.subscribedThreadId &&
    (!opts.eventThreadId || opts.eventThreadId === opts.subscribedThreadId)
  );
}

export type CodexAppEventDeliveryMode = "ignore" | "state-only" | "visual";

export function codexEventLifecycleHandledStateOnly(
  event: Pick<CodexAppEvent, "kind" | "method">,
): boolean {
  return (
    event.kind === "request" ||
    event.method === "turn/started" ||
    event.method === "turn/status" ||
    event.method === "turn/completed" ||
    event.method === "serverRequest/resolved" ||
    event.method === "error" ||
    event.method === "warning"
  );
}

export type CodexOffscreenProjectionAction =
  | "defer"
  | "project";

/** Preserve canonical, bounded state while an app-server pane is offscreen.
 * Streaming deltas can wait for the shared replay buffer, but completed item
 * snapshots and usage checkpoints cannot: a busy turn can overflow that
 * buffer before the pane returns. Project the completion marker before
 * any snapshots from the next turn, even if the pane is still hidden. */
export function codexOffscreenProjectionAction(
  event: Pick<CodexAppEvent, "kind" | "method"> & {
    params?: Record<string, unknown>;
  },
): CodexOffscreenProjectionAction {
  if (event.kind === "request") return "project";
  if (
    event.method === "turn/completed" ||
    event.method === "item/completed" ||
    event.method === "item/started" ||
    event.method === "thread/tokenUsage/updated" ||
    event.method === "token_count" ||
    event.params?.type === "token_count" ||
    event.method === "warning" ||
    event.method === "error"
  ) {
    return "project";
  }
  return "defer";
}

/** Completed item snapshots supersede only deltas for that same item. This is
 * deliberately item-scoped because parallel tools can interleave their
 * streams; completing one must not advance past another tool's output. */
export function codexEventDeltaSupersededByCompletedItem(
  event: Pick<CodexAppEvent, "kind" | "method" | "params">,
  completedItemIds: ReadonlySet<string>,
): boolean {
  if (codexEventVisualDelivery(event) !== "batched-delta") return false;
  const itemId = codexEventItemId(event);
  return !!itemId && completedItemIds.has(itemId);
}

/** A token snapshot emitted while resuming an old thread is only the last
 * request, not the owning turn's total. Price it only after this live surface
 * has observed that turn start. */
export function codexUsageEventBelongsToObservedTurn(
  event: Pick<CodexAppEvent, "method" | "params" | "turnId">,
  observedTurnIds: ReadonlySet<string>,
): boolean {
  if (
    event.method !== "thread/tokenUsage/updated" &&
    event.method !== "token_count" &&
    event.params.type !== "token_count"
  ) {
    return true;
  }
  const turnId =
    event.turnId ??
    (typeof event.params.turnId === "string"
      ? event.params.turnId
      : undefined);
  return !turnId || observedTurnIds.has(turnId);
}

export function codexEventRequiresHistoryReconciliation(
  event: Pick<CodexAppEvent, "kind" | "method">,
): boolean {
  return event.kind === "notification" && event.method === "turn/completed";
}

export function codexEventStreamRequiresHistoryReconciliation(
  previous: CodexEventStreamState | "closed",
  next: CodexEventStreamState,
): boolean {
  return previous === "reconnecting" && next === "live";
}

export interface CodexRecoverableIssue {
  message: string;
  threadId?: string;
  turnId?: string;
}

function codexEventIssueMessage(event: CodexAppEvent): string | undefined {
  if (typeof event.params.message === "string" && event.params.message.trim()) {
    return event.params.message.trim();
  }
  const error = event.params.error;
  if (!error || typeof error !== "object") return undefined;
  const message = (error as Record<string, unknown>).message;
  return typeof message === "string" && message.trim()
    ? message.trim()
    : undefined;
}

const CODEX_RECOVERABLE_WARNING =
  /(?:reconnect|disconnect|fall(?:ing)? back|websockets?|https transport|connection (?:lost|closed|reset))/i;

export function codexRecoverableIssueFromEvent(
  event: CodexAppEvent,
): CodexRecoverableIssue | undefined {
  const message = codexEventIssueMessage(event);
  if (!message) return undefined;
  const recoverable =
    (event.method === "error" && event.params.willRetry === true) ||
    (event.method === "warning" && CODEX_RECOVERABLE_WARNING.test(message));
  return recoverable
    ? {
        message,
        ...(event.threadId ? { threadId: event.threadId } : {}),
        ...(event.turnId ? { turnId: event.turnId } : {}),
      }
    : undefined;
}

export function codexEventResolvesRecoverableIssue(
  issue: CodexRecoverableIssue,
  event: CodexAppEvent,
): boolean {
  if (event.method === "error" || event.method === "warning") return false;
  if (issue.threadId && event.threadId && issue.threadId !== event.threadId) {
    return false;
  }
  if (
    issue.turnId &&
    event.turnId &&
    issue.turnId !== event.turnId &&
    event.method !== "turn/started"
  ) {
    return false;
  }
  return (
    event.method === "turn/started" ||
    event.method === "turn/completed" ||
    event.method === "turn/status" ||
    event.method === "thread/tokenUsage/updated" ||
    event.method === "token_count" ||
    event.method.startsWith("item/") ||
    event.method.endsWith("/outputDelta")
  );
}

function codexRecoverableMarkerText(text: string | undefined): boolean {
  if (!text) return false;
  if (/^\[Retrying:/i.test(text)) return true;
  return /^\[Warning:/i.test(text) && CODEX_RECOVERABLE_WARNING.test(text);
}

export function withoutResolvedCodexRecoverableIssueMessages<
  T extends {
    turnId?: string;
    blocks: readonly { type: string; text?: string }[];
  },
>(messages: readonly T[], issue: CodexRecoverableIssue): T[] {
  return messages.flatMap((message) => {
    if (issue.turnId && message.turnId && issue.turnId !== message.turnId) {
      return [message];
    }
    const blocks = message.blocks.filter(
      (block) =>
        block.type !== "marker" || !codexRecoverableMarkerText(block.text),
    );
    if (blocks.length === message.blocks.length) return [message];
    if (blocks.length === 0) return [];
    return [{ ...message, blocks } as T];
  });
}

export function codexAppEventDeliveryMode(opts: {
  liveStateActive: boolean;
  liveSurfaceActive: boolean;
  subscribedThreadId: string;
  eventThreadId: string | undefined;
  currentThreadId: string | undefined;
}): CodexAppEventDeliveryMode {
  if (
    !shouldApplyCodexAppMutation({
      sourceActive: opts.liveStateActive,
      subscribedThreadId: opts.subscribedThreadId,
      eventThreadId: opts.eventThreadId,
      currentThreadId: opts.currentThreadId,
    })
  ) {
    return "ignore";
  }
  return opts.liveSurfaceActive ? "visual" : "state-only";
}

export function canRequestOlderCodexAppThreadHistory(opts: {
  threadId: string | undefined;
  cwd: string | undefined;
  nextCursor: string | null | undefined;
}): boolean {
  const key = codexAppHistoryKey(opts.threadId, opts.cwd);
  return !!key && !!opts.nextCursor;
}

interface Hub {
  es: EventSourceLike;
  state: CodexEventStreamState;
  subscribers: Set<HubSubscriber>;
  byThread: Map<string, Set<HubSubscriber>>;
  pendingEvents: CodexDeferredEventBuffer;
  flushFrame: number | null;
  flushTimer: ReturnType<typeof setTimeout> | null;
}

const hubs = new Map<string, Hub>();
let eventSourceCtorForTests: EventSourceConstructor | null = null;

function daemonKey(daemonId: string | undefined): string {
  return daemonId ?? "";
}

function eventSourceUrl(daemonId: string | undefined): string {
  return apiUrl("/api/codex-app/events", daemonId);
}

function eventSourceCtor(): EventSourceConstructor {
  const ctor = eventSourceCtorForTests ?? globalThis.EventSource;
  if (!ctor) throw new Error("EventSource is not available");
  return ctor as EventSourceConstructor;
}

function setState(hub: Hub, state: CodexEventStreamState): void {
  hub.state = state;
  for (const subscriber of hub.subscribers) subscriber.onState?.(state);
}

function eventThreadId(event: CodexAppEvent): string | undefined {
  return (
    event.threadId ??
    (typeof event.params.threadId === "string"
      ? event.params.threadId
      : undefined)
  );
}

function eventTurnId(event: CodexAppEvent): string | undefined {
  return (
    event.turnId ??
    (typeof event.params.turnId === "string" ? event.params.turnId : undefined)
  );
}

export function codexEventReplayKey(event: CodexAppEvent): string {
  const id = event.id ?? "";
  const delta =
    typeof event.params?.delta === "string" ? event.params.delta : "";
  return [
    eventThreadId(event) ?? "",
    eventTurnId(event) ?? "",
    codexEventItemId(event) ?? "",
    event.kind,
    event.method,
    id,
    event.seq ?? event.receivedAt,
    delta,
  ].join(":");
}

// Keep registration order for daemon-wide observers. In the common
// case a thread can route directly to its views and voice listeners.
function candidates(hub: Hub, event: CodexAppEvent) {
  return hub.byThread.has("")
    ? hub.subscribers
    : hub.byThread.get(eventThreadId(event) ?? "");
}

function subscriberWantsEvent(
  subscriber: HubSubscriber,
  event: CodexAppEvent,
): boolean {
  if (!subscriber.threadId) return true;
  return eventThreadId(event) === subscriber.threadId;
}

function deliverEvent(hub: Hub, event: CodexAppEvent): void {
  const receivers = candidates(hub, event);
  if (!receivers) return;
  for (const subscriber of receivers) {
    if (subscriberWantsEvent(subscriber, event)) subscriber.onEvent?.(event);
  }
}

function flushPendingEvents(hub: Hub): void {
  if (hub.flushFrame !== null) {
    cancelAnimationFrame(hub.flushFrame);
    hub.flushFrame = null;
  }
  if (hub.flushTimer !== null) {
    clearTimeout(hub.flushTimer);
    hub.flushTimer = null;
  }
  const pending = hub.pendingEvents.drain();
  for (const event of pending.events) deliverEvent(hub, event);
}

function schedulePendingEventFlush(hub: Hub): void {
  if (hub.flushFrame !== null || hub.flushTimer !== null) return;
  if (typeof requestAnimationFrame === "function") {
    hub.flushFrame = requestAnimationFrame(() => {
      hub.flushFrame = null;
      flushPendingEvents(hub);
    });
  }
  hub.flushTimer = setTimeout(() => {
    hub.flushTimer = null;
    flushPendingEvents(hub);
  }, typeof requestAnimationFrame === "function" ? 50 : 16);
}

function pushEvent(hub: Hub, event: CodexAppEvent): void {
  const delivery = codexEventVisualDelivery(event);
  if (delivery === "ignore") return;
  const receivers = candidates(hub, event);
  if (!receivers) return;
  // Deltas always batch. Only item events need to check subscriber
  // preferences. The index already guarantees at least one match.
  let batchItems = delivery !== "batched-delta" && event.kind === "notification" && (
    event.method === "item/started" ||
    event.method === "item/completed" ||
    event.method === "thread/tokenUsage/updated" ||
    event.method === "turn/moderationMetadata"
  );
  if (batchItems) {
    for (const subscriber of receivers) {
      if (!subscriber.batchItems && subscriberWantsEvent(subscriber, event)) {
        batchItems = false;
        break;
      }
    }
  }
  // A catch-up burst may span many SSE tasks within one frame. Preserve
  // every item in order, flushing before requests, lifecycle and status.
  if (delivery === "batched-delta" || batchItems) {
    const independentThreads = hub.byThread.size > 1 && !hub.byThread.has("");
    hub.pendingEvents.push(event, independentThreads);
    schedulePendingEventFlush(hub);
    return;
  }
  flushPendingEvents(hub);
  deliverEvent(hub, event);
}

function parseEvents(data: unknown): CodexAppEvent[] {
  if (typeof data !== "string") return [];
  try {
    const parsed = JSON.parse(data) as unknown;
    const candidates = Array.isArray(parsed) ? parsed : [parsed];
    return candidates.filter((candidate): candidate is CodexAppEvent => {
      if (!candidate || typeof candidate !== "object") return false;
      const event = candidate as Partial<CodexAppEvent>;
      if (typeof event.method !== "string") return false;
      if (event.kind !== "notification" && event.kind !== "request")
        return false;
      if (!event.params || typeof event.params !== "object") return false;
      return typeof event.receivedAt === "string";
    });
  } catch {
    return [];
  }
}

export function codexLiveToolUseFromEvent(
  event: CodexAppEvent,
  context: CodexLiveNormalizeContext = {},
): CodexLiveToolUse | null {
  const item = codexEventItem(event.params);
  if (
    item?.type === "functionCallOutput" ||
    item?.type === "function_call_output" ||
    item?.type === "custom_tool_call_output"
  ) {
    return null;
  }
  const itemId = codexEventItemId(event);
  if (!itemId) return null;
  const toolName = codexEventToolName(event.method, event.params, context);
  if (!toolName) return null;
  const rawToolInput =
    toolName === "file change" && event.params.changes !== undefined
      ? event.params.changes
      : codexEventToolInput(event.params);
  const normalizedTool =
    item?.type === "custom_tool_call"
      ? codexWrappedToolInvocation(
          stringField(item, "name") === "exec" ? "exec" : toolName,
          rawToolInput,
          context,
          itemId,
        )
      : { name: toolName, input: rawToolInput };
  codexLiveToolNameMap(context).set(itemId, normalizedTool.name);
  const id = `${normalizedTool.name === "file change" ? "codex-file" : "codex-tool"}-${itemId}`;
  let toolInput = normalizedTool.input;
  const inputMap = codexLiveToolInputMap(context);
  const previousInput = inputMap.get(itemId);
  if (
    previousInput !== undefined &&
    codexToolInputQuality(previousInput) > codexToolInputQuality(toolInput)
  ) {
    toolInput = previousInput;
  } else {
    inputMap.set(itemId, toolInput);
  }
  const mediaBlock =
    normalizedTool.name === "view_image"
      ? codexViewImageMediaBlock(toolInput)
      : undefined;
  const approvalFields = codexCommandApprovalFields(event.params);
  const subagentFields = codexSubagentBlockFromToolUse(
    normalizedTool.name,
    toolInput,
  );
  return {
    id,
    toolName: normalizedTool.name,
    toolInput,
    toolUseId: itemId,
    inputQuality: codexToolInputQuality(toolInput),
    ...(normalizedTool.invocations ? { toolInvocations: normalizedTool.invocations } : {}),
    ...approvalFields,
    ...subagentFields,
    ...(mediaBlock ? { mediaBlock } : {}),
  };
}

export function codexLiveToolResultFromEvent(
  event: CodexAppEvent,
  context: CodexLiveNormalizeContext = {},
): CodexLiveToolResult | null {
  const item = codexEventItem(event.params);
  const itemId = codexEventItemId(event);
  const toolName = codexEventToolName(event.method, event.params, context);
  if (!item || !itemId || !toolName) return null;
  if (item.type === "commandExecution") {
    const text = codexCommandExecutionResultText(item);
    return text !== undefined
      ? {
          id: `codex-output-${itemId}`,
          toolName,
          text,
          toolUseId: itemId,
        }
      : null;
  }
  if (item.type === "imageGeneration") {
    return codexImageGenerationHasResult(item)
      ? {
          id: `codex-output-${itemId}`,
          toolName,
          text: "Generated image",
          toolUseId: itemId,
        }
      : null;
  }
  if (
    item.type === "mcpToolCall" ||
    item.type === "dynamicToolCall" ||
    item.type === "functionCallOutput" ||
    item.type === "function_call_output" ||
    item.type === "custom_tool_call_output"
  ) {
    const result = codexGenericToolResultPayload(item);
    if (result === undefined) return null;
    const { text, mediaBlocks } = codexToolOutputBlocksFromPayload(result);
    return {
      id: `codex-output-${itemId}`,
      toolName,
      text,
      toolUseId: itemId,
      ...(mediaBlocks.length > 0 ? { mediaBlocks } : {}),
      ...codexSubagentBlockFromToolOutput(toolName, text),
    };
  }
  return null;
}

export function codexLiveMarkerFromEvent(
  event: CodexAppEvent,
  context: CodexLiveNormalizeContext = {},
): CodexLiveMarker | null {
  const item = codexObjectField(event.params, "item");
  if (event.method === "item/started" && item?.type === "contextCompaction") {
    const id = stringField(item, "id") ?? `${event.seq ?? "context"}`;
    const startedAtMs = finiteNumber(event.params.startedAtMs);
    if (startedAtMs !== undefined) {
      context.compactionStartedAtMs ??= new Map<string, number>();
      context.compactionStartedAtMs.set(id, startedAtMs);
    }
    return null;
  }
  if (event.method === "item/completed" && item?.type === "contextCompaction") {
    const itemId = stringField(item, "id") ?? `${event.seq ?? "context"}`;
    const startedAtMs = context.compactionStartedAtMs?.get(itemId);
    const completedAtMs = finiteNumber(event.params.completedAtMs);
    context.compactionStartedAtMs?.delete(itemId);
    const durationMs =
      startedAtMs !== undefined &&
      completedAtMs !== undefined &&
      completedAtMs >= startedAtMs
        ? completedAtMs - startedAtMs
        : undefined;
    return {
      id: `codex-marker-${itemId}`,
      text: "[Context compacted]",
      ...((context.latestContextTokens !== undefined ||
        durationMs !== undefined) && {
        compaction: {
          ...(context.latestContextTokens !== undefined
            ? { beforeTokens: context.latestContextTokens }
            : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        },
      }),
    };
  }
  if (
    event.method === "context_compacted" ||
    event.params.type === "context_compacted"
  ) {
    return {
      id: `codex-marker-${event.turnId ?? event.params.turnId ?? "context"}-context-${event.seq ?? event.receivedAt}`,
      text: "[Context compacted]",
      ...(context.latestContextTokens !== undefined
        ? { compaction: { beforeTokens: context.latestContextTokens } }
        : {}),
    };
  }
  if (event.method === "warning") {
    const message = stringField(event.params, "message");
    if (!message) return null;
    return {
      id: `codex-marker-${event.turnId ?? event.params.turnId ?? event.seq ?? "warning"}-warning-${event.seq ?? event.receivedAt}`,
      text: `[Warning: ${message}]`,
    };
  }
  if (event.method !== "error") return null;
  const error = event.params.error;
  if (!error || typeof error !== "object") return null;
  const record = error as Record<string, unknown>;
  const message = stringField(record, "message");
  if (event.params.willRetry !== false) {
    if (!message) return null;
    return {
      id: `codex-marker-${event.turnId ?? event.params.turnId ?? event.seq ?? "retry"}-retry-${event.seq ?? event.receivedAt}`,
      text: `[Retrying: ${message}]`,
    };
  }
  const codexErrorInfo = stringField(record, "codexErrorInfo");
  const label =
    codexErrorInfo === "contextWindowExceeded"
      ? "Context window exceeded"
      : (message ?? "Unretryable error");
  return {
    id: `codex-marker-${event.turnId ?? event.params.turnId ?? event.seq ?? "error"}`,
    text: `[Turn failed: ${label}]`,
  };
}

export function codexLiveMessagesEndTurn(
  messages: readonly {
    blocks: readonly { type: string; text?: string }[];
  }[],
): boolean {
  return messages.some((message) =>
    message.blocks.some(
      (block) =>
        block.type === "marker" &&
        /^\[(?:Turn failed|Turn aborted|Task complete)\b/i.test(
          block.text ?? "",
        ),
    ),
  );
}

export function codexLiveMessagesFromEvent(
  event: CodexAppEvent,
  context: CodexLiveNormalizeContext = {},
): CodexAppHistoryMessage[] {
  const messages: CodexAppHistoryMessage[] = [];
  const settings =
    codexObjectField(event.params, "thread_settings") ??
    codexObjectField(event.params, "threadSettings");
  const eventModel =
    stringField(event.params, "model") ??
    (settings ? stringField(settings, "model") : undefined);
  if (eventModel) context.model = eventModel;
  const timestamp = codexLiveItemTimestamp(event);
  if (codexIsUserInputRequest(event)) {
    const requestId = String(event.id ?? event.seq ?? event.receivedAt);
    const blocks = asyncQuestionBlocksFromPayload(event.params, requestId).map(
      (block, index) => ({
        ...block,
        questionId: `${requestId}:${block.questionId ?? index}`,
      }),
    );
    if (blocks.length) {
      messages.push({
        id: `codex-question-request-${requestId}`,
        role: "assistant",
        timestamp,
        blocks,
      });
    }
  }
  const contextSnapshot = codexContextSnapshotFromPayload(event.params);
  if (contextSnapshot) {
    const pending = context.pendingCompactionMarker;
    if (pending?.compaction && contextSnapshot.attributedTokens === 0) {
      const compaction = {
        ...pending.compaction,
        afterTokens: contextSnapshot.totalTokens,
      };
      messages.push(
        codexMarkerMessage(
          pending.id,
          pending.timestamp,
          pending.text,
          compaction,
        ),
      );
      context.pendingCompactionMarker = undefined;
    }
    context.latestContextTokens = contextSnapshot.totalTokens;
  }
  const beforeUsage = context.previousTotalTokenUsage;
  let tokenUsage = codexTokenUsageFromEvent(event, context);
  if (tokenUsage !== undefined) {
    let tokenUsageRanges = codexUsageRange(context, beforeUsage, tokenUsage);
    const usageItem = codexEventItem(event.params);
    const usageItemId = usageItem && (stringField(usageItem, "id") ?? stringField(usageItem, "call_id"));
    if (usageItemId) {
      context.tokenUsageByItem ??= new Map();
      const previousItem = context.tokenUsageByItem.get(usageItemId);
      const cumulative = codexTokenUsageSources(event.params).some((source) =>
        codexObjectField(source, "total_token_usage") ??
        codexObjectField(source, "totalTokenUsage") ??
        codexObjectField(codexObjectField(source, "tokenUsage") ?? {}, "total"),
      );
      // Thread totals yield deltas; a stable item row must retain all of its
      // observed work when a later snapshot replaces the earlier snapshot.
      if (previousItem && cumulative) {
        tokenUsage = { ...tokenUsage };
        for (const key of codexUsageKeys) {
          tokenUsage[key] += previousItem.usage[key];
        }
        tokenUsageRanges = previousItem.ranges && tokenUsageRanges ? [...previousItem.ranges, ...tokenUsageRanges] : undefined;
      }
      context.tokenUsageByItem.set(usageItemId, { usage: tokenUsage, ranges: tokenUsageRanges });
    }
    messages.push({
      id: usageItemId ? `codex-usage-${usageItemId}` : `codex-usage-${event.turnId ?? event.params.turnId ?? "turn"}-${event.seq ?? event.receivedAt}`,
      role: "assistant",
      timestamp,
      ...(context.model ? { model: context.model } : {}),
      tokensUsed: codexOutputTokensFromUsage(tokenUsage),
      tokenUsage,
      ...(tokenUsageRanges ? { tokenUsageRanges } : {}),
      blocks: [],
    });
  }
  const activity = codexSubagentActivityFields(codexEventItem(event.params), context.parentThreadId);
  if (activity) {
    messages.push(codexSubagentActivityMessage(activity, timestamp));
  }
  const liveItem = codexEventItem(event.params);
  messages.push(...codexCollaborationMessages(liveItem, timestamp, context.parentThreadId));
  if (
    (event.method === "item/started" || event.method === "item/completed") &&
    (liveItem?.type === "userMessage" || liveItem?.type === "imageView")
  ) {
    const turnId =
      event.turnId ??
      (typeof event.params.turnId === "string"
        ? event.params.turnId
        : undefined);
    const itemMessages = codexAppMessagesFromThreadItem(
        liveItem,
        turnId,
        timestamp,
        codexLiveToolNameMap(context),
        context,
      );
    const intent = itemMessages.some((message) => message.role === "user")
      ? codexLiveUserMessageIntent(context, turnId, codexEventItemId(event))
      : undefined;
    messages.push(
      ...itemMessages.map((message) =>
        intent && message.role === "user" ? { ...message, intent } : message,
      ),
    );
  }
  if (
    (event.method === "item/started" || event.method === "item/completed") &&
    liveItem?.type === "agentMessage"
  ) {
    const itemId = codexEventItemId(event) ?? "question";
    if (stringField(liveItem, "delivery") === "async") {
      const blocks = asyncQuestionBlocksFromPayload(liveItem, itemId);
      if (blocks.length) {
        messages.push({
          id: `codex-agent-${itemId}`,
          role: "assistant",
          timestamp,
          blocks,
        });
      }
    } else if (event.method === "item/completed") {
      messages.push(
        ...codexAppMessagesFromThreadItem(
          liveItem,
          event.turnId,
          timestamp,
          codexLiveToolNameMap(context),
          context,
        ),
      );
    }
  }
  const liveToolUse = codexLiveToolUseFromEvent(event, context);
  if (liveToolUse && !event.method.endsWith("/outputDelta")) {
    if (liveToolUse.toolName === "request_user_input_async") {
      const blocks = asyncQuestionBlocksFromPayload(
        liveToolUse.toolInput,
        liveToolUse.toolUseId,
      );
      if (blocks.length) {
        messages.push({
          id: `codex-agent-${liveToolUse.toolUseId}`,
          role: "assistant",
          timestamp,
          blocks,
        });
      }
    } else {
      // Completion republishes the tool-use row with richer fields. Preserve
      // an observed execution start instead of moving it to the result time.
      // History/approval timestamps are not authoritative execution starts.
      if (event.method === "item/started") {
        context.toolStartedAt ??= new Map();
        if (!context.toolStartedAt.has(liveToolUse.id)) context.toolStartedAt.set(liveToolUse.id, timestamp);
      }
      messages.push(
        codexToolUseMessage({
          id: liveToolUse.id,
          timestamp: context.toolStartedAt?.get(liveToolUse.id) ?? timestamp,
          toolName: liveToolUse.toolName,
          toolInput: liveToolUse.toolInput,
          toolUseId: liveToolUse.toolUseId,
          approvalPolicy: liveToolUse.approvalPolicy,
          approvalDecision: liveToolUse.approvalDecision,
          sandboxPolicy: liveToolUse.sandboxPolicy,
          extraFields: {
            ...codexSubagentBlockFromToolUse(liveToolUse.toolName, liveToolUse.toolInput),
            ...(liveToolUse.toolInvocations ? { toolInvocations: liveToolUse.toolInvocations } : {}),
          },
          extraBlocks: liveToolUse.mediaBlock ? [liveToolUse.mediaBlock] : [],
        }),
      );
    }
  }
  const liveToolResult = codexLiveToolResultFromEvent(event, context);
  if (liveToolResult && liveToolResult.toolName !== "request_user_input_async") {
    messages.push(
      codexToolResultMessage({
        id: liveToolResult.id,
        timestamp,
        toolName: liveToolResult.toolName,
        toolUseId: liveToolResult.toolUseId,
        text: liveToolResult.text,
        extraFields: codexSubagentBlockFromToolOutput(
          liveToolResult.toolName,
          liveToolResult.text,
        ),
        extraBlocks: liveToolResult.mediaBlocks,
      }),
    );
  }
  const liveGeneratedMedia = codexLiveImageGenerationMedia(event);
  if (liveGeneratedMedia.length > 0) {
    const mediaId =
      liveToolResult?.toolUseId ??
      codexEventItemId(event) ??
      event.seq ??
      "image";
    messages.push({
      id: `codex-media-${mediaId}`,
      role: "assistant",
      timestamp,
      blocks: liveGeneratedMedia,
    });
  }
  const liveMarker = codexLiveMarkerFromEvent(event, context);
  if (liveMarker) {
    messages.push(
      codexMarkerMessage(
        liveMarker.id,
        timestamp,
        liveMarker.text,
        liveMarker.compaction,
      ),
    );
    if (liveMarker.compaction) {
      context.pendingCompactionMarker = { ...liveMarker, timestamp };
    }
  }
  const turnId = eventTurnId(event);
  if (event.method === "turn/completed") {
    const turn = codexObjectField(event.params, "turn");
    const completedTurnId = turnId ?? (turn && stringField(turn, "id"));
    const status = turn && stringField(turn, "status");
    if (completedTurnId && (!status || status === "completed")) {
      messages.push(
        codexCompletedTurnMessage(
          completedTurnId,
          codexUnixSecondsToIso(turn?.completedAt) ?? timestamp,
        ),
      );
    }
  }
  return turnId
    ? messages.map((message) =>
        message.turnId ? message : { ...message, turnId },
      )
    : messages;
}

export function codexAppHistoryMessagesFromThread(
  thread: unknown,
  context: CodexLiveNormalizeContext = {},
  options?: { seedToolScripts?: boolean },
): CodexAppHistoryMessage[] {
  if (!thread || typeof thread !== "object") return [];
  const turns = (thread as Record<string, unknown>).turns;
  if (!Array.isArray(turns)) return [];
  const messages: CodexAppHistoryMessage[] = [];
  const threadRecord = thread as Record<string, unknown>;
  context.parentThreadId = stringField(threadRecord, "parentThreadId") ?? context.parentThreadId;
  const toolNames = codexLiveToolNameMap(context);
  const usageContext: CodexLiveNormalizeContext = {
    model: stringField(threadRecord, "model") ?? context.model,
    parentThreadId: context.parentThreadId,
  };
  for (const turn of turns) {
    if (!turn || typeof turn !== "object") continue;
    const turnRecord = turn as Record<string, unknown>;
    const turnId = stringField(turnRecord, "id");
    const timestamp = codexUnixSecondsToIso(turnRecord.startedAt);
    const completedTimestamp = codexUnixSecondsToIso(turnRecord.completedAt);
    const items = Array.isArray(turnRecord.items) ? turnRecord.items : [];
    const turnMessages: CodexAppHistoryMessage[] = [];
    const userMessageIds: string[] = [];
    for (const rawItem of items) {
      const item =
        rawItem && typeof rawItem === "object"
          ? (rawItem as Record<string, unknown>)
          : undefined;
      const userMessageId =
        item?.type === "userMessage"
          ? stringField(item, "id") ?? stringField(item, "call_id") ?? turnId
          : undefined;
      const itemMessages = codexAppMessagesFromThreadItem(
        rawItem,
        turnId,
        timestamp,
        toolNames,
        usageContext,
      );
      const intent: "steer" | undefined =
        userMessageIds.length > 0 ? "steer" : undefined;
      turnMessages.push(
        ...itemMessages.map((message) =>
          intent && message.role === "user" ? { ...message, intent } : message,
        ),
      );
      if (userMessageId && itemMessages.some((message) => message.role === "user")) userMessageIds.push(userMessageId);
    }
    if (turnId && userMessageIds.length > 0) {
      context.userMessageIdsByTurn ??= new Map<string, Set<string>>();
      context.userMessageIdsByTurn.set(turnId, new Set(userMessageIds));
    }
    if (completedTimestamp && turnMessages.length > 0) {
      const finalIndex = turnMessages.length - 1;
      turnMessages[finalIndex] = {
        ...turnMessages[finalIndex]!,
        timestamp: completedTimestamp,
      };
    }
    const status = stringField(turnRecord, "status");
    if (
      turnId &&
      turnMessages.length &&
      (status === "completed" || (!status && completedTimestamp))
    ) {
      turnMessages.push(codexCompletedTurnMessage(turnId, completedTimestamp));
    }
    messages.push(
      ...turnMessages.map((message) =>
        turnId && !message.turnId ? { ...message, turnId } : message,
      ),
    );
  }
  if (options?.seedToolScripts && usageContext.toolScriptStore?.size) {
    context.toolScriptStore ??= usageContext.toolScriptStore;
  }
  // A resumed history page may already contain the latest cumulative usage.
  // Seed an unobserved live stream. Later refreshes may advance only a proven
  // current epoch; older pages and pre-reset checkpoints must not rewind it.
  if (!context.previousTotalTokenUsage) {
    context.previousTotalTokenUsage = usageContext.previousTotalTokenUsage;
    context.tokenUsageEpoch = usageContext.tokenUsageEpoch;
    for (const message of messages) {
      if (message.id?.startsWith("codex-usage-") && message.tokenUsage) {
        context.tokenUsageByItem ??= new Map();
        context.tokenUsageByItem.set(message.id.slice("codex-usage-".length), { usage: message.tokenUsage, ranges: message.tokenUsageRanges });
      }
    }
  } else {
    const epochs = codexUsageEpochAnchors(messages, (id) =>
      id.startsWith("codex-usage-") ? context.tokenUsageByItem?.get(id.slice("codex-usage-".length))?.ranges : undefined,
    );
    for (const message of messages) {
      if (!message.id?.startsWith("codex-usage-") || !message.tokenUsage || !message.tokenUsageRanges?.length) continue;
      const ranges = message.tokenUsageRanges.map((range) => ({ ...range,
        epoch: range.epoch === undefined ? undefined : epochs.get(message.turnId)?.get(range.epoch) ?? undefined,
      }));
      if (ranges.some((range) => range.epoch === undefined)) continue;
      const latest = ranges.at(-1)!;
      if (latest.epoch !== (context.tokenUsageEpoch ?? 0)) continue;
      const itemId = message.id.slice("codex-usage-".length);
      const previous = context.tokenUsageByItem?.get(itemId);
      if (!previous || message.tokenUsage.total >= previous.usage.total) {
        context.tokenUsageByItem ??= new Map();
        context.tokenUsageByItem.set(itemId, { usage: message.tokenUsage, ranges });
      }
      if (codexUsageKeys.every((key) => latest.end[key] >= context.previousTotalTokenUsage![key])) {
        context.previousTotalTokenUsage = latest.end;
      }
    }
  }
  return messages;
}

/** Immutable creation time reported by app-server for the whole thread.
 * Turn timestamps describe individual requests and must not be promoted to
 * the session start, especially when only a latest-turn page is loaded. */
export function codexAppThreadStartedAt(
  thread: unknown,
): string | undefined {
  if (!thread || typeof thread !== "object") return undefined;
  return codexUnixSecondsToIso(
    (thread as Record<string, unknown>).createdAt,
  );
}

export function codexAppHistoryMessagesFromTurnPage(
  thread: unknown,
  context: CodexLiveNormalizeContext = {},
  options?: { seedToolScripts?: boolean },
): CodexAppHistoryMessage[] {
  if (!thread || typeof thread !== "object") return [];
  const record = thread as Record<string, unknown>;
  const turns = Array.isArray(record.turns) ? [...record.turns] : [];
  return codexAppHistoryMessagesFromThread(
    {
      ...record,
      turns: turns.reverse(),
    },
    context,
    options,
  );
}

export function codexAppHistoryTurnIds(thread: unknown): Set<string> {
  if (!thread || typeof thread !== "object") return new Set();
  const turns = (thread as Record<string, unknown>).turns;
  if (!Array.isArray(turns)) return new Set();
  return new Set(
    turns.flatMap((turn) => {
      if (!turn || typeof turn !== "object") return [];
      const id = stringField(turn as Record<string, unknown>, "id");
      return id ? [id] : [];
    }),
  );
}

export function mergeCodexAppHistoryMessages<
  M extends {
    id?: string;
    blocks: unknown[];
    timestamp?: string;
    role?: string;
    intent?: string;
    turnId?: string;
    tokenUsage?: CodexAppTokenUsage;
    tokenUsageRanges?: CodexUsageRange[];
    tokensUsed?: number;
  },
>(history: readonly M[], current: readonly M[]): M[] {
  const historyIndexById = new Map<string, number>();
  history.forEach((message, index) => {
    if (message.id) historyIndexById.set(message.id, index);
  });
  const currentById = new Map<string, M>();
  current.forEach((message) => {
    if (message.id) currentById.set(message.id, message);
  });

  // Reset counters are local to each parsed page. A stable item observed in
  // both sources anchors its history epoch to the live stream's epoch.
  const usageEpochs = codexUsageEpochAnchors(history, (id) => {
    const message = currentById.get(id);
    return message?.blocks.length === 0 ? message.tokenUsageRanges : undefined;
  });

  // App-server history owns canonical item order. Keep a richer live payload
  // for matching IDs, then restore live-only notifications at the boundary
  // where they occurred relative to the nearest canonical item.
  const canonical = history.map((historyMessage) => {
    const currentMessage = historyMessage.id
      ? currentById.get(historyMessage.id)
      : undefined;
    const selected =
      currentMessage &&
      messagePayloadWeight(currentMessage) >=
        messagePayloadWeight(historyMessage)
        ? currentMessage
        : historyMessage;
    // Receiving a user item before the turn page cannot establish whether it
    // opened the turn or steered it. The canonical page knows its position;
    // payload length must not override that identity after reconnect.
    if (
      historyMessage.role === "user" &&
      (selected.intent !== historyMessage.intent ||
        (historyMessage.turnId && selected.turnId !== historyMessage.turnId))
    ) {
      return {
        ...selected,
        intent: historyMessage.intent,
        turnId: historyMessage.turnId ?? selected.turnId,
      };
    }
    if (selected === historyMessage && selected.tokenUsageRanges) {
      const epochs = usageEpochs.get(selected.turnId);
      return { ...selected, tokenUsageRanges: selected.tokenUsageRanges.map((range) => ({
        ...range,
        // Without an identity anchor, retain the usage but do not use a
        // coincidentally equal page-local counter to erase observed work.
        epoch: range.epoch === undefined ? undefined : epochs?.get(range.epoch) ?? undefined,
      })) };
    }
    return selected;
  });
  const usageCoverage = new Map<string | undefined, Map<number, CodexUsageRange[]>>();
  for (const message of canonical) {
    if (message.blocks.length || !message.tokenUsageRanges) continue;
    const epochs = usageCoverage.get(message.turnId) ?? new Map<number, CodexUsageRange[]>();
    for (const range of message.tokenUsageRanges) {
      if (range.epoch === undefined) continue;
      const ranges = epochs.get(range.epoch) ?? [];
      ranges.push(range);
      epochs.set(range.epoch, ranges);
    }
    usageCoverage.set(message.turnId, epochs);
  }
  for (const epochs of usageCoverage.values()) {
    for (const [epoch, ranges] of epochs) {
      const merged: CodexUsageRange[] = [];
      for (const range of ranges.sort((a, b) => a.start.total - b.start.total)) {
        const previous = merged.at(-1);
        if (previous && range.start.total <= previous.end.total) {
          if (range.end.total > previous.end.total) merged[merged.length - 1] = { ...previous, end: range.end };
        } else merged.push(range);
      }
      epochs.set(epoch, merged);
    }
  }
  const nextCanonicalBoundary = new Array<number | undefined>(current.length);
  let nextBoundary: number | undefined;
  for (let index = current.length - 1; index >= 0; index -= 1) {
    nextCanonicalBoundary[index] = nextBoundary;
    const id = current[index]?.id;
    if (id && historyIndexById.has(id)) {
      nextBoundary = historyIndexById.get(id);
    }
  }
  const previousCanonicalBoundary = new Array<number | undefined>(
    current.length,
  );
  let previousBoundary: number | undefined;
  for (let index = 0; index < current.length; index += 1) {
    previousCanonicalBoundary[index] = previousBoundary;
    const id = current[index]?.id;
    if (id && historyIndexById.has(id)) {
      previousBoundary = historyIndexById.get(id)! + 1;
    }
  }
  const extrasByBoundary = new Map<number, M[]>();
  const historyStart = history.reduce<string | undefined>(
    (earliest, message) =>
      message.timestamp && (!earliest || message.timestamp < earliest)
        ? message.timestamp
        : earliest,
    undefined,
  );
  current.forEach((message, currentIndex) => {
    if (message.id && historyIndexById.has(message.id)) return;
    const boundary =
      nextCanonicalBoundary[currentIndex] ??
      previousCanonicalBoundary[currentIndex] ??
      (historyStart && message.timestamp && message.timestamp < historyStart
        ? 0
        : canonical.length);
    const extras = extrasByBoundary.get(boundary) ?? [];
    extras.push(...codexUncoveredUsageMessages(message, usageCoverage.get(message.turnId)));
    extrasByBoundary.set(boundary, extras);
  });

  const merged: M[] = [];
  for (let boundary = 0; boundary <= canonical.length; boundary += 1) {
    merged.push(...(extrasByBoundary.get(boundary) ?? []));
    if (boundary < canonical.length) merged.push(canonical[boundary]!);
  }
  return merged;
}

/** Only usage-only app-server rows carry this provenance. Subtract canonical
 * coverage using recorded cumulative bucket vectors, never timestamps or text.
 */
function codexUncoveredUsageMessages<M extends {
  blocks: unknown[];
  turnId?: string;
  tokenUsage?: CodexAppTokenUsage;
  tokenUsageRanges?: CodexUsageRange[];
  tokensUsed?: number;
}>(message: M, coverage: ReadonlyMap<number, readonly CodexUsageRange[]> | undefined): M[] {
  if (message.blocks.length || !message.tokenUsage || !message.tokenUsageRanges?.length) return [message];
  const ranges: CodexUsageRange[] = [];
  for (const range of message.tokenUsageRanges) {
    const owners = range.epoch === undefined ? undefined : coverage?.get(range.epoch);
    if (!owners?.length) { ranges.push(range); continue; }
    let low = 0;
    let high = owners.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (owners[middle]!.end.total <= range.start.total) low = middle + 1;
      else high = middle;
    }
    let start = range.start;
    for (let index = low; index < owners.length && start.total < range.end.total; index++) {
      const covered = owners[index]!;
      if (covered.start.total >= range.end.total) break;
      if (covered.start.total > start.total) ranges.push({ ...range, start, end: covered.start });
      start = covered.end.total < range.end.total ? covered.end : range.end;
    }
    if (start === range.start) ranges.push(range);
    else if (start.total < range.end.total) ranges.push({ ...range, start });
  }
  if (!ranges.length) return [];
  if (ranges.length === message.tokenUsageRanges.length && ranges.every((range, index) => range === message.tokenUsageRanges![index])) return [message];
  const usage: CodexAppTokenUsage = { input: 0, cachedInput: 0, cacheWriteInput: 0, output: 0, reasoningOutput: 0, total: 0 };
  for (const range of ranges) {
    const part = codexUsageDifference(range.end, range.start);
    for (const key of codexUsageKeys) usage[key] += part[key];
  }
  return [{ ...message, tokenUsage: usage, tokensUsed: usage.output, tokenUsageRanges: ranges }];
}

/** Reconcile a refreshed latest-turn page with the previous live projection.
 * Older messages before the overlap remain valid. The refreshed range belongs
 * to the authoritative page, while messages newer than that page may have
 * arrived over SSE during the read and must survive. */
export function reconcileCodexAppHistoryMessages<
  M extends { id?: string; blocks: unknown[]; timestamp?: string },
>(
  history: readonly M[],
  current: readonly M[],
  currentAtReadStart: readonly M[] = current,
  options: {
    historySnapshotCapturedDuringActiveTurn?: boolean;
    preserveLiveProjection?: boolean;
  } = {},
): M[] {
  if (history.length === 0) return [...current];
  if (current.length === 0) return [...history];
  // A thread page is a point-in-time snapshot and is not a superset of live
  // app-server notifications. It can arrive behind SSE output and excludes
  // notification-only rows such as usage checkpoints. Keep those live-only
  // rows while restoring the authoritative order of canonical history items.
  if (
    options.historySnapshotCapturedDuringActiveTurn ||
    options.preserveLiveProjection
  ) {
    return mergeCodexAppHistoryMessages(history, current);
  }

  const historyIds = new Set(
    history.flatMap((message) => (message.id ? [message.id] : [])),
  );
  const idsAtReadStart = new Set(
    currentAtReadStart.flatMap((message) => (message.id ? [message.id] : [])),
  );
  const referencesAtReadStart = new Set(currentAtReadStart);
  const arrivedDuringRead = (message: M): boolean =>
    message.id
      ? !idsAtReadStart.has(message.id)
      : !referencesAtReadStart.has(message);
  const overlapIndexes = current.flatMap((message, index) =>
    message.id && historyIds.has(message.id) ? [index] : [],
  );
  const firstOverlap = overlapIndexes.at(0);
  const lastOverlap = overlapIndexes.at(-1);
  const historyStart = history.reduce<string | undefined>(
    (earliest, message) => {
      if (!message.timestamp) return earliest;
      return !earliest || message.timestamp < earliest
        ? message.timestamp
        : earliest;
    },
    undefined,
  );
  const historyEnd = history.reduce<string | undefined>((latest, message) => {
    if (!message.timestamp) return latest;
    return !latest || message.timestamp > latest ? message.timestamp : latest;
  }, undefined);

  const older =
    firstOverlap !== undefined
      ? current.slice(0, firstOverlap)
      : current.filter(
          (message) =>
            !arrivedDuringRead(message) &&
            (!message.id || !historyIds.has(message.id)) &&
            (!historyStart ||
              !message.timestamp ||
              message.timestamp < historyStart),
        );
  const possibleLiveTail =
    lastOverlap !== undefined ? current.slice(lastOverlap + 1) : current;
  const liveTail = possibleLiveTail.filter(
    (message) =>
      (!message.id || !historyIds.has(message.id)) &&
      (arrivedDuringRead(message) ||
        !historyEnd ||
        !message.timestamp ||
        message.timestamp > historyEnd),
  );
  const refreshed = mergeCodexAppHistoryMessages(history, current).filter(
    (message) =>
      message.id ? historyIds.has(message.id) : history.includes(message),
  );
  const seen = new Set<string>();
  return [...older, ...refreshed, ...liveTail].filter((message) => {
    if (!message.id) return true;
    if (seen.has(message.id)) return false;
    seen.add(message.id);
    return true;
  });
}

function codexAppMessagesFromThreadItem(
  rawItem: unknown,
  turnId: string | undefined,
  timestamp: string | undefined,
  toolNames: Map<string, string>,
  usageContext: CodexLiveNormalizeContext = {},
): CodexAppHistoryMessage[] {
  if (!rawItem || typeof rawItem !== "object") return [];
  const item = rawItem as Record<string, unknown>;
  const itemType = stringField(item, "type");
  const itemId =
    stringField(item, "id") ?? stringField(item, "call_id") ?? turnId ?? "item";
  const contextSnapshot = codexContextSnapshotFromPayload(item);
  if (contextSnapshot) {
    if (
      usageContext.pendingCompactionBlock?.compaction &&
      contextSnapshot.attributedTokens === 0
    ) {
      usageContext.pendingCompactionBlock.compaction.afterTokens =
        contextSnapshot.totalTokens;
      usageContext.pendingCompactionBlock = undefined;
    }
    usageContext.latestContextTokens = contextSnapshot.totalTokens;
  }
  const beforeUsage = usageContext.previousTotalTokenUsage;
  const tokenUsage = codexTokenUsageFromPayload(item, usageContext);
  if (tokenUsage !== undefined) {
    const tokenUsageRanges = codexUsageRange(usageContext, beforeUsage, tokenUsage);
    return [
      {
        id: `codex-usage-${itemId}`,
        role: "assistant",
        timestamp,
        ...(usageContext.model ? { model: usageContext.model } : {}),
        tokensUsed: codexOutputTokensFromUsage(tokenUsage),
        tokenUsage,
        ...(tokenUsageRanges ? { tokenUsageRanges } : {}),
        blocks: [],
      },
    ];
  }
  const collaboration = codexCollaborationMessages(item, timestamp, usageContext.parentThreadId);
  if (collaboration.length) return collaboration;
  const activity = codexSubagentActivityFields(item, usageContext.parentThreadId);
  if (activity) {
    return [codexSubagentActivityMessage(activity, timestamp)];
  }
  if (itemType === "userMessage") {
    const blocks = codexUserInputBlocks(item.content);
    return blocks.length
      ? [
          {
            id: `codex-user-${itemId}`,
            role: blocks.some((block) => block.type === "subagent") && blocks.every((block) => block.type === "subagent" || block.type === "media")
              ? "assistant"
              : "user",
            timestamp,
            blocks,
          },
        ]
      : [];
  }
  if (itemType === "agentMessage") {
    const questionBlocks =
      stringField(item, "delivery") === "async"
        ? asyncQuestionBlocksFromPayload(item, itemId)
        : [];
    if (questionBlocks.length) {
      return [{
        id: `codex-agent-${itemId}`,
        role: "assistant",
        timestamp,
        blocks: questionBlocks,
      }];
    }
    const text = stringField(item, "text");
    const activity = text ? codexActivityTextBlocks(text, stringField(item, "phase")) : undefined;
    return text
      ? [
          {
            id: `codex-agent-${itemId}`,
            role: "assistant",
            timestamp,
            blocks: activity ?? [{ type: "text", text }],
          },
        ]
      : [];
  }
  if (itemType === "plan") {
    const text = stringField(item, "text");
    return text
      ? [
          {
            id: `codex-plan-${itemId}`,
            role: "assistant",
            timestamp,
            blocks: [{ type: "thinking", text }],
          },
        ]
      : [];
  }
  if (itemType === "reasoning") {
    const text = codexReasoningText(item);
    return text
      ? [
          {
            id: `codex-plan-${itemId}`,
            role: "assistant",
            timestamp,
            blocks: [{ type: "thinking", text }],
          },
        ]
      : [];
  }
  if (itemType === "commandExecution") {
    return codexCommandExecutionMessages(item, itemId, timestamp);
  }
  if (itemType === "fileChange") {
    return [
      codexToolUseMessage({
        id: `codex-file-${itemId}`,
        timestamp,
        toolName: "file change",
        toolInput: item.changes,
        toolUseId: itemId,
      }),
    ];
  }
  if (itemType === "mcpToolCall" || itemType === "dynamicToolCall") {
    return codexGenericToolMessages(item, itemId, timestamp);
  }
  if (itemType === "function_call" || itemType === "custom_tool_call") {
    const callId = stringField(item, "call_id") ?? itemId;
    const reportedName = stringField(item, "name") ??
      (itemType === "custom_tool_call" ? "custom_tool" : "function_call");
    const rawTool = canonicalCodexToolName(reportedName, stringField(item, "namespace"));
    const rawToolInput =
      itemType === "function_call"
        ? codexToolArguments(item.arguments)
        : (item.input ?? item.arguments);
    const normalized =
      itemType === "custom_tool_call"
        ? codexWrappedToolInvocation(reportedName === "exec" ? reportedName : rawTool, rawToolInput, usageContext)
        : { name: rawTool, input: rawToolInput };
    const tool = normalized.name;
    const toolInput = normalized.input;
    toolNames.set(callId, tool);
    if (tool === "request_user_input_async") {
      const blocks = asyncQuestionBlocksFromPayload(toolInput, callId);
      return blocks.length
        ? [{
            id: `codex-agent-${callId}`,
            role: "assistant",
            timestamp,
            blocks,
          }]
        : [];
    }
    const viewImageMedia =
      tool === "view_image" ? codexViewImageMediaBlock(toolInput) : null;
    return [
      codexToolUseMessage({
        id: `codex-tool-${callId}`,
        timestamp,
        toolName: tool,
        toolInput,
        toolUseId: callId,
        extraFields: {
          ...codexSubagentBlockFromToolUse(tool, toolInput),
          ...(normalized.invocations
            ? { toolInvocations: normalized.invocations }
            : {}),
        },
        extraBlocks: viewImageMedia ? [viewImageMedia] : [],
      }),
    ];
  }
  if (
    itemType === "functionCallOutput" ||
    itemType === "function_call_output" ||
    itemType === "custom_tool_call_output"
  ) {
    const callId = stringField(item, "call_id") ?? itemId;
    const tool = toolNames.get(callId) ?? stringField(item, "name") ?? itemType;
    if (tool === "request_user_input_async") return [];
    const { text: output, mediaBlocks } = codexToolOutputBlocksFromPayload(
      item.output ?? item.result ?? "",
    );
    return [
      codexToolResultMessage({
        id: `codex-output-${callId}`,
        timestamp,
        toolName: tool,
        toolUseId: callId,
        text: output,
        extraFields: codexSubagentBlockFromToolOutput(tool, output),
        extraBlocks: mediaBlocks,
      }),
    ];
  }
  if (itemType === "imageView") {
    const path = stringField(item, "path");
    return path
      ? [
          {
            id: `codex-media-${itemId}`,
            role: "assistant",
            timestamp,
            blocks: [
              {
                type: "media",
                mediaKind: "image",
                path,
                title: "Image",
                alt: "Image",
              },
            ],
          },
        ]
      : [];
  }
  if (itemType === "imageGeneration") {
    const messages = [
      codexToolUseMessage({
        id: `codex-tool-${itemId}`,
        timestamp,
        toolName: "image_generation_call",
        toolInput: codexImageGenerationInput(item),
        toolUseId: itemId,
      }),
    ];
    if (codexImageGenerationHasResult(item)) {
      messages.push(
        codexToolResultMessage({
          id: `codex-output-${itemId}`,
          timestamp,
          toolName: "image_generation_call",
          toolUseId: itemId,
          text: "Generated image",
        }),
      );
    }
    const mediaBlocks = codexImageGenerationMediaBlocks(item, itemId);
    if (mediaBlocks.length > 0) {
      messages.push({
        id: `codex-media-${itemId}`,
        role: "assistant",
        timestamp,
        blocks: mediaBlocks,
      });
    }
    return messages;
  }
  if (itemType === "contextCompaction") {
    const startedAtMs = finiteNumber(item.startedAtMs);
    const completedAtMs = finiteNumber(item.completedAtMs);
    const durationMs =
      finiteNumber(item.durationMs) ??
      (startedAtMs !== undefined &&
      completedAtMs !== undefined &&
      completedAtMs >= startedAtMs
        ? completedAtMs - startedAtMs
        : undefined);
    const block: CodexAppHistoryBlock = {
      type: "marker",
      text: "[Context compacted]",
      ...((usageContext.latestContextTokens !== undefined ||
        durationMs !== undefined) && {
        compaction: {
          ...(usageContext.latestContextTokens !== undefined
            ? { beforeTokens: usageContext.latestContextTokens }
            : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        },
      }),
    };
    usageContext.pendingCompactionBlock = block;
    return [
      codexMarkerMessage(
        `codex-marker-${itemId}`,
        timestamp,
        "[Context compacted]",
        block.compaction,
      ),
    ];
  }
  return [];
}

function codexCollaborationMessages(
  item: unknown,
  timestamp: string | undefined,
  parentThreadId?: string,
): CodexAppHistoryMessage[] {
  return codexCollabAgentToolCallFields(item, parentThreadId).map((activity) => ({
    ...codexSubagentActivityMessage(activity, timestamp),
    id: `codex-subagent-${activity.toolUseId}-${activity.subagentId}`,
  }));
}

function codexSubagentActivityMessage(
  activity: CodexSubagentActivityFields,
  timestamp: string | undefined,
): CodexAppHistoryMessage {
  return {
    id: `codex-subagent-${activity.toolUseId}`,
    role: "assistant",
    timestamp,
    blocks: [{ type: "subagent", ...activity }],
  };
}

function codexTokenUsageFromEvent(
  event: CodexAppEvent,
  context: CodexLiveNormalizeContext = {},
): CodexAppTokenUsage | undefined {
  if (
    event.method !== "token_count" &&
    event.params.type !== "token_count" &&
    !codexPayloadHasTokenUsage(event.params)
  ) {
    return undefined;
  }
  return codexTokenUsageFromPayload(event.params, context);
}

function codexTokenUsageFromPayload(
  payload: Record<string, unknown>,
  context: CodexLiveNormalizeContext = {},
): CodexAppTokenUsage | undefined {
  const sources = codexTokenUsageSources(payload);
  const threadUsage = codexThreadTokenUsageFromSources(sources, context);
  if (threadUsage !== undefined) return threadUsage ?? undefined;
  const lastUsage = codexTokenUsageFromSources(
    sources,
    "last_token_usage",
    "lastTokenUsage",
    "usage",
  );
  const totalUsage = codexTokenUsageFromSources(
    sources,
    "total_token_usage",
    "totalTokenUsage",
  );
  const usage = codexUsageForCheckpoint(lastUsage, totalUsage, context.previousTotalTokenUsage);
  if (totalUsage) codexRememberUsageTotal(context, totalUsage);
  return usage;
}

function codexContextSnapshotFromPayload(
  payload: Record<string, unknown>,
): { totalTokens: number; attributedTokens: number } | undefined {
  for (const source of codexTokenUsageSources(payload)) {
    const tokenUsage = codexObjectField(source, "tokenUsage");
    const record =
      (tokenUsage ? codexObjectField(tokenUsage, "last") : undefined) ??
      codexObjectField(source, "last_token_usage") ??
      codexObjectField(source, "lastTokenUsage");
    const snapshot = contextTokenSnapshotFromUsageRecord(record);
    if (snapshot) return snapshot;
  }
  return undefined;
}

function codexPayloadHasTokenUsage(payload: Record<string, unknown>): boolean {
  return codexTokenUsageSources(payload).some((source) =>
    [
      "tokenUsage",
      "last_token_usage",
      "lastTokenUsage",
      "usage",
      "total_token_usage",
      "totalTokenUsage",
    ].some((key) => codexObjectField(source, key) !== undefined),
  );
}

function codexThreadTokenUsageFromSources(
  sources: Record<string, unknown>[],
  context: CodexLiveNormalizeContext,
): CodexAppTokenUsage | null | undefined {
  for (const source of sources) {
    const tokenUsage = codexObjectField(source, "tokenUsage");
    if (!tokenUsage) continue;
    const lastUsage = codexTokenUsageFromObject(
      codexObjectField(tokenUsage, "last"),
    );
    const totalUsage = codexTokenUsageFromObject(
      codexObjectField(tokenUsage, "total"),
    );
    if (!lastUsage && !totalUsage) continue;
    const usage = codexUsageForCheckpoint(lastUsage, totalUsage, context.previousTotalTokenUsage);
    if (totalUsage) codexRememberUsageTotal(context, totalUsage);
    // null means this representation was handled, with no new billable work.
    // Do not fall through to a stale alias of the same last response.
    return usage ?? null;
  }
  return undefined;
}

function codexTokenUsageSources(
  payload: Record<string, unknown>,
): Record<string, unknown>[] {
  const sources: Record<string, unknown>[] = [];
  const seen = new Set<Record<string, unknown>>();
  const add = (value: Record<string, unknown> | undefined) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    sources.push(value);
  };

  add(payload);
  const info = codexObjectField(payload, "info");
  add(info);
  const item = codexObjectField(payload, "item");
  add(item);
  if (item) add(codexObjectField(item, "info"));
  return sources;
}

function codexTokenUsageFromSources(
  sources: Record<string, unknown>[],
  ...keys: string[]
): CodexAppTokenUsage | undefined {
  for (const source of sources) {
    for (const key of keys) {
      const usage = codexTokenUsageFromObject(codexObjectField(source, key));
      if (usage) return usage;
    }
  }
  return undefined;
}

function codexOutputTokensFromUsage(usage: CodexAppTokenUsage): number {
  return usage.output;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, value)
    : undefined;
}

function codexUserInputBlocks(input: unknown): CodexAppHistoryBlock[] {
  if (!Array.isArray(input)) return [];
  const blocks: CodexAppHistoryBlock[] = [];
  const delivery = codexInterAgentMessageBlock(input);
  if (delivery) blocks.push(delivery);
  let text = "";
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const media = codexMediaBlockFromContent(item);
    if (media) {
      blocks.push(media);
      continue;
    }
    const type = stringField(item, "type");
    if (type === "text" || type === "input_text" || type === "inputText") {
      if (delivery) continue;
      const part = stringField(item, "text");
      if (part) {
        const subagent = codexSubagentNotificationBlock(part);
        if (subagent) blocks.push(subagent);
        else text += part;
      }
    }
  }
  if (text.trim()) blocks.push({ type: "text", text });
  return blocks;
}

function codexCommandExecutionMessages(
  item: Record<string, unknown>,
  itemId: string,
  timestamp: string | undefined,
): CodexAppHistoryMessage[] {
  const messages: CodexAppHistoryMessage[] = [
    codexToolUseMessage({
      id: `codex-tool-${itemId}`,
      timestamp,
      toolName: "exec_command",
      toolInput: cleanCodexToolInput({
        command: stringField(item, "command"),
        cwd: stringField(item, "cwd"),
        source: stringField(item, "source"),
        commandActions: Array.isArray(item.commandActions)
          ? item.commandActions
          : undefined,
      }),
      toolUseId: itemId,
      ...codexCommandApprovalFields(item),
    }),
  ];
  const output = codexCommandExecutionResultText(item);
  if (output !== undefined) {
    messages.push(
      codexToolResultMessage({
        id: `codex-output-${itemId}`,
        timestamp,
        toolName: "exec_command",
        toolUseId: itemId,
        text: output,
      }),
    );
  }
  return messages;
}

function codexCommandExecutionResultText(
  item: Record<string, unknown>,
): string | undefined {
  const output =
    typeof item.aggregatedOutput === "string"
      ? item.aggregatedOutput
      : undefined;
  const exitCode =
    typeof item.exitCode === "number" && Number.isFinite(item.exitCode)
      ? item.exitCode
      : undefined;
  const durationMs =
    typeof item.durationMs === "number" && Number.isFinite(item.durationMs)
      ? item.durationMs
      : undefined;
  const completed = stringField(item, "status") === "completed";
  if (output === undefined && exitCode === undefined && !completed) {
    return undefined;
  }
  if (!completed && exitCode === undefined && durationMs === undefined) {
    return output === undefined ? undefined : boundedCodexLiveOutput(output);
  }
  const seconds = durationMs !== undefined ? Math.max(0, durationMs / 1000) : 0;
  return boundedCodexLiveOutput(
    `Exit code: ${exitCode ?? 0}\nWall time: ${seconds.toFixed(4)} seconds\nOutput:\n${output ?? ""}`,
  );
}

function codexGenericToolName(item: Record<string, unknown>): string {
  const tool = stringField(item, "tool") ?? stringField(item, "type") ?? "tool";
  return codexComputerUseToolName(tool, stringField(item, "server")) ?? tool;
}

function codexGenericToolMessages(
  item: Record<string, unknown>,
  itemId: string,
  timestamp: string | undefined,
): CodexAppHistoryMessage[] {
  const tool = codexGenericToolName(item);
  const toolInput = codexToolArguments(item.arguments);
  const viewImageMedia =
    tool === "view_image" ? codexViewImageMediaBlock(toolInput) : null;
  const messages: CodexAppHistoryMessage[] = [
    codexToolUseMessage({
      id: `codex-tool-${itemId}`,
      timestamp,
      toolName: tool,
      toolInput,
      toolUseId: itemId,
      extraFields: codexSubagentBlockFromToolUse(tool, toolInput),
      extraBlocks: viewImageMedia ? [viewImageMedia] : [],
    }),
  ];
  const result = codexGenericToolResultPayload(item);
  if (result !== undefined && result !== null) {
    const { text, mediaBlocks } = codexToolOutputBlocksFromPayload(result);
    messages.push(
      codexToolResultMessage({
        id: `codex-output-${itemId}`,
        timestamp,
        toolName: tool,
        toolUseId: itemId,
        text,
        extraFields: codexSubagentBlockFromToolOutput(tool, text),
        extraBlocks: mediaBlocks,
      }),
    );
  }
  return messages;
}

function codexSubagentBlockFromToolUse(
  tool: string,
  input: unknown,
): Partial<CodexAppHistoryBlock> {
  if (tool !== "spawn_agent" && tool !== "wait_agent") return {};
  const record =
    input && typeof input === "object"
      ? (input as Record<string, unknown>)
      : {};
  const targets = Array.isArray(record.targets)
    ? record.targets.filter(
        (target): target is string => typeof target === "string",
      )
    : [];
  return definedHistoryFields({
    subagentAction: tool === "spawn_agent" ? "spawn" : "wait",
    subagentStatus: tool === "spawn_agent" ? "running" : "unknown",
    subagentId:
      stringField(record, "agent_id") ??
      (targets.length === 1 ? targets[0] : undefined),
    subagentType: stringField(record, "agent_type"),
    subagentModel: stringField(record, "model"),
    subagentEffort: stringField(record, "reasoning_effort"),
    subagentMessage: stringField(record, "message"),
  });
}

function codexSubagentBlockFromToolOutput(
  tool: string | undefined,
  output: string,
): Partial<CodexAppHistoryBlock> {
  if (tool !== "spawn_agent" && tool !== "wait_agent") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object") return {};
  const record = parsed as Record<string, unknown>;
  if (tool === "spawn_agent") {
    return definedHistoryFields({
      subagentAction: "spawn",
      subagentStatus: "running",
      subagentId: stringField(record, "agent_id"),
      subagentNickname: stringField(record, "nickname"),
    });
  }
  const status = record.status;
  if (!status || typeof status !== "object") return { subagentAction: "wait" };
  const entries = Object.entries(status as Record<string, unknown>);
  if (entries.length !== 1) return { subagentAction: "wait" };
  const [subagentId, rawState] = entries[0]!;
  const state =
    rawState && typeof rawState === "object"
      ? (rawState as Record<string, unknown>)
      : {};
  const completed = stringField(state, "completed");
  const failed = stringField(state, "failed") ?? stringField(state, "error");
  return definedHistoryFields({
    subagentAction: "wait",
    subagentId,
    subagentStatus: completed ? "completed" : failed ? "failed" : "unknown",
    subagentResult: completed ?? failed ?? output,
  });
}

function codexSubagentNotificationBlock(
  text: string,
): CodexAppHistoryBlock | null {
  const match = text
    .trim()
    .match(
      /^<subagent_notification>\s*([\s\S]*?)\s*<\/subagent_notification>$/,
    );
  if (!match) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]!);
  } catch {
    return {
      type: "subagent",
      text,
      subagentAction: "notification",
      subagentStatus: "unknown",
    };
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  const status =
    record.status && typeof record.status === "object"
      ? (record.status as Record<string, unknown>)
      : {};
  const completed = stringField(status, "completed");
  const failed = stringField(status, "failed") ?? stringField(status, "error");
  const running = stringField(status, "running");
  const result = completed ?? failed ?? running;
  const block: CodexAppHistoryBlock = {
    type: "subagent",
    text: result,
    subagentAction: "notification",
    subagentStatus: completed
      ? "completed"
      : failed
        ? "failed"
        : running
          ? "running"
          : "unknown",
  };
  const subagentId = stringField(record, "agent_path");
  if (subagentId) block.subagentId = subagentId;
  if (result) block.subagentResult = result;
  return block;
}

function definedHistoryFields(
  fields: Partial<CodexAppHistoryBlock>,
): Partial<CodexAppHistoryBlock> {
  const out: Partial<CodexAppHistoryBlock> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) {
      (out as Record<string, unknown>)[key] = value;
    }
  }
  return out;
}

function codexGenericToolResultPayload(item: Record<string, unknown>): unknown {
  return item.result ?? item.output ?? item.contentItems ?? item.error;
}

function codexToolUseMessage(opts: {
  id: string;
  timestamp: string | undefined;
  toolName: string;
  toolInput: unknown;
  toolUseId: string;
  approvalPolicy?: string;
  approvalsReviewer?: string;
  approvalDecision?: string;
  sandboxPolicy?: string;
  extraFields?: Partial<CodexAppHistoryBlock>;
  extraBlocks?: CodexAppHistoryBlock[];
}): CodexAppHistoryMessage {
  return {
    id: opts.id,
    role: "assistant",
    timestamp: opts.timestamp,
    blocks: [
      {
        type: "tool_use",
        toolName: opts.toolName,
        toolInput: opts.toolInput,
        toolUseId: opts.toolUseId,
        ...(opts.approvalPolicy ? { approvalPolicy: opts.approvalPolicy } : {}),
        ...(opts.approvalsReviewer ? { approvalsReviewer: opts.approvalsReviewer } : {}),
        ...(opts.approvalDecision
          ? { approvalDecision: opts.approvalDecision }
          : {}),
        ...(opts.sandboxPolicy ? { sandboxPolicy: opts.sandboxPolicy } : {}),
        ...(opts.extraFields ?? {}),
      },
      ...(opts.extraBlocks ?? []),
    ],
  };
}

function codexToolResultMessage(opts: {
  id: string;
  timestamp: string | undefined;
  toolName: string;
  toolUseId: string;
  text: string;
  extraFields?: Partial<CodexAppHistoryBlock>;
  extraBlocks?: CodexAppHistoryBlock[];
}): CodexAppHistoryMessage {
  return {
    id: opts.id,
    role: "tool",
    timestamp: opts.timestamp,
    blocks: [
      {
        type: "tool_result",
        toolName: opts.toolName,
        toolUseId: opts.toolUseId,
        text: opts.text,
        ...(opts.extraFields ?? {}),
      },
      ...(opts.extraBlocks ?? []),
    ],
  };
}

function codexCompletedTurnMessage(
  turnId: string,
  timestamp: string | undefined,
): CodexAppHistoryMessage {
  return {
    ...codexMarkerMessage(
      `codex-turn-complete-${turnId}`,
      timestamp,
      "[Task complete]",
    ),
    turnId,
  };
}

function codexMarkerMessage(
  id: string,
  timestamp: string | undefined,
  text: string,
  compaction?: CodexAppHistoryBlock["compaction"],
): CodexAppHistoryMessage {
  return {
    id,
    role: "system",
    timestamp,
    blocks: [{ type: "marker", text, ...(compaction ? { compaction } : {}) }],
  };
}

function codexMediaTitleFromPath(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function codexViewImageMediaBlock(input: unknown): CodexAppHistoryBlock | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  const path = stringField(record, "path");
  if (!path) return null;
  const title =
    stringField(record, "title") ??
    stringField(record, "name") ??
    codexMediaTitleFromPath(path);
  return {
    type: "media",
    mediaKind: "image",
    path,
    title,
    alt: title,
  };
}

function codexObjectField(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const value = record[key];
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

const CODEX_DATA_URL_PREFIX_RE = /^data:([^;,]+)?(?:;[^,]*)?,/i;

function codexDataUrlMimeType(url: string | undefined): string | undefined {
  const match = url?.match(CODEX_DATA_URL_PREFIX_RE);
  return match?.[1] || undefined;
}

function codexMediaKindFrom(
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

function codexMediaBlockFromContent(
  raw: Record<string, unknown>,
): CodexAppHistoryBlock | null {
  const type = stringField(raw, "type");
  const source = codexObjectField(raw, "source");
  const imageUrl = codexObjectField(raw, "image_url");
  const outputImage = codexObjectField(raw, "output_image");
  const file = codexObjectField(raw, "file");
  const container = outputImage ?? imageUrl ?? source ?? file ?? raw;
  const path =
    stringField(raw, "path") ??
    stringField(raw, "file_path") ??
    stringField(raw, "filePath") ??
    stringField(container, "path") ??
    stringField(container, "file_path") ??
    stringField(container, "filePath");
  const url =
    stringField(raw, "url") ??
    stringField(raw, "image_url") ??
    stringField(container, "url") ??
    stringField(container, "image_url");
  const dataUrlMimeType = codexDataUrlMimeType(url);
  const mimeType =
    stringField(raw, "mime_type") ??
    stringField(raw, "mimeType") ??
    stringField(raw, "media_type") ??
    stringField(container, "mime_type") ??
    stringField(container, "mimeType") ??
    stringField(container, "media_type") ??
    dataUrlMimeType;
  const sourceRef = path ?? url;
  const kind = codexMediaKindFrom(type, mimeType, sourceRef);
  const isMediaType =
    type === "image" ||
    type === "input_image" ||
    type === "output_image" ||
    type === "localImage" ||
    type === "file" ||
    type === "artifact" ||
    type === "input_file" ||
    type === "output_file";
  if (!isMediaType && !sourceRef && !mimeType) return null;
  const title =
    stringField(raw, "title") ??
    stringField(raw, "name") ??
    stringField(raw, "filename") ??
    stringField(container, "title") ??
    stringField(container, "name") ??
    stringField(container, "filename") ??
    (kind === "image"
      ? "Image"
      : path
        ? codexMediaTitleFromPath(path)
        : "Artifact");
  const alt =
    stringField(raw, "alt") ??
    stringField(raw, "alt_text") ??
    stringField(container, "alt") ??
    stringField(container, "alt_text") ??
    title;
  const block: CodexAppHistoryBlock = {
    type: "media",
    mediaKind: kind,
    title,
    alt,
  };
  if (mimeType) block.mimeType = mimeType;
  if (path) block.path = path;
  if (url) block.url = url;
  else if (kind === "image" && mimeType?.toLowerCase().startsWith("image/")) {
    const data = stringField(container, "data") ?? stringField(raw, "data");
    if (data) block.url = `data:${mimeType};base64,${data.replace(/\s+/g, "")}`;
  }
  return block;
}

function codexToolOutputBlocksFromPayload(output: unknown): {
  text: string;
  mediaBlocks: CodexAppHistoryBlock[];
} {
  if (typeof output === "string") return { text: output, mediaBlocks: [] };
  if (!Array.isArray(output)) {
    if (output && typeof output === "object") {
      const record = output as Record<string, unknown>;
      if (Array.isArray(record.content)) {
        const parsed = codexToolOutputBlocksFromPayload(record.content);
        if (parsed.text || parsed.mediaBlocks.length) {
          const { content, isError, ...metadata } = record;
          if (isError === true) metadata.isError = true;
          const details = Object.keys(metadata).length ? stringifyPayload(metadata) : "";
          return { text: [parsed.text, details].filter(Boolean).join("\n"), mediaBlocks: parsed.mediaBlocks };
        }
      }
    }
    return { text: stringifyPayload(output), mediaBlocks: [] };
  }
  const textParts: string[] = [];
  const mediaBlocks: CodexAppHistoryBlock[] = [];
  for (const raw of output) {
    if (typeof raw === "string") {
      if (raw.trim()) textParts.push(raw);
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const media = codexMediaBlockFromContent(item);
    if (media) {
      mediaBlocks.push(media);
      continue;
    }
    const text = stringField(item, "text") ?? stringField(item, "content");
    if (!text) continue;
    const type = stringField(item, "type");
    if (
      type === undefined ||
      type === "text" ||
      type === "input_text" ||
      type === "output_text" ||
      type === "inputText" ||
      type === "outputText"
    ) {
      textParts.push(text);
    }
  }
  return { text: textParts.join("\n"), mediaBlocks };
}

function codexImageGenerationInput(
  item: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return cleanCodexToolInput({
    prompt: stringField(item, "prompt"),
    status: stringField(item, "status"),
    size: stringField(item, "size"),
    quality: stringField(item, "quality"),
  });
}

function codexImageGenerationHasResult(item: Record<string, unknown>): boolean {
  return (
    !!stringField(item, "savedPath") ||
    !!stringField(item, "path") ||
    !!stringField(item, "url") ||
    !!stringField(item, "result")
  );
}

function codexImageGenerationMediaBlocks(
  item: Record<string, unknown>,
  itemId: string,
): CodexAppHistoryBlock[] {
  const path = stringField(item, "savedPath") ?? stringField(item, "path");
  const url = stringField(item, "url");
  const mimeType =
    stringField(item, "mimeType") ?? stringField(item, "mime_type");
  const title = path ? codexMediaTitleFromPath(path) : "Generated image";
  if (!path && !url) return [];
  return [
    {
      type: "media",
      mediaKind: "image",
      ...(mimeType ? { mimeType } : {}),
      ...(path ? { path } : {}),
      ...(url ? { url } : {}),
      title,
      alt: title,
      toolName: "image_generation_call",
      toolUseId: itemId,
    },
  ];
}

function codexLiveImageGenerationMedia(
  event: CodexAppEvent,
): CodexAppHistoryBlock[] {
  const item = codexEventItem(event.params);
  const itemId = codexEventItemId(event);
  if (!item || item.type !== "imageGeneration" || !itemId) return [];
  return codexImageGenerationMediaBlocks(item, itemId);
}

function codexToolArguments(input: unknown): unknown {
  if (typeof input !== "string") return input;
  try {
    return JSON.parse(input);
  } catch {
    return input;
  }
}

interface CodexWrappedToolInvocation {
  name: string;
  input: unknown;
  invocations?: readonly { toolName: string; toolInput: unknown }[];
}

function codexWrappedToolInvocation(
  name: string,
  input: unknown,
  context: CodexLiveNormalizeContext,
  liveItemId?: string,
): CodexWrappedToolInvocation {
  const canonicalName = canonicalCodexToolName(name);
  if (typeof input !== "string" || canonicalName !== "exec_command") {
    return { name: canonicalName, input };
  }
  const cached = liveItemId && context.toolScriptItems?.get(liveItemId);
  if (cached && cached.source === input) return cached.invocation;
  context.toolScriptStore ??= new Map();
  const invocations = parseCodexToolScriptInvocations(input, context.toolScriptStore);
  const invocation = primaryCodexToolScriptInvocation(invocations);
  const normalized = invocation
    ? {
        name: invocation.toolName,
        input: invocation.toolInput,
        ...(invocations.length > 1 ? { invocations } : {}),
      }
    : { name: name === "exec" ? "codex_tool_script" : canonicalName, input };
  if (liveItemId && input.length <= 128 * 1024) {
    const items = context.toolScriptItems ??= new Map();
    items.delete(liveItemId);
    if (items.size >= 32) items.delete(items.keys().next().value!);
    items.set(liveItemId, { source: input, invocation: normalized });
  }
  return normalized;
}

function codexReasoningText(item: Record<string, unknown>): string | undefined {
  const summary = Array.isArray(item.summary) ? item.summary : [];
  const content = Array.isArray(item.content) ? item.content : [];
  const text = [...summary, ...content]
    .map(codexReasoningPartText)
    .filter((part): part is string => typeof part === "string" && !!part.trim())
    .join("\n\n")
    .trim();
  return text || undefined;
}

function codexReasoningPartText(part: unknown): string | undefined {
  if (typeof part === "string") return part.trim() ? part : undefined;
  if (!part || typeof part !== "object") return undefined;
  const text = stringField(part as Record<string, unknown>, "text");
  return text?.trim() ? text : undefined;
}

function stringifyPayload(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function codexUnixSecondsToIso(value: unknown): string | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? new Date(value * 1000).toISOString()
    : undefined;
}

function codexUnixMillisecondsToIso(value: unknown): string | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? new Date(value).toISOString()
    : undefined;
}

function codexLiveItemTimestamp(event: CodexAppEvent): string {
  if (event.method === "item/started") {
    return (
      codexUnixMillisecondsToIso(event.params.startedAtMs) ?? event.receivedAt
    );
  }
  if (event.method === "item/completed") {
    return (
      codexUnixMillisecondsToIso(event.params.completedAtMs) ?? event.receivedAt
    );
  }
  return event.receivedAt;
}

function messagePayloadWeight(message: { blocks: unknown[]; tokenUsage?: { total: number } }): number {
  // Usage-only item snapshots have no blocks, but a completed snapshot can
  // carry more accounted work than its earlier started snapshot.
  let weight = message.blocks.length === 0 ? message.tokenUsage?.total ?? 0 : 0;
  for (const block of message.blocks) {
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (typeof record.text === "string") weight += record.text.length;
    if (record.toolInput !== undefined) weight += 100;
    if (record.path || record.url) weight += 50;
  }
  return weight;
}

export function codexEventItemId(
  event: Pick<CodexAppEvent, "params" | "turnId">,
): string | undefined {
  const item = codexEventItem(event.params);
  if (
    (item?.type === "function_call" ||
      item?.type === "custom_tool_call" ||
      item?.type === "functionCallOutput" ||
    item?.type === "function_call_output" ||
      item?.type === "custom_tool_call_output") &&
    typeof item.call_id === "string"
  ) {
    return item.call_id;
  }
  return typeof event.params.itemId === "string"
    ? event.params.itemId
    : typeof event.params.callId === "string"
      ? event.params.callId
      : typeof item?.id === "string"
        ? item.id
        : typeof item?.call_id === "string"
          ? item.call_id
          : event.turnId;
}

export function codexToolInputQuality(input: unknown): number {
  if (typeof input === "string") return input.trim() ? 3 : 0;
  if (!input || typeof input !== "object") return 0;
  const record = input as Record<string, unknown>;
  let quality = 0;
  for (const [key, value] of Object.entries(record)) {
    if (
      key === "itemId" ||
      key === "turnId" ||
      key === "delta" ||
      key === "output" ||
      key === "stdout" ||
      key === "stderr"
    ) {
      continue;
    }
    if (value === undefined || value === null || value === "") continue;
    quality += key === "cmd" || key === "command" || key === "changes" ? 2 : 1;
  }
  return quality;
}

function codexEventToolName(
  method: string,
  params?: Record<string, unknown>,
  context: CodexLiveNormalizeContext = {},
): string | null {
  const item = params ? codexEventItem(params) : undefined;
  if (item?.type === "commandExecution") return "exec_command";
  if (item?.type === "fileChange") return "file change";
  if (item?.type === "imageGeneration") return "image_generation_call";
  if (item?.type === "mcpToolCall" || item?.type === "dynamicToolCall") {
    return codexGenericToolName(item);
  }
  if (item?.type === "function_call" || item?.type === "custom_tool_call") {
    return canonicalCodexToolName(stringField(item, "name") ?? item.type, stringField(item, "namespace"));
  }
  if (method === "item/tool/call" && params) {
    return stringField(params, "tool") ?? "dynamicToolCall";
  }
  if (
    item?.type === "functionCallOutput" ||
    item?.type === "function_call_output" ||
    item?.type === "custom_tool_call_output"
  ) {
    const itemId =
      typeof item.call_id === "string"
        ? item.call_id
        : typeof item.id === "string"
          ? item.id
          : undefined;
    return (
      stringField(item, "name") ??
      (itemId ? context.toolNames?.get(itemId) : undefined) ??
      item.type
    );
  }
  if (method.includes("commandExecution") || method.includes("command/exec")) {
    return "exec_command";
  }
  if (method.includes("process/")) return "exec_command";
  if (method.includes("fileChange")) return "file change";
  return null;
}

function codexEventToolInput(params: Record<string, unknown>): unknown {
  const item = codexEventItem(params);
  if (item?.type === "commandExecution") {
    return cleanCodexToolInput({
      command: stringField(item, "command"),
      cwd: stringField(item, "cwd"),
      source: stringField(item, "source"),
      commandActions: Array.isArray(item.commandActions)
        ? item.commandActions
        : undefined,
    });
  }
  if (item?.type === "fileChange") {
    return cleanCodexToolInput({
      changes: item.changes,
      cwd: stringField(item, "cwd"),
    });
  }
  if (item?.type === "imageGeneration") {
    return codexImageGenerationInput(item);
  }
  if (item?.type === "mcpToolCall" || item?.type === "dynamicToolCall") {
    const input = codexToolArguments(item.arguments);
    return input && typeof input === "object"
      ? (input as Record<string, unknown>)
      : input === undefined
        ? undefined
        : { value: input };
  }
  if (
    typeof params.callId === "string" &&
    typeof params.tool === "string" &&
    "arguments" in params
  ) {
    const input = codexToolArguments(params.arguments);
    return input && typeof input === "object"
      ? (input as Record<string, unknown>)
      : input === undefined
        ? undefined
        : { value: input };
  }
  if (item?.type === "function_call" || item?.type === "custom_tool_call") {
    return item.type === "function_call"
      ? codexToolArguments(item.arguments)
      : (item.input ?? item.arguments);
  }
  const input: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (
      key === "delta" ||
      key === "threadId" ||
      key === "turnId" ||
      key === "itemId" ||
      value === undefined
    ) {
      continue;
    }
    input[key] = value;
  }
  return Object.keys(input).length ? input : undefined;
}

function codexCommandApprovalFields(
  params: Record<string, unknown>,
): Pick<
  CodexAppHistoryBlock,
  "approvalPolicy" | "approvalDecision" | "sandboxPolicy"
> {
  const item = codexEventItem(params);
  const source = item ?? params;
  const approvalPolicy =
    stringField(source, "approvalPolicy") ??
    stringField(source, "approval_policy");
  const approvalDecision =
    stringField(source, "approvalDecision") ??
    stringField(source, "approvalStatus") ??
    stringField(source, "decision");
  const sandboxPolicy =
    stringField(source, "sandboxPolicy") ??
    stringField(source, "sandbox_policy") ??
    codexSandboxPolicyLabel(source.sandboxPolicy) ??
    codexSandboxPolicyLabel(source.sandbox_policy);
  return {
    ...(approvalPolicy ? { approvalPolicy } : {}),
    ...(approvalDecision ? { approvalDecision } : {}),
    ...(sandboxPolicy ? { sandboxPolicy } : {}),
  };
}

function codexSandboxPolicyLabel(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (!value || typeof value !== "object") return undefined;
  const type = (value as Record<string, unknown>).type;
  return typeof type === "string" && type.trim() ? type.trim() : undefined;
}

function codexEventItem(
  params: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return params.item && typeof params.item === "object"
    ? (params.item as Record<string, unknown>)
    : undefined;
}

function stringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function cleanCodexToolInput(
  input: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null || value === "") continue;
    out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

function createHub(daemonId: string | undefined): Hub {
  const es = new (eventSourceCtor())(eventSourceUrl(daemonId));
  const hub: Hub = {
    es,
    state: "connecting",
    subscribers: new Set(),
    byThread: new Map(),
    pendingEvents: new CodexDeferredEventBuffer(Number.POSITIVE_INFINITY),
    flushFrame: null,
    flushTimer: null,
  };
  es.onopen = () => setState(hub, "live");
  es.onerror = () => {
    // A queued event delivered after the disconnect would mark the view
    // live again, bypassing history reconciliation when the stream reopens.
    flushPendingEvents(hub);
    setState(hub, "reconnecting");
  };
  es.addEventListener("codex", (msg) => {
    for (const event of parseEvents(msg.data)) pushEvent(hub, event);
  });
  return hub;
}

export function subscribeCodexEvents(
  daemonId: string | undefined,
  threadId: string | undefined,
  subscriber: CodexAppEventSubscriber,
): () => void {
  const key = daemonKey(daemonId);
  let hub = hubs.get(key);
  if (!hub) {
    hub = createHub(daemonId);
    hubs.set(key, hub);
  }
  // A subscriber owns only events received after it mounted. Flush any
  // already-scheduled batch before adding it; durable thread history supplies
  // the older projection.
  flushPendingEvents(hub);
  const hubSubscriber: HubSubscriber = { ...subscriber, threadId };
  hub.subscribers.add(hubSubscriber);
  const threadKey = threadId ?? "";
  const group = hub.byThread.get(threadKey) ?? new Set<HubSubscriber>();
  group.add(hubSubscriber);
  hub.byThread.set(threadKey, group);
  hubSubscriber.onState?.(hub.state);
  return () => {
    const current = hubs.get(key);
    if (!current?.subscribers.has(hubSubscriber)) return;
    flushPendingEvents(current);
    current.subscribers.delete(hubSubscriber);
    group.delete(hubSubscriber);
    if (!group.size) current.byThread.delete(threadKey);
    if (current.subscribers.size > 0) return;
    current.es.close();
    hubs.delete(key);
  };
}

export function __setCodexEventSourceCtorForTests(
  ctor: EventSourceConstructor | null,
): void {
  eventSourceCtorForTests = ctor;
}

export function __resetCodexEventStreamsForTests(): void {
  for (const hub of hubs.values()) {
    flushPendingEvents(hub);
    hub.es.close();
  }
  hubs.clear();
  eventSourceCtorForTests = null;
}
