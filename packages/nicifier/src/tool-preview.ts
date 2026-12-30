import { parse, type AnyNode, type CallExpression, type Expression } from "acorn";
import type {
  VisualFileEdit,
  VisualFileEditSummary,
  VisualMediaBlock,
  VisualToolBlock as MessageBlock,
} from "./core/index.js";
import {
  summarizeDirectScriptCommand,
  summarizeSystemProbe,
  summarizeWorkflowCli,
  systemProbeLabel,
} from "./core/index.js";
import {
  isPythonRuntime,
  parsePythonInvocation,
} from "./core/recognizers/scripts.js";
import { localPathFromFileUrl } from "./core/recognizers/common.js";
import type {
  VisualCommandSummary,
  VisualToolEnvAssignment,
} from "./core/index.js";

export type {
  VisualCommandSummary,
  VisualToolEnvAssignment,
} from "./core/index.js";

export interface VisualToolResultText {
  title: string;
  body: string;
  wrappedCodexChunk: boolean;
  wallTimeSeconds?: number;
  exitCode?: number;
  originalTokenCount?: number;
  processRunning?: boolean;
  processSessionId?: number;
}

export interface CodexToolScriptInvocation {
  toolName: string;
  toolInput: unknown;
}

export interface CodexSubagentActivityFields {
  toolUseId: string;
  subagentId: string;
  subagentNickname?: string;
  subagentIsParent?: boolean;
  subagentAction: "spawn" | "wait" | "notification";
  subagentStatus: "running" | "completed" | "failed" | "unknown";
  subagentModel?: string;
  subagentEffort?: string;
  subagentMessage?: string;
  subagentResult?: string;
}

/** Normalize the same Codex subagent lifecycle item from its JSONL
 * snake_case/PascalCase representation and app-server camelCase shape. */
export function codexSubagentActivityFields(
  value: unknown,
  parentThreadId?: string,
): CodexSubagentActivityFields | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  if (item.type !== "SubAgentActivity" && item.type !== "subAgentActivity") {
    return undefined;
  }
  const toolUseId = subagentStringField(item.id);
  const subagentId = subagentStringField(
    item.agent_thread_id ?? item.agentThreadId,
  );
  const kind = subagentStringField(item.kind);
  if (!toolUseId || !subagentId || !kind) return undefined;
  const path = subagentStringField(item.agent_path ?? item.agentPath);
  const nickname = path
    ?.replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .pop();
  const model = subagentStringField(item.model);
  const effort = subagentStringField(item.reasoning_effort ?? item.reasoningEffort);
  return {
    toolUseId,
    subagentId,
    ...(nickname ? { subagentNickname: nickname } : {}),
    ...(subagentId === parentThreadId ? { subagentIsParent: true } : {}),
    ...(model ? { subagentModel: model } : {}),
    ...(effort ? { subagentEffort: effort } : {}),
    subagentAction: kind === "started" ? "spawn" : "notification",
    subagentStatus:
      kind === "completed"
        ? "completed"
        : kind === "interrupted"
          ? "failed"
          : "running",
  };
}

/** App-server and JSONL carry the same collaboration call in camel/snake case.
 * Completion of the call is distinct from completion of each target agent. */
export function codexCollabAgentToolCallFields(
  value: unknown,
  parentThreadId?: string,
): CodexSubagentActivityFields[] {
  if (!value || typeof value !== "object") return [];
  const item = value as Record<string, unknown>;
  if (item.type !== "collabAgentToolCall" && item.type !== "CollabAgentToolCall") return [];
  const toolUseId = subagentStringField(item.id);
  if (!toolUseId) return [];
  const rawStates = item.agentsStates ?? item.agents_states;
  const states = rawStates && typeof rawStates === "object"
    ? rawStates as Record<string, unknown> : {};
  const rawTargets = item.receiverThreadIds ?? item.receiver_thread_ids;
  const targets = new Set([
    ...(Array.isArray(rawTargets) ? rawTargets.filter((id): id is string => typeof id === "string") : []),
    ...Object.keys(states),
  ]);
  const model = subagentStringField(item.model);
  const effort = subagentStringField(item.reasoningEffort ?? item.reasoning_effort);
  const prompt = subagentStringField(item.prompt);
  return [...targets].map((id) => {
    const state = states[id] && typeof states[id] === "object"
      ? states[id] as Record<string, unknown> : {};
    const status = subagentStringField(state.status);
    const result = subagentStringField(state.message);
    const spawn = item.tool === "spawnAgent" || item.tool === "spawn_agent";
    return {
      toolUseId,
      subagentId: id,
      ...(id === parentThreadId ? { subagentIsParent: true } : {}),
      subagentAction: spawn ? "spawn" : item.tool === "wait" ? "wait" : "notification",
      subagentStatus: status === "completed" ? "completed"
        : status === "errored" || status === "interrupted" || status === "notFound" ? "failed"
          : status === "running" || status === "pendingInit" || (spawn && !status) ? "running" : "unknown",
      ...(model ? { subagentModel: model } : {}),
      ...(effort ? { subagentEffort: effort } : {}),
      ...(prompt ? { subagentMessage: prompt } : {}),
      ...(result ? { subagentResult: result } : {}),
    };
  });
}

function subagentStringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Normalize the JavaScript wrapper used by Codex custom-tool transcript
 * records. This is shared by the daemon, app-server events, and Replay Lab so
 * variable-backed calls such as `tools.apply_patch(patch)` cannot drift. */
export function parseCodexToolScriptInvocation(
  source: string,
): CodexToolScriptInvocation | undefined {
  return primaryCodexToolScriptInvocation(parseCodexToolScriptInvocations(source));
}

export function primaryCodexToolScriptInvocation(
  invocations: readonly CodexToolScriptInvocation[],
): CodexToolScriptInvocation | undefined {
  const resolved = invocations.filter(call => call.toolName !== "codex_tool_script");
  return resolved.find(call => call.toolName !== "write_stdin") ?? resolved[0];
}

export function parseCodexToolScriptInvocations(
  source: string,
  stored = new Map<string, string>(),
): CodexToolScriptInvocation[] {
  const tree = codexScriptTree(source);
  if (!tree) return parsePartialCodexToolScript(source);
  const bindings = new Map<string, unknown>();
  const invocations: CodexToolScriptInvocation[] = [];
  walkCodexScript(tree, node => {
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier") {
      bindings.set(node.id.name, codexScriptValue(node.init, bindings, stored));
    }
    if (node.type !== "CallExpression") return;
    const [arg, value] = node.arguments;
    if (node.callee.type === "Identifier" && node.callee.name === "store") {
      const key = codexScriptValue(arg, bindings, stored);
      if (typeof key !== "string" || key.length > 128) return;
      const data = codexScriptValue(value, bindings, stored);
      stored.delete(key);
      if (typeof data === "string" && data.length <= 16 * 1024) {
        if (stored.size >= 32) stored.delete(stored.keys().next().value!);
        stored.set(key, data);
      }
      return;
    }
    const toolName = codexScriptToolName(node);
    if (toolName) {
      const input = codexScriptValue(arg, bindings, stored);
      invocations.push({ toolName, toolInput: input ?? (arg ? source.slice(arg.start, arg.end) : undefined) });
      return;
    }
    const adapter = node.callee;
    if (adapter.type !== "CallExpression" || adapter.callee.type !== "Identifier" ||
        adapter.callee.name !== "eval" || !isCodexScriptLoad(adapter.arguments[0])) return;
    const definition = codexScriptValue(adapter.arguments[0], bindings, stored);
    const input = node.arguments.map(value => codexScriptValue(value, bindings, stored));
    const invocation = typeof definition === "string" ? codexStoredToolInvocation(definition, input, stored) : undefined;
    invocations.push(invocation ?? { toolName: "codex_tool_script", toolInput: source.slice(node.start, node.end) });
  });
  return invocations.some(call => call.toolName !== "codex_tool_script") ? invocations : [];
}

function codexScriptTree(source: string) {
  if (source.length > 128 * 1024) return undefined;
  try {
    return parse(source, {
      ecmaVersion: "latest",
      sourceType: "module",
      allowReturnOutsideFunction: true,
    });
  } catch {
    return undefined;
  }
}

function walkCodexScript(
  value: unknown,
  visit: (node: AnyNode) => void,
  skipFunctionBodies = false,
): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const child of value) walkCodexScript(child, visit, skipFunctionBodies);
    return;
  }
  const node = value as Record<string, unknown>;
  if (typeof node.type !== "string") return;
  if (skipFunctionBodies && (node.type === "ArrowFunctionExpression" ||
      node.type === "FunctionExpression" || node.type === "FunctionDeclaration")) return;
  for (const child of Object.values(node)) walkCodexScript(child, visit, skipFunctionBodies);
  visit(value as AnyNode);
}

function isCodexScriptLoad(node: unknown): node is CallExpression {
  const call = node as CallExpression | undefined;
  return call?.type === "CallExpression" && call.callee.type === "Identifier" &&
    call.callee.name === "load";
}

function codexScriptToolName(call: CallExpression): string | undefined {
  const callee = call.callee;
  if (callee.type !== "MemberExpression" || callee.object.type !== "Identifier" ||
      callee.object.name !== "tools" || callee.computed || callee.property.type !== "Identifier") return undefined;
  return canonicalCodexToolName(callee.property.name.replace(/__/g, "."));
}

function codexScriptValue(
  node: CallExpression["arguments"][number] | null | undefined,
  bindings: ReadonlyMap<string, unknown>,
  stored: ReadonlyMap<string, string>,
): unknown {
  if (isCodexScriptLoad(node)) {
    const key = codexScriptValue(node.arguments[0], bindings, stored);
    return typeof key === "string" ? stored.get(key) : undefined;
  }
  switch (node?.type) {
    case "Literal":
      return typeof node.value === "string" || typeof node.value === "number" ||
        typeof node.value === "boolean" || node.value === null ? node.value : undefined;
    case "Identifier":
      return bindings.get(node.name);
    case "TemplateLiteral": {
      let value = node.quasis[0]?.value.cooked;
      if (typeof value !== "string") return undefined;
      for (const [index, expression] of node.expressions.entries()) {
        const part = codexScriptValue(expression, bindings, stored);
        const suffix = node.quasis[index + 1]?.value.cooked;
        if ((typeof part !== "string" && typeof part !== "number") || typeof suffix !== "string") return undefined;
        if (value.length + String(part).length + suffix.length > 128 * 1024) return undefined;
        value += String(part) + suffix;
      }
      return value;
    }
    case "BinaryExpression": {
      if (node.operator !== "+" || node.left.type === "PrivateIdentifier") return undefined;
      const left = codexScriptValue(node.left, bindings, stored);
      const right = codexScriptValue(node.right, bindings, stored);
      return typeof left === "string" && (typeof right === "string" || typeof right === "number") &&
        left.length + String(right).length <= 128 * 1024 ? left + String(right) : undefined;
    }
    case "ObjectExpression": {
      const fields: Record<string, unknown> = Object.create(null);
      for (const property of node.properties) {
        if (property.type === "SpreadElement") {
          const spread = codexScriptValue(property.argument, bindings, stored);
          if (spread === undefined) return undefined;
          if (spread && typeof spread === "object") Object.assign(fields, spread);
        } else if (property.kind === "init" && !property.computed) {
          const key = property.key.type === "Identifier" ? property.key.name :
            codexScriptValue(property.key, bindings, stored);
          if (typeof key === "string") fields[key] = codexScriptValue(property.value as Expression, bindings, stored);
        }
      }
      return fields;
    }
    case "ArrayExpression":
      return node.elements.map(value => codexScriptValue(value, bindings, stored));
    case "UnaryExpression": {
      if (node.operator !== "-") return undefined;
      const value = codexScriptValue(node.argument, bindings, stored);
      return typeof value === "number" ? -value : undefined;
    }
  }
  return undefined;
}

/** Project the arguments of a single direct tool adapter recorded as text.
 * The helper body itself is never executed. */
function codexStoredToolInvocation(
  definition: string,
  values: unknown[],
  stored: ReadonlyMap<string, string>,
): CodexToolScriptInvocation | undefined {
  const tree = codexScriptTree(definition);
  const statement = tree?.body[0];
  if (tree?.body.length !== 1 || statement?.type !== "ExpressionStatement") return undefined;
  return codexToolAdapterInvocation(statement.expression, values, stored, 0);
}

function codexToolAdapterInvocation(
  adapter: CallExpression["callee"],
  values: unknown[],
  stored: ReadonlyMap<string, string>,
  depth: number,
): CodexToolScriptInvocation | undefined {
  if (depth >= 4 || values.some(value => value === undefined)) return undefined;
  if (adapter.type !== "ArrowFunctionExpression" && adapter.type !== "FunctionExpression") return undefined;
  const bindings = new Map<string, unknown>();
  for (const [index, param] of adapter.params.entries()) {
    if (param.type === "Identifier") bindings.set(param.name, values[index]);
    else if (param.type === "AssignmentPattern" && param.left.type === "Identifier") {
      const value = index < values.length ? values[index] : codexScriptValue(param.right, bindings, stored);
      bindings.set(param.left.name, value);
    } else return undefined;
  }
  const invocations: CodexToolScriptInvocation[] = [];
  walkCodexScript(adapter.body, node => {
    if (node.type !== "CallExpression") return;
    const toolName = codexScriptToolName(node);
    if (toolName) {
      invocations.push({ toolName, toolInput: codexScriptValue(node.arguments[0], bindings, stored) });
      return;
    }
    if (node.callee.type === "ArrowFunctionExpression" || node.callee.type === "FunctionExpression") {
      const inputs = node.arguments.map(arg => codexScriptValue(arg, bindings, stored));
      const nested = codexToolAdapterInvocation(node.callee, inputs, stored, depth + 1);
      if (nested) invocations.push(nested);
    }
  }, true);
  const invocation = invocations[0];
  if (invocations.length !== 1 || invocation?.toolInput === undefined) return undefined;
  if (invocation.toolName === "exec_command" && !stringFromToolInputField(invocation.toolInput, "cmd")) return undefined;
  return invocation;
}

function parsePartialCodexToolScript(source: string): CodexToolScriptInvocation[] {
  const invocations: CodexToolScriptInvocation[] = [];
  const pattern = /tools\.([A-Za-z_$][\w$]*)\s*\(/g;
  let call: RegExpExecArray | null;
  while ((call = pattern.exec(source)) !== null) {
    if (!call[1]) continue;
    const argsStart = source.indexOf("(", call.index);
    const args = codexBalancedCallArgument(source, argsStart);
    if (!args) continue;
    const toolName = canonicalCodexToolName(call[1].replace(/__/g, "."));
    const trimmedArgs = args.trim();
    const variable = trimmedArgs.match(/^[A-Za-z_$][\w$]*$/)?.[0];
    const toolInput =
      variable !== undefined
        ? codexStringVariableValue(source, variable)
        : parseCodexToolScriptObject(trimmedArgs);
    invocations.push({ toolName, toolInput: toolInput ?? trimmedArgs });
    pattern.lastIndex = argsStart + args.length + 2;
  }
  return invocations;
}

export function canonicalCodexToolName(name: string, namespace?: string): string {
  if (name === "exec") return "exec_command";
  if (name === "image_gen.imagegen" || name === "imagegen.imagegen") {
    return "image_generation_call";
  }
  return codexComputerUseToolName(name, namespace) ?? name;
}

export function codexComputerUseToolName(name: string, namespace?: string): string | undefined {
  const computerTool = /^(?:mcp__)?cua_repl$/.test(namespace ?? "")
    ? name
    : /^(?:mcp__)?cua_repl(?:\.|__)(js|js_reset)$/.exec(name)?.[1];
  if (computerTool === "js") return "computer_use";
  if (computerTool === "js_reset") return "computer_use_reset";
  return undefined;
}

export function isComputerUseToolName(name: string): boolean {
  return name === "computer_use" || name === "computer_use_reset";
}

export interface CodexImageWrapper {
  path: string;
  label: string;
}

/** Parse the text envelope Codex writes immediately before an input_image.
 * Consumers must merge this metadata into that image instead of rendering the
 * envelope as a second attachment. */
export function parseCodexImageWrapper(
  text: string,
): CodexImageWrapper | undefined {
  const match = /^\s*<image\b([^>]*)>\s*$/i.exec(text);
  if (!match?.[1]) return undefined;
  const attrs: Record<string, string> = {};
  const attrPattern =
    /([A-Za-z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\[[^\]]+\]|[^\s>]+))/g;
  let attr: RegExpExecArray | null;
  while ((attr = attrPattern.exec(match[1])) !== null) {
    attrs[(attr[1] ?? "").toLowerCase()] =
      attr[2] ?? attr[3] ?? attr[4] ?? "";
  }
  const path = attrs.path ?? attrs.file_path ?? attrs.src;
  if (!path) return undefined;
  const rawLabel = attrs.name?.trim() ?? "";
  const label =
    rawLabel.match(/^\[(.+)\]$/)?.[1]?.trim() ||
    rawLabel ||
    path.replace(/\\/g, "/").split("/").pop() ||
    "Image";
  return { path, label };
}

export function codexPatchApplyResultText(
  payload: Record<string, unknown>,
): string {
  const stdout = typeof payload.stdout === "string" ? payload.stdout : "";
  const stderr = typeof payload.stderr === "string" ? payload.stderr : "";
  const text = [stdout, stderr].filter(Boolean).join("\n");
  if (text) return text;
  return payload.success === false ? "Patch apply failed" : "Patch applied";
}

function codexBalancedCallArgument(
  source: string,
  openParen: number,
): string | undefined {
  if (openParen < 0 || source[openParen] !== "(") return undefined;
  let depth = 0;
  let quote: '"' | "'" | "`" | undefined;
  let escaped = false;
  for (let index = openParen; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "(") depth += 1;
    else if (char === ")" && --depth === 0) {
      return source.slice(openParen + 1, index);
    }
  }
  return undefined;
}

function codexStringVariableValue(
  source: string,
  variable: string,
): string | undefined {
  const match = new RegExp(
    `(?:const|let|var)\\s+${codexEscapeRegExp(variable)}\\s*=\\s*("(?:\\\\.|[^"\\\\])*")\\s*;`,
    "s",
  ).exec(source);
  if (!match?.[1]) return undefined;
  try {
    return JSON.parse(match[1]) as string;
  } catch {
    return undefined;
  }
}

function parseCodexToolScriptObject(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    // Codex wrappers also use JavaScript object literals with unquoted keys.
  }
  if (!source.startsWith("{") && !source.startsWith("[")) return undefined;
  const jsonish = source.replace(
    /([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g,
    '$1"$2":',
  );
  try {
    return JSON.parse(jsonish);
  } catch {
    // Rewriting unquoted keys cannot distinguish wrapper syntax from object
    // literals inside a quoted command. Recover the command field directly.
    const command = /(?:^|[{,]\s*)(cmd|command)\s*:\s*("(?:\\.|[^"\\])*")/s.exec(source);
    if (!command?.[1] || !command[2]) return undefined;
    try {
      return { [command[1]]: JSON.parse(command[2]) as string };
    } catch {
      return undefined;
    }
  }
}

function codexEscapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function parsedToolResultPayload(output: string):
  | {
      output?: string;
      exitCode?: number;
      wallTimeSeconds?: number;
      originalTokenCount?: number;
      processSessionId?: number;
    }
  | undefined {
  const trimmed = output.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return undefined;
    const exitCode = finiteNumber(parsed.exit_code);
    const wallTimeSeconds = finiteNumber(parsed.wall_time_seconds);
    const originalTokenCount = finiteNumber(parsed.original_token_count);
    const processSessionId = finiteNumber(parsed.session_id);
    return {
      output: typeof parsed.output === "string" ? parsed.output : undefined,
      exitCode,
      wallTimeSeconds,
      originalTokenCount,
      processSessionId,
    };
  } catch {
    return undefined;
  }
}

function sessionIdFromResultOutput(output: string): number | undefined {
  const match = output.match(/\bSESSION_ID=(\d+)\b/);
  if (!match) return undefined;
  const sessionId = Number.parseInt(match[1]!, 10);
  return Number.isFinite(sessionId) ? sessionId : undefined;
}

function commandResultTitle(
  output: string,
  exitCode: number | undefined,
  processRunning: boolean,
): string {
  if (processRunning)
    return output ? "Process output" : "Process still running";
  if (output) return "Command output";
  if (exitCode === 0) return "Command completed";
  if (exitCode !== undefined) return "Command failed";
  return "Command completed";
}

export function visualFileEditTotals(
  summary: VisualFileEditSummary | undefined,
): { additions?: number; deletions?: number } {
  if (!summary) return {};
  let additions = 0;
  let deletions = 0;
  let sawAdditions = false;
  let sawDeletions = false;
  for (const file of summary.files) {
    if (file.additions !== undefined) {
      additions += file.additions;
      sawAdditions = true;
    }
    if (file.deletions !== undefined) {
      deletions += file.deletions;
      sawDeletions = true;
    }
  }
  return {
    additions: sawAdditions ? additions : undefined,
    deletions: sawDeletions ? deletions : undefined,
  };
}

export function cleanVisualToolResultText(
  text: string | undefined,
  preserveWhitespace = false,
): VisualToolResultText {
  const raw = text ?? "";
  const trimmed = raw.trim();
  const content = (value: string) => preserveWhitespace ? value : value.trim();
  if (!trimmed) {
    return {
      title: "Tool result",
      body: "",
      wrappedCodexChunk: false,
    };
  }

  const codexChunk = trimmed.match(
    /^Chunk ID:\s+\S+\s+Wall time:\s+([\d.]+)\s+seconds\s+Process exited with code\s+(-?\d+)(?:\s+Original token count:\s+(\d+))?\s+Output:[ \t]*(?:\r?\n)?([\s\S]*)$/i,
  );
  const codexRunningChunk = trimmed.match(
    /^Chunk ID:\s+\S+\s+Wall time:\s+([\d.]+)\s+seconds\s+Process running with session ID\s+(\d+)(?:\s+Original token count:\s+(\d+))?\s+Output:[ \t]*(?:\r?\n)?([\s\S]*)$/i,
  );
  const plainCommandResult = trimmed.match(
    /^Exit code:\s+(-?\d+)\s+Wall time:\s+([\d.]+)\s+seconds?\s+Output:[ \t]*(?:\r?\n)?([\s\S]*)$/i,
  );
  const scriptCompletedResult = trimmed.match(
    /^Script completed\s+Wall time\s+([\d.]+)\s+seconds?\s+Output:[ \t]*(?:\r?\n)?([\s\S]*)$/i,
  );
  const scriptRunningResult = trimmed.match(
    /^Script running with cell ID\s+\d+\s+Wall time\s+([\d.]+)\s+seconds?\s+Output:[ \t]*(?:\r?\n)?([\s\S]*)$/i,
  );
  if (
    !codexChunk &&
    !codexRunningChunk &&
    !plainCommandResult &&
    !scriptCompletedResult &&
    !scriptRunningResult
  ) {
    return {
      title: "Tool result",
      body: content(raw),
      wrappedCodexChunk: false,
    };
  }

  if (codexRunningChunk) {
    const wallTimeSeconds = Number(codexRunningChunk[1]);
    const processSessionId = Number.parseInt(codexRunningChunk[2]!, 10);
    const output = content(codexRunningChunk[4] ?? "");
    return {
      title: output ? "Process output" : "Process still running",
      body: output,
      wrappedCodexChunk: true,
      wallTimeSeconds: Number.isFinite(wallTimeSeconds)
        ? wallTimeSeconds
        : undefined,
      originalTokenCount: codexRunningChunk[3]
        ? Number.parseInt(codexRunningChunk[3], 10)
        : undefined,
      processRunning: true,
      processSessionId: Number.isFinite(processSessionId)
        ? processSessionId
        : undefined,
    };
  }

  if (scriptRunningResult) {
    const wallTimeSeconds = Number(scriptRunningResult[1]);
    const output = content(scriptRunningResult[2] ?? "");
    const processSessionId = sessionIdFromResultOutput(output);
    return {
      title: output ? "Process output" : "Process still running",
      body: output,
      wrappedCodexChunk: true,
      wallTimeSeconds: Number.isFinite(wallTimeSeconds)
        ? wallTimeSeconds
        : undefined,
      processRunning: true,
      processSessionId,
    };
  }

  if (scriptCompletedResult) {
    const wrapperWallTimeSeconds = Number(scriptCompletedResult[1]);
    const rawOutput = content(scriptCompletedResult[2] ?? "");
    const payload = parsedToolResultPayload(rawOutput);
    const output = content(payload?.output ?? rawOutput);
    const processSessionId =
      payload?.processSessionId ?? sessionIdFromResultOutput(output);
    const processRunning =
      payload?.exitCode === undefined && processSessionId !== undefined;
    return {
      title: commandResultTitle(output, payload?.exitCode, processRunning),
      body: output,
      wrappedCodexChunk: true,
      wallTimeSeconds:
        payload?.wallTimeSeconds ??
        (Number.isFinite(wrapperWallTimeSeconds)
          ? wrapperWallTimeSeconds
          : undefined),
      exitCode: payload?.exitCode,
      originalTokenCount: payload?.originalTokenCount,
      processRunning: processRunning ? true : undefined,
      processSessionId,
    };
  }

  const exitCode = codexChunk?.[2] ?? plainCommandResult?.[1] ?? "0";
  const parsedExitCode = Number.parseInt(exitCode, 10);
  const wallTimeSeconds = Number(codexChunk?.[1] ?? plainCommandResult?.[2]);
  const output = content(codexChunk?.[4] ?? plainCommandResult?.[3] ?? "");
  const title = output
    ? "Command output"
    : parsedExitCode === 0
      ? "Command completed"
      : "Command failed";
  return {
    title,
    body: output,
    wrappedCodexChunk: true,
    wallTimeSeconds: Number.isFinite(wallTimeSeconds)
      ? wallTimeSeconds
      : undefined,
    exitCode: parsedExitCode,
    originalTokenCount: codexChunk?.[3]
      ? Number.parseInt(codexChunk[3], 10)
      : undefined,
  };
}

export interface VisualToolContentPreview {
  title: string;
  body: string;
  /** Number of captured content lines after transport metadata is removed. */
  lineCount: number;
  /** Token count reported by the tool transport for this returned content. */
  tokenCount?: number;
}

const capturedToolResultContent = new WeakMap<
  MessageBlock,
  Omit<VisualToolContentPreview, "title"> | null
>();

function visualToolFileContentResultPreview(
  toolUseBlock: MessageBlock | undefined,
  toolResultBlock: MessageBlock | undefined,
  acceptedIcons: ReadonlySet<string>,
  acceptedTitle: RegExp,
): VisualToolContentPreview | undefined {
  if (toolResultBlock?.type !== "tool_result") return undefined;
  const title = visualToolPreviewText(toolUseBlock);
  const icon = visualToolIconNameForPreview(toolUseBlock, title)?.toLowerCase();
  if (!acceptedIcons.has(icon ?? "") && !acceptedTitle.test(title)) {
    return undefined;
  }
  let content = capturedToolResultContent.get(toolResultBlock);
  if (content === undefined) {
    const result = cleanVisualToolResultText(toolResultBlock.text);
    const body = result.body;
    content = body
      ? {
          body,
          lineCount: body.split(/\r?\n/).length,
          ...(result.originalTokenCount === undefined
            ? {}
            : { tokenCount: result.originalTokenCount }),
        }
      : null;
    capturedToolResultContent.set(toolResultBlock, content);
  }
  return content ? { title: title || "File content", ...content } : undefined;
}

/** Content returned by a read-like tool call, stripped of transport metadata.
 * The contract is provider-neutral so transcript summaries and live rows can
 * share the same hover preview. */
export function visualToolReadResultPreview(
  toolUseBlock: MessageBlock | undefined,
  toolResultBlock: MessageBlock | undefined,
): VisualToolContentPreview | undefined {
  return visualToolFileContentResultPreview(
    toolUseBlock,
    toolResultBlock,
    READ_CONTENT_ICONS,
    /^read(?:\s|$)/i,
  );
}

/** Captured file content returned by reads or searches. Unlike the read-only
 * preview used by transcript rows, this is suitable for artifact accounting. */
export function visualToolArtifactContentPreview(
  toolUseBlock: MessageBlock | undefined,
  toolResultBlock: MessageBlock | undefined,
): VisualToolContentPreview | undefined {
  return visualToolFileContentResultPreview(
    toolUseBlock,
    toolResultBlock,
    ARTIFACT_CONTENT_ICONS,
    /^(?:read|search)(?:\s|$)/i,
  );
}

const READ_CONTENT_ICONS = new Set(["read"]);
const ARTIFACT_CONTENT_ICONS = new Set(["read", "search"]);

export interface VisualObservedProcessOutput {
  title: string;
  preview: string;
  processSessionId?: number;
  wallTimeSeconds?: number;
}

const toolResultProcesses = new WeakMap<MessageBlock, {
  sessionId: number | undefined;
  hasRunningOutput: boolean;
}>();

function toolResultProcess(block: MessageBlock) {
  const cached = toolResultProcesses.get(block);
  if (cached) return cached;
  const result = cleanVisualToolResultText(block.text);
  const process = {
    sessionId: result.processSessionId,
    hasRunningOutput: result.processRunning === true && result.body !== "",
  };
  toolResultProcesses.set(block, process);
  return process;
}

export function visualToolResultProcessSessionId(block: MessageBlock): number | undefined {
  return toolResultProcess(block).sessionId;
}

/** Pairing only needs to know whether a poll has output worth displaying. */
export function isVisualObservedProcessOutput(
  toolUseBlock: MessageBlock | undefined,
  resultBlock: MessageBlock | undefined,
): boolean {
  if ((toolUseBlock?.toolName ?? "").toLowerCase() !== "write_stdin") return false;
  if (resultBlock?.type !== "tool_result") return false;
  return toolResultProcess(resultBlock).hasRunningOutput;
}

export function visualObservedProcessOutput(
  toolUseBlock: MessageBlock | undefined,
  toolResultBlock: MessageBlock | undefined,
): VisualObservedProcessOutput | undefined {
  if ((toolUseBlock?.toolName ?? "").toLowerCase() !== "write_stdin") {
    return undefined;
  }
  if (toolResultBlock?.type !== "tool_result") return undefined;
  const result = cleanVisualToolResultText(toolResultBlock.text);
  if (!result.processRunning) return undefined;
  const preview = result.body
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
  if (!preview) return undefined;
  return {
    title: "Read logs",
    preview,
    processSessionId: result.processSessionId,
    wallTimeSeconds: result.wallTimeSeconds,
  };
}

function stringifyToolPayload(input: unknown): string {
  if (input === undefined) return "";
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

function stringFromToolInputField(
  input: unknown,
  key: string,
): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>)[key];
  if (typeof value === "string" && value.trim()) return value.trim();
  if (Array.isArray(value) && value.length > 0) {
    return value.map(String).join(" ");
  }
  return undefined;
}

function commandTextFromToolInput(
  input: unknown,
  toolName: string | undefined,
): string | undefined {
  return (
    stringFromToolInputField(input, "cmd") ??
    stringFromToolInputField(input, "command") ??
    commandFromToolInput(input, toolName)
  );
}

export function visualToolCallPayloadText(
  block: MessageBlock | undefined,
): string {
  if (!block || block.type !== "tool_use") return "";
  return stringifyToolPayload(block.toolInput);
}

export function visualToolCallPayloadLanguage(
  block: MessageBlock | undefined,
): string {
  if (!block || block.type !== "tool_use") return "text";
  if (block.toolName === "codex_tool_script") return "js";
  return typeof block.toolInput === "string" ? "text" : "json";
}

export interface VisualToolInlineScript {
  language: string;
  title: string;
  code: string;
}

const visualToolInlineScriptCache = new WeakMap<
  MessageBlock,
  VisualToolInlineScript | null
>();

export function visualToolInlineScript(
  block: MessageBlock | undefined,
): VisualToolInlineScript | undefined {
  if (!block || block.type !== "tool_use") return undefined;
  const cached = visualToolInlineScriptCache.get(block);
  if (cached !== undefined) return cached ?? undefined;
  const structuredScript = inlineScriptFromStructuredTool(
    block.toolName ?? "",
    block.toolInput,
  );
  if (structuredScript) {
    visualToolInlineScriptCache.set(block, structuredScript);
    return structuredScript;
  }
  const command = commandTextFromToolInput(block.toolInput, block.toolName);
  const script = command
    ? inlineScriptFromCommandPreservingHeredoc(command)
    : undefined;
  visualToolInlineScriptCache.set(block, script ?? null);
  return script;
}

const visualToolInlineScriptLanguageCache = new WeakMap<MessageBlock, string>();

export function visualToolInlineScriptLanguageLabel(
  block: MessageBlock | undefined,
): string {
  if (!block || block.type !== "tool_use") return "";
  const cached = visualToolInlineScriptLanguageCache.get(block);
  if (cached !== undefined) return cached;
  const inlineScript = visualToolInlineScript(block);
  let label = inlineScript
    ? inlineScriptLanguageLabel(inlineScript.language)
    : "";
  if (!label) {
    const command = commandTextFromToolInput(block.toolInput, block.toolName);
    const scriptFile = command
      ? directScriptCommand(normalizeLaunchedCommand(command).command)
      : undefined;
    label = scriptFile ? inlineScriptLanguageLabel(scriptFile.language) : "";
  }
  visualToolInlineScriptLanguageCache.set(block, label);
  return label;
}

export function visualToolInlineScriptPreviewText(
  block: MessageBlock | undefined,
): string {
  const script = visualToolInlineScript(block);
  if (!script) return "";
  return inlineScriptPreviewText(script);
}

function inlineScriptPreviewText(script: VisualToolInlineScript): string {
  return script.code
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
}

export function visualToolPreviewText(
  block: MessageBlock | undefined,
  context?: VisualToolPreviewContext,
): string {
  return visualToolPreviewParts(block, context)
    .map((part) => part.text)
    .join("");
}

export function visualToolIconNameForPreview(
  block: MessageBlock | undefined,
  preview = visualToolPreviewText(block),
): string | undefined {
  const toolName = (block?.toolName ?? "").toLowerCase();
  if (isComputerUseToolName(toolName)) return "computer_use";
  if (toolName === "codex_tool_script") return "codex_tool_script";
  if (toolName === "clock.curr_time" || toolName === "sleep") return "wait_for";
  if (toolName === "send_message_to_user_async") return "agent_response";
  const commandLikeTool =
    toolName === "exec_command" ||
    toolName === "bash" ||
    toolName === "shell" ||
    toolName === "write_stdin";
  if (isImageGenerationToolName(toolName)) return "image_generation";
  if (toolName === "click" || toolName.endsWith(".click")) return "click";
  if (toolName === "take_screenshot" || toolName.endsWith(".take_screenshot"))
    return "take_screenshot";
  if (toolName === "take_snapshot" || toolName.endsWith(".take_snapshot"))
    return "take_snapshot";
  if (
    /^Check git\b/.test(preview) ||
    /^Check (?:staged )?diff whitespace\b/.test(preview) ||
    /^Review (?:staged )?diff\b/.test(preview) ||
    /^Search .* from \S+ for\b/.test(preview) ||
    /^Show (?:recent commits|current branch|current commit|HEAD)\b/.test(
      preview,
    ) ||
    /^Count commits\b/.test(preview) ||
    /^List tracked files\b/.test(preview) ||
    /^Stage\b/.test(preview) ||
    /^Commit changes\b/.test(preview) ||
    /^git\b/.test(preview)
  ) {
    return "git";
  }
  if (isWebRunPreviewText(preview)) return "fetch";
  if (/^Search\b/.test(preview)) return "search";
  if (commandLikeTool && /^Read\b/.test(preview)) return "read";
  if (/^Count\b/.test(preview)) return "read";
  if (/^Query JSON\b/.test(preview)) return "read";
  if (/^Process text\b/.test(preview)) return "read";
  if (/^(?:Check disk space|Check file metadata|Check default file permissions|Identify file|Resolve link|Checksum)\b/.test(preview))
    return "read";
  if (/^Find command\b/.test(preview)) return "process_check";
  if (/^Check listeners\b/.test(preview)) return "port_check";
  if (/^Query (?:PostgreSQL|MySQL|MariaDB|SQLite)\b/.test(preview))
    return "database";
  if (/^Run .*(?:tests|check)\b/.test(preview)) return "test";
  if (/^Run .* script\b/.test(preview)) return "evaluate_script";
  if (/^Reload page\b/.test(preview)) return "reload_page";
  if (/^Wait for\b/.test(preview)) return "wait_for";
  if (/^Check console\b/.test(preview)) return "list_console_messages";
  if (/^Check network requests\b/.test(preview)) return "list_network_requests";
  if (/^List browser pages\b/.test(preview)) return "list_pages";
  if (/^Capture browser snapshot\b/.test(preview)) return "take_snapshot";
  if (/^Capture browser screenshot\b/.test(preview)) return "take_screenshot";
  if (/^(?:Click|Double-click|Move|Drag|Use) browser\b/.test(preview))
    return "click";
  if (/^Upload\b/.test(preview)) return "upload_file";
  if (/^Download\b/.test(preview)) return "download_file";
  if (/^Download from browser\b/.test(preview)) return "download_file";
  if (/^Read browser\b/.test(preview)) return "read_browser";
  if (/^Scroll browser\b/.test(preview)) return "scroll_browser";
  if (/^Run browser script\b/.test(preview)) return "evaluate_script";
  if (/^List screen sessions\b/.test(preview)) return "list";
  if (/^List tmux sessions\b/.test(preview)) return "list";
  if (/^Emulate\b/.test(preview)) return "emulate";
  if (/^Open tunnel\b/.test(preview)) return "port_check";
  if (/^(?:Navigate to|Open|Open browser)\b/.test(preview))
    return "navigate_page";
  if (/^Check processes?\b/.test(preview)) return "process_check";
  if (/^Check containers?\b/.test(preview)) return "process_check";
  if (/^(?:Inspect|List) GitHub\b/.test(preview)) return "git";
  if (/^Check Tailscale\b/.test(preview)) return "process_check";
  if (/^(?:Check|List) Google Cloud\b/.test(preview)) return "process_check";
  if (/^Check (?:host name|system info|GPU info)\b/.test(preview)) {
    return "process_check";
  }
  if (/^Stop process(?:es)?\b/.test(preview)) return "process_end";
  if (/^Check port(?:s)?\b/.test(preview)) return "port_check";
  if (/^Delete (?:file|folder|path)\b/.test(preview)) {
    return "filesystem_delete";
  }
  if (/^Create (?:file|folder|path)\b/.test(preview)) {
    return "filesystem_create";
  }
  if (/^Fetch\b/.test(preview)) return "fetch";
  if (/^(Configure|Build) CMake\b/.test(preview)) return "cmake";
  return block?.toolName;
}

function isWebRunPreviewText(preview: string): boolean {
  return /^(?:Search web|Open web page|Open web pages|Find web text|Search images|Check weather|Check market|Check sports|Check time)\b/.test(
    preview,
  );
}

export interface VisualToolResultBadge {
  label: string;
  tone: "neutral" | "danger" | "warning" | "success";
  title: string;
}

export type VisualToolPreviewPart =
  | { kind: "text"; text: string }
  | { kind: "git-ref"; text: string; ref: string; operation: string; remote?: string }
  | { kind: "resource"; text: string; target: string; resourceKind: "symbolic" | "url" }
  | {
      kind: "path";
      text: string;
      path: string;
      range: string;
      diffKind?: "workdir" | "staged" | "untracked";
    };

export interface VisualToolPreviewContext {
  snapshotUidLabels?: ReadonlyMap<string, string>;
}

export interface VisualToolExecutionLayer {
  kind: "runtime" | "container" | "shell" | "package-manager";
  label: string;
}

export interface NicifiedCommand {
  command: string;
  text: string;
  parts: VisualToolPreviewPart[];
  executionLayers: VisualToolExecutionLayer[];
  launcher?: string;
  remoteHost?: string;
  env: VisualToolEnvAssignment[];
  summaries: VisualCommandSummary[];
  inlineScript?: VisualToolInlineScript;
  kinds: string[];
  fullyNicified: boolean;
  unnicifiedParts: string[];
  families: string[];
}

export function visualSnapshotUidLabelsFromToolResult(
  toolUseBlock: MessageBlock | undefined,
  toolResultBlock: MessageBlock | undefined,
): ReadonlyMap<string, string> | undefined {
  const toolName = (toolUseBlock?.toolName ?? "").toLowerCase();
  const isNativeSnapshotTool =
    toolName === "take_snapshot" || toolName.endsWith(".take_snapshot");
  const command = isNativeSnapshotTool
    ? undefined
    : commandTextFromToolInput(toolUseBlock?.toolInput, toolUseBlock?.toolName);
  const isAgentBrowserSnapshotCommand =
    !!command?.toLowerCase().includes("snapshot") &&
    /^Capture browser snapshot\b/.test(visualToolPreviewText(toolUseBlock));
  if (!isNativeSnapshotTool && !isAgentBrowserSnapshotCommand) {
    return undefined;
  }
  if (!toolResultBlock || toolResultBlock.type !== "tool_result") {
    return undefined;
  }
  const labels = parseChromeSnapshotUidLabels(toolResultBlock.text ?? "");
  parseAgentBrowserSnapshotRefLabels(toolResultBlock.text ?? "", labels);
  return labels.size > 0 ? labels : undefined;
}

function parseChromeSnapshotUidLabels(text: string): Map<string, string> {
  const labels = new Map<string, string>();
  const linePattern =
    /\buid=([A-Za-z0-9_-]+)\s+([A-Za-z][A-Za-z0-9_-]*)(?:\s+"([^"]*)")?/g;
  for (const match of text.matchAll(linePattern)) {
    const uid = match[1];
    const role = match[2];
    const name = match[3]?.trim();
    if (!uid || !role) continue;
    const readableRole = chromeSnapshotRoleLabel(role);
    labels.set(uid, name ? `${readableRole} ${name}` : readableRole);
  }
  return labels;
}

function chromeSnapshotRoleLabel(role: string): string {
  return role
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase();
}

function parseAgentBrowserSnapshotRefLabels(
  text: string,
  labels: Map<string, string>,
): void {
  const linePattern =
    /(^|\s)(@[A-Za-z][A-Za-z0-9_-]*)\s+\[([^\]\n]+)\](?:\s+"([^"\n]*)")?/g;
  for (const match of text.matchAll(linePattern)) {
    const ref = match[2];
    const role = match[3]?.trim();
    const name = match[4]?.trim();
    if (!ref || !role) continue;
    const readableRole = chromeSnapshotRoleLabel(role);
    labels.set(ref, name ? `${readableRole} ${name}` : readableRole);
  }
}

export function visualToolFetchResultBadges(
  toolUseBlock: MessageBlock | undefined,
  toolResultBlock: MessageBlock | undefined,
): VisualToolResultBadge[] {
  const fetchSummaries = visualToolFetchSummaries(toolUseBlock);
  if (fetchSummaries.length === 0) return [];
  if (!toolResultBlock || toolResultBlock.type !== "tool_result") return [];
  const result = cleanVisualToolResultText(toolResultBlock.text);
  if (!result.wrappedCodexChunk) return [];
  if (result.exitCode !== undefined && result.exitCode !== 0) {
    return [
      {
        label: `exit ${result.exitCode}`,
        tone: "danger",
        title: result.body || "Fetch command failed",
      },
    ];
  }
  const writesToOutput = fetchSummaries.some((summary) => !!summary.output);
  const bytes = fetchResultByteCount(result.body, { writesToOutput });
  if (bytes !== undefined && bytes > 0) {
    return [
      {
        label: formatHumanBytes(bytes),
        tone: "neutral",
        title: `${bytes.toLocaleString()} bytes fetched`,
      },
    ];
  }
  if (result.processRunning) return [];
  if (writesToOutput) return [];
  return [
    {
      label: "no result",
      tone: "danger",
      title: "Fetch command completed without visible response data",
    },
  ];
}

export function visualToolTestResultBadges(
  toolUseBlock: MessageBlock | undefined,
  toolResultBlock: MessageBlock | undefined,
): VisualToolResultBadge[] {
  const testSummary = visualToolTestSummary(toolUseBlock);
  if (!testSummary) return [];
  if (!toolResultBlock || toolResultBlock.type !== "tool_result") return [];
  const result = cleanVisualToolResultText(toolResultBlock.text);
  if (!result.wrappedCodexChunk) return [];
  if (testSummary.runner === "Svelte") {
    const svelteBadges = svelteCheckResultBadges(result.body);
    if (svelteBadges.length > 0) return svelteBadges;
  }
  const summary = testResultSummary(result.body);
  const counts = summary.counts;
  const badges: VisualToolResultBadge[] = [];
  if (counts.failed > 0) {
    badges.push({
      label: `✕${counts.failed}`,
      tone: "danger",
      title: testBadgeTitle(
        counts.failed,
        "test",
        "failed",
        summary.details.failed,
      ),
    });
  } else if (result.exitCode !== undefined && result.exitCode !== 0) {
    badges.push({
      label: `exit ${result.exitCode}`,
      tone: "danger",
      title: "Test command failed",
    });
  }
  if (counts.warnings > 0) {
    badges.push({
      label: `⚠${counts.warnings}`,
      tone: "warning",
      title: testBadgeTitle(
        counts.warnings,
        "warning",
        "",
        summary.details.warnings,
      ),
    });
  }
  if (counts.passed > 0) {
    badges.push({
      label: `✓${counts.passed}`,
      tone: "success",
      title: testBadgeTitle(
        counts.passed,
        "test",
        "passed",
        summary.details.passed,
      ),
    });
  }
  if (counts.skipped > 0) {
    badges.push({
      label: `skip ${counts.skipped}`,
      tone: "neutral",
      title: testBadgeTitle(
        counts.skipped,
        "test",
        "skipped",
        summary.details.skipped,
      ),
    });
  }
  if (counts.todo > 0) {
    badges.push({
      label: `todo ${counts.todo}`,
      tone: "neutral",
      title: testBadgeTitle(counts.todo, "todo test", "", summary.details.todo),
    });
  }
  return badges;
}

function svelteCheckResultBadges(body: string): VisualToolResultBadge[] {
  const summary = body.match(
    /\bsvelte-check\s+found\s+(\d+)\s+errors?\s+and\s+(\d+)\s+warnings?/i,
  );
  let errors = summary ? Number.parseInt(summary[1]!, 10) : 0;
  let warnings = summary ? Number.parseInt(summary[2]!, 10) : 0;
  if (!summary) {
    errors = matchCount(body, /^Error:/gm);
    warnings = matchCount(body, /^Warn:/gm);
  }
  if (!summary && errors === 0 && warnings === 0) return [];
  const badges: VisualToolResultBadge[] = [];
  if (errors > 0) {
    badges.push({
      label: `✕${errors}`,
      tone: "danger",
      title: `${errors} Svelte ${plural(errors, "error")}`,
    });
  }
  if (warnings > 0) {
    badges.push({
      label: `⚠${warnings}`,
      tone: "warning",
      title: `${warnings} Svelte ${plural(warnings, "warning")}`,
    });
  }
  if (errors === 0 && warnings === 0) {
    badges.push({
      label: "✓",
      tone: "success",
      title: "No Svelte diagnostics",
    });
  }
  return badges;
}

export function visualToolCommandResultBadges(
  toolUseBlock: MessageBlock | undefined,
  toolResultBlock?: MessageBlock | undefined,
): VisualToolResultBadge[] {
  const summaries = visualToolCommandSummaries(toolUseBlock);
  const consoleBadges = commandConsoleResultBadges(
    toolUseBlock,
    summaries,
    toolResultBlock,
  );
  if (consoleBadges.length > 0) return consoleBadges;
  const searchBadge = commandSearchResultBadge(summaries, toolResultBlock);
  if (searchBadge) return [searchBadge];
  const infos = summaries
    .map(commandFileBadgeInfo)
    .filter((info): info is CommandFileBadgeInfo => !!info);
  if (infos.length === 0) return [];
  const count = infos.reduce((sum, info) => sum + info.count, 0);
  if (count <= 1) return [];
  const noun = sharedInfoValue(infos, "noun") ?? "path";
  const action = sharedInfoValue(infos, "action") ?? "touched";
  return [fileCountBadge(count, noun, action)];
}

interface ConsoleMessageCounts {
  errors: number;
  warnings: number;
}

function commandConsoleResultBadges(
  toolUseBlock: MessageBlock | undefined,
  summaries: readonly VisualCommandSummary[],
  toolResultBlock: MessageBlock | undefined,
): VisualToolResultBadge[] {
  const toolName = (toolUseBlock?.toolName ?? "").toLowerCase();
  const isConsoleTool =
    toolName === "list_console_messages" ||
    toolName.endsWith(".list_console_messages");
  const isConsoleCommand = summaries.some(
    (summary) => summary.kind === "browser" && summary.action === "console",
  );
  if (!isConsoleTool && !isConsoleCommand) return [];
  if (!toolResultBlock || toolResultBlock.type !== "tool_result") return [];

  const result = cleanVisualToolResultText(toolResultBlock.text);
  const counts = countConsoleMessages(
    result.body || toolResultBlock.text || "",
  );
  const badges: VisualToolResultBadge[] = [];
  if (counts.errors > 0) {
    badges.push({
      label: `✕${counts.errors}`,
      tone: "danger",
      title: `${counts.errors} console ${plural(counts.errors, "error")}`,
    });
  }
  if (counts.warnings > 0) {
    badges.push({
      label: `⚠${counts.warnings}`,
      tone: "warning",
      title: `${counts.warnings} console ${plural(counts.warnings, "warning")}`,
    });
  }
  return badges;
}

function countConsoleMessages(text: string): ConsoleMessageCounts {
  const jsonCounts = countConsoleMessagesFromJson(text);
  if (jsonCounts.errors > 0 || jsonCounts.warnings > 0) return jsonCounts;
  const lineCounts = countConsoleMessagesFromLines(text);
  return {
    errors: lineCounts.errors,
    warnings: lineCounts.warnings,
  };
}

function countConsoleMessagesFromJson(text: string): ConsoleMessageCounts {
  const counts: ConsoleMessageCounts = { errors: 0, warnings: 0 };
  for (const value of parseJsonCandidates(text)) {
    collectConsoleMessageTypes(value, counts);
  }
  return counts;
}

function parseJsonCandidates(text: string): unknown[] {
  const candidates: unknown[] = [];
  const trimmed = text.trim();
  const seen = new Set<string>();
  for (const candidate of [
    trimmed,
    ...trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("{") || line.startsWith("[")),
    trimmed.slice(Math.max(0, trimmed.indexOf("{"))),
  ]) {
    if (!candidate) continue;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      candidates.push(JSON.parse(candidate));
    } catch {
      // Console payloads are often embedded below command-wrapper prose.
    }
  }
  return candidates;
}

function collectConsoleMessageTypes(
  value: unknown,
  counts: ConsoleMessageCounts,
): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectConsoleMessageTypes(item, counts);
    return;
  }
  const record = value as Record<string, unknown>;
  const type = typeof record.type === "string" ? record.type.toLowerCase() : "";
  if (type === "error") counts.errors += 1;
  if (type === "warn" || type === "warning") counts.warnings += 1;
  if (typeof record.text === "string") {
    const textCounts = countConsoleMessagesFromLines(record.text);
    counts.errors += textCounts.errors;
    counts.warnings += textCounts.warnings;
  }
  for (const key of ["messages", "data", "result", "results"]) {
    collectConsoleMessageTypes(record[key], counts);
  }
}

function countConsoleMessagesFromLines(text: string): ConsoleMessageCounts {
  const counts: ConsoleMessageCounts = { errors: 0, warnings: 0 };
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/(?:^|\s)\[(error|warn|warning)\]/i);
    if (!match) continue;
    const type = match[1]!.toLowerCase();
    if (type === "error") counts.errors += 1;
    if (type === "warn" || type === "warning") counts.warnings += 1;
  }
  return counts;
}

function commandSearchResultBadge(
  summaries: readonly VisualCommandSummary[],
  toolResultBlock: MessageBlock | undefined,
): VisualToolResultBadge | undefined {
  if (
    !summaries.some(
      (summary) =>
        summary.kind === "search" ||
        (summary.kind === "git" && summary.action === "show-file-search"),
    )
  ) {
    return undefined;
  }
  if (!toolResultBlock || toolResultBlock.type !== "tool_result") {
    return undefined;
  }
  const result = cleanVisualToolResultText(toolResultBlock.text);
  if (!result.wrappedCodexChunk) return undefined;
  if (result.exitCode !== undefined && result.exitCode !== 0) {
    return {
      label: `exit ${result.exitCode}`,
      tone: "danger",
      title: "Search command failed",
    };
  }
  const count = countVisibleResultLines(result.body);
  if (count === 0) {
    return {
      label: "no results",
      tone: "neutral",
      title: "Search returned no visible result lines",
    };
  }
  return {
    label: `${count} ${plural(count, "result")}`,
    tone: "neutral",
    title: `${count} visible search ${plural(count, "result")}`,
  };
}

function countVisibleResultLines(body: string): number {
  const trimmed = body.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

export function visualFileEditCountBadge(
  summary: VisualFileEditSummary | undefined,
): VisualToolResultBadge | undefined {
  if (!summary || summary.files.length <= 1) return undefined;
  return fileCountBadge(summary.files.length, "file", "edited");
}

interface CommandFileBadgeInfo {
  count: number;
  noun: "file" | "folder" | "path" | "image";
  action:
    | "staged"
    | "created"
    | "deleted"
    | "copied"
    | "moved"
    | "converted"
    | "edited"
    | "written"
    | "touched";
}

// Command, test and fetch badges all inspect the same immutable tool call.
// Streamed output replaces the result block only. Keep command parsing out of
// the result update path and let the cache die with the original call.
const commandPreviews = new WeakMap<MessageBlock, ReturnType<typeof visualCommandPreview> | null>();

function toolCommandPreview(block: MessageBlock | undefined) {
  if (!block || block.type !== "tool_use") return null;
  const cached = commandPreviews.get(block);
  if (cached !== undefined) return cached;
  const command = commandTextFromToolInput(block.toolInput, block.toolName);
  const preview = command ? visualCommandPreview(command) : null;
  commandPreviews.set(block, preview);
  return preview;
}

function visualToolCommandSummaries(
  block: MessageBlock | undefined,
): VisualCommandSummary[] {
  return toolCommandPreview(block)?.summaries ?? [];
}

function commandFileBadgeInfo(
  summary: VisualCommandSummary,
): CommandFileBadgeInfo | undefined {
  if (summary.kind === "git" && summary.action === "add") {
    const count = countDistinctTargets(summary.targets);
    return count > 0 ? { count, noun: "file", action: "staged" } : undefined;
  }
  if (summary.kind === "filesystem") {
    const count = countDistinctTargets(summary.targets);
    if (count === 0) return undefined;
    return {
      count,
      noun: summary.targetKind,
      action:
        summary.action === "create"
          ? "created"
          : summary.action === "delete"
            ? "deleted"
            : summary.action === "copy"
              ? "copied"
              : "moved",
    };
  }
  if (summary.kind === "image-transform") {
    return { count: 2, noun: "image", action: "converted" };
  }
  if (summary.kind === "fetch" && summary.output) {
    return { count: 1, noun: "file", action: "written" };
  }
  return undefined;
}

function countDistinctTargets(targets: string[]): number {
  return new Set(targets.filter(Boolean)).size;
}

function sharedInfoValue<K extends "noun" | "action">(
  infos: CommandFileBadgeInfo[],
  key: K,
): CommandFileBadgeInfo[K] | undefined {
  const first = infos[0]?.[key];
  return first && infos.every((info) => info[key] === first)
    ? first
    : undefined;
}

function fileCountBadge(
  count: number,
  noun: CommandFileBadgeInfo["noun"],
  action: CommandFileBadgeInfo["action"],
): VisualToolResultBadge {
  const labelNoun = plural(count, noun);
  return {
    label: `${count} ${labelNoun}`,
    tone: "neutral",
    title: `${count} ${labelNoun} ${action}`,
  };
}

function visualToolTestSummary(
  block: MessageBlock | undefined,
): Extract<VisualCommandSummary, { kind: "test" }> | undefined {
  return visualToolCommandSummaries(block).find(
    (summary): summary is Extract<VisualCommandSummary, { kind: "test" }> =>
      summary.kind === "test",
  );
}

interface TestResultSummary {
  counts: TestResultCounts;
  details: Record<keyof TestResultCounts, string[]>;
}

interface TestResultCounts {
  passed: number;
  failed: number;
  warnings: number;
  skipped: number;
  todo: number;
}

function testResultSummary(body: string): TestResultSummary {
  const counts: TestResultCounts = {
    passed: 0,
    failed: 0,
    warnings: 0,
    skipped: 0,
    todo: 0,
  };
  const details: TestResultSummary["details"] = {
    passed: [],
    failed: [],
    warnings: [],
    skipped: [],
    todo: [],
  };
  const normalizedBody = stripAnsiEscapes(body);
  for (const line of normalizedBody.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    collectTestResultDetail(trimmed, details);
    const failed = countFromLine(trimmed, [
      /\b(\d+)\s+fail(?:ed|s)?\b/i,
      /\bfailed\s+(\d+)\b/i,
      /\b(\d+)\s+failed\b/i,
    ]);
    const passed = countFromLine(trimmed, [
      /\b(\d+)\s+pass(?:ed|es)?\b/i,
      /\bpassed\s+(\d+)\b/i,
      /\b(\d+)\s+passed\b/i,
    ]);
    const warnings = countFromLine(trimmed, [
      /\b(\d+)\s+warnings?\b/i,
      /\bwarnings?\s+(\d+)\b/i,
    ]);
    const skipped = countFromLine(trimmed, [
      /\b(\d+)\s+skip(?:ped|s)?\b/i,
      /\bskipped\s+(\d+)\b/i,
    ]);
    const todo = countFromLine(trimmed, [
      /\b(\d+)\s+todo(?:s)?\b/i,
      /\btodos?\s+(\d+)\b/i,
    ]);
    if (failed !== undefined) counts.failed = Math.max(counts.failed, failed);
    if (passed !== undefined) counts.passed = Math.max(counts.passed, passed);
    if (warnings !== undefined) {
      counts.warnings = Math.max(counts.warnings, warnings);
    }
    if (skipped !== undefined) {
      counts.skipped = Math.max(counts.skipped, skipped);
    }
    if (todo !== undefined) counts.todo = Math.max(counts.todo, todo);
  }
  counts.failed = Math.max(
    counts.failed,
    matchCount(normalizedBody, /^\s*\(fail\)/gm),
    matchCount(normalizedBody, /^\s*[✘×]\s+\d+\b/gm),
  );
  counts.passed = Math.max(
    counts.passed,
    matchCount(normalizedBody, /^\s*\(pass\)/gm),
    matchCount(normalizedBody, /^\s*[✓✔]\s+\d+\b/gm),
  );
  counts.skipped = Math.max(
    counts.skipped,
    matchCount(normalizedBody, /^\s*\(skip\)/gm),
    matchCount(normalizedBody, /^\s*-\s+\d+\b/gm),
  );
  counts.todo = Math.max(
    counts.todo,
    matchCount(normalizedBody, /^\s*\(todo\)/gm),
  );
  if (counts.warnings === 0) {
    counts.warnings = matchCount(normalizedBody, /\bwarning\b/gi);
  }
  return { counts, details };
}

function collectTestResultDetail(
  line: string,
  details: TestResultSummary["details"],
): void {
  const bun = line.match(/^\((pass|fail|skip|todo)\)\s+(.+)$/i);
  if (bun) {
    addTestDetail(details, testDetailKey(bun[1]!), bun[2]!);
    return;
  }

  const playwright = line.match(/^[✓✔✘×]\s+\d+\s+(.+?)(?:\s+\([^)]*\))?$/);
  if (playwright) {
    addTestDetail(
      details,
      /^[✓✔]/.test(line) ? "passed" : "failed",
      playwright[1]!,
    );
    return;
  }

  const vitest = line.match(/^[✓✔✘×]\s+(.+?)(?:\s+\d+ms)?$/);
  if (vitest) {
    addTestDetail(
      details,
      /^[✓✔]/.test(line) ? "passed" : "failed",
      vitest[1]!,
    );
    return;
  }

  const tap = line.match(/^(not\s+ok|ok)\s+\d+\s+-\s+(.+)$/i);
  if (tap) {
    addTestDetail(
      details,
      /^ok$/i.test(tap[1]!) ? "passed" : "failed",
      tap[2]!,
    );
    return;
  }

  const pytest = line.match(
    /^(\S+::\S.*?)\s+(PASSED|FAILED|SKIPPED|XFAIL|XPASS)\b/,
  );
  if (pytest) {
    const status = pytest[2]!.toUpperCase();
    addTestDetail(
      details,
      status === "PASSED"
        ? "passed"
        : status === "FAILED"
          ? "failed"
          : "skipped",
      pytest[1]!,
    );
    return;
  }

  if (/^(warn|warning):/i.test(line)) {
    addTestDetail(
      details,
      "warnings",
      line.replace(/^(warn|warning):\s*/i, ""),
    );
  }
}

function testDetailKey(value: string): keyof TestResultCounts {
  const normalized = value.toLowerCase();
  if (normalized === "pass") return "passed";
  if (normalized === "fail") return "failed";
  if (normalized === "skip") return "skipped";
  return "todo";
}

function addTestDetail(
  details: TestResultSummary["details"],
  key: keyof TestResultCounts,
  value: string,
): void {
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (!cleaned || details[key].includes(cleaned)) return;
  details[key].push(cleaned);
}

function testBadgeTitle(
  count: number,
  noun: string,
  verb: string,
  details: readonly string[],
): string {
  const base =
    verb.length > 0
      ? `${count} ${plural(count, noun)} ${verb}`
      : `${count} ${plural(count, noun)}`;
  if (details.length === 0) return base;
  const shown = details.slice(0, 12).map((detail) => `- ${detail}`);
  if (details.length > shown.length) {
    shown.push(`+ ${details.length - shown.length} more`);
  }
  return `${base}\n${shown.join("\n")}`;
}

function stripAnsiEscapes(text: string): string {
  return text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

function countFromLine(
  line: string,
  patterns: readonly RegExp[],
): number | undefined {
  for (const pattern of patterns) {
    const match = line.match(pattern);
    if (!match) continue;
    const value = Number.parseInt(match[1]!, 10);
    if (Number.isFinite(value)) return value;
  }
  return undefined;
}

function matchCount(text: string, pattern: RegExp): number {
  return [...text.matchAll(pattern)].length;
}

function plural(count: number, singular: string): string {
  return count === 1 ? singular : `${singular}s`;
}

function visualToolFetchSummaries(
  block: MessageBlock | undefined,
): Extract<VisualCommandSummary, { kind: "fetch" }>[] {
  return visualToolCommandSummaries(block).filter(
    (summary): summary is Extract<VisualCommandSummary, { kind: "fetch" }> =>
      summary.kind === "fetch",
  );
}

const visualToolMediaWithoutResultCache = new WeakMap<
  MessageBlock,
  VisualMediaBlock[]
>();
const visualToolMediaWithResultCache = new WeakMap<
  MessageBlock,
  WeakMap<MessageBlock, VisualMediaBlock[]>
>();

function computeVisualToolMediaBlocks(
  block: MessageBlock | undefined,
  resultBlock?: MessageBlock | undefined,
): VisualMediaBlock[] {
  if (!block || block.type !== "tool_use") return [];
  const out: VisualMediaBlock[] = [];
  const seen = new Set<string>();
  const cwd = absoluteLocalWorkingDirectoryFromToolInput(block.toolInput);
  let commandRunsRemotely = false;
  const addImagePath = (
    path: string | undefined,
    title: string,
    pathCwd: string | undefined,
  ) => {
    const resolved = resolveLocalImagePathForMedia(path, pathCwd, {
      remote: commandRunsRemotely,
    });
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    out.push({
      type: "media",
      mediaKind: "image",
      path: resolved,
      title,
      alt: title,
      toolName: block.toolName,
      toolUseId: block.toolUseId,
    });
  };

  const toolName = (block.toolName ?? "").toLowerCase();
  if (block.toolInput && typeof block.toolInput === "object") {
    const obj = block.toolInput as Record<string, unknown>;
    if (isImageGenerationToolName(toolName)) {
      addImagePath(
        stringField(obj, "savedPath") ??
          stringField(obj, "saved_path") ??
          stringField(obj, "filePath") ??
          stringField(obj, "file_path") ??
          stringField(obj, "path") ??
          stringField(obj, "output"),
        "Generated image",
        cwd,
      );
    } else if (
      toolName.includes("take_screenshot") ||
      toolName.includes("screenshot")
    ) {
      addImagePath(
        stringField(obj, "filePath") ??
          stringField(obj, "file_path") ??
          stringField(obj, "path"),
        "Screenshot",
        cwd,
      );
    } else if (toolName === "view_image" || toolName.endsWith(".view_image")) {
      addImagePath(
        stringField(obj, "path") ?? stringField(obj, "filePath"),
        "Image",
        cwd,
      );
    }
  }

  const command = commandTextFromToolInput(block.toolInput, block.toolName);
  let commandResultCwd = cwd;
  if (command) {
    commandRunsRemotely = !!toolCommandPreview(block)?.remoteHost;
    const mediaSummaries = visualCommandMediaSummaries(command, cwd);
    const onlyFetch = mediaSummaries.length === 1 && mediaSummaries[0]?.summary.kind === "fetch";
    const exitCode = onlyFetch && !resultBlock?.streaming
      ? cleanVisualToolResultText(resultBlock?.text).exitCode
      : undefined;
    // A standalone failed download may leave an older file at the destination.
    // A failing command chain can still have produced an image earlier.
    const failedFetch = exitCode !== undefined && exitCode !== 0 &&
      splitShellCommandChain(normalizeLaunchedCommand(command).command)
        .flatMap(splitShellPipeline).length === 1;
    const lastSummary = mediaSummaries.at(-1);
    commandResultCwd = lastSummary ? lastSummary.cwd : localCommandFinalCwd(command, cwd);
    for (const { summary, cwd: summaryCwd } of mediaSummaries) {
      const addShellImagePath = (path: string | undefined, title: string) => {
        if (path && !/[$`]/.test(path)) addImagePath(path, title, summaryCwd);
      };
      if (summary.kind === "image-transform") {
        addShellImagePath(summary.input, "Input image");
        addShellImagePath(summary.output, "Output image");
      } else if (summary.kind === "fetch") {
        if (!failedFetch) addShellImagePath(summary.output, "Fetched image");
      } else if (summary.kind === "browser" && summary.action === "upload") {
        addShellImagePath(summary.detail ?? summary.target, "Uploaded image");
      } else if (
        summary.kind === "browser" &&
        summary.action === "screenshot"
      ) {
        addShellImagePath(summary.target, "Screenshot");
      }
    }
  }
  const resultImageTitle = isImageGenerationToolName(toolName)
    ? "Generated image"
    : "Screenshot";
  for (const path of imagePathsFromToolResult(resultBlock, {
    allowImageGeneration: isImageGenerationToolName(toolName),
  })) {
    addImagePath(path, resultImageTitle, commandResultCwd);
  }
  return out;
}

export function visualToolMediaBlocks(
  block: MessageBlock | undefined,
  resultBlock?: MessageBlock | undefined,
): VisualMediaBlock[] {
  if (!block || block.type !== "tool_use") return [];
  if (!resultBlock) {
    const cached = visualToolMediaWithoutResultCache.get(block);
    if (cached) return cached;
    const media = computeVisualToolMediaBlocks(block);
    visualToolMediaWithoutResultCache.set(block, media);
    return media;
  }
  let results = visualToolMediaWithResultCache.get(block);
  if (!results) {
    results = new WeakMap();
    visualToolMediaWithResultCache.set(block, results);
  }
  const cached = results.get(resultBlock);
  if (cached) return cached;
  const media = computeVisualToolMediaBlocks(block, resultBlock);
  results.set(resultBlock, media);
  return media;
}

function absoluteLocalWorkingDirectoryFromToolInput(
  input: unknown,
): string | undefined {
  if (typeof input === "string") {
    const cwd = localPathFromFileUrl(
      extractStringLiteralField(input, ["cwd", "workdir", "workingDirectory"]),
    );
    return cwd && isAbsoluteLocalFilePath(cwd) ? cwd : undefined;
  }
  if (!input || typeof input !== "object") return undefined;
  const obj = input as Record<string, unknown>;
  const cwd = localPathFromFileUrl(
    stringField(obj, "cwd") ??
      stringField(obj, "workdir") ??
      stringField(obj, "workingDirectory"),
  );
  return cwd && isAbsoluteLocalFilePath(cwd) ? cwd : undefined;
}

function commandFromToolInput(
  input: unknown,
  toolName: string | undefined,
): string | undefined {
  if (typeof input !== "string") return undefined;
  const embedded = extractStringLiteralField(input, ["cmd", "command"]);
  if (embedded) return embedded;
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  const normalizedTool = (toolName ?? "").toLowerCase();
  if (normalizedTool.includes("exec")) return trimmed;
  return undefined;
}

function extractStringLiteralField(
  source: string,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const field = `(?:["']${escapeRegExp(key)}["']|\\b${escapeRegExp(key)}\\b)`;
    const doubleQuoted = source.match(
      new RegExp(`${field}\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`),
    );
    if (doubleQuoted?.[1]) return unescapeToolLiteral(doubleQuoted[1], '"');
    const singleQuoted = source.match(
      new RegExp(`${field}\\s*:\\s*'((?:[^'\\\\]|\\\\.)*)'`),
    );
    if (singleQuoted?.[1]) return unescapeToolLiteral(singleQuoted[1], "'");
    const templateQuoted = source.match(
      new RegExp(`${field}\\s*:\\s*\`((?:[^\`\\\\]|\\\\.)*)\``),
    );
    if (templateQuoted?.[1]) return unescapeToolLiteral(templateQuoted[1], "`");
  }
  return undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function unescapeToolLiteral(value: string, quote: string): string {
  if (quote === "`") {
    return value.replace(/\\`/g, "`").replace(/\\\\/g, "\\");
  }
  try {
    return JSON.parse(`${quote}${value}${quote}`);
  } catch {
    return value.replace(/\\(["'\\])/g, "$1");
  }
}

function visualCommandMediaSummaries(
  command: string,
  baseCwd: string | undefined,
): { summary: VisualCommandSummary; cwd: string | undefined }[] {
  const normalized = normalizeLaunchedCommand(command, true);
  if (normalized.remoteHost) {
    return visualCommandPreview(command).summaries.map((summary) => ({
      summary,
      cwd: baseCwd,
    }));
  }
  const conditionalParts = new Set<number>();
  const parts = splitShellCommandChain(normalized.command, conditionalParts);
  if (parts.length === 0) {
    return visualCommandPreview(command).summaries.map((summary) => ({
      summary,
      cwd: baseCwd,
    }));
  }
  let currentCwd = baseCwd;
  const variables = new Map<string, string>();
  const summaries: {
    summary: VisualCommandSummary;
    cwd: string | undefined;
  }[] = [];
  for (const [index, part] of parts.entries()) {
    const setup = stripInlineEnvAssignments(part);
    if (!setup.command && setup.env.length > 0) {
      for (const { name, value } of setup.env) {
        // Only use values that are already literal in the recorded command.
        if (!conditionalParts.has(index) && value && !/[$`\r\n]/.test(value)) variables.set(name, value);
        else variables.delete(name);
      }
      continue;
    }
    const next = normalizeLaunchedCommand(part);
    const tokens = shellTokens(next.command, undefined, false, variables);
    const name = shellLauncherName(tokens[0] ?? "");
    if (name === "unset") {
      for (const variable of tokens.slice(1)) variables.delete(variable);
      continue;
    }
    if (name === "cd" || name === "chdir" || name === "set-location") {
      currentCwd = resolveLocalShellCwd(currentCwd, cdTargetFromTokens(tokens));
      continue;
    }
    const summary = summarizeShellCommand(next.command, tokens);
    if (summary) summaries.push({ summary, cwd: currentCwd });
  }
  if (summaries.length > 0) return summaries;
  return visualCommandPreview(command).summaries.map((summary) => ({
    summary,
    cwd: currentCwd,
  }));
}

function localCommandFinalCwd(
  command: string,
  baseCwd: string | undefined,
): string | undefined {
  const normalized = normalizeLaunchedCommand(command);
  if (normalized.remoteHost) return baseCwd;
  let currentCwd = baseCwd;
  for (const part of splitShellCommandChain(normalized.command)) {
    const next = normalizeLaunchedCommand(part);
    const tokens = shellTokens(next.command);
    const name = shellLauncherName(tokens[0] ?? "");
    if (name === "cd" || name === "chdir" || name === "set-location") {
      currentCwd = resolveLocalShellCwd(currentCwd, cdTargetFromTokens(tokens));
    }
  }
  return currentCwd;
}

function resolveLocalShellCwd(
  cwd: string | undefined,
  target: string | undefined,
): string | undefined {
  if (!target || target === "." || target === "./") return cwd;
  if (/[$`]/.test(target)) return undefined;
  if (target === ".." && cwd) {
    return cwd.replace(/[\\/]+$/g, "").replace(/[\\/][^\\/]*$/, "") || cwd;
  }
  if (isAbsoluteLocalFilePath(target)) return target;
  if (!cwd || isAbsoluteOrSpecialPath(target)) return cwd;
  return joinRemotePath(cwd, target);
}

function resolveLocalImagePathForMedia(
  path: string | undefined,
  cwd: string | undefined,
  options: { remote: boolean },
): string | undefined {
  if (!path) return undefined;
  const trimmed = localPathFromFileUrl(cleanImagePathCandidate(path));
  if (!trimmed || !looksLikeImagePath(trimmed)) return undefined;
  if (options.remote) return undefined;
  if (isAbsoluteLocalFilePath(trimmed)) return trimmed;
  if (!cwd || isAbsoluteOrSpecialPath(trimmed)) return undefined;
  return joinRemotePath(cwd, trimmed);
}

function cleanImagePathCandidate(path: string): string {
  return path
    .trim()
    .replace(/^[`'"]+/, "")
    .replace(/[`'",.;:)\]}]+$/, "");
}

function isAbsoluteLocalFilePath(path: string): boolean {
  return (
    path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || /^\\\\/.test(path)
  );
}

function imagePathsFromToolResult(
  block: MessageBlock | undefined,
  opts: { allowImageGeneration?: boolean } = {},
): string[] {
  if (!block || block.type !== "tool_result" || !block.text) return [];
  const cleaned = cleanVisualToolResultText(block.text);
  const text = `${cleaned.body}\n${block.text}`;
  if (
    !/\b(?:screenshot|snapshot|image)\b/i.test(text) &&
    !opts.allowImageGeneration
  )
    return [];

  const out: string[] = [];
  const seen = new Set<string>();
  const push = (path: string | undefined) => {
    if (!path) return;
    const trimmed = path
      .trim()
      .replace(/^[`'"]+/, "")
      .replace(/[`'",.;:)\]}]+$/, "");
    if (!trimmed || seen.has(trimmed) || !looksLikeImagePath(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };

  const patterns = [
    /\b(?:screenshot|snapshot|image)\s+(?:saved|written|captured|created)\s+to\s+(.+?\.(?:png|jpe?g|webp|gif|avif))(?:\s|$|["'`),.;:\]}])/gi,
    /\bsaved\s+(?:screenshot|snapshot|image)\s+to\s+(.+?\.(?:png|jpe?g|webp|gif|avif))(?:\s|$|["'`),.;:\]}])/gi,
    /["'](?:filePath|file_path|path)["']\s*:\s*["']([^"']+\.(?:png|jpe?g|webp|gif|avif))["']/gi,
    /["'](?:savedPath|saved_path|output)["']\s*:\s*["']([^"']+\.(?:png|jpe?g|webp|gif|avif))["']/gi,
  ] as const;

  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text))) {
      push(match[1]);
    }
  }
  return out;
}

function isImageGenerationToolName(toolName: string): boolean {
  return (
    toolName === "image_generation_call" ||
    toolName.endsWith(".image_generation_call") ||
    toolName.includes("image_generation") ||
    toolName.includes("imagegeneration")
  );
}

function fetchResultByteCount(
  body: string,
  opts: { writesToOutput: boolean },
): number | undefined {
  const contentLength = body.match(/^content-length:\s*(\d+)\s*$/im)?.[1];
  if (contentLength) {
    const parsed = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (opts.writesToOutput) return undefined;
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  return new TextEncoder().encode(trimmed).byteLength;
}

function formatHumanBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = units[0]!;
  for (let index = 1; index < units.length && value >= 1024; index += 1) {
    value /= 1024;
    unit = units[index]!;
  }
  const digits = value >= 10 ? 0 : 1;
  return `${value.toFixed(digits)} ${unit}`;
}

const visualToolPreviewPartsCache = new WeakMap<
  MessageBlock,
  VisualToolPreviewPart[]
>();

function computeVisualToolPreviewParts(
  block: MessageBlock | undefined,
  context?: VisualToolPreviewContext,
): VisualToolPreviewPart[] {
  if (!block || block.type !== "tool_use") return [];
  const name = (block.toolName ?? "").toLowerCase();
  const input = block.toolInput;
  if (isComputerUseToolName(name)) {
    return textPreviewParts(computerUsePreview(block, name));
  }
  if (name === "codex_tool_script" && typeof input === "string") {
    return textPreviewParts(codexToolScriptPreview(input));
  }
  const webPreview = visualWebRunPreviewParts(name, input);
  if (webPreview) return webPreview;
  const structuredInlineScript = inlineScriptFromStructuredTool(
    block.toolName ?? "",
    input,
  );
  if (structuredInlineScript) {
    return textPreviewParts(inlineScriptPreviewText(structuredInlineScript));
  }
  const structuredPreview = visualStructuredToolPreviewParts(
    name,
    input,
    context,
  );
  if (structuredPreview) return structuredPreview;
  const command = commandTextFromToolInput(input, block.toolName);
  const nicifiedCommand = command ? nicifyCommand(command, context) : undefined;
  if (nicifiedCommand && nicifiedCommand.parts.length > 0) {
    return nicifiedCommand.parts;
  }
  const text =
    command &&
    (name.includes("bash") || name.includes("shell") || name.includes("exec"))
      ? normalizeLaunchedCommand(command).command
      : stringifyToolPayload(input);
  return textPreviewParts(text.replace(/\s+/g, " ").trim());
}

export function visualToolPreviewParts(
  block: MessageBlock | undefined,
  context?: VisualToolPreviewContext,
): VisualToolPreviewPart[] {
  if (!block || (context?.snapshotUidLabels?.size && block.toolName !== "codex_tool_script")) {
    return computeVisualToolPreviewParts(block, context);
  }
  const cached = visualToolPreviewPartsCache.get(block);
  if (cached) return cached;
  const parts = computeVisualToolPreviewParts(block);
  visualToolPreviewPartsCache.set(block, parts);
  return parts;
}

export interface VisualToolApprovalBadge {
  label: string;
  title: string;
  tone: "approved" | "denied" | "neutral";
}

export function visualToolApprovalBadge(
  block: MessageBlock | undefined,
): VisualToolApprovalBadge | undefined {
  if (!block || block.type !== "tool_use") return undefined;
  const name = (block.toolName ?? "").toLowerCase();
  if (name !== "exec_command" && name !== "apply_patch") return undefined;
  const decision =
    block.approvalDecision ??
    stringFromToolInputField(block.toolInput, "approvalDecision") ??
    stringFromToolInputField(block.toolInput, "approvalStatus") ??
    stringFromToolInputField(block.toolInput, "decision");
  const policy =
    block.approvalPolicy ??
    stringFromToolInputField(block.toolInput, "approvalPolicy") ??
    stringFromToolInputField(block.toolInput, "approval_policy");
  const sandbox =
    block.sandboxPolicy ??
    stringFromToolInputField(block.toolInput, "sandboxPolicy") ??
    stringFromToolInputField(block.toolInput, "sandbox_policy");
  const normalizedDecision = decision?.toLowerCase();
  const normalizedPolicy = policy?.toLowerCase();
  const details = [
    policy ? `Approval policy: ${policy}` : undefined,
    decision ? `Decision: ${decision}` : undefined,
    sandbox ? `Sandbox: ${sandbox}` : undefined,
  ].filter((value): value is string => !!value);
  if (
    normalizedDecision === "approved" ||
    normalizedDecision === "approve" ||
    normalizedDecision === "accept"
  ) {
    return {
      label: "approved by you",
      title: details.join("\n") || "Command approved by you",
      tone: "approved",
    };
  }
  if (
    normalizedDecision === "approved_for_session" ||
    normalizedDecision === "acceptforsession" ||
    normalizedDecision === "accept_for_session"
  ) {
    return {
      label: "approved for session",
      title: details.join("\n") || "Command approved for this session",
      tone: "approved",
    };
  }
  if (
    normalizedDecision === "denied" ||
    normalizedDecision === "declined" ||
    normalizedDecision === "decline" ||
    normalizedDecision === "reject" ||
    normalizedDecision === "rejected"
  ) {
    return {
      label: "denied by you",
      title: details.join("\n") || "Command denied by you",
      tone: "denied",
    };
  }
  if (normalizedPolicy === "never") {
    return undefined;
  }
  if (normalizedPolicy === "on-request") {
    return {
      label: "asks first",
      title: details.join("\n") || "Command approval policy: on-request",
      tone: "neutral",
    };
  }
  if (normalizedPolicy === "on-failure") {
    return {
      label: "asks on failure",
      title: details.join("\n") || "Command approval policy: on-failure",
      tone: "neutral",
    };
  }
  if (policy || decision || sandbox) {
    return {
      label: "approval noted",
      title: details.join("\n") || "Command approval metadata present",
      tone: "neutral",
    };
  }
  return undefined;
}

export function visualToolLauncherLabel(
  block: MessageBlock | undefined,
): string | undefined {
  if (!block || block.type !== "tool_use") return undefined;
  const command = commandTextFromToolInput(block.toolInput, block.toolName);
  if (!command) return undefined;
  return normalizeLaunchedCommand(command).launcher;
}

const visualToolExecutionLayersCache = new WeakMap<
  MessageBlock,
  VisualToolExecutionLayer[]
>();

export function visualToolExecutionLayers(
  block: MessageBlock | undefined,
): VisualToolExecutionLayer[] {
  if (!block || block.type !== "tool_use") return [];
  const cached = visualToolExecutionLayersCache.get(block);
  if (cached) return cached;
  const command = commandTextFromToolInput(block.toolInput, block.toolName);
  if (!command) return [];
  const layers = commandExecutionLayers(command);
  visualToolExecutionLayersCache.set(block, layers);
  return layers;
}

function commandExecutionLayers(command: string): VisualToolExecutionLayer[] {
  let best: VisualToolExecutionLayer[] = [];
  const parts = splitShellCommandChain(command);
  for (const part of parts.length > 0 ? parts : [command]) {
    const layers = executionLayersForCommandPart(part, 0);
    if (hasMoreExecutionLayers(layers, best)) best = layers;
  }
  return best;
}

function hasMoreExecutionLayers(
  candidate: readonly VisualToolExecutionLayer[],
  current: readonly VisualToolExecutionLayer[],
): boolean {
  // A package runner adds context when no more specific execution is known.
  const candidateDepth =
    candidate.length - Number(candidate.at(-1)?.kind === "package-manager");
  const currentDepth =
    current.length - Number(current.at(-1)?.kind === "package-manager");
  return (
    candidateDepth > currentDepth ||
    (candidateDepth === currentDepth && candidate.length > current.length)
  );
}

const PACKAGE_MANAGER_COMMANDS = new Set([
  "npm",
  "npx",
  "pnpm",
  "pnpx",
  "yarn",
  "yarnpkg",
  "bunx",
]);

function executionLayersForCommandPart(
  command: string,
  depth: number,
): VisualToolExecutionLayer[] {
  const normalized = normalizeLaunchedCommand(command);
  const layers = [...normalized.layers];
  const children = depth < 8 ? splitShellCommandChain(normalized.command) : [];
  if (children.length > 1) {
    let nested: VisualToolExecutionLayer[] = [];
    for (const child of children) {
      const childLayers = executionLayersForCommandPart(child, depth + 1);
      if (hasMoreExecutionLayers(childLayers, nested)) nested = childLayers;
    }
    layers.push(...nested);
    // Arguments in the selected package command are not runtime invocations.
    if (nested.at(-1)?.kind === "package-manager") return layers;
  }
  const tokens = shellTokens(normalized.command);
  const executable = shellLauncherName(tokens[0] ?? "");
  const packageManager =
    PACKAGE_MANAGER_COMMANDS.has(executable) ||
    (executable === "bun" && packageScriptCommandIndex(tokens, executable) !== undefined);
  if (children.length <= 1 && packageManager) {
    layers.push({ kind: "package-manager", label: executable });
    return layers;
  }
  const script = packageManager
    ? undefined
    : summarizeDirectScriptCommand(tokens);
  const inline = inlineScriptFromCommand(normalized.command);
  let finalLabel = script?.language ??
    (inline ? inlineScriptLanguageLabel(inline.language) : undefined);
  if (!finalLabel && children.length <= 1) {
    if (executable === "node") finalLabel = "Node";
    if (executable === "bun") finalLabel = "Bun";
  }
  if (
    finalLabel &&
    !layers.some(
      (layer) => layer.label === finalLabel ||
        (finalLabel === "Shell" && layer.kind === "shell"),
    )
  ) {
    layers.push({ kind: runtimeLayerKind(finalLabel), label: finalLabel });
  }
  return layers;
}

function runtimeLayerKind(label: string): VisualToolExecutionLayer["kind"] {
  return label === "Shell" || /^(?:Bash|Dash|Fish|Ksh|Sh|Zsh)$/.test(label)
    ? "shell"
    : "runtime";
}

const visualToolRemoteHostCache = new WeakMap<MessageBlock, string | null>();

export function visualToolRemoteHostLabel(
  block: MessageBlock | undefined,
): string | undefined {
  if (!block || block.type !== "tool_use") return undefined;
  const cached = visualToolRemoteHostCache.get(block);
  if (cached !== undefined) return cached ?? undefined;
  const command = commandTextFromToolInput(block.toolInput, block.toolName);
  if (!command) {
    visualToolRemoteHostCache.set(block, null);
    return undefined;
  }
  const normalized = normalizeLaunchedCommand(command);
  if (normalized.remoteHost) {
    visualToolRemoteHostCache.set(block, normalized.remoteHost);
    return normalized.remoteHost;
  }
  const transfer = visualToolCommandSummaries(block).find(
    (
      summary,
    ): summary is Extract<VisualCommandSummary, { kind: "remote-transfer" }> =>
      summary.kind === "remote-transfer",
  );
  const host = transfer?.host;
  visualToolRemoteHostCache.set(block, host ?? null);
  return host;
}

export interface VisualToolConfigAssignment {
  name: string;
  value: string;
}

export function visualToolEnvAssignments(
  block: MessageBlock | undefined,
): VisualToolEnvAssignment[] {
  return toolCommandPreview(block)?.env ?? [];
}

export function visualToolEnvSummaryLabel(
  block: MessageBlock | undefined,
): string {
  return visualToolEnvAssignments(block).length > 0 ? "ENV" : "";
}

export function visualToolEnvTooltipText(
  block: MessageBlock | undefined,
): string {
  return visualToolEnvAssignments(block)
    .map((item) => item.unset ? `unset ${item.name}` : `${item.name}=${item.value}`)
    .join("\n");
}

export function visualToolConfigAssignments(
  block: MessageBlock | undefined,
): VisualToolConfigAssignment[] {
  if (!block || block.type !== "tool_use") return [];
  const command = commandTextFromToolInput(block.toolInput, block.toolName);
  if (!command) return [];
  return cmakeFlagAssignmentsFromCommand(command);
}

export function visualToolConfigSummaryLabel(
  block: MessageBlock | undefined,
): string {
  const count = visualToolConfigAssignments(block).length;
  return count > 0 ? `${count} ${plural(count, "FLAG").toUpperCase()}` : "";
}

export function visualToolConfigTooltipText(
  block: MessageBlock | undefined,
): string {
  return visualToolConfigAssignments(block)
    .map((item) => `${item.name}=${item.value}`)
    .join("\n");
}

export function shouldShowLiveWorkTimer(opts: {
  active: boolean;
  open: boolean;
  endedAt?: string;
  tail?: boolean;
}): boolean {
  return opts.active && opts.open && !opts.endedAt && opts.tail !== false;
}

export function shouldShowLiveToolTimer(opts: {
  active: boolean;
  open: boolean;
  endedAt?: string;
  hasFinalResult: boolean;
  canStillRun?: boolean;
}): boolean {
  return (
    opts.active &&
    opts.open &&
    !opts.endedAt &&
    !opts.hasFinalResult &&
    opts.canStillRun !== false
  );
}

export function visualToolCanStillRun(
  block: MessageBlock | undefined,
): boolean {
  if (!block || block.type !== "tool_use") return false;
  const name = (block.toolName ?? "").toLowerCase();
  if (name === "file change" || name === "file_change") return false;
  if (name === "view_image" || name.endsWith(".view_image")) return false;
  return true;
}

function textPreviewParts(text: string): VisualToolPreviewPart[] {
  return text ? [{ kind: "text", text }] : [];
}

function codexToolScriptPreview(source: string): string {
  const helpers = new Set<string>();
  const saved = new Set<string>();
  walkCodexScript(codexScriptTree(source), node => {
    if (node.type !== "CallExpression") return;
    const callee = node.callee;
    if (callee.type === "CallExpression" && callee.callee.type === "Identifier" &&
        callee.callee.name === "eval" && isCodexScriptLoad(callee.arguments[0])) {
      const key = callee.arguments[0].arguments[0];
      if (key?.type === "Literal" && typeof key.value === "string") {
        helpers.add(key.value.slice(0, 64));
      }
    } else if (callee.type === "Identifier" && callee.name === "store") {
      const key = node.arguments[0];
      if (key?.type === "Literal" && typeof key.value === "string") {
        saved.add(key.value.slice(0, 64));
      }
    }
  }, true);
  const names = helpers.size ? helpers : saved;
  if (!names.size) return "Run JavaScript tool script";
  const labels = [...names].slice(0, 2).map(name => `“${name}”`);
  const extra = names.size > labels.length ? ` · +${names.size - labels.length} more` : "";
  const action = helpers.size ? "Run saved helper" : "Store tool value";
  return `${action}${names.size === 1 ? "" : "s"} ${labels.join(", ")}${extra}`;
}

function computerUsePreview(block: MessageBlock, name: string): string {
  if (name === "computer_use_reset") return "Reset Computer Use";
  const title = stringFromToolInputField(block.toolInput, "title");
  const actions = visualComputerUseActions(block);
  const preview = actions.slice(0, 3);
  if (actions.length > preview.length) {
    preview.push(`+${actions.length - preview.length} more`);
  }
  if (title) preview.unshift(title.replace(/\s+/g, " "));
  return preview.join(" · ") || "Run Computer Use script";
}

const computerUseActionsCache = new WeakMap<MessageBlock, readonly string[]>();

export function visualComputerUseActions(block: MessageBlock): readonly string[] {
  if (block.toolName !== "computer_use") return [];
  const cached = computerUseActionsCache.get(block);
  if (cached) return cached;
  const code = stringFromToolInputField(block.toolInput, "code");
  const actions: string[] = [];
  // REPL calls can contain arbitrary JavaScript. Only describe literal
  // targets and never evaluate expressions or expose typed/pasted values.
  if (code && code.length <= 16_384) {
    walkCodexScript(codexScriptTree(code), node => {
      if (node.type !== "CallExpression") return;
      const action = computerUseAction(node);
      if (action) actions.push(action);
    });
  }
  computerUseActionsCache.set(block, actions);
  return actions;
}

function computerUseLiteral(node?: Expression | null): string | number | undefined {
  if (node?.type === "UnaryExpression" && node.operator === "-" &&
      node.argument.type === "Literal" && typeof node.argument.value === "number") {
    return -node.argument.value;
  }
  if (node?.type !== "Literal") return undefined;
  if (typeof node.value === "number") return node.value;
  if (typeof node.value === "string" && node.value.trim()) {
    const text = node.value.trim().replace(/\s+/g, " ");
    return text.length > 64 ? `${text.slice(0, 63)}…` : text;
  }
  return undefined;
}

function computerUseObjectField(node: Expression | undefined, field: string) {
  if (node?.type !== "ObjectExpression") return undefined;
  for (const property of node.properties) {
    if (property.type !== "Property") continue;
    const key = !property.computed && property.key.type === "Identifier"
      ? property.key.name : computerUseLiteral(property.key);
    if (key === field) return computerUseLiteral(property.value as Expression);
  }
  return undefined;
}

function computerUsePoint(node?: Expression): string | undefined {
  if (node?.type === "ArrayExpression") {
    const [x, y] = node.elements;
    if (x?.type === "SpreadElement" || y?.type === "SpreadElement") return undefined;
    const point = [computerUseLiteral(x), computerUseLiteral(y)];
    if (point.every(value => typeof value === "number")) return `(${point.join(", ")})`;
    return undefined;
  }
  const x = computerUseObjectField(node, "x");
  const y = computerUseObjectField(node, "y");
  if (typeof x === "number" && typeof y === "number") return `(${x}, ${y})`;
  return undefined;
}

function computerUseMemberName(node: CallExpression["callee"]): string | number | undefined {
  if (node.type !== "MemberExpression" || node.property.type === "PrivateIdentifier") return undefined;
  return !node.computed && node.property.type === "Identifier"
    ? node.property.name : computerUseLiteral(node.property);
}

function computerUseLocator(node: CallExpression["callee"]): string | undefined {
  if (node.type !== "CallExpression") return undefined;
  const method = computerUseMemberName(node.callee);
  if (node.callee.type === "MemberExpression" &&
      (method === "first" || method === "last" || method === "nth" || method === "filter")) {
    return computerUseLocator(node.callee.object);
  }
  const [target, options] = node.arguments;
  if (target?.type === "SpreadElement") return undefined;
  if (method === "getByRole") {
    const name = options?.type === "SpreadElement" ? undefined : computerUseObjectField(options, "name");
    const role = computerUseLiteral(target);
    return name ? `“${name}”` : typeof role === "string" ? `the ${role}` : undefined;
  }
  if (method === "locator" || method === "getByText" || method === "getByLabel" ||
      method === "getByTestId" || method === "getByPlaceholder") {
    const value = computerUseLiteral(target);
    if (typeof value === "string") return `“${value}”`;
  }
  return undefined;
}

function computerUsePage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" || url.protocol === "http:") {
      return shortUrlForPreview(url.host + (url.pathname === "/" ? "" : url.pathname));
    }
  } catch {
    return undefined;
  }
}

function computerUseAction(call: CallExpression): string | undefined {
  if (call.callee.type !== "MemberExpression") return undefined;
  const method = computerUseMemberName(call.callee);
  const [first, second] = call.arguments;
  const arg = first?.type === "SpreadElement" ? undefined : first;
  const next = second?.type === "SpreadElement" ? undefined : second;
  const literal = computerUseLiteral(arg);
  const object = call.callee.object;
  switch (method) {
    case "click":
    case "dblclick":
    case "doubleClick":
    case "hover": {
      const verb = method === "click" ? "Click" : method === "hover" ? "Hover over" : "Double-click";
      const node = computerUseObjectField(arg, "node_id") ?? literal;
      const point = computerUsePoint(arg);
      const target = computerUseLocator(object) ?? point ??
        (typeof node === "number" || (typeof node === "string" && /^\d+$/.test(node)) ? `element #${node}` : undefined);
      return target ? `${verb} ${target}` : verb;
    }
    case "pressKey":
    case "keypress":
    case "press": {
      const key = literal ?? computerUseObjectField(arg, "key");
      return typeof key === "string" ? `Press ${key}` : "Press key";
    }
    case "drag": {
      const from = computerUsePoint(arg);
      const to = computerUsePoint(next);
      return from && to ? `Drag ${from} to ${to}` : "Drag";
    }
    case "scroll": {
      const vertical = computerUseObjectField(arg, "scrollY") ?? computerUseObjectField(arg, "deltaY");
      const horizontal = computerUseObjectField(arg, "scrollX") ?? computerUseObjectField(arg, "deltaX");
      if (typeof vertical === "number" && vertical !== 0) {
        return `Scroll ${vertical > 0 ? "down" : "up"} ${Math.abs(vertical)} px`;
      }
      if (typeof horizontal === "number" && horizontal !== 0) {
        return `Scroll ${horizontal > 0 ? "right" : "left"} ${Math.abs(horizontal)} px`;
      }
      return "Scroll";
    }
    case "fill":
    case "type":
    case "typeText": {
      const target = computerUseLocator(object);
      return target ? `Enter text in ${target}` : "Enter text";
    }
    case "setValue": return typeof literal === "number" ? `Set value on element #${literal}` : "Set value";
    case "paste": return "Paste text";
    case "getAXState": return "Inspect app";
    case "getAXStateAndScreenshot": return "Inspect app and capture screenshot";
    case "getScreenshot":
    case "screenshot": return "Capture screenshot";
    case "domSnapshot":
    case "get_visible_dom": return "Inspect page";
    case "getApp": return typeof literal === "string" ? `Select app ${literal}` : "Select app";
    case "getTab": {
      const page = computerUsePage(computerUseObjectField(arg, "url"));
      return page ? `Select tab ${page}` : "Select browser tab";
    }
    case "createBrowserTab": {
      const page = computerUsePage(computerUseLiteral(next));
      return page ? `Open tab ${page}` : "Open browser tab";
    }
    case "goto": {
      const page = computerUsePage(literal);
      return page ? `Navigate to ${page}` : "Navigate browser tab";
    }
    case "waitFor": {
      const target = computerUseLocator(object);
      const state = computerUseObjectField(arg, "state");
      return target ? `Wait for ${target}${state ? ` to be ${state}` : ""}` : "Wait for page element";
    }
    case "reload": return "Reload page";
    case "markDeliverable": return "Mark tab as deliverable";
    case "rewriteDocumentation": return "Read Computer Use controls";
    case "logs":
      if (computerUseMemberName(object) === "dev") return "Read browser console";
      break;
    case "performSecondaryAction": {
      const action = computerUseLiteral(next);
      return typeof action === "string" && typeof literal === "number"
        ? `${action} on element #${literal}` : "Use app element action";
    }
    case "getState": return "Inspect computer";
    case "listApps": return "List apps";
  }
  return undefined;
}

function visualStructuredToolPreviewParts(
  toolName: string,
  input: unknown,
  context?: VisualToolPreviewContext,
): VisualToolPreviewPart[] | undefined {
  if (toolName === "clock.curr_time") return textPreviewParts("Check current time");
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }
  const obj = input as Record<string, unknown>;
  if (toolName === "wait" && typeof obj.cell_id === "string") return textPreviewParts("Wait for background tool");
  if (toolName === "sleep" && typeof obj.duration_ms === "number" && Number.isFinite(obj.duration_ms) && obj.duration_ms >= 0) {
    return textPreviewParts(`Wait ${obj.duration_ms / 1000}s`);
  }
  if (toolName === "send_message_to_user_async") {
    const line = stringField(obj, "message")?.split(/\r?\n/, 1)[0]?.replace(/\*\*(.+?)\*\*/g, "$1");
    const preview = line && (line.length <= 120 ? line : `${line.slice(0, 119)}…`);
    return textPreviewParts(preview ? `Update user · ${preview}` : "Update user");
  }
  if (toolName === "write_stdin" && (typeof obj.session_id === "number" || typeof obj.session_id === "string")) {
    const action = typeof obj.chars === "string" && obj.chars.length ? "Send input to terminal" : "Wait for terminal output";
    return textPreviewParts(`${action} #${obj.session_id}`);
  }
  if (isImageGenerationToolName(toolName)) {
    return textPreviewParts("Generate image");
  }
  if (
    toolName === "read_thread_terminal" ||
    toolName.endsWith(".read_thread_terminal")
  ) {
    return textPreviewParts("Read terminal output");
  }
  if (toolName.includes("evaluate_script")) {
    const fn = stringField(obj, "function");
    if (fn) return textPreviewParts("Run browser script");
  }
  if (toolName === "list_pages" || toolName.endsWith(".list_pages")) {
    return textPreviewParts("List browser pages");
  }
  if (toolName === "emulate" || toolName.endsWith(".emulate")) {
    const mode =
      stringField(obj, "networkConditions") ??
      stringField(obj, "viewport") ??
      stringField(obj, "colorScheme") ??
      (obj.userAgent !== undefined ? "user agent" : undefined) ??
      (obj.geolocation !== undefined ? "geolocation" : undefined);
    return textPreviewParts(mode ? `Emulate ${mode}` : "Emulate browser");
  }
  if (
    toolName === "navigate_page" ||
    toolName === "new_page" ||
    toolName.endsWith(".navigate_page") ||
    toolName.endsWith(".new_page")
  ) {
    const url = stringField(obj, "url");
    const type = stringField(obj, "type");
    if (url)
      return textPreviewParts(
        `${toolName.includes("new_page") ? "Open" : "Navigate to"} ${shortUrlForPreview(url)}`,
      );
    if (type) return textPreviewParts(browserNavigationPreview(type));
  }
  if (
    toolName === "list_console_messages" ||
    toolName.endsWith(".list_console_messages")
  ) {
    return textPreviewParts(consoleMessagesPreview(obj));
  }
  if (
    toolName === "list_network_requests" ||
    toolName.endsWith(".list_network_requests")
  ) {
    return textPreviewParts(networkRequestsPreview(obj));
  }
  if (toolName === "wait_for" || toolName.endsWith(".wait_for")) {
    const textValues = Array.isArray(obj.text)
      ? obj.text.filter((value): value is string => typeof value === "string")
      : [];
    if (textValues.length > 0) {
      return textPreviewParts(`Wait for ${textValues.join(", ")}`);
    }
    const singleText = stringField(obj, "text");
    if (singleText) return textPreviewParts(`Wait for ${singleText}`);
    return textPreviewParts("Wait for page text");
  }
  if (toolName === "click" || toolName.endsWith(".click")) {
    const uid = stringField(obj, "uid");
    const dblClick =
      booleanField(obj, "dblClick") ?? booleanField(obj, "doubleClick");
    const label = dblClick ? "Double-click element" : "Click element";
    const target = uid ? context?.snapshotUidLabels?.get(uid) : undefined;
    if (target) {
      const action = dblClick ? "Double-click" : "Click";
      return textPreviewParts(`${action} ${target}`);
    }
    return textPreviewParts(uid ? `${label} ${uid}` : label);
  }
  if (toolName === "take_screenshot" || toolName.endsWith(".take_screenshot")) {
    const output =
      stringField(obj, "filePath") ?? stringField(obj, "file_path");
    if (output) {
      return [
        { kind: "text", text: "Capture screenshot " },
        ...interspersePathParts([output]),
      ];
    }
    return textPreviewParts("Capture screenshot");
  }
  if (toolName === "take_snapshot" || toolName.endsWith(".take_snapshot")) {
    const output =
      stringField(obj, "filePath") ?? stringField(obj, "file_path");
    if (output) {
      return [
        { kind: "text", text: "Capture snapshot " },
        ...interspersePathParts([output]),
      ];
    }
    return textPreviewParts("Capture snapshot");
  }
  if (toolName === "view_image" || toolName.endsWith(".view_image")) {
    const imagePath = stringField(obj, "path") ?? stringField(obj, "filePath");
    if (imagePath) {
      return [
        { kind: "text", text: "View image " },
        ...interspersePathParts([imagePath]),
      ];
    }
    return textPreviewParts("View image");
  }
  const path = stringField(obj, "file_path") ?? stringField(obj, "path");
  if (path && /\bread\b|read_file|view_file/.test(toolName)) {
    return readPreviewParts([pathWithRange(path, obj)]);
  }

  const pattern = stringField(obj, "pattern") ?? stringField(obj, "query");
  if (
    pattern &&
    (toolName.includes("grep") ||
      toolName.includes("search") ||
      toolName.includes("rg"))
  ) {
    const paths = [
      stringField(obj, "path"),
      stringField(obj, "cwd"),
      stringField(obj, "workdir"),
    ].filter((value): value is string => !!value);
    return searchPreviewParts(pattern, paths);
  }

  return undefined;
}

interface WebRunOperation {
  type:
    | "search"
    | "image"
    | "open"
    | "find"
    | "screenshot"
    | "finance"
    | "weather"
    | "sports"
    | "time";
  count: number;
  values: string[];
}

function visualWebRunPreviewParts(
  toolName: string,
  input: unknown,
): VisualToolPreviewPart[] | undefined {
  const operations =
    webRunOperationsFromStructuredInput(toolName, input) ??
    webRunOperationsFromExecWrapper(toolName, input);
  if (!operations || operations.length === 0) return undefined;
  return textPreviewParts(operations.map(webRunOperationText).join(" · "));
}

function webRunOperationsFromStructuredInput(
  toolName: string,
  input: unknown,
): WebRunOperation[] | undefined {
  if (!isWebRunToolName(toolName)) return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }
  return webRunOperationsFromRecord(input as Record<string, unknown>);
}

function webRunOperationsFromExecWrapper(
  toolName: string,
  input: unknown,
): WebRunOperation[] | undefined {
  if (typeof input !== "string") return undefined;
  if (
    !toolName.includes("exec") &&
    !/(?:web__run|web_run|web\.run)/.test(input)
  ) {
    return undefined;
  }
  const literal = extractWebRunObjectLiteral(input);
  if (!literal) return undefined;
  return webRunOperationsFromObjectLiteral(literal);
}

function isWebRunToolName(toolName: string): boolean {
  const normalized = toolName.toLowerCase();
  return (
    normalized === "web.run" ||
    normalized === "web__run" ||
    normalized === "web_run" ||
    normalized.endsWith(".web.run") ||
    normalized.endsWith(".web__run") ||
    normalized.endsWith(".web_run")
  );
}

function webRunOperationsFromRecord(
  obj: Record<string, unknown>,
): WebRunOperation[] {
  return [
    webRunArrayOperationFromRecord(obj, "search_query", "search", ["q"]),
    webRunArrayOperationFromRecord(obj, "image_query", "image", ["q"]),
    webRunArrayOperationFromRecord(obj, "open", "open", ["ref_id", "url"]),
    webRunArrayOperationFromRecord(obj, "find", "find", ["pattern", "ref_id"]),
    webRunArrayOperationFromRecord(obj, "screenshot", "screenshot", [
      "ref_id",
    ]),
    webRunArrayOperationFromRecord(obj, "finance", "finance", ["ticker"]),
    webRunArrayOperationFromRecord(obj, "weather", "weather", ["location"]),
    webRunArrayOperationFromRecord(obj, "sports", "sports", [
      "team",
      "league",
    ]),
    webRunArrayOperationFromRecord(obj, "time", "time", ["utc_offset"]),
  ].filter((operation): operation is WebRunOperation => !!operation);
}

function webRunArrayOperationFromRecord(
  obj: Record<string, unknown>,
  key: string,
  type: WebRunOperation["type"],
  valueKeys: readonly string[],
): WebRunOperation | undefined {
  const value = obj[key];
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const values: string[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const itemObj = item as Record<string, unknown>;
    const found = valueKeys
      .map((valueKey) => stringField(itemObj, valueKey))
      .find((itemValue): itemValue is string => !!itemValue);
    if (found) values.push(found);
  }
  return { type, count: value.length, values };
}

function webRunOperationsFromObjectLiteral(literal: string): WebRunOperation[] {
  const specs: Array<{
    key: string;
    type: WebRunOperation["type"];
    valueKeys: readonly string[];
  }> = [
    { key: "search_query", type: "search", valueKeys: ["q"] },
    { key: "image_query", type: "image", valueKeys: ["q"] },
    { key: "open", type: "open", valueKeys: ["ref_id", "url"] },
    { key: "find", type: "find", valueKeys: ["pattern", "ref_id"] },
    { key: "screenshot", type: "screenshot", valueKeys: ["ref_id"] },
    { key: "finance", type: "finance", valueKeys: ["ticker"] },
    { key: "weather", type: "weather", valueKeys: ["location"] },
    { key: "sports", type: "sports", valueKeys: ["team", "league"] },
    { key: "time", type: "time", valueKeys: ["utc_offset"] },
  ];
  const operations: WebRunOperation[] = [];
  for (const spec of specs) {
    const arrayLiteral = extractObjectLiteralArrayProperty(literal, spec.key);
    if (!arrayLiteral) continue;
    const values = stringValuesFromObjectLiteralArray(
      arrayLiteral,
      spec.valueKeys,
    );
    operations.push({
      type: spec.type,
      count: countObjectLiteralArrayItems(arrayLiteral, values.length),
      values,
    });
  }
  return operations;
}

function extractWebRunObjectLiteral(source: string): string | undefined {
  const pattern = /tools\.(?:web__run|web_run|web\.run)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source))) {
    const openParenIndex = pattern.lastIndex - 1;
    let index = openParenIndex + 1;
    while (/\s/.test(source[index] ?? "")) index += 1;
    if (source[index] !== "{") continue;
    return balancedSegment(source, index, "{", "}");
  }
  return undefined;
}

function extractObjectLiteralArrayProperty(
  source: string,
  key: string,
): string | undefined {
  const pattern = new RegExp(
    `(?:["']${escapeRegExp(key)}["']|\\b${escapeRegExp(key)}\\b)\\s*:`,
    "g",
  );
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source))) {
    let index = pattern.lastIndex;
    while (/\s/.test(source[index] ?? "")) index += 1;
    if (source[index] !== "[") continue;
    return balancedSegment(source, index, "[", "]");
  }
  return undefined;
}

function balancedSegment(
  source: string,
  startIndex: number,
  open: "{" | "[",
  close: "}" | "]",
): string | undefined {
  let depth = 0;
  let quote: "'" | '"' | "`" | null = null;
  let escaped = false;
  for (let index = startIndex; index < source.length; index += 1) {
    const ch = source[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === open) {
      depth += 1;
      continue;
    }
    if (ch === close) {
      depth -= 1;
      if (depth === 0) return source.slice(startIndex, index + 1);
    }
  }
  return undefined;
}

function stringValuesFromObjectLiteralArray(
  arrayLiteral: string,
  keys: readonly string[],
): string[] {
  const values: string[] = [];
  for (const key of keys) {
    const keyPattern = `(?:["']${escapeRegExp(key)}["']|\\b${escapeRegExp(key)}\\b)`;
    const pattern = new RegExp(
      `${keyPattern}\\s*:\\s*(["'])((?:\\\\.|(?!\\1)[\\s\\S])*?)\\1`,
      "g",
    );
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(arrayLiteral))) {
      const quote = match[1]!;
      const value = match[2]!;
      values.push(unescapeToolLiteral(value, quote).trim());
    }
    if (values.length > 0) break;
  }
  return values.filter(Boolean);
}

function countObjectLiteralArrayItems(
  arrayLiteral: string,
  fallback: number,
): number {
  const objectMatches = arrayLiteral.match(/{/g);
  return Math.max(objectMatches?.length ?? 0, fallback);
}

function webRunOperationText(operation: WebRunOperation): string {
  const values = operation.values.slice(0, 3);
  const suffix =
    operation.values.length > 3 ? `, +${operation.values.length - 3}` : "";
  const listed = values.length ? `${values.join(", ")}${suffix}` : "";
  const count = operation.count || operation.values.length;
  switch (operation.type) {
    case "search":
      return listed
        ? `Search web for ${listed}`
        : `Search web ${count} ${plural(count, "query")}`;
    case "image":
      return listed
        ? `Search images for ${listed}`
        : `Search images ${count} ${plural(count, "query")}`;
    case "open":
      return listed
        ? `${count === 1 ? "Open web page" : "Open web pages"} ${listed}`
        : `${count === 1 ? "Open web page" : "Open web pages"}`;
    case "find":
      return listed
        ? `Find web text ${listed}`
        : `Find web text ${count} ${plural(count, "pattern")}`;
    case "screenshot":
      return listed
        ? `Capture web screenshot ${listed}`
        : "Capture web screenshot";
    case "finance":
      return listed ? `Check market ${listed}` : "Check market";
    case "weather":
      return listed ? `Check weather ${listed}` : "Check weather";
    case "sports":
      return listed ? `Check sports ${listed}` : "Check sports";
    case "time":
      return listed ? `Check time ${listed}` : "Check time";
  }
}

function browserNavigationPreview(type: string): string {
  const normalized = type.toLowerCase();
  if (normalized === "reload") return "Reload page";
  if (normalized === "back") return "Go back";
  if (normalized === "forward") return "Go forward";
  return `Navigate ${type}`;
}

function consoleMessagesPreview(obj: Record<string, unknown>): string {
  const rawTypes = Array.isArray(obj.types)
    ? obj.types.filter((value): value is string => typeof value === "string")
    : [];
  const types = new Set(rawTypes.map((value) => value.toLowerCase()));
  if (types.size === 0) return "Check console messages";
  if (types.has("warn") && types.has("error")) {
    return "Check console for warnings and errors";
  }
  if (types.has("error")) return "Check console for errors";
  if (types.has("warn")) return "Check console for warnings";
  return `Check console ${rawTypes.join(", ")}`;
}

function networkRequestsPreview(obj: Record<string, unknown>): string {
  const rawTypes = Array.isArray(obj.resourceTypes)
    ? obj.resourceTypes.filter(
        (value): value is string => typeof value === "string" && !!value.trim(),
      )
    : [];
  if (rawTypes.length === 0) return "Check network requests";
  return `Check network requests for ${humanList(
    rawTypes.map(networkResourceLabel),
  )}`;
}

function networkResourceLabel(type: string): string {
  const normalized = type.trim().toLowerCase();
  if (normalized === "xhr") return "XHR";
  if (normalized === "websocket") return "WebSockets";
  if (normalized === "document") return "documents";
  if (normalized === "stylesheet") return "stylesheets";
  if (normalized === "script") return "scripts";
  if (normalized === "image") return "images";
  if (normalized === "font") return "fonts";
  if (normalized === "fetch") return "fetch";
  return type.trim();
}

function humanList(items: string[]): string {
  if (items.length <= 2) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

function stringField(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = obj[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function booleanField(
  obj: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = obj[key];
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.toLowerCase() === "true") return true;
    if (value.toLowerCase() === "false") return false;
  }
  return undefined;
}

function shortUrlForPreview(url: string): string {
  const trimmed = url.trim();
  if (trimmed.length <= 96) return trimmed;
  return `${trimmed.slice(0, 93)}...`;
}

function numberField(
  obj: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = obj[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  return undefined;
}

function pathWithRange(path: string, obj: Record<string, unknown>): string {
  const start =
    numberField(obj, "line") ??
    numberField(obj, "start_line") ??
    numberField(obj, "startLine") ??
    numberField(obj, "offset");
  const explicitEnd =
    numberField(obj, "end_line") ?? numberField(obj, "endLine");
  const limit = numberField(obj, "limit");
  const end =
    explicitEnd ??
    (start !== undefined && limit !== undefined
      ? Math.max(start, start + limit - 1)
      : undefined);
  if (start === undefined) return path;
  if (end === undefined || end === start) return `${path}:${start}`;
  return `${path}:${start}-${end}`;
}

function parsePathTarget(target: string): { path: string; range: string } {
  const trimmed = target.trim();
  const match = trimmed.match(/^(.*?)(:\d+(?:-\d+)?)$/);
  if (!match) return { path: trimmed, range: "" };
  return { path: match[1]!, range: match[2]! };
}

function pathSegments(path: string): string[] {
  const cleaned = path.replace(/[\\/]+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return [cleaned];
  const segments = cleaned.split(/[\\/]+/).filter(Boolean);
  return segments.length > 0 ? segments : [cleaned];
}

function pathBasename(path: string): string {
  const segments = pathSegments(path);
  return segments[segments.length - 1] ?? path;
}

function shortestUniquePathSuffix(
  path: string,
  peers: readonly string[],
): string {
  const segments = pathSegments(path);
  if (segments.length <= 1) return segments[0] ?? path;
  for (let depth = 2; depth <= segments.length; depth += 1) {
    const suffix = segments.slice(-depth).join("/");
    const unique = peers.every((peer) => {
      if (peer === path) return true;
      return pathSegments(peer).slice(-depth).join("/") !== suffix;
    });
    if (unique) return suffix;
  }
  return segments.join("/");
}

const PARENT_CONTEXT_BASENAMES = new Set([
  "AGENTS.md",
  "CLAUDE.md",
  "Dockerfile",
  "package.json",
  "README.md",
  "SKILL.md",
  "tsconfig.json",
]);

function basenameNeedsParentContext(base: string): boolean {
  return (
    PARENT_CONTEXT_BASENAMES.has(base) ||
    /^\+(?:page|layout|server|error)(?:\.[^.]+)*$/.test(base)
  );
}

function parentContextPathSuffix(path: string): string {
  const segments = pathSegments(path);
  if (segments.length <= 1) return segments[0] ?? path;
  return segments.slice(-2).join("/");
}

function globContextPathSuffix(path: string): string {
  const segments = pathSegments(path);
  if (segments.length <= 3) return segments.join("/");
  return segments.slice(-3).join("/");
}

interface FormattedPathTarget {
  label: string;
  path: string;
  range: string;
}

/** Classify shell targets without consulting or executing the user's shell. */
export function visualArtifactPathKind(path: string): "file" | "stream" | "symbolic" | "url" {
  const value = path.replace(/\\/g, "/");
  if (/^\/dev\/(?:null|zero|random|urandom|stdin|stdout|stderr|tty|console|ptmx)$/.test(value)
    || /^\/dev\/fd(?:\/\d+)?$/.test(value)
    || /^\/proc\/(?:self|\d+)\/fd\/\d+$/.test(value)
    || /^\/dev\/(?:tcp|udp)\//.test(value)
    || /^(?:NUL|CON|CONIN\$|CONOUT\$|COM[1-9]|LPT[1-9]):?$/i.test(value)) return "stream";
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) return "url";
  if (/\$(?:[A-Za-z_({]|\d)|`/.test(value)) return "symbolic";
  return "file";
}

function formatPathTargetParts(
  targets: readonly string[],
): FormattedPathTarget[] {
  const parsed = targets.map(parsePathTarget);
  const distinctPathsByBase = new Map<string, Set<string>>();
  for (const item of parsed) {
    const base = pathBasename(item.path);
    if (!distinctPathsByBase.has(base))
      distinctPathsByBase.set(base, new Set());
    distinctPathsByBase.get(base)!.add(item.path);
  }
  return parsed.map((item) => {
    const base = pathBasename(item.path);
    const ambiguousPaths = [...(distinctPathsByBase.get(base) ?? [])];
    const label =
      ambiguousPaths.length > 1
        ? shortestUniquePathSuffix(item.path, ambiguousPaths)
        : /[*?[]/.test(item.path)
          ? globContextPathSuffix(item.path)
          : basenameNeedsParentContext(base)
            ? parentContextPathSuffix(item.path)
            : base;
    return {
      label: `${label}${item.range}`,
      path: item.path,
      range: item.range,
    };
  });
}

export function visualPathPreviewTargets(
  targets: readonly string[],
): Extract<VisualToolPreviewPart, { kind: "path" }>[] {
  return formatPathTargetParts(targets).map((target) => ({
    kind: "path",
    text: target.label,
    path: target.path,
    range: target.range,
  }));
}

function interspersePathParts(
  targets: readonly string[],
  options?: { diffKind?: "workdir" | "staged" },
): VisualToolPreviewPart[] {
  const formatted = visualPathPreviewTargets(targets).map((target) =>
    options?.diffKind ? { ...target, diffKind: options.diffKind } : target,
  );
  return formatted.flatMap((target, index): VisualToolPreviewPart[] => {
    const prefix: VisualToolPreviewPart[] =
      index === 0 ? [] : [{ kind: "text", text: ", " }];
    const kind = visualArtifactPathKind(target.path);
    if (kind === "file") return [...prefix, target];
    const text = `${target.path}${target.range}`;
    return [...prefix, kind === "stream" ? { kind: "text", text }
      : { kind: "resource", text, target: target.path, resourceKind: kind }];
  });
}

function readPreviewParts(targets: readonly string[]): VisualToolPreviewPart[] {
  return [{ kind: "text", text: "Read " }, ...interspersePathParts(targets)];
}

function directoryPreviewParts(
  targets: readonly string[],
): VisualToolPreviewPart[] {
  return [
    {
      kind: "text",
      text: targets.length === 1 ? "Read directory " : "Read directories ",
    },
    ...interspersePathParts(targets),
  ];
}

function searchPreviewParts(
  pattern: string,
  paths: readonly string[],
  source?: string,
): VisualToolPreviewPart[] {
  return [
    { kind: "text", text: "Search " },
    ...(paths.length
      ? [...interspersePathParts(paths), { kind: "text" as const, text: " " }]
      : source
        ? [{ kind: "text" as const, text: `${source} ` }]
      : []),
    { kind: "text", text: `for "${readableSearchPattern(pattern)}"` },
  ];
}

function findPreviewParts(summary: {
  root: string;
  patterns: string[];
}): VisualToolPreviewPart[] {
  const patterns = summary.patterns.map(readableFindPattern);
  const rootParts = interspersePathParts([summary.root]);
  if (patterns.length === 0) {
    return [{ kind: "text", text: "Read directory " }, ...rootParts];
  }
  return [
    { kind: "text", text: `Find ${patterns.join(", ")} in ` },
    ...rootParts,
  ];
}

function visualCommandPreview(
  command: string,
  context?: VisualToolPreviewContext,
): {
  text: string;
  parts: VisualToolPreviewPart[];
  launcher?: string;
  remoteHost?: string;
  env: VisualToolEnvAssignment[];
  summaries: VisualCommandSummary[];
  rawFallbacks?: string[];
} {
  const normalized = normalizeLaunchedCommand(command);
  const unwrapped = normalized.command;
  const env = [...normalized.env];
  const delayedCommand = splitLeadingSleepPrefix(unwrapped);
  if (delayedCommand) {
    const delayedPreview = visualCommandPreview(
      delayedCommand.command,
      context,
    );
    if (
      delayedPreview.summaries.length > 0 ||
      delayedPreview.parts.length > 0
    ) {
      const waitSummary: Extract<VisualCommandSummary, { kind: "wait" }> = {
        kind: "wait",
        seconds: delayedCommand.seconds,
      };
      const summaries = [waitSummary, ...delayedPreview.summaries];
      const parts = summaries.flatMap(
        (summary, index): VisualToolPreviewPart[] => [
          ...(index === 0 ? [] : [{ kind: "text" as const, text: " · " }]),
          ...commandSummaryParts(summary, context),
        ],
      );
      return {
        text: parts.map((part) => part.text).join(""),
        parts,
        launcher: normalized.launcher ?? delayedPreview.launcher,
        remoteHost: normalized.remoteHost ?? delayedPreview.remoteHost,
        env: [...env, ...delayedPreview.env],
        summaries,
        rawFallbacks: delayedPreview.rawFallbacks,
      };
    }
  }
  const waitSummary = summarizeWaitFetchLoop(unwrapped);
  if (waitSummary) {
    const parts = commandSummaryParts(waitSummary);
    return {
      text: parts.map((part) => part.text).join(""),
      parts,
      launcher: normalized.launcher,
      remoteHost: normalized.remoteHost,
      env,
      summaries: [waitSummary],
    };
  }
  const fileLoopSummary = summarizeFileLoop(unwrapped);
  if (fileLoopSummary) {
    const parts = commandSummaryParts(fileLoopSummary);
    return {
      text: parts.map((part) => part.text).join(""),
      parts,
      launcher: normalized.launcher,
      remoteHost: normalized.remoteHost,
      env,
      summaries: [fileLoopSummary],
    };
  }
  const repeatLoop = splitForLoopCommand(unwrapped);
  if (repeatLoop) {
    const loopPreview = visualCommandPreview(repeatLoop.command, context);
    if (loopPreview.parts.length > 0 || loopPreview.summaries.length > 0) {
      const parts = repeatLoop.iterations
        ? [
            ...loopPreview.parts,
            {
              kind: "text" as const,
              text: ` · ${repeatLoop.iterations} runs`,
            },
          ]
        : loopPreview.parts;
      return {
        text: parts.map((part) => part.text).join(""),
        parts,
        launcher: normalized.launcher ?? loopPreview.launcher,
        remoteHost: normalized.remoteHost ?? loopPreview.remoteHost,
        env: [...env, ...loopPreview.env],
        summaries: loopPreview.summaries,
        rawFallbacks: loopPreview.rawFallbacks,
      };
    }
  }
  const parts = splitShellCommandChain(unwrapped);
  if (parts.length === 0) {
    return {
      text: "",
      parts: [],
      launcher: normalized.launcher,
      remoteHost: normalized.remoteHost,
      env,
      summaries: [],
    };
  }
  if (parts.length === 1) {
    const pipeSummary = summarizePipeCommand(unwrapped);
    if (pipeSummary) {
      const previewParts = commandSummaryParts(pipeSummary, context);
      return {
        text: previewParts.map((part) => part.text).join(""),
        parts: previewParts,
        launcher: normalized.launcher,
        remoteHost: normalized.remoteHost,
        env,
        summaries: [pipeSummary],
      };
    }
  }
  const remoteContextCwd = normalized.remoteHost
    ? shellContextCwd(parts)
    : undefined;
  const nonContextParts = parts.filter((part) => !isShellContextCommand(part));
  const hasNonSetupPart = nonContextParts.some(
    (part) =>
      !isShellSetupWaitCommand(part) && !isShellSetupProbeCommand(part),
  );
  const meaningfulParts = nonContextParts.filter(
    (part) =>
      !hasNonSetupPart ||
      (!isShellSetupWaitCommand(part) && !isShellSetupProbeCommand(part)),
  );
  const normalizedParts = meaningfulParts.flatMap((part) => {
    const next = normalizeLaunchedCommand(part);
    env.push(...next.env);
    return next.command ? [next.command] : [];
  });
  if (normalizedParts.length === 0) {
    return {
      text: "",
      parts: [],
      launcher: normalized.launcher,
      remoteHost: normalized.remoteHost,
      env,
      summaries: [],
    };
  }
  const summaryPairs = normalizedParts.map((part) => ({
    part,
    summary: applyRemoteContextCwdToSummary(
      (part.includes("|") ? summarizePipeCommand(part) : undefined) ??
        summarizeShellCommand(part),
      remoteContextCwd,
    ),
  }));
  // A leading permission mask configures the shell for the commands that
  // follow. Keep it in the full payload, and summarize it when it is itself
  // the operation or asks the shell to report its current mask.
  const firstAction = summaryPairs.findIndex(({ summary }) =>
    summary?.kind !== "umask" || summary.mask === undefined,
  );
  if (firstAction > 0 && summaryPairs[firstAction]?.summary?.kind !== "umask") {
    summaryPairs.splice(0, firstAction);
  }
  const rawSummaries = summaryPairs
    .map((pair) => pair.summary)
    .filter((summary): summary is VisualCommandSummary => !!summary);
  const summaries = normalizeCommandSummaries(rawSummaries);
  if (
    rawSummaries.length > 0 &&
    rawSummaries.length !== summaryPairs.length
  ) {
    const parts = summaryPairs.flatMap(
      (pair, index): VisualToolPreviewPart[] => [
        ...(index === 0 ? [] : [{ kind: "text" as const, text: " · " }]),
        ...(pair.summary
          ? commandSummaryParts(pair.summary, context)
          : textPreviewParts(pair.part.replace(/\s+/g, " ").trim())),
      ],
    );
    return {
      text: parts.map((part) => part.text).join(""),
      parts,
      launcher: normalized.launcher,
      remoteHost: normalized.remoteHost,
      env,
      summaries: rawSummaries,
      rawFallbacks: summaryPairs
        .filter((pair) => !pair.summary)
        .map((pair) => pair.part),
    };
  }
  if (rawSummaries.length !== summaryPairs.length) {
    return {
      text: "",
      parts: [],
      launcher: normalized.launcher,
      remoteHost: normalized.remoteHost,
      env,
      summaries: [],
    };
  }

  if (summaries.every((summary) => summary.kind === "read" && !summary.firstBytes)) {
    const parts = readPreviewParts(
      summaries.flatMap((summary) =>
        summary.kind === "read" ? summary.targets : [],
      ),
    );
    return {
      text: parts.map((part) => part.text).join(""),
      parts,
      launcher: normalized.launcher,
      remoteHost: normalized.remoteHost,
      env,
      summaries,
    };
  }
  if (summaries.every((summary) => summary.kind === "size")) {
    const parts = sizePreviewParts(
      summaries.flatMap((summary) =>
        summary.kind === "size" ? summary.targets : [],
      ),
    );
    return {
      text: parts.map((part) => part.text).join(""),
      parts,
      launcher: normalized.launcher,
      remoteHost: normalized.remoteHost,
      env,
      summaries,
    };
  }
  if (summaries.length === 1 && summaries[0]!.kind === "search") {
    const summary = summaries[0]!;
    const parts = searchPreviewParts(
      summary.pattern,
      summary.paths,
      summary.source,
    );
    return {
      text: parts.map((part) => part.text).join(""),
      parts,
      launcher: normalized.launcher,
      remoteHost: normalized.remoteHost,
      env,
      summaries,
    };
  }
  if (summaries.length === 1 && summaries[0]!.kind === "find") {
    const parts = findPreviewParts(summaries[0]!);
    return {
      text: parts.map((part) => part.text).join(""),
      parts,
      launcher: normalized.launcher,
      remoteHost: normalized.remoteHost,
      env,
      summaries,
    };
  }
  if (summaries.length === 1) {
    const parts = commandSummaryParts(summaries[0]!, context);
    return {
      text: parts.map((part) => part.text).join(""),
      parts,
      launcher: normalized.launcher,
      remoteHost: normalized.remoteHost,
      env,
      summaries,
    };
  }
  if (summaries.length > 1) {
    const parts = summaries.flatMap(
      (summary, index): VisualToolPreviewPart[] => [
        ...(index === 0 ? [] : [{ kind: "text" as const, text: " · " }]),
        ...commandSummaryParts(summary, context),
      ],
    );
    return {
      text: parts.map((part) => part.text).join(""),
      parts,
      launcher: normalized.launcher,
      remoteHost: normalized.remoteHost,
      env,
      summaries,
    };
  }
  return {
    text: "",
    parts: [],
    launcher: normalized.launcher,
    remoteHost: normalized.remoteHost,
    env,
    summaries: [],
  };
}

/** Nicify a shell command without requiring a Supergit transcript block. */
export function nicifyCommand(
  command: string,
  context?: VisualToolPreviewContext,
): NicifiedCommand {
  const preview = visualCommandPreview(command, context);
  const normalizedCommand = normalizeLaunchedCommand(command).command;
  const inlineScript = inlineScriptFromCommandPreservingHeredoc(command);
  const commandHasHeredoc =
    /(?:^|\s)(?:\S*[\\/])?(?:python3?|node|bun|deno|swift|ruby|perl)\b[\s\S]*?<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?/.test(
      command,
    );
  const displayedInlineScript =
    inlineScript &&
    !agentBrowserEvalScriptFromCommand(command) &&
    (inlineScript.language === "powershell"
      ? preview.summaries.length === 0 || (preview.rawFallbacks?.length ?? 0) > 0
      : commandHasHeredoc || splitShellCommandChain(normalizedCommand).length <= 1)
      ? inlineScript
      : undefined;
  const text = displayedInlineScript
    ? inlineScriptPreviewText(displayedInlineScript)
    : preview.text;
  return {
    command,
    text,
    parts: displayedInlineScript ? textPreviewParts(text) : preview.parts,
    executionLayers: commandExecutionLayers(command),
    launcher: preview.launcher,
    remoteHost: preview.remoteHost,
    env: preview.env,
    summaries: preview.summaries,
    inlineScript: displayedInlineScript,
    kinds: displayedInlineScript
      ? ["inline-script"]
      : preview.summaries.map((summary) => summary.kind),
    fullyNicified: displayedInlineScript
      ? true
      : preview.summaries.length > 0 &&
        (preview.rawFallbacks?.length ?? 0) === 0,
    unnicifiedParts: displayedInlineScript
      ? []
      : (preview.rawFallbacks ??
        (preview.summaries.length === 0 ? [normalizedCommand] : [])),
    families: commandNicifierFamilies(command, preview.summaries),
  };
}

/** Exact production command-nicifier result, exposed for corpus coverage
 * audits without making callers duplicate tool-input extraction. */
export function visualToolCommandNicifierCoverage(
  block: MessageBlock | undefined,
): NicifiedCommand | undefined {
  if (!block || block.type !== "tool_use") return undefined;
  const command = commandTextFromToolInput(block.toolInput, block.toolName);
  if (!command) return undefined;
  return nicifyCommand(command);
}

function commandNicifierFamilies(
  command: string,
  summaries: readonly VisualCommandSummary[],
): string[] {
  const families = new Set<string>();
  for (const summary of summaries) {
    if (summary.kind === "package") families.add(summary.manager);
    else if (summary.kind === "runtime") {
      families.add(summary.runtime === "Node" ? "node" : "python");
    } else if (
      summary.kind === "git" ||
      summary.kind === "docker" ||
      summary.kind === "cargo"
    ) {
      families.add(summary.kind);
    } else if (summary.kind === "ssh-tunnel") {
      families.add("ssh");
    }
  }
  collectCommandLauncherFamilies(command, families, 0);
  return [...families];
}

function collectCommandLauncherFamilies(
  command: string,
  families: Set<string>,
  depth: number,
): void {
  if (depth > 8) return;
  const tokens = shellTokens(command);
  const head = shellLauncherName(tokens[0] ?? "");
  if (head === "npm" || head === "npx" || head === "node") families.add(head);
  else if (/^python(?:3(?:\.\d+)?)?$/.test(head)) families.add("python");
  else if (
    head === "ssh" ||
    head === "git" ||
    head === "docker" ||
    head === "docker-compose" ||
    head === "cargo"
  ) {
    families.add(head === "docker-compose" ? "docker" : head);
  }
  if (inlineScriptFromCommand(command)) return;
  const unwrapped =
    unwrappedShellPayload(tokens, head) ??
    unwrappedSudoPayload(tokens, command) ??
    unwrappedSshPayload(tokens) ??
    unwrappedDockerPayload(tokens);
  if (unwrapped) {
    collectCommandLauncherFamilies(unwrapped.command, families, depth + 1);
    return;
  }
  const parts = splitShellCommandChain(command);
  if (parts.length > 1) {
    for (const part of parts) {
      collectCommandLauncherFamilies(part, families, depth + 1);
    }
  }
}

function normalizeCommandSummaries(
  summaries: VisualCommandSummary[],
): VisualCommandSummary[] {
  const directoryTargets = new Set(
    summaries.flatMap((summary) => {
      if (summary.kind === "directory") {
        return summary.targets.map(normalizedSummaryTarget);
      }
      if (summary.kind === "find" && summary.patterns.length === 0) {
        return [normalizedSummaryTarget(summary.root)];
      }
      return [];
    }),
  );
  if (directoryTargets.size === 0) return summaries;
  return summaries.filter((summary) => {
    if (summary.kind !== "read" || summary.firstBytes || summary.targets.length === 0) return true;
    return !summary.targets.every((target) =>
      directoryTargets.has(normalizedSummaryTarget(target)),
    );
  });
}

function normalizedSummaryTarget(target: string): string {
  return parsePathTarget(target).path.replace(/[\\/]+$/g, "");
}

function normalizeLaunchedCommand(
  command: string,
  keepShellAssignments = false,
): {
  command: string;
  launcher?: string;
  remoteHost?: string;
  env: VisualToolEnvAssignment[];
  layers: VisualToolExecutionLayer[];
  inlineScript?: VisualToolInlineScript;
} {
  let current = command.trim();
  let launcher: string | undefined;
  let remoteHost: string | undefined;
  let inlineScript: VisualToolInlineScript | undefined;
  const env: VisualToolEnvAssignment[] = [];
  const layers: VisualToolExecutionLayer[] = [];
  for (let i = 0; i < 8; i += 1) {
    current = stripOuterShellGroup(current);
    const setup = stripInlineEnvAssignments(current, keepShellAssignments);
    const hadSetup = setup.command !== current;
    if (hadSetup) {
      env.push(...setup.env);
      current = setup.command.trim();
    }
    const tokens = shellTokens(current);
    if (tokens.length < 2)
      return {
        command: current,
        launcher,
        remoteHost,
        env,
        layers,
        inlineScript,
      };
    const shell = shellLauncherName(tokens[0]!);
    const next = unwrappedShellPayload(tokens, shell);
    const unwrapped:
      | {
          command: string;
          launcher?: string;
          remoteHost?: string;
          layer?: VisualToolExecutionLayer;
          inlineScript?: VisualToolInlineScript;
        }
      | undefined =
      unwrappedRuntimeStdinPayload(current) ??
      next ??
      unwrappedSudoPayload(tokens, current) ??
      unwrappedSshPayload(tokens) ??
      unwrappedDockerPayload(tokens) ??
      unwrappedWslPayload(tokens, current);
    if (!unwrapped) {
      // Stripping one prefix can expose another env invocation.
      if (hadSetup && shell === "env") continue;
      return {
        command: current,
        launcher,
        remoteHost,
        env,
        layers,
        inlineScript,
      };
    }
    if (unwrapped.launcher) launcher = unwrapped.launcher;
    if (unwrapped.remoteHost) remoteHost = unwrapped.remoteHost;
    if (unwrapped.inlineScript) inlineScript = unwrapped.inlineScript;
    if (unwrapped.layer) layers.push(unwrapped.layer);
    else if (unwrapped.launcher) {
      layers.push({
        kind: "shell",
        label: launcherDisplayLabel(unwrapped.launcher),
      });
    }
    current = unwrapped.command.trim();
  }
  const setup = stripInlineEnvAssignments(current, keepShellAssignments);
  if (setup.command !== current || setup.env.length > 0) {
    env.push(...setup.env);
    current = setup.command.trim();
  }
  return { command: current, launcher, remoteHost, env, layers, inlineScript };
}

function launcherDisplayLabel(launcher: string): string {
  if (launcher === "pwsh" || launcher === "powershell") return "PowerShell";
  return `${launcher[0]?.toUpperCase() ?? ""}${launcher.slice(1)}`;
}

function stripOuterShellGroup(command: string): string {
  const trimmed = command.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return trimmed;
  let depth = 0;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    if (depth === 0 && index < trimmed.length - 1) return trimmed;
  }
  return depth === 0 ? trimmed.slice(1, -1).trim() : trimmed;
}

function unwrappedSudoPayload(
  tokens: string[],
  source?: string,
): { command: string } | undefined {
  if (shellLauncherName(tokens[0] ?? "") !== "sudo") return undefined;
  const valueOptions = new Set([
    "-C",
    "-D",
    "-g",
    "-h",
    "-p",
    "-R",
    "-T",
    "-u",
  ]);
  let index = 1;
  for (; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--") {
      index += 1;
      break;
    }
    if (!token.startsWith("-")) break;
    const option = token.slice(0, 2);
    if (!token.includes("=") && valueOptions.has(option)) index += 1;
  }
  const command = shellPayloadSuffix(tokens, index, source).trim();
  return command ? { command } : undefined;
}

function unwrappedRuntimeStdinPayload(command: string):
  | { command: string; layer: VisualToolExecutionLayer }
  | undefined {
  const heredoc = command.match(
    /^\s*((?:\S*[\\/])?(?:python3?|node|bun|deno|swift|ruby|perl))\b([^\r\n]*?)<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?[ \t]*\r?\n([\s\S]*?)\r?\n\3\s*$/,
  );
  if (!heredoc) return undefined;
  const invocation = `${heredoc[1]} ${heredoc[2] ?? ""}`.trim();
  const script = directScriptCommand(invocation);
  if (!script) return undefined;
  return {
    command: heredoc[4]!.trim(),
    layer: { kind: runtimeLayerKind(script.language), label: script.language },
  };
}

function stripInlineEnvAssignments(
  command: string,
  keepShellAssignments = false,
): {
  command: string;
  env: VisualToolEnvAssignment[];
} {
  const tokenStarts: number[] = [];
  let tokens = shellTokens(command, tokenStarts, keepShellAssignments);
  const env: VisualToolEnvAssignment[] = [];
  const startsWithExport = tokens[0] === "export";
  const startsWithEnv = shellLauncherName(tokens[0] ?? "") === "env";
  let commandStart = startsWithExport || startsWithEnv ? 1 : 0;
  if (startsWithEnv) {
    tokenStarts.length = 0;
    tokens = shellTokens(command, tokenStarts, true);
    for (; commandStart < tokens.length; commandStart += 1) {
      const token = tokens[commandStart]!;
      if (token === "--") {
        commandStart += 1;
        break;
      }
      if (token === "-u" || token === "--unset") {
        const name = tokens[commandStart + 1];
        if (!name) return { command, env: [] };
        env.push({ name, value: "", unset: true });
        commandStart += 1;
        continue;
      }
      if (token.startsWith("--unset=")) {
        env.push({ name: token.slice("--unset=".length), value: "", unset: true });
        continue;
      }
      if (token.startsWith("-u") && token.length > 2) {
        env.push({ name: token.slice(2), value: "", unset: true });
        continue;
      }
      if (
        token === "-i" ||
        token === "-0" ||
        token === "--ignore-environment" ||
        token === "--null"
      ) {
        continue;
      }
      // Unknown options can change how the payload is interpreted. Keep the
      // original command rather than silently pretending they were absent.
      if (token.startsWith("-")) return { command, env: [] };
      break;
    }
  }
  for (const token of tokens.slice(commandStart)) {
    const match = token.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) break;
    env.push({ name: match[1]!, value: match[2] ?? "" });
    commandStart += 1;
  }
  // Bare env prints the environment. The media scanner also needs standalone
  // assignments in the shell body so it can resolve later file arguments.
  if ((startsWithEnv || keepShellAssignments) && commandStart >= tokens.length)
    return { command, env: [] };
  if (env.length === 0 && !startsWithEnv) return { command, env };
  return { command: command.slice(tokenStarts[commandStart] ?? command.length), env };
}

function shellLauncherName(command: string): string {
  const base = command.replace(/\\/g, "/").split("/").pop() ?? command;
  const lower = base.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, "");
  if (lower === "pwsh") return "pwsh";
  if (lower === "powershell") return "powershell";
  return lower;
}

function unwrappedShellPayload(
  tokens: string[],
  shell: string,
):
  | {
      command: string;
      launcher: string;
      remoteHost?: string;
      inlineScript?: VisualToolInlineScript;
    }
  | undefined {
  if (/^(?:bash|dash|fish|ksh|sh|zsh)$/.test(shell)) {
    const flagIndex = tokens.findIndex(
      (token, index) => index > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(token),
    );
    const command = flagIndex >= 0 ? tokens[flagIndex + 1] : undefined;
    return command ? { command, launcher: shell } : undefined;
  }
  if (shell === "cmd") {
    const flagIndex = tokens.findIndex(
      (token, index) => index > 0 && /^\/c$/i.test(token),
    );
    const command =
      flagIndex >= 0 ? tokens.slice(flagIndex + 1).join(" ") : undefined;
    return command ? { command, launcher: shell } : undefined;
  }
  if (shell === "powershell" || shell === "pwsh") {
    const flagIndex = tokens.findIndex(
      (token, index) =>
        index > 0 && /^-(?:command|c|encodedcommand|enc|ec|e)$/i.test(token),
    );
    if (flagIndex < 0) return undefined;
    const payload = tokens[flagIndex + 1];
    if (!payload) return undefined;
    const command = /^-(?:encodedcommand|enc|ec|e)$/i.test(tokens[flagIndex]!)
      ? decodedPowerShellCommand(payload)
      : payload;
    return command
      ? {
          command,
          launcher: shell,
          inlineScript: inlineScriptDisplay(shell, command),
        }
      : undefined;
  }
  return undefined;
}

function decodedPowerShellCommand(payload: string): string | undefined {
  // PowerShell's EncodedCommand uses Base64 over UTF-16LE, including in pwsh.
  // Decode for display only; malformed external commands retain the raw text.
  try {
    const bytes = Uint8Array.from(atob(payload), (char) => char.charCodeAt(0));
    if (bytes.length % 2 !== 0) return undefined;
    return new TextDecoder("utf-16le", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function unwrappedSshPayload(
  tokens: string[],
): { command: string; remoteHost: string } | undefined {
  const command = shellLauncherName(tokens[0] ?? "");
  if (command !== "ssh") return undefined;
  let host: string | undefined;
  let commandStart = -1;
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--") continue;
    if (!host && token.startsWith("-")) {
      const option = token.slice(0, 2);
      if (
        SSH_OPTIONS_WITH_VALUE.has(token) ||
        SSH_OPTIONS_WITH_VALUE.has(option)
      ) {
        if (token === option) i += 1;
      }
      continue;
    }
    if (!host) {
      host = token;
      commandStart = i + 1;
      break;
    }
  }
  if (!host || commandStart < 0 || commandStart >= tokens.length) {
    return undefined;
  }
  const remoteCommand = tokens.slice(commandStart).join(" ").trim();
  if (/^-(?:N|T|n)$/.test(remoteCommand)) return undefined;
  if (!remoteCommand) return undefined;
  return {
    command: remoteCommand,
    remoteHost: readableSshHost(host),
  };
}

function readableSshHost(host: string): string {
  return host.replace(/^\[/, "").replace(/\]$/, "").split("@").pop() ?? host;
}

function summarizeSshTunnel(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "ssh-tunnel" }> | undefined {
  const command = shellLauncherName(tokens[0] ?? "");
  if (command !== "ssh") return undefined;

  const forwardSpecs: string[] = [];
  let host: string | undefined;

  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--") continue;
    if (token === "-L") {
      if (tokens[i + 1]) forwardSpecs.push(tokens[i + 1]!);
      i += 1;
      continue;
    }
    if (token.startsWith("-L") && token.length > 2) {
      forwardSpecs.push(token.slice(2));
      continue;
    }
    if (token.startsWith("-")) {
      const option = token.slice(0, 2);
      if (
        SSH_OPTIONS_WITH_VALUE.has(token) ||
        SSH_OPTIONS_WITH_VALUE.has(option)
      ) {
        if (token === option) i += 1;
      }
      continue;
    }
    host = token;
    break;
  }

  if (forwardSpecs.length === 0 || !host) return undefined;
  const forward = parseSshLocalForward(forwardSpecs.at(-1)!);
  if (!forward) return undefined;

  const sshHost = readableSshHost(host);
  const localHost = readableTunnelHost(forward.localHost ?? "localhost", {
    local: true,
  });
  const remoteHost = readableTunnelHost(forward.remoteHost, { local: false });
  const remote =
    remoteHost === "localhost"
      ? `${sshHost}:${forward.remotePort}`
      : `${sshHost}:${remoteHost}:${forward.remotePort}`;

  return {
    kind: "ssh-tunnel",
    local: `${localHost}:${forward.localPort}`,
    remote,
    ...(forwardSpecs.length > 1
      ? { count: forwardSpecs.length, host: sshHost }
      : {}),
  };
}

function parseSshLocalForward(spec: string):
  | {
      localHost?: string;
      localPort: string;
      remoteHost: string;
      remotePort: string;
    }
  | undefined {
  const parts = spec.split(":");
  if (parts.length === 3) {
    const [localPort, remoteHost, remotePort] = parts;
    if (!localPort || !remoteHost || !remotePort) return undefined;
    return { localPort, remoteHost, remotePort };
  }
  if (parts.length === 4) {
    const [localHost, localPort, remoteHost, remotePort] = parts;
    if (!localHost || !localPort || !remoteHost || !remotePort) {
      return undefined;
    }
    return { localHost, localPort, remoteHost, remotePort };
  }
  return undefined;
}

function readableTunnelHost(host: string, options: { local: boolean }): string {
  const cleaned = host.replace(/^\[/, "").replace(/\]$/, "");
  if (/^(?:localhost|127\.0\.0\.1|::1)$/i.test(cleaned)) return "localhost";
  if (options.local && /^(?:0\.0\.0\.0|::|\*)$/i.test(cleaned)) return "*";
  return cleaned;
}

function summarizeScp(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "remote-transfer" }> | undefined {
  const command = shellLauncherName(tokens[0] ?? "");
  if (command !== "scp") return undefined;

  const endpoints = scpEndpointTokens(tokens.slice(1));
  if (endpoints.length < 2) return undefined;

  const source = endpoints[0]!;
  const destination = endpoints[endpoints.length - 1]!;
  const sourceRemote = parseScpRemoteEndpoint(source);
  const destinationRemote = parseScpRemoteEndpoint(destination);

  if (!!sourceRemote === !!destinationRemote) return undefined;

  if (destinationRemote) {
    return {
      kind: "remote-transfer",
      action: "upload",
      host: destinationRemote.host,
      local: source,
      remotePath: destinationRemote.path,
    };
  }

  return {
    kind: "remote-transfer",
    action: "download",
    host: sourceRemote!.host,
    local: destination,
    remotePath: sourceRemote!.path,
  };
}

function scpEndpointTokens(tokens: string[]): string[] {
  const endpoints: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--") {
      endpoints.push(...tokens.slice(i + 1));
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      endpoints.push(token);
      continue;
    }
    const option = token.slice(0, 2);
    if (
      SCP_OPTIONS_WITH_VALUE.has(token) ||
      SCP_OPTIONS_WITH_VALUE.has(option)
    ) {
      if (token === option) i += 1;
      continue;
    }
  }
  return endpoints;
}

function parseScpRemoteEndpoint(
  endpoint: string,
): { host: string; path: string } | undefined {
  if (/^[A-Za-z]:[\\/]/.test(endpoint)) return undefined;
  const match = endpoint.match(/^((?:[^@:\s]+@)?[^:\s]+):(.+)$/);
  if (!match) return undefined;
  return {
    host: readableSshHost(match[1]!),
    path: match[2]!,
  };
}

const SCP_OPTIONS_WITH_VALUE = new Set([
  "-B",
  "-c",
  "-D",
  "-F",
  "-i",
  "-J",
  "-l",
  "-o",
  "-P",
  "-S",
]);

function summarizeScreenSessions(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "screen-sessions" }> | undefined {
  const command = shellLauncherName(tokens[0] ?? "");
  if (command !== "screen") return undefined;
  const listsSessions = tokens.some((token) => {
    const lower = token.toLowerCase();
    return lower === "-ls" || lower === "-list";
  });
  return listsSessions ? { kind: "screen-sessions" } : undefined;
}

const SSH_OPTIONS_WITH_VALUE = new Set([
  "-b",
  "-c",
  "-D",
  "-E",
  "-e",
  "-F",
  "-I",
  "-i",
  "-J",
  "-L",
  "-l",
  "-m",
  "-O",
  "-o",
  "-p",
  "-Q",
  "-R",
  "-S",
  "-W",
  "-w",
]);

function unwrappedDockerPayload(
  tokens: string[],
): { command: string; remoteHost: string } | undefined {
  const command = shellLauncherName(tokens[0] ?? "");
  if (command !== "docker" && command !== "docker-compose") return undefined;

  const execIndex = dockerExecIndex(tokens, command);
  if (execIndex < 0) return undefined;

  const payload = dockerExecPayload(tokens, execIndex + 1);
  if (!payload) return undefined;
  return {
    command: payload.command,
    remoteHost: `docker ${payload.target}`,
  };
}

function unwrappedWslPayload(tokens: string[], source?: string):
  | { command: string; layer: VisualToolExecutionLayer }
  | undefined {
  if (shellLauncherName(tokens[0] ?? "") !== "wsl") return undefined;
  const separator = tokens.indexOf("--");
  if (separator < 0 || separator >= tokens.length - 1) return undefined;
  const distribution =
    valueAfterFlag(tokens.slice(0, separator), "-d") ??
    valueAfterFlag(tokens.slice(0, separator), "--distribution");
  return {
    command: shellPayloadSuffix(tokens, separator + 1, source),
    layer: {
      kind: "container",
      label: distribution ? `WSL · ${distribution}` : "WSL",
    },
  };
}

function shellPayloadSuffix(tokens: string[], index: number, source?: string): string {
  if (source === undefined) return tokens.slice(index).join(" ");
  const starts: number[] = [];
  shellTokens(source, starts);
  return source.slice(starts[index] ?? source.length);
}

function dockerExecIndex(tokens: string[], command: string): number {
  if (command === "docker-compose") {
    return tokens.findIndex((token, index) => index > 0 && token === "exec");
  }
  const composeIndex = tokens.findIndex(
    (token, index) => index > 0 && token === "compose",
  );
  if (composeIndex >= 0) {
    return tokens.findIndex(
      (token, index) => index > composeIndex && token === "exec",
    );
  }
  return tokens.findIndex((token, index) => index > 0 && token === "exec");
}

function dockerExecPayload(
  tokens: string[],
  startIndex: number,
): { target: string; command: string } | undefined {
  const valueOptions = new Set([
    "-e",
    "--env",
    "--env-file",
    "--index",
    "-u",
    "--user",
    "-w",
    "--workdir",
    "--workdir-path",
  ]);
  let target: string | undefined;
  let commandStart = -1;
  for (let i = startIndex; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--") continue;
    if (!target && token.startsWith("-")) {
      const option = token.slice(0, 2);
      if (
        !token.includes("=") &&
        (valueOptions.has(token) || valueOptions.has(option))
      ) {
        if (token === option) i += 1;
      }
      continue;
    }
    if (!target) {
      target = readableDockerTarget(token);
      commandStart = i + 1;
      break;
    }
  }
  if (!target || commandStart < 0 || commandStart >= tokens.length) {
    return undefined;
  }
  const payloadTokens = tokens.slice(commandStart);
  const payloadShell = shellLauncherName(payloadTokens[0] ?? "");
  const shellPayload = unwrappedShellPayload(payloadTokens, payloadShell);
  const inner = (shellPayload?.command ?? payloadTokens.join(" ")).trim();
  if (!inner) return undefined;
  return { target, command: inner };
}

function readableDockerTarget(target: string): string {
  return target.replace(/^\/+/, "");
}

function splitShellCommandChain(command: string, conditionalParts?: Set<number>): string[] {
  const parts: string[] = [];
  const heredocRanges = shellHeredocRanges(command);
  let rangeIndex = 0;
  let start = 0;
  let followsConditional = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let parenDepth = 0;
  for (let i = 0; i < command.length; i += 1) {
    const range = heredocRanges[rangeIndex];
    if (range && i === range.start) {
      i = range.end - 1;
      rangeIndex += 1;
      continue;
    }
    const ch = command[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    if (parenDepth > 0) continue;
    const conditional = (ch === "&" || ch === "|") && command[i + 1] === ch;
    if (ch === ";" || ch === "\n" || conditional) {
      const part = command.slice(start, i).trim();
      if (part) {
        if (followsConditional) conditionalParts?.add(parts.length);
        parts.push(part);
        followsConditional = conditional;
      }
      if (conditional) i += 1;
      start = i + 1;
    }
  }
  const tail = command.slice(start).trim();
  if (tail) {
    if (followsConditional) conditionalParts?.add(parts.length);
    parts.push(tail);
  }
  return parts;
}

function shellHeredocRanges(
  command: string,
): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const opener = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g;
  for (const match of command.matchAll(opener)) {
    if (match.index === undefined) continue;
    const bodyStart = command.indexOf("\n", match.index + match[0].length);
    if (bodyStart < 0) continue;
    const terminator = new RegExp(
      `^\\t?${escapeRegExp(match[2]!)}[ \\t]*$`,
      "gm",
    );
    terminator.lastIndex = bodyStart + 1;
    const endMatch = terminator.exec(command);
    if (!endMatch || endMatch.index === undefined) continue;
    ranges.push({ start: bodyStart, end: endMatch.index + endMatch[0].length });
  }
  return ranges;
}

function isShellContextCommand(command: string): boolean {
  const tokens = shellTokens(command);
  const name = tokens[0]?.split("/").pop();
  const lowerName = name?.toLowerCase();
  if (tokens.length === 1 && /^[A-Za-z_][A-Za-z0-9_]*=.*$/.test(tokens[0]!)) {
    return true;
  }
  if (name === "ls") {
    if (!lsRequestsDetails(tokens)) return true;
    const targets = positionalPathTokens(tokens.slice(1), lsOptionsWithValue());
    return (
      targets.length === 0 ||
      (targets.length === 1 && (targets[0] === "." || targets[0] === "./"))
    );
  }
  if (name === "echo" || name === "printf") return isLabelPrintCommand(command);
  return (
    lowerName === "add-type" ||
    lowerName === "source" ||
    name === "." ||
    name === "cd" ||
    name === "pwd" ||
    name === "true" ||
    name === "set"
  );
}

function isLabelPrintCommand(command: string): boolean {
  if (/[|<>]/.test(command)) return false;
  if (/^\s*printf\s+(?:"[^"]*%[^"]*"|'[^']*%[^']*'|\S*%\S*)\s+/.test(command)) {
    return true;
  }
  const tokens = shellTokens(command);
  const name = shellLauncherName(tokens[0] ?? "");
  if (name !== "echo" && name !== "printf") return false;
  const args = tokens.slice(1).filter((token) => !/^(?:-n|-e|-E)$/.test(token));
  if (args.length === 0) return false;
  if (
    args.every(
      (arg) =>
        !/[A-Za-z0-9]/.test(
          arg.replace(/\\[nrt]/g, "").replace(/%[a-z]/gi, ""),
        ),
    )
  ) {
    return true;
  }
  if (name === "printf" && args.length > 1 && /%/.test(args[0]!)) {
    return args.slice(1).every((arg) => !looksLikePathToken(arg));
  }
  return args.every((arg) => !looksLikePathToken(arg));
}

function isShellSetupWaitCommand(command: string): boolean {
  const tokens = shellTokens(command);
  const name = tokens[0]?.split("/").pop()?.toLowerCase();
  if (name !== "sleep") return false;
  return tokens.length === 2 && /^\d+(?:\.\d+)?$/.test(tokens[1] ?? "");
}

function splitLeadingSleepPrefix(
  command: string,
): { seconds: string; command: string } | undefined {
  const match = command.match(
    /^\s*(?:\S*\/)?sleep\s+(\d+(?:\.\d+)?)(?:(?:\s*(?:;|&&)\s*)|\s+)([\s\S]+)$/i,
  );
  if (!match) return undefined;
  const rest = (match[2] ?? "").trim();
  if (!rest || /^\|\|/.test(rest)) return undefined;
  return { seconds: match[1]!, command: rest };
}

function isShellSetupProbeCommand(command: string): boolean {
  const probes = command
    .split(/\s+\|\|\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return probes.length > 0 && probes.every(isSingleShellSetupProbeCommand);
}

function isSingleShellSetupProbeCommand(command: string): boolean {
  const tokens = shellTokens(command);
  const name = shellLauncherName(tokens[0] ?? "");
  if (name === "command") {
    return tokens[1] === "-v" && !!tokens[2];
  }
  if (name === "which" || name === "where") {
    return tokens.length >= 2;
  }
  if (name === "npx" || name === "npm" || name === "bun" || name === "pnpm") {
    return tokens.includes("--version") || tokens.includes("-v");
  }
  return false;
}

function shellContextCwd(parts: readonly string[]): string | undefined {
  let cwd: string | undefined;
  for (const part of parts) {
    const tokens = shellTokens(part);
    const name = shellLauncherName(tokens[0] ?? "");
    if (name === "cd" || name === "chdir" || name === "set-location") {
      const target = cdTargetFromTokens(tokens);
      if (target) cwd = target;
    }
  }
  return cwd;
}

function cdTargetFromTokens(tokens: readonly string[]): string | undefined {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (!token || token === "--") continue;
    if (token.toLowerCase() === "/d") continue;
    if (token.startsWith("-")) continue;
    return token;
  }
  return undefined;
}

function applyRemoteContextCwdToSummary(
  summary: VisualCommandSummary | undefined,
  cwd: string | undefined,
): VisualCommandSummary | undefined {
  if (!summary || !cwd) return summary;
  const qualifyTargets = (targets: readonly string[]) =>
    targets.map((target) => qualifyRemotePathTarget(target, cwd));
  if (summary.kind === "read") {
    return { ...summary, targets: qualifyTargets(summary.targets) };
  }
  if (summary.kind === "directory") {
    return { ...summary, targets: qualifyTargets(summary.targets) };
  }
  if (summary.kind === "logs") {
    return { ...summary, targets: qualifyTargets(summary.targets) };
  }
  if (summary.kind === "search") {
    return { ...summary, paths: qualifyTargets(summary.paths) };
  }
  if (summary.kind === "find") {
    return { ...summary, root: qualifyRemotePathTarget(summary.root, cwd) };
  }
  if (summary.kind === "count") {
    return { ...summary, targets: qualifyTargets(summary.targets) };
  }
  if (summary.kind === "size") {
    return { ...summary, targets: qualifyTargets(summary.targets) };
  }
  if (summary.kind === "json-query") {
    return { ...summary, targets: qualifyTargets(summary.targets) };
  }
  if (summary.kind === "script-file") {
    return { ...summary, script: qualifyRemotePathTarget(summary.script, cwd) };
  }
  if (summary.kind === "system-probe") {
    return { ...summary, targets: qualifyTargets(summary.targets) };
  }
  if (summary.kind === "test") {
    return { ...summary, targets: qualifyTargets(summary.targets) };
  }
  if (summary.kind === "fetch" && summary.output) {
    return { ...summary, output: qualifyRemotePathTarget(summary.output, cwd) };
  }
  if (summary.kind === "image-transform") {
    return {
      ...summary,
      input: qualifyRemotePathTarget(summary.input, cwd),
      output: qualifyRemotePathTarget(summary.output, cwd),
    };
  }
  if (summary.kind === "filesystem") {
    return { ...summary, targets: qualifyTargets(summary.targets) };
  }
  return summary;
}

function qualifyRemotePathTarget(target: string, cwd: string): string {
  const parsed = parsePathTarget(target);
  if (!parsed.path || isAbsoluteOrSpecialPath(parsed.path)) return target;
  return `${joinRemotePath(cwd, parsed.path)}${parsed.range}`;
}

function isAbsoluteOrSpecialPath(path: string): boolean {
  return (
    path === "." ||
    path === "./" ||
    path === ".." ||
    path.startsWith("/") ||
    path.startsWith("~/") ||
    /^[A-Za-z]:[\\/]/.test(path) ||
    /^\\\\/.test(path) ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(path)
  );
}

function joinRemotePath(cwd: string, path: string): string {
  const separator =
    /^[A-Za-z]:[\\/]/.test(cwd) || cwd.includes("\\") ? "\\" : "/";
  return `${cwd.replace(/[\\/]+$/, "")}${separator}${path.replace(/^[\\/]+/, "")}`;
}

function lsRequestsDetails(tokens: string[]): boolean {
  return tokens
    .slice(1)
    .some(
      (token) =>
        /^-[^-]*[dl]/.test(token) ||
        token === "--long" ||
        token === "--directory",
    );
}

// A single projection asks for tokens repeatedly (launcher, setup, files,
// badges and media). Share lexical work only within the synchronous burst.
// Never retain a command history or cache variable-dependent expansions.
type ShellLex = { tokens: string[]; starts: number[] };
const shellLexemes = [new Map<string, ShellLex>(), new Map<string, ShellLex>()] as const;

function shellTokens(
  command: string,
  tokenStarts?: number[],
  stopAtOperator = false,
  variables?: ReadonlyMap<string, string>,
): string[] {
  if (variables?.size || command.length > 32_768)
    return tokenizeShell(command, tokenStarts, stopAtOperator, variables);
  const cache = shellLexemes[stopAtOperator ? 1 : 0];
  let lex = cache.get(command);
  if (!lex) {
    if (cache.size === 0) queueMicrotask(() => cache.clear());
    if (cache.size >= 32) cache.clear();
    const starts: number[] = [];
    lex = { tokens: tokenizeShell(command, starts, stopAtOperator), starts };
    cache.set(command, lex);
  }
  if (tokenStarts) for (const start of lex.starts) tokenStarts.push(start);
  return lex.tokens.slice();
}

function tokenizeShell(
  command: string,
  tokenStarts?: number[],
  stopAtOperator = false,
  variables?: ReadonlyMap<string, string>,
): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let commandSubDepth = 0;
  let tokenStart = -1;
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!;
    if (tokenStart < 0 && !/\s/.test(ch)) tokenStart = index;
    if (escaped) {
      if (ch !== "\n") current += ch;
      else if (!current) tokenStart = -1;
      escaped = false;
      continue;
    }
    if (quote !== "'" && ch === "$" && command[index + 1] === "(") {
      commandSubDepth += 1;
      current += "$(";
      index += 1;
      continue;
    }
    if (commandSubDepth > 0 && ch === ")") {
      commandSubDepth -= 1;
      current += ch;
      continue;
    }
    const next = command[index + 1];
    const shouldEscape =
      ch === "\\" &&
      quote !== "'" &&
      (quote === '"'
        ? next !== undefined && /["\\$`]/.test(next)
        : next !== undefined && /[\s"'\\|&;<>$`]/.test(next));
    if (shouldEscape) {
      escaped = true;
      continue;
    }
    if (variables?.size && ch === "$" && quote !== "'" && commandSubDepth === 0) {
      const reference = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/.exec(
        command.slice(index),
      );
      if (reference) {
        const value = variables.get(reference[1] ?? reference[2]!);
        if (value !== undefined && (quote || !/\s/.test(value))) {
          current += value;
          index += reference[0].length - 1;
          continue;
        }
      }
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (commandSubDepth > 0) {
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (stopAtOperator && /[\n;&|<>]/.test(ch)) {
      // A file descriptor next to a redirection is part of the operator.
      if (
        (ch === "<" || ch === ">") &&
        /^\d+$/.test(command.slice(tokenStart, index))
      ) {
        current = "";
      }
      break;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        tokenStarts?.push(tokenStart);
        current = "";
      }
      tokenStart = -1;
      continue;
    }
    current += ch;
  }
  if (current) {
    tokens.push(current);
    tokenStarts?.push(tokenStart);
  }
  return tokens;
}

function cleanPowerShellBoundaryToken(token: string): string {
  return token.replace(/^[(&]+/, "").replace(/[);]+$/, "");
}

function summarizeHeredocWrite(
  command: string,
): Extract<VisualCommandSummary, { kind: "filesystem" }> | undefined {
  const tokens = shellTokens(command);
  const head = shellLauncherName(tokens[0] ?? "");
  if (head !== "cat" && head !== "tee") return undefined;
  if (!/<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?/.test(command)) {
    return undefined;
  }
  const target = command.match(/\s>>?\s*(['"]?)([^\s'"]+)\1/)?.[2];
  if (!target) return undefined;
  return {
    kind: "filesystem",
    action: "create",
    targetKind: "file",
    targets: [target],
  };
}

function summarizeShellCommand(
  command: string,
  commandTokens?: string[],
): VisualCommandSummary | undefined {
  const conditionalBody = powerShellConditionalBody(command);
  if (conditionalBody) return summarizeShellCommand(conditionalBody);
  const heredocWrite = summarizeHeredocWrite(command);
  if (heredocWrite) return heredocWrite;
  const portCheck = summarizePortCheck(command);
  if (portCheck) return portCheck;
  const processCheck = summarizeProcessCheck(command);
  if (processCheck) return processCheck;
  const containerCheck = summarizeContainerCheck(command);
  if (containerCheck) return containerCheck;
  const gitShowSearch = summarizeGitShowSearch(command);
  if (gitShowSearch) return gitShowSearch;
  const pipeRead = summarizePipeRead(command);
  if (pipeRead) return pipeRead;
  const pipeSize = summarizePipeSize(command);
  if (pipeSize) return pipeSize;
  const tokens = commandTokens ?? shellTokens(command);
  if (tokens.length === 0) return undefined;
  const name =
    cleanPowerShellBoundaryToken(tokens[0]!).split("/").pop() ?? tokens[0]!;
  const lowerName = shellLauncherName(name);
  if (tokens[0] === "umask") {
    const mode = tokens[1];
    if (
      tokens.length === 1 ||
      (tokens.length === 2 && (mode === "-S" || mode === "-p"))
    ) {
      return { kind: "umask" };
    }
    if (
      tokens.length === 2 &&
      mode &&
      /^(?:0?[0-7]{1,3}|[ugoa]*[=+-][rwx]*(?:,[ugoa]*[=+-][rwx]*)*)$/.test(mode)
    ) {
      return { kind: "umask", mask: mode };
    }
  }
  if (isPythonRuntime(lowerName)) return summarizePythonCommand(tokens);
  const sshTunnel = summarizeSshTunnel(tokens);
  if (sshTunnel) return sshTunnel;
  const scpTransfer = summarizeScp(tokens);
  if (scpTransfer) return scpTransfer;
  const workflow = summarizeWorkflowCli(tokens);
  if (workflow) return workflow;
  const screen = summarizeScreenSessions(tokens);
  if (screen) return screen;
  const test = summarizeTestCommand(tokens);
  if (test) return test;
  const browser = summarizeAgentBrowser(tokens);
  if (browser) return browser;
  const database = summarizeDatabase(tokens);
  if (database) return database;
  const systemProbe = summarizeSystemProbe(tokens);
  if (systemProbe) return systemProbe;
  const systemInfo = summarizeSystemInfo(tokens);
  if (systemInfo) return systemInfo;
  if (packageScriptCommandIndex(tokens, lowerName) !== undefined) {
    return summarizePackageCommand(tokens);
  }
  const scriptFile = summarizeDirectScriptCommand(tokens);
  if (lowerName === "node") {
    const runtime = summarizeNodeCommand(tokens);
    if (runtime) return runtime;
  }
  if (scriptFile) return scriptFile;
  if (lowerName === "git") return summarizeGit(tokens);
  if (lowerName === "npm" || lowerName === "npx")
    return summarizePackageCommand(tokens);
  if (lowerName === "docker" || lowerName === "docker-compose")
    return summarizeDockerCommand(tokens);
  if (lowerName === "cargo") return summarizeCargoCommand(tokens);
  if (name === "kill") return summarizeKill(tokens);
  if (
    lowerName === "rm" ||
    lowerName === "del" ||
    lowerName === "rmdir" ||
    lowerName === "remove-item"
  )
    return summarizeRemove(tokens);
  if (
    lowerName === "mkdir" ||
    lowerName === "md" ||
    lowerName === "touch" ||
    lowerName === "new-item"
  )
    return summarizeCreate(tokens);
  if (
    lowerName === "cp" ||
    lowerName === "copy" ||
    lowerName === "copy-item" ||
    lowerName === "mv" ||
    lowerName === "move" ||
    lowerName === "move-item"
  )
    return summarizeCopyMove(tokens);
  if (lowerName === "curl" || lowerName === "wget")
    return summarizeFetch(tokens);
  if (lowerName === "head" && splitShellPipeline(command).length === 1) {
    return summarizeHeadRead(fileReadWindow(tokens));
  }
  if (lowerName === "tail") return summarizeTailRead(tokens);
  if (lowerName === "du") return summarizeDu(tokens);
  if (lowerName === "wc") return summarizeWc(tokens);
  if (lowerName === "jq") return summarizeJq(tokens);
  if (lowerName === "awk" || lowerName === "gawk" || lowerName === "nawk")
    return summarizeAwk(tokens);
  if (lowerName === "magick" || lowerName === "convert") {
    return summarizeImageTransform(tokens);
  }
  if (lowerName === "cmake") return summarizeCMake(tokens);
  if (name === "sed") return summarizeSedRead(tokens);
  if (lowerName === "ls") return summarizeLs(tokens);
  if (lowerName === "dir") {
    return summarizeLs(tokens) ?? summarizeGetChildItem(tokens);
  }
  if (lowerName === "get-psdrive") return summarizeGetPsDrive(tokens);
  if (lowerName === "wsl") return summarizeWsl(tokens);
  if (lowerName === "get-childitem" || lowerName === "gci")
    return summarizeGetChildItem(tokens);
  if (lowerName === "get-content" || lowerName === "gc") {
    return summarizeGetContentRead(tokens.map(cleanPowerShellBoundaryToken));
  }
  if (name === "cat" || name.toLowerCase() === "type") {
    if (splitShellPipeline(command).length > 1) return undefined;
    return summarizeCatRead(tokens);
  }
  if (isSearchCommandName(name)) {
    const searchTokens = /[<>|]/.test(command)
      ? shellTokens(command, undefined, true)
      : tokens;
    return summarizeFileSearch(searchTokens) ?? summarizeSearch(searchTokens);
  }
  if (name === "find") return summarizeFind(tokens);
  return undefined;
}

function powerShellConditionalBody(command: string): string | undefined {
  return command.match(/^if\s*\([^)]*\)\s*\{\s*([\s\S]+?)\s*\}\s*$/i)?.[1];
}

function summarizeWaitFetchLoop(
  command: string,
): Extract<VisualCommandSummary, { kind: "wait-url" }> | undefined {
  if (
    !/\bfor\s+\w+\s+in\b/i.test(command) ||
    !/\bdo\b/i.test(command) ||
    !/\bdone\b/i.test(command) ||
    !/\bcurl\b/i.test(command)
  ) {
    return undefined;
  }
  const url = command.match(/\bcurl\b[\s\S]*?(https?:\/\/[^\s'";&|)]+)/i)?.[1];
  if (!url) return undefined;
  const attempts =
    numberFromMatch(command.match(/\{1\.\.(\d+)\}/)) ??
    numberFromMatch(command.match(/\bseq\s+1\s+(\d+)\b/i));
  const intervalSeconds = numberFromMatch(
    command.match(/\bsleep\s+(\d+(?:\.\d+)?)/i),
  );
  return { kind: "wait-url", url, attempts, intervalSeconds };
}

function summarizeSystemInfo(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "system-info" }> | undefined {
  const command = shellLauncherName(tokens[0] ?? "").toLowerCase();
  if (command === "hostname") return { kind: "system-info", action: "host" };
  if (command === "uname") return { kind: "system-info", action: "kernel" };
  if (command === "nvidia-smi") return { kind: "system-info", action: "gpu" };
  return undefined;
}

function summarizeFileLoop(
  command: string,
): Extract<VisualCommandSummary, { kind: "batch-files" }> | undefined {
  const match = command.match(
    /^\s*for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([\s\S]+?)\s*;\s*do\s+([\s\S]+?)\s*;\s*done\s*$/i,
  );
  if (!match) return undefined;
  const variable = match[1]!;
  const targets = shellTokens(match[2]!)
    .filter((token) => token !== "--")
    .filter((token) => looksLikePathToken(token));
  if (targets.length === 0) return undefined;
  const bodyTokens = shellTokens(match[3]!);
  const firstCommand = bodyTokens.find(
    (token) => !token.includes(`$${variable}`),
  );
  const tool = firstCommand?.split("/").pop() ?? "";
  if (!tool || tool === "echo" || tool === "printf") return undefined;
  if (!bodyReferencesLoopVariable(bodyTokens, variable)) return undefined;
  return { kind: "batch-files", tool, targets };
}

function splitForLoopCommand(
  command: string,
): { command: string; iterations?: number } | undefined {
  const match = command.match(
    /^\s*for\s+[A-Za-z_][A-Za-z0-9_]*\s+in\s+([\s\S]+?)\s*;\s*do\s+([\s\S]+?)\s*;\s*done\s*$/i,
  );
  if (!match) return undefined;
  const body = match[2]!.trim();
  if (!body || body === command.trim()) return undefined;
  return {
    command: body,
    iterations: shellLoopIterationCount(match[1]!),
  };
}

function shellLoopIterationCount(listExpression: string): number | undefined {
  const expression = listExpression.trim();
  const brace = expression.match(/^\{(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?\}$/);
  if (brace) {
    return inclusiveIntegerRangeCount(brace[1]!, brace[2]!, brace[3]);
  }
  const seq = expression.match(
    /^(?:\$\(seq\s+|seq\s+)(-?\d+)(?:\s+(-?\d+))?(?:\s+(-?\d+))?\)?$/i,
  );
  if (seq) {
    const end = seq[2] ?? seq[1];
    const start = seq[2] ? seq[1] : "1";
    const step = seq[3];
    return inclusiveIntegerRangeCount(start!, end!, step);
  }
  const tokens = shellTokens(expression).filter((token) => token !== "--");
  if (tokens.length === 0) return undefined;
  return tokens.some((token) => /[;&|]/.test(token)) ? undefined : tokens.length;
}

function inclusiveIntegerRangeCount(
  startText: string,
  endText: string,
  stepText?: string,
): number | undefined {
  const start = Number(startText);
  const end = Number(endText);
  const rawStep = stepText ? Number(stepText) : end >= start ? 1 : -1;
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    !Number.isInteger(rawStep) ||
    rawStep === 0
  ) {
    return undefined;
  }
  if ((end - start) * rawStep < 0) return 0;
  return Math.floor(Math.abs((end - start) / rawStep)) + 1;
}

function bodyReferencesLoopVariable(
  tokens: readonly string[],
  variable: string,
): boolean {
  return tokens.some((token) => {
    const normalized = token.replace(/[{}]/g, "");
    return normalized === `$${variable}` || normalized.includes(`$${variable}`);
  });
}

function looksLikePathToken(token: string): boolean {
  if (!token || token.startsWith("-")) return false;
  if (/^\$/.test(token)) return false;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) return false;
  return (
    token.includes("/") ||
    token.includes("\\") ||
    /\.[A-Za-z0-9][A-Za-z0-9_-]*$/.test(token)
  );
}

function numberFromMatch(match: RegExpMatchArray | null): number | undefined {
  const raw = match?.[1];
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function summarizeGitShowSearch(
  command: string,
): VisualCommandSummary | undefined {
  const parts = splitShellPipeline(command);
  if (parts.length < 2) return undefined;
  const show = summarizeGit(shellTokens(parts[0]!));
  if (!show || show.kind !== "git" || show.action !== "show-file") {
    return undefined;
  }
  const search = summarizeSearch(shellTokens(parts[1]!));
  if (!search || search.kind !== "search") return undefined;
  return {
    kind: "git",
    action: "show-file-search",
    targets: show.targets,
    rev: show.rev,
    pattern: search.pattern,
  };
}

function summarizeGit(tokens: string[]): VisualCommandSummary | undefined {
  const subcommandIndex = gitSubcommandIndex(tokens);
  const subcommand = tokens[subcommandIndex]?.toLowerCase();
  if (!subcommand) return undefined;
  if (subcommand === "status")
    return { kind: "git", action: "status", targets: [] };
  if (subcommand === "remote") {
    return { kind: "git", action: "remote", targets: [] };
  }
  if (subcommand === "diff") {
    const args = tokens.slice(subcommandIndex + 1);
    const separator = args.indexOf("--");
    const before = gitPathArgs(separator < 0 ? args : args.slice(0, separator), true);
    const revisions = separator < 0
      ? before.filter((value) => /^(?:refs\/|HEAD(?:$|[~^])|[0-9a-f]{7,40}$)/.test(value))
      : before;
    const targets = separator < 0
      ? before.filter((value) => !revisions.includes(value)) : args.slice(separator + 1);
    const staged = tokens.includes("--cached") || tokens.includes("--staged");
    if (tokens.includes("--check")) {
      return { kind: "git", action: "diff-check", targets, revisions, staged };
    }
    if (tokens.includes("--stat") || tokens.includes("--name-status")) {
      return { kind: "git", action: "diff-stat", targets, revisions, staged };
    }
    return { kind: "git", action: "diff", targets, revisions, staged };
  }
  if (subcommand === "show") {
    const showArgs = gitPathArgs(tokens.slice(subcommandIndex + 1));
    const fileSpec = showArgs.find((token) => /^[^:\s]+:.+/.test(token));
    if (fileSpec) {
      const [rev, ...pathParts] = fileSpec.split(":");
      return {
        kind: "git",
        action: "show-file",
        targets: [pathParts.join(":")],
        rev,
      };
    }
    const ref = showArgs[0];
    return { kind: "git", action: "show", targets: ref ? [ref] : [] };
  }
  if (subcommand === "ls-files") {
    return {
      kind: "git",
      action: "ls-files",
      targets: gitPathArgs(tokens.slice(subcommandIndex + 1)),
    };
  }
  if (subcommand === "log") return { kind: "git", action: "log", targets: [] };
  if (subcommand === "branch") {
    return { kind: "git", action: "branch", targets: [] };
  }
  if (subcommand === "rev-parse") {
    return { kind: "git", action: "rev-parse", targets: [] };
  }
  if (subcommand === "rev-list" && tokens.includes("--count")) {
    const range = positionalPathTokens(
      tokens.slice(subcommandIndex + 1),
      new Set(["--max-count", "--since", "--until"]),
    )[0];
    return {
      kind: "git",
      action: "rev-list-count",
      targets: range ? [range] : [],
    };
  }
  if (subcommand === "check-ignore") {
    return {
      kind: "git",
      action: "check-ignore",
      targets: gitPathArgs(tokens.slice(subcommandIndex + 1)),
    };
  }
  if (subcommand === "add") {
    return {
      kind: "git",
      action: "add",
      targets: gitPathArgs(tokens.slice(subcommandIndex + 1)),
    };
  }
  if (subcommand === "commit") {
    return { kind: "git", action: "commit", targets: [] };
  }
  if (subcommand === "clone") {
    return {
      kind: "git",
      action: "clone",
      targets: gitCloneArgs(tokens.slice(subcommandIndex + 1)),
    };
  }
  if (
    subcommand === "restore" ||
    subcommand === "checkout" ||
    subcommand === "switch" ||
    subcommand === "stash" ||
    subcommand === "worktree" ||
    subcommand === "fetch" ||
    subcommand === "pull" ||
    subcommand === "push" ||
    subcommand === "merge" ||
    subcommand === "rebase" ||
    subcommand === "tag" ||
    subcommand === "config" ||
    subcommand === "submodule" ||
    subcommand === "lfs" ||
    subcommand === "symbolic-ref" ||
    subcommand === "cherry-pick" ||
    subcommand === "ls-tree" ||
    subcommand === "for-each-ref" ||
    subcommand === "ls-remote"
  ) {
    return {
      kind: "git",
      action: subcommand,
      targets: gitPathArgs(tokens.slice(subcommandIndex + 1)),
    };
  }
  if (subcommand === "grep") {
    const args = gitPathArgs(tokens.slice(subcommandIndex + 1));
    const [pattern, ...targets] = args;
    return {
      kind: "git",
      action: "grep",
      targets,
      pattern,
    };
  }
  return undefined;
}

function gitCloneArgs(tokens: string[]): string[] {
  const optionsWithValue = new Set([
    "-b",
    "--branch",
    "-c",
    "--config",
    "--depth",
    "--filter",
    "-j",
    "--jobs",
    "-o",
    "--origin",
    "--reference",
    "--reference-if-able",
    "--separate-git-dir",
    "--server-option",
    "--template",
    "-u",
    "--upload-pack",
  ]);
  return positionalPathTokens(tokens, optionsWithValue);
}

function positionalArgs(
  tokens: string[],
  start: number,
  optionsWithValue: Set<string> = new Set(),
): string[] {
  return positionalPathTokens(tokens.slice(start), optionsWithValue).filter(
    (token) => !token.includes("="),
  );
}

function commandIndexAfterOptions(
  tokens: string[],
  start: number,
  optionsWithValue: Set<string>,
): number {
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--") return index + 1;
    if (!token.startsWith("-")) return index;
    const option = token.split("=")[0]!.toLowerCase();
    if (!token.includes("=") && optionsWithValue.has(option)) index += 1;
  }
  return tokens.length;
}

function npmOptionsWithValue(): Set<string> {
  return new Set([
    "--cache",
    "--include",
    "--install-strategy",
    "--loglevel",
    "--omit",
    "--prefix",
    "--registry",
    "--save-prefix",
    "--tag",
    "--userconfig",
    "--workspace",
    "-w",
  ]);
}

function packageScriptCommandIndex(
  tokens: string[],
  manager = shellLauncherName(tokens[0] ?? ""),
): number | undefined {
  if (manager === "bun") {
    // A Bun run target can also be a source file. Only inspect the target
    // when deciding whether later arguments belong to a package script.
    return tokens[1] === "run" && !summarizeDirectScriptCommand(tokens.slice(0, 3))
      ? 1
      : undefined;
  }
  if (manager !== "npm" && manager !== "pnpm" && manager !== "yarn") return;
  const index =
    manager === "npm" && tokens[1]?.startsWith("-")
      ? commandIndexAfterOptions(tokens, 1, npmOptionsWithValue())
      : 1;
  return /^(?:run|run-script|test|start|stop|restart)$/.test(tokens[index] ?? "")
    ? index
    : undefined;
}

function summarizePackageCommand(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "package" }> | undefined {
  const manager = shellLauncherName(tokens[0] ?? "");
  if (manager !== "npm" && manager !== "npx") return undefined;
  if (tokens[1] === "-v" || tokens[1] === "--version") {
    return { kind: "package", manager, action: "version", targets: [] };
  }
  const optionsWithValue = npmOptionsWithValue();
  const npmCommandIndex =
    manager === "npm"
      ? commandIndexAfterOptions(tokens, 1, optionsWithValue)
      : 1;
  if (
    manager === "npm" &&
    (tokens[npmCommandIndex] === "view" || tokens[npmCommandIndex] === "info")
  ) {
    const target = positionalArgs(
      tokens,
      npmCommandIndex + 1,
      optionsWithValue,
    )[0];
    return {
      kind: "package",
      manager,
      action: "inspect",
      targets: target ? [target] : [],
    };
  }
  if (
    manager === "npm" &&
    (tokens[npmCommandIndex] === "install" ||
      tokens[npmCommandIndex] === "i" ||
      tokens[npmCommandIndex] === "ci")
  ) {
    return {
      kind: "package",
      manager,
      action: "install",
      targets: positionalArgs(
        tokens,
        npmCommandIndex + 1,
        optionsWithValue,
      ),
    };
  }
  const commandIndex =
    manager === "npx" ? skipNpxOptions(tokens, 1) : npmCommandIndex;
  const command = tokens[commandIndex];
  if (!command) return undefined;
  return {
    kind: "package",
    manager,
    action: "run",
    targets: [
      command,
      ...positionalArgs(tokens, commandIndex + 1, optionsWithValue),
    ],
  };
}

function summarizePythonCommand(
  tokens: string[],
): VisualCommandSummary | undefined {
  const invocation = parsePythonInvocation(tokens);
  if (!invocation || invocation.kind === "script-file") return invocation;
  if (invocation.kind === "module" && invocation.value === "pytest") {
    return {
      kind: "test",
      runner: "Pytest",
      targets: testPathArgs(invocation.args),
    };
  }
  return {
    kind: "runtime",
    runtime: "Python",
    action: invocation.kind,
    targets: invocation.kind === "module" ? [invocation.value] : [],
  };
}

function summarizeNodeCommand(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "runtime" }> | undefined {
  const runtime = "Node";
  if (tokens[1] === "-v" || tokens[1] === "--version") {
    return { kind: "runtime", runtime, action: "version", targets: [] };
  }
  if (tokens.includes("--help") || tokens.includes("-h")) {
    return { kind: "runtime", runtime, action: "help", targets: [] };
  }
  const evalOption = tokens.find(
    (token) =>
      token === "-p" || token === "-e" || token === "--eval" || token === "-c",
  );
  if (evalOption && evalOption !== "-c") {
    return { kind: "runtime", runtime, action: "eval", targets: [] };
  }
  if (tokens[1] === "--check") {
    return {
      kind: "runtime",
      runtime,
      action: "check",
      targets: positionalArgs(tokens, 2),
    };
  }
  return undefined;
}

function summarizeDockerCommand(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "docker" }> | undefined {
  const command = shellLauncherName(tokens[0] ?? "");
  const optionsWithValue = new Set([
    "--config",
    "--context",
    "--env",
    "--env-file",
    "--entrypoint",
    "--file",
    "--filter",
    "--format",
    "--host",
    "--label",
    "--log-driver",
    "--log-level",
    "--name",
    "--network",
    "--parallel",
    "--platform",
    "--profile",
    "--progress",
    "--project-directory",
    "--project-name",
    "--publish",
    "--scale",
    "--timeout",
    "--tail",
    "--tag",
    "--user",
    "--volume",
    "--workdir",
    "-e",
    "-H",
    "-l",
    "-p",
    "-u",
    "-v",
    "-w",
  ].map((option) => option.toLowerCase()));
  const commandIndex =
    command === "docker-compose"
      ? 1
      : commandIndexAfterOptions(tokens, 1, optionsWithValue);
  const compose =
    command === "docker-compose" || tokens[commandIndex] === "compose";
  let index =
    compose && command !== "docker-compose" ? commandIndex + 1 : commandIndex;
  let composeFile: string | undefined;
  while (index < tokens.length && tokens[index]!.startsWith("-")) {
    const option = tokens[index]!;
    if (option === "-f" || option === "--file") {
      composeFile = tokens[index + 1];
      index += 2;
    } else if (
      option === "--env-file" ||
      option === "--project-name" ||
      option === "--project-directory" ||
      option === "--profile" ||
      option === "--parallel"
    ) {
      index += 2;
    } else {
      index += 1;
    }
  }
  const action = tokens[index];
  if (!action) return undefined;
  return {
    kind: "docker",
    action: compose ? `compose:${action}` : action,
    targets: positionalArgs(tokens, index + 1, optionsWithValue),
    composeFile,
  };
}

function summarizeCargoCommand(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "cargo" }> | undefined {
  const optionsWithValue = new Set([
    "--color",
    "--config",
    "--exclude",
    "--features",
    "--jobs",
    "--manifest-path",
    "--message-format",
    "--package",
    "--profile",
    "--target",
    "--target-dir",
    "--timings",
    "--version",
    "-j",
    "-p",
    "-Z",
  ].map((option) => option.toLowerCase()));
  const actionIndex = commandIndexAfterOptions(tokens, 1, optionsWithValue);
  const action = tokens[actionIndex];
  if (!action) return undefined;
  return {
    kind: "cargo",
    action,
    targets: positionalArgs(tokens, actionIndex + 1, optionsWithValue),
  };
}

function gitSubcommandIndex(tokens: string[]): number {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (
      token === "-C" ||
      token === "-c" ||
      token === "--git-dir" ||
      token === "--work-tree"
    ) {
      index += 1;
      continue;
    }
    if (
      token.startsWith("-C") ||
      token.startsWith("-c") ||
      token.startsWith("--git-dir=") ||
      token.startsWith("--work-tree=")
    ) {
      continue;
    }
    return index;
  }
  return 1;
}

function gitPathArgs(tokens: string[], includeHead = false): string[] {
  const optionsWithValue = new Set([
    "-b",
    "-B",
    "-C",
    "-G",
    "-S",
    "-U",
    "-X",
    "--author",
    "--branch",
    "--conflict",
    "--diff-filter",
    "--dst-prefix",
    "--exclude",
    "--exclude-from",
    "--exclude-per-directory",
    "--format",
    "--git-dir",
    "--grep",
    "--line-prefix",
    "--max-count",
    "--message",
    "--onto",
    "--orphan",
    "--output",
    "--pretty",
    "--since",
    "--src-prefix",
    "--stat-width",
    "--strategy",
    "--strategy-option",
    "--until",
    "--unified",
    "--word-diff-regex",
    "--work-tree",
    "-m",
  ]);
  const targets: string[] = [];
  let afterSeparator = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--") {
      afterSeparator = true;
      continue;
    }
    if (!afterSeparator && token.startsWith("-")) {
      if (!token.includes("=") && optionsWithValue.has(token)) index += 1;
      continue;
    }
    if (token.includes("|") || token.includes(">")) break;
    targets.push(token);
  }
  return targets.filter((target) => target !== "." && (includeHead || target !== "HEAD"));
}

function summarizeTestCommand(
  tokens: string[],
): VisualCommandSummary | undefined {
  const command = shellLauncherName(tokens[0] ?? "");
  if (/^(?:bash|dash|ksh|sh|zsh)$/.test(command) && tokens.includes("-n")) {
    return {
      kind: "test",
      runner: "Shell",
      targets: testPathArgs(tokens.slice(1)),
      check: true,
    };
  }
  if (command === "bun" && tokens[1] === "test") {
    return {
      kind: "test",
      runner: "Bun",
      targets: testPathArgs(tokens.slice(2)),
    };
  }
  if (command === "node" && tokens.includes("--test")) {
    return {
      kind: "test",
      runner: "Node",
      targets: testPathArgs(tokens.slice(tokens.indexOf("--test") + 1)),
    };
  }
  if (command === "npm" || command === "pnpm" || command === "yarn") {
    const index = packageScriptCommandIndex(tokens, command);
    if (index !== undefined) {
      const verb = tokens[index];
      if (verb === "test") {
        return {
          kind: "test",
          runner: command,
          targets: testPathArgs(tokens.slice(index + 1)),
        };
      }
      const script = tokens[index + 1];
      if (
        (verb === "run" || verb === "run-script") &&
        script && /^test(?::|$)/.test(script)
      ) {
        return {
          kind: "test",
          runner: command,
          targets: [script, ...testPathArgs(tokens.slice(index + 2))],
        };
      }
    }
  }
  const npxOffset =
    command === "npx" || command === "bunx" ? skipNpxOptions(tokens, 1) : 0;
  const npxCommand =
    npxOffset > 0 ? shellLauncherName(tokens[npxOffset] ?? "") : "";
  if (npxCommand === "vitest") {
    const start =
      tokens[npxOffset + 1] === "run" ? npxOffset + 2 : npxOffset + 1;
    return {
      kind: "test",
      runner: "Vitest",
      targets: testPathArgs(tokens.slice(start)),
    };
  }
  if (npxCommand === "playwright" && tokens[npxOffset + 1] === "test") {
    return {
      kind: "test",
      runner: "Playwright",
      targets: testPathArgs(tokens.slice(npxOffset + 2)),
    };
  }
  if (npxCommand === "tsx" && tokens[npxOffset + 1] === "--test") {
    return {
      kind: "test",
      runner: "TypeScript",
      targets: testPathArgs(tokens.slice(npxOffset + 2)),
      check: false,
    };
  }
  if (npxCommand === "tsc" || command === "tsc") {
    return { kind: "test", runner: "TypeScript", targets: [], check: true };
  }
  if (npxCommand === "svelte-check" || command === "svelte-check") {
    return { kind: "test", runner: "Svelte", targets: [], check: true };
  }
  const pytestIndex = tokens.findIndex(
    (token) =>
      shellLauncherName(token) === "pytest" || token.endsWith("/pytest"),
  );
  if (pytestIndex >= 0) {
    return {
      kind: "test",
      runner: "Pytest",
      targets: testPathArgs(tokens.slice(pytestIndex + 1)),
    };
  }
  return undefined;
}

function skipNpxOptions(tokens: string[], start: number): number {
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--yes" || token === "-y" || token === "--no-install")
      continue;
    if (token === "--package" || token === "-p") {
      index += 1;
      continue;
    }
    return index;
  }
  return 0;
}

function testPathArgs(tokens: string[]): string[] {
  const optionsWithValue = new Set([
    "--basetemp",
    "--confcutdir",
    "--environment",
    "--grep-invert",
    "--grep",
    "--import-mode",
    "--max-concurrency",
    "--max-workers",
    "--maxWorkers",
    "--maxfail",
    "--min-workers",
    "--minWorkers",
    "--pool",
    "--test-name-pattern",
    "--project",
    "--reporter",
    "--repeat-each",
    "--retries",
    "--rootdir",
    "--shard",
    "--tb",
    "--config",
    "--timeout",
    "--testTimeout",
    "--workers",
    "-t",
    "-c",
    "-j",
    "-k",
    "-m",
  ]);
  const targets: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--") continue;
    if (token.includes("=") && token.startsWith("-")) continue;
    if (token.startsWith("-")) {
      if (optionsWithValue.has(token)) index += 1;
      continue;
    }
    if (token.includes("|") || token.includes(">")) break;
    targets.push(token);
  }
  return targets;
}

function summarizeKill(tokens: string[]): VisualCommandSummary | undefined {
  const pids = tokens.slice(1).filter((token) => /^\d+$/.test(token));
  if (pids.length === 0) return undefined;
  return { kind: "process-end", pids };
}

function summarizePortCheck(command: string): VisualCommandSummary | undefined {
  const tokens = shellTokens(command);
  const name = tokens[0]?.split("/").pop()?.toLowerCase();
  if (name !== "lsof") return undefined;
  const ports: string[] = [];
  const addPort = (port: string | undefined) => {
    if (!port || ports.includes(port)) return;
    ports.push(port);
  };
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    addPort(token.match(/^tcp:(\d+)$/i)?.[1]);
    addPort(token.match(/^-i(?:tcp)?:(\d+)$/i)?.[1]);
    addPort(token.match(/^:(\d+)$/)?.[1]);
    if (
      (token === "-i" || token.toLowerCase() === "-itcp") &&
      tokens[index + 1]
    ) {
      const next = tokens[index + 1]!;
      addPort(next.match(/^(?:tcp:)?(\d+)$/i)?.[1]);
      addPort(next.match(/^:(\d+)$/)?.[1]);
      index += 1;
    }
  }
  for (const match of command.matchAll(
    /(?:^|[^\w/])(?:tcp:|TCP:|:)(\d{2,5})/g,
  )) {
    addPort(match[1]);
  }
  const listenerTerms = lsofListenerTerms(command);
  if (listenerTerms.length > 0) {
    const numericTerms = listenerTerms.filter((term) => /^\d+$/.test(term));
    if (numericTerms.length === listenerTerms.length) {
      for (const port of numericTerms) addPort(port);
    } else {
      return { kind: "listener-check", terms: listenerTerms };
    }
  }
  if (ports.length === 0) return undefined;
  return { kind: "port-check", ports };
}

function lsofListenerTerms(command: string): string[] {
  if (!/(?:^|\s)-sTCP:LISTEN\b/i.test(command)) return [];
  const parts = splitShellPipeline(command);
  if (parts.length < 2) return [];
  const right = shellTokens(parts[1]!);
  const filter = right[0]?.split("/").pop()?.toLowerCase();
  if (filter !== "rg" && filter !== "grep") return [];
  const search = summarizeSearch(right);
  const pattern = search?.kind === "search" ? search.pattern : undefined;
  if (!pattern) return [];
  const terms: string[] = [];
  return pattern
    .split("|")
    .map((term) =>
      term.trim().replace(/^\\b/, "").replace(/\\b$/, "").replace(/^:/, ""),
    )
    .filter((term) => {
      if (!term || terms.includes(term)) return false;
      terms.push(term);
      return true;
    });
}

interface FileReadWindow {
  unit: "lines" | "bytes";
  count: number;
  paths: string[];
}

function fileReadWindow(tokens: string[]): FileReadWindow | undefined {
  const paths: string[] = [];
  let count = 10;
  let unit: FileReadWindow["unit"] = "lines";
  let positional = false;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (!positional && token === "--") {
      positional = true;
      continue;
    }
    if (!positional && token.startsWith("-")) {
      const option = /^(?:(-n|-c)(\d*)|(--lines|--bytes)(?:=(\d+))?|-([0-9]+))$/.exec(token);
      if (!option) return undefined;
      const value = option[2] || option[4] || option[5] || tokens[++index];
      if (!value || !/^\d+$/.test(value)) return undefined;
      count = Number(value);
      if (!Number.isSafeInteger(count) || count === 0) return undefined;
      unit = option[1] === "-c" || option[3] === "--bytes" ? "bytes" : "lines";
      continue;
    }
    if (/[<>|]/.test(token)) return undefined;
    paths.push(token);
  }
  return { unit, count, paths };
}

function summarizeHeadRead(window: FileReadWindow | undefined):
  Extract<VisualCommandSummary, { kind: "read" }> | undefined {
  if (!window?.paths.length || window.paths.some(path => path === "-")) return undefined;
  if (window.unit === "bytes") return { kind: "read", targets: window.paths, firstBytes: window.count };
  return {
    kind: "read",
    targets: window.paths.map(path => `${path}:1${window.count > 1 ? `-${window.count}` : ""}`),
  };
}

function summarizeTailRead(tokens: string[]): Extract<VisualCommandSummary, { kind: "logs" }> | undefined {
  const targets: string[] = [];
  let tailLines: number | undefined;
  const optionsWithValue = new Set([
    "-c",
    "--bytes",
    "--max-unchanged-stats",
    "--pid",
    "-s",
    "--sleep-interval",
  ]);
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "-n" || token === "--lines") {
      const value = tokens[index + 1];
      if (value && /^-?\d+$/.test(value)) tailLines = Math.abs(Number(value));
      index += 1;
      continue;
    }
    const compactLines = token.match(/^-([0-9]+)$/);
    if (compactLines) {
      tailLines = Number(compactLines[1]);
      continue;
    }
    if (token.startsWith("--lines=")) {
      const value = token.slice("--lines=".length);
      if (/^-?\d+$/.test(value)) tailLines = Math.abs(Number(value));
      continue;
    }
    if (token.startsWith("-")) {
      if (!token.includes("=") && optionsWithValue.has(token)) index += 1;
      continue;
    }
    if (token.includes("|") || token.includes(">")) break;
    targets.push(token);
  }
  if (targets.length === 0) return undefined;
  return { kind: "logs", targets, tailLines };
}

function summarizeWc(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "count" }> | undefined {
  const command = tokens[0]?.split("/").pop()?.toLowerCase();
  if (command !== "wc") return undefined;
  let metric: Extract<VisualCommandSummary, { kind: "count" }>["metric"] =
    "items";
  const targets: string[] = [];
  const optionsWithValue = new Set(["--files0-from"]);
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--") continue;
    if (token === "<") {
      const target = tokens[index + 1];
      if (target) targets.push(target);
      index += 1;
      continue;
    }
    if (token === "-l" || token === "--lines" || /^-[A-Za-z]*l/.test(token)) {
      metric = "lines";
    } else if (
      token === "-c" ||
      token === "--bytes" ||
      /^-[A-Za-z]*c/.test(token)
    ) {
      metric = "bytes";
    } else if (
      token === "-w" ||
      token === "--words" ||
      /^-[A-Za-z]*w/.test(token)
    ) {
      metric = "words";
    } else if (
      token === "-m" ||
      token === "--chars" ||
      /^-[A-Za-z]*m/.test(token)
    ) {
      metric = "chars";
    }
    if (token.startsWith("-")) {
      if (!token.includes("=") && optionsWithValue.has(token)) index += 1;
      continue;
    }
    if (token.includes("|") || token === ">" || token === "2>") break;
    targets.push(token);
  }
  return { kind: "count", metric, targets };
}

function summarizeDu(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "size" }> | undefined {
  const command = tokens[0]?.split("/").pop()?.toLowerCase();
  if (command !== "du") return undefined;
  const targets = positionalPathTokens(
    tokens.slice(1),
    new Set([
      "-d",
      "--max-depth",
      "--block-size",
      "-B",
      "--exclude",
      "--exclude-from",
      "--files0-from",
      "-t",
      "--threshold",
    ]),
  ).filter((target) => target !== "-" && !target.includes("|"));
  return targets.length > 0 ? { kind: "size", targets } : undefined;
}

function summarizeJq(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "json-query" }> | undefined {
  const command = tokens[0]?.split("/").pop()?.toLowerCase();
  if (command !== "jq") return undefined;
  let filter = "";
  const targets: string[] = [];
  const optionsWithValue = new Set([
    "--arg",
    "--argjson",
    "--slurpfile",
    "--rawfile",
    "--argfile",
    "-L",
  ]);
  const optionsWithTwoValues = new Set([
    "--arg",
    "--argjson",
    "--slurpfile",
    "--rawfile",
    "--argfile",
  ]);
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--") continue;
    if (token.startsWith("-")) {
      if (optionsWithTwoValues.has(token)) index += 2;
      else if (optionsWithValue.has(token) || token === "-f") index += 1;
      continue;
    }
    if (!filter) {
      filter = token;
      continue;
    }
    if (token.includes("|") || token === ">" || token === "2>") break;
    targets.push(token);
  }
  if (!filter && targets.length === 0) return undefined;
  return { kind: "json-query", filter, targets };
}

function summarizeAwk(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "text-process" }> | undefined {
  const command = tokens[0]?.split("/").pop()?.toLowerCase();
  if (command !== "awk" && command !== "gawk" && command !== "nawk") {
    return undefined;
  }
  let expression = "";
  const targets: string[] = [];
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--") continue;
    if (token === "-F" || token === "-v") {
      index += 1;
      continue;
    }
    if (token === "-f" || token === "--file") {
      const script = tokens[index + 1];
      if (script) expression = `-f ${script}`;
      index += 1;
      continue;
    }
    if (token === "--source") {
      const source = tokens[index + 1];
      if (source) expression = source;
      index += 1;
      continue;
    }
    if (token.startsWith("--source=")) {
      expression = token.slice("--source=".length);
      continue;
    }
    if (token.startsWith("--file=")) {
      expression = `-f ${token.slice("--file=".length)}`;
      continue;
    }
    if (token.startsWith("-F") || token.startsWith("-v")) continue;
    if (token.startsWith("-")) continue;
    if (token.includes("|") || token === ">" || token === "2>") break;
    if (!expression) {
      expression = token;
      continue;
    }
    targets.push(token);
  }
  if (!expression && targets.length === 0) return undefined;
  return { kind: "text-process", tool: "awk", expression, targets };
}

function summarizeDatabase(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "database" }> | undefined {
  const command = shellLauncherName(
    cleanPowerShellBoundaryToken(tokens[0] ?? ""),
  );
  if (command === "psql") return summarizePostgres(tokens);
  if (command === "mysql") return summarizeMysql(tokens, "MySQL");
  if (command === "mariadb") return summarizeMysql(tokens, "MariaDB");
  if (command === "sqlite3") return summarizeSqlite(tokens);
  return undefined;
}

function summarizePostgres(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "database" }> {
  let database: string | undefined;
  let query: string | undefined;
  const optionsWithValue = new Set(
    [
      "-h",
      "--host",
      "-p",
      "--port",
      "-u",
      "-U",
      "--username",
      "-f",
      "--file",
      "-P",
      "--pset",
      "-v",
      "--set",
      "--variable",
    ].map((option) => option.toLowerCase()),
  );
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const lower = token.toLowerCase();
    if (token === "--") continue;
    if (lower === "-d" || lower === "--dbname") {
      database = tokens[index + 1] ?? database;
      index += 1;
      continue;
    }
    if (lower.startsWith("--dbname=")) {
      database = token.slice("--dbname=".length);
      continue;
    }
    if (/^-d\S+/.test(token)) {
      database = token.slice(2);
      continue;
    }
    if (lower === "-c" || lower === "--command") {
      query = tokens.slice(index + 1).join(" ") || query;
      index = tokens.length;
      continue;
    }
    if (lower.startsWith("--command=")) {
      query = token.slice("--command=".length);
      continue;
    }
    if (/^-[a-z]*c[a-z]*$/i.test(token)) {
      query = tokens.slice(index + 1).join(" ") || query;
      index = tokens.length;
      continue;
    }
    if (token.startsWith("-")) {
      if (!token.includes("=") && optionsWithValue.has(lower)) index += 1;
      continue;
    }
    if (!database && !looksLikeSqlStatement(token)) database = token;
  }
  return {
    kind: "database",
    engine: "PostgreSQL",
    database,
    query: query ? compactSql(query) : undefined,
  };
}

function summarizeMysql(
  tokens: string[],
  engine: "MySQL" | "MariaDB",
): Extract<VisualCommandSummary, { kind: "database" }> {
  let database: string | undefined;
  let query: string | undefined;
  const optionsWithValue = new Set(
    [
      "--host",
      "-h",
      "--port",
      "-P",
      "--socket",
      "-S",
      "--user",
      "-u",
      "--password",
      "-p",
      "--defaults-file",
      "--defaults-extra-file",
    ].map((option) => option.toLowerCase()),
  );
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const lower = token.toLowerCase();
    if (token === "--") continue;
    if (lower === "-d" || lower === "--database") {
      database = tokens[index + 1] ?? database;
      index += 1;
      continue;
    }
    if (lower.startsWith("--database=")) {
      database = token.slice("--database=".length);
      continue;
    }
    if (/^-D\S+/.test(token)) {
      database = token.slice(2);
      continue;
    }
    if (lower === "-e" || lower === "--execute") {
      query = tokens.slice(index + 1).join(" ") || query;
      index = tokens.length;
      continue;
    }
    if (lower.startsWith("--execute=")) {
      query = token.slice("--execute=".length);
      continue;
    }
    if (token.startsWith("-")) {
      if (!token.includes("=") && optionsWithValue.has(lower)) index += 1;
      continue;
    }
    if (!database && !looksLikeSqlStatement(token)) database = token;
  }
  return {
    kind: "database",
    engine,
    database,
    query: query ? compactSql(query) : undefined,
  };
}

function summarizeSqlite(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "database" }> {
  let database: string | undefined;
  let query: string | undefined;
  const optionsWithValue = new Set([
    "-cmd",
    "-init",
    "-separator",
    "-nullvalue",
  ]);
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const lower = token.toLowerCase();
    if (token === "--") continue;
    if (token.startsWith("-")) {
      if (!token.includes("=") && optionsWithValue.has(lower)) index += 1;
      continue;
    }
    if (!database) {
      database = token;
      continue;
    }
    if (!query) query = token;
  }
  return {
    kind: "database",
    engine: "SQLite",
    database,
    query: query ? compactSql(query) : undefined,
  };
}

function looksLikeSqlStatement(value: string): boolean {
  return /^(?:select|with|insert|update|delete|create|alter|drop|show|describe|desc|pragma|vacuum|\\[a-z])/i.test(
    value.trim(),
  );
}

function compactSql(value: string): string {
  return value.replace(/\s+/g, " ").replace(/;\s*$/, "").trim();
}

function summarizeFetch(tokens: string[]): VisualCommandSummary | undefined {
  const command = tokens[0]?.split("/").pop()?.toLowerCase();
  const wget = command === "wget";
  const outputShortOption = wget ? /^-[qv]*O(.*)$/ : /^-[fsSL]*o(.*)$/;
  const outputLongOption = wget ? "--output-document" : "--output";
  let output: string | undefined;
  let url: string | undefined;
  const optionsWithValue = new Set([
    "-A",
    "--user-agent",
    "-b",
    "--cookie",
    "-c",
    "--cookie-jar",
    "-d",
    "--data",
    "--data-raw",
    "--data-binary",
    "-e",
    "--referer",
    "-H",
    "--header",
    "-m",
    "--max-time",
    "--connect-timeout",
    "--retry",
    "-u",
    "--user",
    "-X",
    "--request",
  ]);
  if (wget) {
    optionsWithValue.add("-o");
    optionsWithValue.add("--output-file");
  }
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--") continue;
    const shortOutput = outputShortOption.exec(token);
    if (shortOutput || token === outputLongOption) {
      output = shortOutput?.[1] || tokens[++index];
      continue;
    }
    if (token.startsWith(`${outputLongOption}=`)) {
      output = token.slice(outputLongOption.length + 1);
      continue;
    }
    if (token.startsWith("-")) {
      if (!token.includes("=") && optionsWithValue.has(token)) index += 1;
      continue;
    }
    if (/^https?:\/\//i.test(token)) {
      url = token;
    }
  }
  if (!url) return undefined;
  return { kind: "fetch", url, output };
}

function summarizeImageTransform(
  tokens: string[],
): VisualCommandSummary | undefined {
  const imagePaths = tokens
    .slice(1)
    .filter((token) => !token.startsWith("-") && looksLikeImagePath(token));
  if (imagePaths.length < 2) return undefined;
  return {
    kind: "image-transform",
    input: imagePaths[0]!,
    output: imagePaths[imagePaths.length - 1]!,
  };
}

function looksLikeImagePath(path: string): boolean {
  return /\.(?:avif|bmp|gif|heic|heif|jpe?g|png|svg|tiff?|webp)$/i.test(
    path.split(/[?#]/)[0] ?? path,
  );
}

function summarizeCMake(tokens: string[]): VisualCommandSummary | undefined {
  if ((tokens[0] ?? "").split("/").pop()?.toLowerCase() !== "cmake") {
    return undefined;
  }
  const buildIndex = tokens.indexOf("--build");
  if (buildIndex >= 0) {
    return {
      kind: "cmake",
      action: "build",
      build:
        tokens[buildIndex + 1] && !tokens[buildIndex + 1]!.startsWith("-")
          ? tokens[buildIndex + 1]
          : undefined,
    };
  }
  const flags = cmakeFlagAssignmentsFromTokens(tokens);
  if (flags.length === 0) return undefined;
  return {
    kind: "cmake",
    action: "configure",
    source: valueAfterFlag(tokens, "-S"),
    build: valueAfterFlag(tokens, "-B"),
    generator: valueAfterFlag(tokens, "-G"),
  };
}

function summarizeAgentBrowser(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "browser" }> | undefined {
  const browserCommand = agentBrowserCommand(tokens);
  if (!browserCommand) return undefined;
  const { command, args } = browserCommand;
  if (command === "open" || command === "goto" || command === "navigate") {
    return {
      kind: "browser",
      action: "open",
      target: firstPositionalArg(args),
    };
  }
  if (command === "close") return { kind: "browser", action: "close" };
  if (command === "find") return summarizeAgentBrowserFind(args);
  if (command === "snapshot")
    return {
      kind: "browser",
      action: "snapshot",
      detail: browserFlagDetail(args),
    };
  if (command === "screenshot") {
    return {
      kind: "browser",
      action: "screenshot",
      target: firstPositionalArg(args),
      detail: browserFlagDetail(args),
    };
  }
  if (
    command === "click" ||
    command === "dblclick" ||
    command === "doubleclick"
  ) {
    return {
      kind: "browser",
      action: "click",
      target: firstPositionalArg(args),
      detail: command === "click" ? undefined : "double",
    };
  }
  if (command === "hover") {
    return {
      kind: "browser",
      action: "hover",
      target: firstPositionalArg(args),
    };
  }
  if (command === "upload") {
    const upload = agentBrowserUploadArgs(args);
    return {
      kind: "browser",
      action: "upload",
      target: upload.target,
      detail: upload.file,
    };
  }
  if (command === "download") {
    const target = firstPositionalArg(args);
    return {
      kind: "browser",
      action: "download",
      target,
      detail: target
        ? firstPositionalArg(args.slice(args.indexOf(target) + 1))
        : undefined,
    };
  }
  if (command === "fill" || command === "type" || command === "select") {
    return {
      kind: "browser",
      action: "fill",
      target: firstPositionalArg(args),
      detail: command,
    };
  }
  if (command === "press" || command === "keyboard") {
    return {
      kind: "browser",
      action: "press",
      target: firstPositionalArg(args),
      detail:
        command === "keyboard" ? firstPositionalArg(args.slice(1)) : undefined,
    };
  }
  if (command === "wait") {
    return {
      kind: "browser",
      action: "wait",
      target: browserWaitTarget(args),
    };
  }
  if (command === "get") {
    return {
      kind: "browser",
      action: "get",
      target: browserGetTarget(args),
    };
  }
  if (command === "scroll") {
    return {
      kind: "browser",
      action: "scroll",
      target: browserScrollTarget(args),
    };
  }
  if (command === "scrollintoview") {
    return {
      kind: "browser",
      action: "scroll",
      target: firstPositionalArg(args),
      detail: "into-view",
    };
  }
  if (command === "mouse" || command === "drag") {
    const subcommand = command === "mouse" ? args[0]?.toLowerCase() : "drag";
    const mouseArgs = command === "mouse" ? args.slice(1) : args;
    const target =
      subcommand === "move" && mouseArgs.length >= 2
        ? `${mouseArgs[0]},${mouseArgs[1]}`
        : firstPositionalArg(mouseArgs);
    return {
      kind: "browser",
      action: "mouse",
      target,
      detail: subcommand,
    };
  }
  if (command === "console") {
    return { kind: "browser", action: "console" };
  }
  if (command === "network") {
    const subcommand = args[0]?.toLowerCase();
    return {
      kind: "browser",
      action: "network",
      target:
        subcommand && !subcommand.startsWith("-") ? subcommand : undefined,
    };
  }
  if (command === "pages") return { kind: "browser", action: "pages" };
  if (command === "reload") return { kind: "browser", action: "reload" };
  if (command === "tab") {
    const detail = firstPositionalArg(args)?.toLowerCase();
    return {
      kind: "browser",
      action: "tabs",
      target: detail && detail !== "new" && detail !== "list" ? detail : undefined,
      detail,
    };
  }
  if (command === "session" && firstPositionalArg(args)?.toLowerCase() === "list") {
    return { kind: "browser", action: "sessions" };
  }
  if (command === "errors") return { kind: "browser", action: "errors" };
  if (command === "doctor") return { kind: "browser", action: "doctor" };
  if (command === "install") return { kind: "browser", action: "install" };
  if (command === "help") return { kind: "browser", action: "help" };
  if (command === "viewport") {
    return {
      kind: "browser",
      action: "emulate",
      target: args.slice(0, 2).filter(Boolean).join("x"),
    };
  }
  if (command === "addinitscript") {
    return {
      kind: "browser",
      action: "init-script",
      target: firstPositionalArg(args),
    };
  }
  if (command === "record" || command === "trace" || command === "profiler") {
    const detail = firstPositionalArg(args)?.toLowerCase();
    return {
      kind: "browser",
      action: command === "profiler" ? "profile" : command,
      detail,
      target: firstPositionalArg(args.slice(1)),
    };
  }
  if (
    command === "eval" ||
    command === "evaluate" ||
    command === "evaluate_script"
  ) {
    return { kind: "browser", action: "script" };
  }
  if (command === "set") {
    const target = args[0]?.toLowerCase();
    if (target === "viewport" || target === "device") {
      return {
        kind: "browser",
        action: "emulate",
        target:
          target === "viewport"
            ? args.slice(1, 3).filter(Boolean).join("x")
            : firstPositionalArg(args.slice(1)),
      };
    }
  }
  return undefined;
}

function summarizeAgentBrowserFind(
  args: string[],
): Extract<VisualCommandSummary, { kind: "browser" }> {
  const locator = args[0]?.toLowerCase() ?? "element";
  const actionIndex = args.findIndex(
    (arg, index) => index > 0 && /^(?:click|dblclick|doubleclick)$/.test(arg),
  );
  const locatorArgs = args.slice(1, actionIndex < 0 ? undefined : actionIndex);
  const name = valueAfterFlag(args, "--name");
  const value = locator === "role"
    ? `${locatorArgs[0] ?? "element"}${name ? ` "${name}"` : ""}`
    : `${locator} "${locatorArgs.filter((arg) => !arg.startsWith("-")).join(" ")}"`;
  if (actionIndex >= 0) {
    return {
      kind: "browser",
      action: "click",
      targetLabel: value,
      detail: args[actionIndex] === "click" ? undefined : "double",
    };
  }
  return { kind: "browser", action: "find", targetLabel: value };
}

function agentBrowserUploadArgs(args: string[]): {
  target?: string;
  file?: string;
} {
  const positional = args.filter(
    (arg) => arg && arg !== "--" && !arg.startsWith("-"),
  );
  const toIndex = positional.findIndex((arg) => arg.toLowerCase() === "to");
  if (toIndex > 0) {
    return {
      file: positional[toIndex - 1],
      target: positional[toIndex + 1],
    };
  }
  const target = positional.find((arg) => /^@?e?\d+(?:_\d+)?$/i.test(arg));
  const file =
    positional.find((arg) => arg !== target && looksLikeImagePath(arg)) ??
    positional.find((arg) => arg !== target);
  return { target, file };
}

const AGENT_BROWSER_OPTIONS_WITH_VALUE = new Set([
  "--namespace",
  "--session",
  "--session-name",
  "--profile",
  "--state",
  "--download-path",
  "--screenshot-dir",
  "--screenshot-format",
  "--screenshot-quality",
  "--selector",
  "--timeout",
  "--browser",
  "--user-data-dir",
  "--cdp",
  "--cdp-url",
  "--executable-path",
  "--extension",
  "--args",
  "--init-script",
]);

function agentBrowserTokenIndex(tokens: readonly string[]): number {
  for (let i = 0; i < tokens.length; i += 1) {
    const name = shellLauncherName(tokens[i] ?? "");
    if (name === "agent-browser") return i;
  }
  return -1;
}

function agentBrowserCommand(
  tokens: readonly string[],
): { command: string; args: string[] } | undefined {
  const browserIndex = agentBrowserTokenIndex(tokens);
  if (browserIndex < 0) return undefined;
  if (tokens.slice(browserIndex + 1).some((token) => token === "--help")) {
    return { command: "help", args: [] };
  }
  let i = browserIndex + 1;
  for (; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--") {
      i += 1;
      break;
    }
    if (!token.startsWith("-")) break;
    const option = token.split("=")[0]!;
    if (AGENT_BROWSER_OPTIONS_WITH_VALUE.has(option) && !token.includes("=")) {
      i += 1;
    }
  }
  const command = tokens[i]?.toLowerCase();
  if (!command) return undefined;
  return { command, args: tokens.slice(i + 1) };
}

function firstPositionalArg(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") return args[i + 1];
    if (!arg.startsWith("-")) return arg;
    if (
      AGENT_BROWSER_OPTIONS_WITH_VALUE.has(arg.split("=")[0]!) &&
      !arg.includes("=")
    ) {
      i += 1;
    }
  }
  return undefined;
}

function browserFlagDetail(args: readonly string[]): string | undefined {
  if (args.includes("-i") || args.includes("--interactive"))
    return "interactive";
  if (args.includes("--full")) return "full page";
  if (args.includes("--annotate")) return "annotated";
  return undefined;
}

function browserWaitTarget(args: readonly string[]): string | undefined {
  if (args.length === 0) return undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--load" && args[i + 1]) return `load ${args[i + 1]}`;
    if (arg === "--url" && args[i + 1]) return `URL ${args[i + 1]}`;
    if (arg === "--text" && args[i + 1]) return args[i + 1];
    if (arg === "--fn" && args[i + 1]) return "function";
    if (/^\d+$/.test(arg)) return formatMillisecondsAsSeconds(arg);
    if (!arg.startsWith("-")) return arg;
  }
  return undefined;
}

function browserGetTarget(args: readonly string[]): string | undefined {
  const subject = firstPositionalArg(args);
  if (!subject) return undefined;
  const subjectIndex = args.indexOf(subject);
  const target =
    subjectIndex >= 0
      ? firstPositionalArg(args.slice(subjectIndex + 1))
      : undefined;
  if (subject === "text" && target === "body") return "body text";
  if (subject === "cdp-url") return "CDP URL";
  if (target) return `${target} ${subject}`;
  return subject;
}

function browserScrollTarget(args: readonly string[]): string | undefined {
  const direction = firstPositionalArg(args);
  if (!direction) return undefined;
  const directionIndex = args.indexOf(direction);
  const amount =
    directionIndex >= 0
      ? firstPositionalArg(args.slice(directionIndex + 1))
      : undefined;
  return amount ? `${direction} ${amount}` : direction;
}

function formatMillisecondsAsSeconds(value: string): string {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return value;
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  return Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(1)}s`;
}

function formatSeconds(value: string): string {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return value;
  return Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(1)}s`;
}

function valueAfterFlag(
  tokens: readonly string[],
  flag: string,
): string | undefined {
  const index = tokens.indexOf(flag);
  const value = index >= 0 ? tokens[index + 1] : undefined;
  return value && !value.startsWith("-") ? value : undefined;
}

function cmakeFlagAssignmentsFromCommand(
  command: string,
): VisualToolConfigAssignment[] {
  const normalized = normalizeLaunchedCommand(command);
  const parts = splitShellCommandChain(normalized.command);
  const commands = parts.length > 0 ? parts : [normalized.command];
  const assignments: VisualToolConfigAssignment[] = [];
  for (const part of commands) {
    const next = normalizeLaunchedCommand(part);
    const tokens = shellTokens(next.command);
    if ((tokens[0] ?? "").split("/").pop()?.toLowerCase() !== "cmake") {
      continue;
    }
    assignments.push(...cmakeFlagAssignmentsFromTokens(tokens));
  }
  return assignments;
}

function cmakeFlagAssignmentsFromTokens(
  tokens: readonly string[],
): VisualToolConfigAssignment[] {
  const assignments: VisualToolConfigAssignment[] = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i] ?? "";
    if (token === "-S" || token === "-B" || token === "-G") {
      const value = tokens[i + 1];
      if (value && !value.startsWith("-")) {
        assignments.push({
          name:
            token === "-S" ? "SOURCE" : token === "-B" ? "BUILD" : "GENERATOR",
          value,
        });
        i += 1;
      }
      continue;
    }
    if (token === "-D") {
      const value = tokens[i + 1];
      if (value) {
        assignments.push(cmakeDefinitionAssignment(value));
        i += 1;
      }
      continue;
    }
    if (token.startsWith("-D") && token.length > 2) {
      assignments.push(cmakeDefinitionAssignment(token.slice(2)));
    }
  }
  return assignments;
}

function cmakeDefinitionAssignment(value: string): VisualToolConfigAssignment {
  const eq = value.indexOf("=");
  if (eq < 0) return { name: value, value: "ON" };
  return {
    name: value.slice(0, eq),
    value: value.slice(eq + 1),
  };
}

function summarizeRemove(tokens: string[]): VisualCommandSummary | undefined {
  const command = tokens[0]?.split("/").pop()?.toLowerCase();
  const targets = positionalPathTokens(
    tokens.slice(1),
    filesystemOptionsWithValue(command),
  );
  if (targets.length === 0) return undefined;
  const recursive = tokens.some((token) =>
    /^(?:-r|-R|-rf|-fr|--recursive|-recurse)$/i.test(token),
  );
  return {
    kind: "filesystem",
    action: "delete",
    targetKind: recursive || command === "rmdir" ? "folder" : "path",
    targets,
  };
}

function summarizeCreate(tokens: string[]): VisualCommandSummary | undefined {
  const command = tokens[0]?.split("/").pop()?.toLowerCase();
  const itemType = powershellOptionValue(tokens, "-itemtype")?.toLowerCase();
  const targetKind =
    command === "mkdir" || command === "md" || itemType === "directory"
      ? "folder"
      : command === "touch" || itemType === "file"
        ? "file"
        : "path";
  const targets = positionalPathTokens(
    tokens.slice(1),
    filesystemOptionsWithValue(command),
  );
  if (targets.length === 0) return undefined;
  return {
    kind: "filesystem",
    action: "create",
    targetKind,
    targets,
  };
}

function summarizeCopyMove(tokens: string[]): VisualCommandSummary | undefined {
  const command = tokens[0]?.split("/").pop()?.toLowerCase();
  const action =
    command === "mv" || command === "move" || command === "move-item"
      ? "move"
      : "copy";
  const targets = positionalPathTokens(
    tokens.slice(1),
    filesystemOptionsWithValue(command),
  );
  const targetDirectory =
    valueAfterFlag(tokens, "-t") ??
    valueAfterFlag(tokens, "--target-directory") ??
    tokens
      .find((token) => token.startsWith("--target-directory="))
      ?.slice("--target-directory=".length);
  if (targetDirectory) targets.push(targetDirectory);
  if (targets.length < 2) return undefined;
  return {
    kind: "filesystem",
    action,
    targetKind: "file",
    targets,
  };
}

function filesystemOptionsWithValue(command: string | undefined): Set<string> {
  const options = powershellOptionsWithValue();
  if (command === "mkdir" || command === "md") {
    options.add("-m");
    options.add("--mode");
  }
  if (command === "touch") {
    for (const option of [
      "-d",
      "--date",
      "-r",
      "--reference",
      "-t",
      "--time",
    ]) {
      options.add(option);
    }
  }
  if (
    command === "cp" ||
    command === "copy" ||
    command === "mv" ||
    command === "move"
  ) {
    options.add("-S");
    options.add("--suffix");
    options.add("-t");
    options.add("--target-directory");
  }
  return options;
}

function powershellOptionsWithValue(): Set<string> {
  return new Set([
    "-erroraction",
    "-filter",
    "-include",
    "-exclude",
    "-credential",
    "-itemtype",
    "-type",
    "-value",
    "-name",
    "-path",
    "-literalpath",
    "-destination",
  ]);
}

function powershellOptionValue(
  tokens: string[],
  optionName: string,
): string | undefined {
  const lower = optionName.toLowerCase();
  for (let index = 1; index < tokens.length - 1; index += 1) {
    if (tokens[index]!.toLowerCase() === lower) return tokens[index + 1];
  }
  return undefined;
}

function positionalPathTokens(
  tokens: string[],
  optionsWithValue: Set<string>,
): string[] {
  const targets: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const lower = token.toLowerCase();
    if (token === "--") continue;
    if (token === "|" || token === ">" || token === "2>") break;
    if (token.startsWith("-")) {
      if (
        (lower === "-path" || lower === "-literalpath") &&
        tokens[index + 1]
      ) {
        targets.push(tokens[index + 1]!);
        index += 1;
        continue;
      }
      if (
        !token.includes("=") &&
        (optionsWithValue.has(token) || optionsWithValue.has(lower))
      ) {
        index += 1;
      }
      continue;
    }
    targets.push(token);
  }
  return targets;
}

function summarizePipeCommand(
  command: string,
): VisualCommandSummary | undefined {
  return (
    summarizeContainerCheck(command) ??
    summarizePipeRead(command) ??
    summarizePipeJsonQuery(command) ??
    summarizePipeCount(command) ??
    summarizePipeTextProcess(command) ??
    summarizePipeSearch(command)
  );
}

function summarizePipeRead(
  command: string,
): Extract<VisualCommandSummary, { kind: "read" | "logs" }> | undefined {
  const parts = splitShellPipeline(command);
  if (parts.length !== 2) return undefined;
  const left = shellTokens(parts[0]!);
  const right = shellTokens(parts[1]!);
  const leftName = left[0]?.split("/").pop();
  const rightName = right[0]?.split("/").pop();
  if (leftName === "cat" && (rightName === "head" || rightName === "tail")) {
    const delimiter = left[1] === "--";
    const paths = left.slice(delimiter ? 2 : 1);
    const path = paths[0];
    if (paths.length !== 1 || !path || path === "-" || /[<>|]/.test(path) ||
        (!delimiter && path.startsWith("-"))) return undefined;
    const window = fileReadWindow(right);
    if (!window || window.paths.length) return undefined;
    if (rightName === "head") return summarizeHeadRead({ ...window, paths });
    if (window.unit === "lines") return { kind: "logs", targets: paths, tailLines: window.count };
    return undefined;
  }
  if (leftName === "tail" && rightName === "cut") {
    const columns = /^(?:-c\s*|--characters=)1-([1-9]\d*)$/.exec(right.slice(1).join(" "));
    const columnLimit = Number(columns?.[1]);
    const window = fileReadWindow(left);
    if (Number.isSafeInteger(columnLimit) && window?.paths.length && window.unit === "lines") {
      return { kind: "logs", targets: window.paths, tailLines: window.count, columnLimit };
    }
  }
  if (leftName !== "nl" || rightName !== "sed") return undefined;
  const path = left.slice(1).find((token) => !token.startsWith("-"));
  if (!path) return undefined;
  const sed = summarizeSedRanges(right);
  if (!sed) return undefined;
  return {
    kind: "read",
    targets: sed.ranges.map((range) => `${path}${sedRangeSuffix(range)}`),
  };
}

function summarizePipeSearch(
  command: string,
): VisualCommandSummary | undefined {
  const parts = splitShellPipeline(command);
  if (parts.length < 2) return undefined;
  const left = shellTokens(parts[0]!, undefined, true);
  if (isSearchCommandName(left[0])) {
    return summarizeFileSearch(left) ?? summarizeSearch(left);
  }
  const searchIndex = parts.findIndex((part, index) => {
    if (index === 0) return false;
    return isSearchCommandName(shellTokens(part)[0]);
  });
  if (searchIndex < 1) return undefined;
  const summary = summarizeSearch(
    shellTokens(parts[searchIndex]!, undefined, true),
  );
  if (summary?.kind !== "search") return undefined;
  const source = agentBrowserHelpSource(shellTokens(parts[0]!));
  if (!source) return undefined;
  return { ...summary, paths: [], source };
}

function agentBrowserHelpSource(tokens: string[]): string | undefined {
  if (agentBrowserTokenIndex(tokens) < 0) return undefined;
  const browserCommand = agentBrowserCommand(tokens);
  if (browserCommand?.command === "skills") {
    const getIndex = browserCommand.args.indexOf("get");
    const skill = getIndex >= 0 ? browserCommand.args[getIndex + 1] : undefined;
    return skill ? `agent-browser ${skill} skill` : "agent-browser skills";
  }
  if (
    tokens.some(
      (token) =>
        token === "--help" ||
        token === "-h" ||
        token.toLowerCase() === "help",
    )
  ) {
    return "agent-browser help";
  }
  return undefined;
}

function isSearchCommandName(command: string | undefined): boolean {
  if (!command) return false;
  const name = shellLauncherName(command);
  return (
    name === "rg" ||
    name === "ripgrep" ||
    name === "grep" ||
    name === "egrep" ||
    name === "fgrep"
  );
}

function summarizePipeJsonQuery(
  command: string,
): Extract<VisualCommandSummary, { kind: "json-query" }> | undefined {
  const parts = splitShellPipeline(command);
  if (parts.length < 2) return undefined;
  const query = summarizeJq(shellTokens(parts.at(-1)!));
  if (!query) return undefined;
  const leftSummary = summarizeShellCommand(parts.slice(0, -1).join(" | "));
  if (leftSummary?.kind === "read") {
    return { ...query, targets: leftSummary.targets };
  }
  if (leftSummary?.kind === "fetch") {
    return { ...query, source: leftSummary.url };
  }
  return query.targets.length > 0 ? query : undefined;
}

function summarizePipeCount(
  command: string,
): Extract<VisualCommandSummary, { kind: "count" }> | undefined {
  const parts = splitShellPipeline(command);
  if (parts.length < 2) return undefined;
  const count = summarizeWc(shellTokens(parts.at(-1)!));
  if (!count) return undefined;
  if (count.targets.length > 0) return count;
  const leftSummary = summarizeShellCommand(parts.slice(0, -1).join(" | "));
  if (leftSummary?.kind === "read") {
    return { ...count, targets: leftSummary.targets };
  }
  if (leftSummary?.kind === "find") {
    return { ...count, metric: "items", targets: [leftSummary.root] };
  }
  if (leftSummary?.kind === "git" && leftSummary.action === "ls-files") {
    return { ...count, metric: "items", targets: leftSummary.targets };
  }
  return count;
}

function summarizePipeSize(
  command: string,
): Extract<VisualCommandSummary, { kind: "size" }> | undefined {
  const parts = splitShellPipeline(command);
  if (parts.length < 2) return undefined;
  const size = summarizeDu(shellTokens(parts[0]!));
  return size?.targets.length ? size : undefined;
}

function summarizePipeTextProcess(
  command: string,
): Extract<VisualCommandSummary, { kind: "text-process" }> | undefined {
  const parts = splitShellPipeline(command);
  if (parts.length < 2) return undefined;
  const textProcess = summarizeAwk(shellTokens(parts.at(-1)!));
  if (!textProcess) return undefined;
  const leftSummary = summarizeShellCommand(parts.slice(0, -1).join(" | "));
  if (!leftSummary) return textProcess;
  const targets = summaryTargetsForPipeSource(leftSummary);
  if (targets.length > 0) return { ...textProcess, targets };
  if (leftSummary.kind === "fetch") {
    return { ...textProcess, source: leftSummary.url };
  }
  return textProcess;
}

function summaryTargetsForPipeSource(summary: VisualCommandSummary): string[] {
  if (summary.kind === "read" || summary.kind === "logs")
    return summary.targets;
  if (summary.kind === "search") return summary.paths;
  if (summary.kind === "find") return [summary.root];
  if (summary.kind === "git") return summary.targets;
  if (summary.kind === "json-query" || summary.kind === "count") {
    return summary.targets;
  }
  return [];
}

function splitShellPipeline(command: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let parenDepth = 0;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    if (parenDepth > 0) continue;
    if (ch === "|" && command[i - 1] !== "|" && command[i + 1] !== "|") {
      const part = command.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    }
  }
  const tail = command.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

type SedLineRange = { start: string; end?: string };

function parseSedRangeScript(script: string): SedLineRange[] | undefined {
  const clauses = script
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  if (clauses.length === 0) return undefined;
  const ranges: SedLineRange[] = [];
  for (const clause of clauses) {
    const match = clause.match(/^(\d+)(?:,(\d+))?p$/);
    if (!match) return undefined;
    ranges.push({ start: match[1]!, end: match[2] });
  }
  return ranges;
}

function summarizeSedRanges(
  tokens: string[],
): { ranges: SedLineRange[]; tokenIndex: number } | undefined {
  for (let i = 1; i < tokens.length; i += 1) {
    const ranges = parseSedRangeScript(tokens[i]!);
    if (ranges) return { ranges, tokenIndex: i };
  }
  return undefined;
}

function sedRangeSuffix(range: SedLineRange): string {
  return range.end ? `:${range.start}-${range.end}` : `:${range.start}`;
}

function summarizeSedRead(tokens: string[]): VisualCommandSummary | undefined {
  const sed = summarizeSedRanges(tokens);
  const path = sed
    ? tokens
        .slice(sed.tokenIndex + 1)
        .find((candidate) => !candidate.startsWith("-"))
    : undefined;
  if (!sed || !path) return undefined;
  return {
    kind: "read",
    targets: sed.ranges.map((range) => `${path}${sedRangeSuffix(range)}`),
  };
}

function summarizeCatRead(tokens: string[]): VisualCommandSummary | undefined {
  const paths = tokens
    .slice(1)
    .filter((token) => !token.startsWith("-") && !/[|<>]/.test(token));
  if (paths.length === 0) return undefined;
  return { kind: "read", targets: paths };
}

function summarizeGetContentRead(
  tokens: string[],
): VisualCommandSummary | undefined {
  const optionsWithValue = new Set([
    ...powershellOptionsWithValue(),
    "-totalcount",
    "-tail",
    "-readcount",
    "-encoding",
    "-delimiter",
    "-stream",
    "-replace",
  ]);
  const targets = positionalPathTokens(tokens.slice(1), optionsWithValue)
    .map(cleanPowerShellBoundaryToken)
    .filter((token) => token && !/[|<>]/.test(token) && !token.startsWith("-"));
  if (targets.length === 0) return undefined;
  const totalCount = powershellOptionValue(tokens, "-totalcount");
  return {
    kind: "read",
    targets: targets.map((target) =>
      totalCount && /^\d+$/.test(totalCount)
        ? `${target}:1-${totalCount}`
        : target,
    ),
  };
}

function summarizeSearch(tokens: string[]): VisualCommandSummary | undefined {
  let pattern: string | undefined;
  const paths: string[] = [];
  const command = shellLauncherName(tokens[0] ?? "");
  const optionsWithValue =
    command === "grep"
      ? new Set([
          "-A",
          "-B",
          "-C",
          "-D",
          "-d",
          "-e",
          "-f",
          "-m",
          "--after-context",
          "--before-context",
          "--context",
          "--devices",
          "--directories",
          "--exclude",
          "--exclude-dir",
          "--exclude-from",
          "--file",
          "--include",
          "--label",
          "--max-count",
          "--regexp",
        ])
      : new Set([
          "-A",
          "-B",
          "-C",
          "-e",
          "-f",
          "-g",
          "-j",
          "-m",
          "-r",
          "-t",
          "-T",
          "--after-context",
          "--before-context",
          "--color",
          "--colors",
          "--context",
          "--context-separator",
          "--dfa-size-limit",
          "--encoding",
          "--engine",
          "--file",
          "--glob",
          "--hostname-bin",
          "--iglob",
          "--ignore-file",
          "--max-columns",
          "--max-count",
          "--max-depth",
          "--max-filesize",
          "--path-separator",
          "--pre",
          "--pre-glob",
          "--regex-size-limit",
          "--regexp",
          "--replace",
          "--sort",
          "--sortr",
          "--threads",
          "--type",
          "--type-add",
          "--type-clear",
          "--type-not",
        ]);
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--") continue;
    if (optionsWithValue.has(token)) {
      const value = tokens[i + 1];
      if ((token === "-e" || token === "--regexp") && value) {
        pattern = value;
      }
      i += 1;
      continue;
    }
    if (token.startsWith("-")) continue;
    if (!pattern) {
      pattern = token;
    } else {
      paths.push(token);
    }
  }
  if (!pattern) return undefined;
  return { kind: "search", pattern, paths };
}

function summarizeFileSearch(tokens: string[]): VisualCommandSummary | undefined {
  if (!tokens.slice(1).includes("--files")) return undefined;
  const patterns: string[] = [];
  const roots: string[] = [];
  const optionsWithValue = new Set([
    "-g",
    "--glob",
    "-t",
    "--type",
    "-T",
    "--type-not",
    "--iglob",
    "--ignore-file",
    "--max-depth",
    "--max-filesize",
    "--path-separator",
    "--threads",
    "--sort",
    "--sortr",
    "-j",
  ]);
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--files" || token === "--") continue;
    if (token === "-g" || token === "--glob") {
      if (tokens[index + 1]) patterns.push(tokens[index + 1]!);
      index += 1;
      continue;
    }
    if (token.startsWith("--glob=")) {
      patterns.push(token.slice("--glob=".length));
      continue;
    }
    if (token.startsWith("-g") && token.length > 2) {
      patterns.push(token.slice(2));
      continue;
    }
    if (token.startsWith("-")) {
      if (!token.includes("=") && optionsWithValue.has(token)) index += 1;
      continue;
    }
    roots.push(token);
  }
  return { kind: "find", root: roots[0] ?? ".", patterns };
}

function summarizeFind(tokens: string[]): VisualCommandSummary | undefined {
  const root = tokens.slice(1).find((token) => !token.startsWith("-"));
  if (!root) return undefined;
  const patterns: string[] = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if ((token === "-name" || token === "-iname") && tokens[i + 1]) {
      patterns.push(tokens[i + 1]!);
      i += 1;
    }
  }
  return { kind: "find", root, patterns };
}

function summarizeLs(tokens: string[]): VisualCommandSummary | undefined {
  if (!lsRequestsDetails(tokens)) return undefined;
  const targets = positionalPathTokens(
    tokens.slice(1),
    lsOptionsWithValue(),
  ).filter(
    (target) =>
      !/[<>]/.test(target) &&
      target !== "/dev/null" &&
      target.toUpperCase() !== "NUL",
  );
  if (targets.length === 0) {
    return { kind: "find", root: ".", patterns: [] };
  }
  if (targets.length === 1 && (targets[0] === "." || targets[0] === "./")) {
    return { kind: "find", root: ".", patterns: [] };
  }
  return { kind: "read", targets };
}

function lsOptionsWithValue(): Set<string> {
  return new Set([
    "-D",
    "-w",
    "--block-size",
    "--format",
    "--hide",
    "--ignore",
    "--indicator-style",
    "--quoting-style",
    "--sort",
    "--tabsize",
    "--time",
    "--time-style",
    "--width",
  ]);
}

function summarizeGetPsDrive(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "drive-check" }> | undefined {
  const provider = powershellOptionValue(tokens, "-psprovider")?.toLowerCase();
  if (provider && provider !== "filesystem") return undefined;
  return { kind: "drive-check" };
}

function summarizeWsl(
  tokens: string[],
): Extract<VisualCommandSummary, { kind: "wsl" }> | undefined {
  if (tokens.some((token) => token === "--list" || token === "-l")) {
    return { kind: "wsl", action: "list" };
  }
  const installIndex = tokens.indexOf("--install");
  if (installIndex >= 0) {
    return {
      kind: "wsl",
      action: "install",
      distribution: valueAfterFlag(tokens, "-d") ?? valueAfterFlag(tokens, "--distribution"),
      installLocation: valueAfterFlag(tokens, "--location"),
    };
  }
  const importIndex = tokens.indexOf("--import");
  if (importIndex >= 0) {
    return {
      kind: "wsl",
      action: "import",
      distribution: tokens[importIndex + 1],
      installLocation: tokens[importIndex + 2],
      archive: tokens[importIndex + 3],
    };
  }
  return undefined;
}

function summarizeGetChildItem(
  tokens: string[],
): VisualCommandSummary | undefined {
  const recursive = tokens.some((token) =>
    /^(?:-recurse|-recursive)$/i.test(token),
  );
  const wantsDirectories = tokens.some((token) =>
    /(?:^|\s)(?:-directory|-dir|-ad)(?:\s|$)/i.test(token),
  );
  const targets = positionalPathTokens(
    tokens.slice(1),
    powershellOptionsWithValue(),
  )
    .flatMap(splitPowerShellPathList)
    .filter(
      (target) => target && !/[|<>]/.test(target) && !target.startsWith("-"),
    );
  if (targets.length === 0) {
    return wantsDirectories || !recursive
      ? { kind: "directory", targets: ["."] }
      : undefined;
  }
  if (wantsDirectories || targets.every(looksLikeDirectoryTarget)) {
    return { kind: "directory", targets };
  }
  return { kind: "read", targets };
}

function splitPowerShellPathList(token: string): string[] {
  return token.split(",").map(cleanPowerShellPathToken).filter(Boolean);
}

function cleanPowerShellPathToken(token: string): string {
  return cleanPowerShellBoundaryToken(token)
    .replace(/\s+-[A-Za-z][\s\S]*$/, "")
    .trim();
}

function looksLikeDirectoryTarget(target: string): boolean {
  return (
    target === "." ||
    target === "./" ||
    target === ".\\" ||
    target.endsWith("/") ||
    target.endsWith("\\") ||
    /^[A-Za-z]:[\\/]?$/.test(target)
  );
}

function summarizeProcessCheck(
  command: string,
): VisualCommandSummary | undefined {
  const powershellProcess = summarizePowerShellProcessCheck(command);
  if (powershellProcess) return powershellProcess;
  const tokens = shellTokens(command);
  const name = tokens[0]?.split("/").pop()?.toLowerCase();
  if (name === "pgrep") {
    const pattern = positionalPathTokens(
      tokens.slice(1),
      new Set([
        "-d",
        "--delimiter",
        "-g",
        "--pgroup",
        "-G",
        "--group",
        "-P",
        "--parent",
        "-s",
        "--session",
        "--signal",
        "-t",
        "--terminal",
        "-u",
        "--euid",
        "-U",
        "--uid",
      ]),
    ).find((token) => token !== "||");
    return { kind: "process-check", pattern };
  }
  if (name !== "ps") return undefined;
  const pipeIndex = tokens.findIndex((token) => token === "|");
  if (pipeIndex < 0) return { kind: "process-check" };
  const filter = tokens[pipeIndex + 1]?.split("/").pop()?.toLowerCase();
  if (filter !== "rg" && filter !== "grep") return { kind: "process-check" };
  const search = summarizeSearch(tokens.slice(pipeIndex + 1));
  const pattern = search?.kind === "search" ? search.pattern : undefined;
  return { kind: "process-check", pattern };
}

function summarizePowerShellProcessCheck(
  command: string,
): Extract<VisualCommandSummary, { kind: "process-check" }> | undefined {
  const parts = splitShellPipeline(command);
  const first = shellTokens(parts[0] ?? command).map(
    cleanPowerShellBoundaryToken,
  );
  const name = first[0]?.split("/").pop()?.toLowerCase();
  if (name === "get-process" || name === "gps") {
    return {
      kind: "process-check",
      pids: powershellProcessIds(first),
    };
  }
  if (
    name === "get-ciminstance" ||
    name === "gcim" ||
    name === "get-wmiobject" ||
    name === "gwmi"
  ) {
    const className = first
      .slice(1)
      .find((token) => token && !token.startsWith("-"));
    if (!className || !/^win32_process$/i.test(className)) return undefined;
    return {
      kind: "process-check",
      pattern: powershellProcessPattern(command),
    };
  }
  return undefined;
}

function powershellProcessIds(tokens: string[]): string[] | undefined {
  const ids = new Set<string>();
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const lower = token.toLowerCase();
    if (lower === "-id" || lower === "-pid") {
      const value = tokens[index + 1];
      if (value) {
        for (const part of value.split(",")) {
          if (/^\d+$/.test(part)) ids.add(part);
        }
        index += 1;
      }
      continue;
    }
    const inline = token.match(/^-(?:id|pid):?(\d+(?:,\d+)*)$/i);
    if (inline) {
      for (const part of inline[1]!.split(",")) ids.add(part);
    }
  }
  return ids.size > 0 ? [...ids] : undefined;
}

function powershellProcessPattern(command: string): string | undefined {
  const like = command.match(/-like\s+["']?\*?([^*"'\s)]+)\*?["']?/i)?.[1];
  if (like) return like;
  const match = command.match(
    /\b(?:rg|grep)\b\s+(?:-[A-Za-z]+\s+)*["']?([^"'\s|)]+)/i,
  );
  return match?.[1];
}

function summarizeContainerCheck(
  command: string,
): Extract<VisualCommandSummary, { kind: "container-check" }> | undefined {
  const parts = splitShellPipeline(command);
  const left = shellTokens(parts[0] ?? command);
  if (!isDockerContainerList(left)) return undefined;
  const filter = parts.length > 1 ? shellTokens(parts[1]!) : [];
  const filterName = filter[0]?.split("/").pop()?.toLowerCase();
  if (filterName !== "rg" && filterName !== "grep") {
    return { kind: "container-check" };
  }
  const search = summarizeSearch(filter);
  const pattern = search?.kind === "search" ? search.pattern : undefined;
  return { kind: "container-check", pattern };
}

function isDockerContainerList(tokens: string[]): boolean {
  const command = shellLauncherName(tokens[0] ?? "");
  if (command !== "docker") return false;
  const first = tokens[1]?.toLowerCase();
  if (first === "ps") return true;
  return first === "container" && tokens[2]?.toLowerCase() === "ls";
}

function commandSummaryParts(
  summary: VisualCommandSummary,
  context?: VisualToolPreviewContext,
): VisualToolPreviewPart[] {
  if (summary.kind === "read") {
    const parts = readPreviewParts(summary.targets);
    if (summary.firstBytes) parts.push({ kind: "text", text: ` first ${summary.firstBytes} bytes` });
    return parts;
  }
  if (summary.kind === "directory") {
    return directoryPreviewParts(summary.targets);
  }
  if (summary.kind === "logs") {
    return [
      { kind: "text", text: "Read logs " },
      ...interspersePathParts(summary.targets),
      ...(summary.tailLines
        ? [{ kind: "text" as const, text: ` last ${summary.tailLines}` }]
        : []),
      ...(summary.columnLimit
        ? [{ kind: "text" as const, text: ` · first ${summary.columnLimit} columns` }]
        : []),
    ];
  }
  if (summary.kind === "search") {
    return searchPreviewParts(summary.pattern, summary.paths, summary.source);
  }
  if (summary.kind === "batch-files") {
    return batchFilePreviewParts(summary);
  }
  if (summary.kind === "count") {
    return countPreviewParts(summary);
  }
  if (summary.kind === "size") {
    return sizePreviewParts(summary.targets);
  }
  if (summary.kind === "json-query") {
    return jsonQueryPreviewParts(summary);
  }
  if (summary.kind === "text-process") {
    return textProcessPreviewParts(summary);
  }
  if (summary.kind === "script-file") {
    const parts: VisualToolPreviewPart[] = [
      { kind: "text", text: `Run ${summary.language} script ` },
      ...interspersePathParts([summary.script]),
    ];
    let plainArgs = "";
    const flushPlainArgs = () => {
      if (!plainArgs) return;
      parts.push({ kind: "text", text: plainArgs });
      plainArgs = "";
    };
    for (const arg of summary.args) {
      if (!looksLikePathToken(arg)) {
        plainArgs += ` ${arg}`;
        continue;
      }
      flushPlainArgs();
      parts.push({ kind: "text", text: " " });
      parts.push(...interspersePathParts([arg]));
    }
    flushPlainArgs();
    return parts;
  }
  if (summary.kind === "process-check") {
    if (summary.pids?.length) {
      const label =
        summary.pids.length === 1 ? "Check process" : "Check processes";
      return [
        {
          kind: "text",
          text: `${label} ${summary.pids.join(", ")}`,
        },
      ];
    }
    return [
      {
        kind: "text",
        text: summary.pattern
          ? `Check processes for "${readableSearchPattern(summary.pattern)}"`
          : "Check processes",
      },
    ];
  }
  if (summary.kind === "container-check") {
    return [
      {
        kind: "text",
        text: summary.pattern
          ? `Check containers for "${readableSearchPattern(summary.pattern)}"`
          : "Check containers",
      },
    ];
  }
  if (summary.kind === "process-end") {
    const label = summary.pids.length === 1 ? "Stop process" : "Stop processes";
    return [{ kind: "text", text: `${label} ${summary.pids.join(", ")}` }];
  }
  if (summary.kind === "system-info") {
    if (summary.action === "host") {
      return [{ kind: "text", text: "Check host name" }];
    }
    if (summary.action === "kernel") {
      return [{ kind: "text", text: "Check system info" }];
    }
    return [{ kind: "text", text: "Check GPU info" }];
  }
  if (summary.kind === "umask") {
    const text = summary.mask
      ? `Set default file permissions (umask ${summary.mask})`
      : "Check default file permissions";
    return [{ kind: "text", text }];
  }
  if (summary.kind === "system-probe") {
    if (summary.action === "find-command") {
      return [{ kind: "text", text: systemProbeLabel(summary) }];
    }
    const prefix =
      summary.action === "disk-space"
        ? "Check disk space "
        : summary.action === "file-metadata"
          ? "Check file metadata "
          : summary.action === "file-type"
            ? "Identify file "
            : summary.action === "resolve-link"
              ? "Resolve link "
              : "Checksum ";
    return [{ kind: "text", text: prefix }, ...interspersePathParts(summary.targets)];
  }
  if (summary.kind === "drive-check") {
    return [{ kind: "text", text: "Check Windows drives" }];
  }
  if (summary.kind === "wsl") {
    if (summary.action === "list") {
      return [{ kind: "text", text: "List WSL distributions" }];
    }
    const action = summary.action === "install" ? "Install" : "Import";
    return [
      {
        kind: "text",
        text: `${action} WSL distribution${summary.distribution ? ` ${summary.distribution}` : ""}`,
      },
      ...(summary.installLocation
        ? [
            { kind: "text" as const, text: " to " },
            ...interspersePathParts([summary.installLocation]),
          ]
        : []),
      ...(summary.archive
        ? [
            { kind: "text" as const, text: " from " },
            ...interspersePathParts([summary.archive]),
          ]
        : []),
    ];
  }
  if (summary.kind === "port-check") {
    const label = summary.ports.length === 1 ? "Check port" : "Check ports";
    return [{ kind: "text", text: `${label} ${summary.ports.join(", ")}` }];
  }
  if (summary.kind === "ssh-tunnel") {
    if (summary.count && summary.count > 1) {
      return [
        {
          kind: "text",
          text: `Open ${summary.count} tunnels to ${summary.host ?? "SSH host"}`,
        },
      ];
    }
    return [
      {
        kind: "text",
        text: `Open tunnel ${summary.local} -> ${summary.remote}`,
      },
    ];
  }
  if (summary.kind === "remote-transfer") {
    return [
      {
        kind: "text",
        text: summary.action === "upload" ? "Upload " : "Download ",
      },
      ...interspersePathParts([summary.local]),
      { kind: "text", text: " " },
      { kind: "text", text: summary.action === "upload" ? "to " : "from " },
      { kind: "text", text: `${summary.host}:` },
      ...interspersePathParts([summary.remotePath]),
    ];
  }
  if (summary.kind === "package") {
    if (summary.action === "version") {
      return [{ kind: "text", text: `Check ${summary.manager} version` }];
    }
    if (summary.action === "inspect") {
      return [
        {
          kind: "text",
          text: `Inspect npm package${summary.targets[0] ? ` ${summary.targets[0]}` : ""}`,
        },
      ];
    }
    if (summary.action === "install") {
      return [
        {
          kind: "text",
          text: summary.targets.length
            ? `Install npm package${summary.targets.length === 1 ? "" : "s"} ${summary.targets.join(", ")}`
            : "Install npm dependencies",
        },
      ];
    }
    if (
      summary.manager === "npx" &&
      summary.targets[0] === "playwright" &&
      summary.targets[1] === "install"
    ) {
      return [
        {
          kind: "text",
          text: `Install Playwright browser${summary.targets[2] ? ` ${summary.targets[2]}` : ""}`,
        },
      ];
    }
    if (summary.manager === "npm" && summary.targets[0] === "run") {
      return [
        {
          kind: "text",
          text: `npm run${summary.targets.length > 1 ? ` ${summary.targets.slice(1).join(" ")}` : ""}`,
        },
      ];
    }
    return [
      {
        kind: "text",
        text: `Run ${summary.manager}${summary.targets.length ? ` ${summary.targets.join(" ")}` : ""}`,
      },
    ];
  }
  if (summary.kind === "runtime") {
    if (summary.action === "version") {
      return [{ kind: "text", text: `Check ${summary.runtime} version` }];
    }
    if (summary.action === "eval") {
      return [{ kind: "text", text: `Evaluate ${summary.runtime} expression` }];
    }
    if (summary.action === "check") {
      return [
        { kind: "text", text: `Check ${summary.runtime} syntax` },
        ...prefixedPathList(summary.targets),
      ];
    }
    if (summary.action === "help") {
      return [{ kind: "text", text: `Show ${summary.runtime} help` }];
    }
    return [
      {
        kind: "text",
        text: `Run Python module ${summary.targets[0] ?? ""}`.trim(),
      },
    ];
  }
  if (summary.kind === "docker") {
    const composeAction = summary.action.startsWith("compose:")
      ? summary.action.slice("compose:".length)
      : undefined;
    const action = composeAction === "config" ? "Validate" : "Run";
    const subject = composeAction
      ? `Docker Compose ${composeAction}`
      : `Docker ${summary.action}`;
    return [
      {
        kind: "text",
        text: `${action} ${subject}${summary.composeFile ? ` ${summary.composeFile}` : ""}${summary.targets.length ? ` ${summary.targets.join(" ")}` : ""}`,
      },
    ];
  }
  if (summary.kind === "cargo") {
    if (summary.action === "install") {
      return [
        {
          kind: "text",
          text: `Install Cargo package${summary.targets[0] ? ` ${summary.targets[0]}` : ""}`,
        },
      ];
    }
    return [
      {
        kind: "text",
        text: `Run Cargo ${summary.action}${summary.targets.length ? ` ${summary.targets.join(" ")}` : ""}`,
      },
    ];
  }
  if (summary.kind === "screen-sessions") {
    return [{ kind: "text", text: "List screen sessions" }];
  }
  if (summary.kind === "session-manager") {
    return [{ kind: "text", text: "List tmux sessions" }];
  }
  if (summary.kind === "workflow") {
    return [{ kind: "text", text: summary.action }];
  }
  if (summary.kind === "listener-check") {
    return [
      {
        kind: "text",
        text: `Check listeners for ${summary.terms.join(", ")}`,
      },
    ];
  }
  if (summary.kind === "wait") {
    return [
      { kind: "text", text: `Wait for ${formatSeconds(summary.seconds)}` },
    ];
  }
  if (summary.kind === "wait-url") {
    return [
      { kind: "text", text: "Wait for " },
      {
        kind: "resource",
        resourceKind: "url",
        text: readableUrl(summary.url),
        target: summary.url,
      },
    ];
  }
  if (summary.kind === "database") {
    const parts: VisualToolPreviewPart[] = [
      { kind: "text", text: `Query ${summary.engine}` },
    ];
    if (summary.database) {
      parts.push({ kind: "text", text: " " });
      if (summary.engine === "SQLite" && looksLikePathToken(summary.database)) {
        parts.push(...interspersePathParts([summary.database]));
      } else {
        parts.push({ kind: "text", text: summary.database });
      }
    }
    if (summary.query) parts.push({ kind: "text", text: ` ${summary.query}` });
    return parts;
  }
  if (summary.kind === "browser") {
    return browserSummaryParts(summary, context);
  }
  if (summary.kind === "git") {
    return gitSummaryParts(summary);
  }
  if (summary.kind === "test") {
    return testSummaryParts(summary);
  }
  if (summary.kind === "fetch") {
    return [
      { kind: "text", text: "Fetch " },
      {
        kind: "resource",
        resourceKind: "url",
        text: readableUrl(summary.url),
        target: summary.url,
      },
      ...(summary.output
        ? [
            { kind: "text" as const, text: " to " },
            ...interspersePathParts([summary.output]),
          ]
        : []),
    ];
  }
  if (summary.kind === "image-transform") {
    return [
      { kind: "text", text: "Convert image " },
      ...interspersePathParts([summary.input]),
      { kind: "text", text: " -> " },
      ...interspersePathParts([summary.output]),
    ];
  }
  if (summary.kind === "cmake") {
    const parts: VisualToolPreviewPart[] = [
      {
        kind: "text",
        text: summary.action === "build" ? "Build CMake" : "Configure CMake",
      },
    ];
    if (summary.action === "configure" && summary.source) {
      parts.push({ kind: "text", text: " " });
      parts.push(...interspersePathParts([summary.source]));
    }
    if (summary.build) {
      parts.push({
        kind: "text",
        text: summary.action === "build" ? " " : " -> ",
      });
      parts.push(...interspersePathParts([summary.build]));
    }
    return parts;
  }
  if (summary.kind === "filesystem") {
    if (summary.action === "copy" || summary.action === "move") {
      const action = summary.action === "copy" ? "Copy" : "Move";
      const sources = summary.targets.slice(0, -1);
      const destination = summary.targets.at(-1);
      return [
        { kind: "text", text: `${action} ` },
        ...interspersePathParts(sources),
        ...(destination
          ? [
              { kind: "text" as const, text: " -> " },
              ...interspersePathParts([destination]),
            ]
          : []),
      ];
    }
    const action = summary.action === "create" ? "Create" : "Delete";
    return [
      { kind: "text", text: `${action} ${summary.targetKind} ` },
      ...interspersePathParts(summary.targets),
    ];
  }
  return findPreviewParts(summary);
}

function batchFilePreviewParts(
  summary: Extract<VisualCommandSummary, { kind: "batch-files" }>,
): VisualToolPreviewPart[] {
  const lowerTool = summary.tool.toLowerCase();
  const label =
    lowerTool === "usdchecker" || lowerTool === "usdchecker.py"
      ? "Check USD files "
      : `Run ${summary.tool} on `;
  return [
    { kind: "text", text: label },
    ...interspersePathParts(summary.targets),
  ];
}

function textProcessPreviewParts(
  summary: Extract<VisualCommandSummary, { kind: "text-process" }>,
): VisualToolPreviewPart[] {
  const parts: VisualToolPreviewPart[] = [
    { kind: "text", text: "Process text" },
  ];
  if (summary.targets.length > 0) {
    parts.push(
      { kind: "text", text: " in " },
      ...interspersePathParts(summary.targets),
    );
  } else if (summary.source) {
    parts.push({ kind: "text", text: ` from ${readableUrl(summary.source)}` });
  }
  const expression = compactAwkExpression(summary.expression);
  parts.push({
    kind: "text",
    text: expression ? ` with awk ${expression}` : " with awk",
  });
  return parts;
}

function compactAwkExpression(expression: string): string {
  return expression.replace(/\s+/g, " ").trim();
}

function countPreviewParts(
  summary: Extract<VisualCommandSummary, { kind: "count" }>,
): VisualToolPreviewPart[] {
  const metric =
    summary.metric === "lines"
      ? "lines"
      : summary.metric === "bytes"
        ? "bytes"
        : summary.metric === "words"
          ? "words"
          : summary.metric === "chars"
            ? "characters"
            : "items";
  if (summary.targets.length === 0) {
    return [{ kind: "text", text: `Count ${metric}` }];
  }
  return [
    { kind: "text", text: `Count ${metric} in ` },
    ...interspersePathParts(summary.targets),
  ];
}

function sizePreviewParts(targets: readonly string[]): VisualToolPreviewPart[] {
  if (targets.length === 0) return [{ kind: "text", text: "Check size" }];
  return [
    { kind: "text", text: "Check size of " },
    ...interspersePathParts(targets),
  ];
}

function jsonQueryPreviewParts(
  summary: Extract<VisualCommandSummary, { kind: "json-query" }>,
): VisualToolPreviewPart[] {
  const parts: VisualToolPreviewPart[] = [{ kind: "text", text: "Query JSON" }];
  if (summary.targets.length > 0) {
    parts.push(
      { kind: "text", text: " " },
      ...interspersePathParts(summary.targets),
    );
  } else if (summary.source) {
    parts.push({ kind: "text", text: ` ${readableUrl(summary.source)}` });
  }
  const filter = compactJsonQueryFilter(summary.filter);
  if (filter && filter !== ".")
    parts.push({ kind: "text", text: ` ${filter}` });
  return parts;
}

function compactJsonQueryFilter(filter: string): string {
  return filter.replace(/\s+/g, " ").trim();
}

function gitSummaryParts(
  summary: Extract<VisualCommandSummary, { kind: "git" }>,
): VisualToolPreviewPart[] {
  if (summary.revisions?.length) {
    const base = gitSummaryParts({ ...summary, revisions: undefined });
    return [...base, ...summary.revisions.flatMap((ref): VisualToolPreviewPart[] => [
      { kind: "text", text: " " }, { kind: "git-ref", text: ref, ref, operation: "diff" },
    ])];
  }
  if (["fetch", "push", "pull"].includes(summary.action)) {
    const [remote, ...refs] = summary.targets;
    const label = summary.action === "fetch" ? "Fetch git refs"
      : summary.action === "push" ? "Push changes" : "Pull changes";
    const parts: VisualToolPreviewPart[] = [
      { kind: "text", text: `${label}${remote ? ` ${remote}` : ""}` },
    ];
    for (const ref of refs) {
      const clean = ref.replace(/^[+^]/, "");
      const short = (value: string) => value.replace(/^refs\/(?:heads|remotes|tags)\//, "");
      const separator = clean.indexOf(":");
      const text = separator < 0
        ? short(clean)
        : `${short(clean.slice(0, separator)) || "(delete)"} → ${short(clean.slice(separator + 1)) || "(matching)"}`;
      parts.push(
        { kind: "text", text: " " },
        { kind: "git-ref", text: ref.startsWith("^") ? `exclude ${text}` : text, ref, operation: summary.action, remote },
      );
    }
    return parts;
  }
  if (summary.action === "status") {
    return [{ kind: "text", text: "Check git status" }];
  }
  if (summary.action === "remote") {
    return [{ kind: "text", text: "Check git remotes" }];
  }
  if (summary.action === "diff-check") {
    return [
      {
        kind: "text",
        text: `${summary.staged ? "Check staged" : "Check"} diff whitespace`,
      },
    ];
  }
  if (summary.action === "diff-stat") {
    return [
      {
        kind: "text",
        text: `${summary.staged ? "Review staged" : "Review"} diff stats${summary.targets.length ? " " : ""}`,
      },
      ...interspersePathParts(summary.targets, {
        diffKind: summary.staged ? "staged" : "workdir",
      }),
    ];
  }
  if (summary.action === "diff") {
    return [
      {
        kind: "text",
        text: `${summary.staged ? "Review staged diff" : "Review diff"}${summary.targets.length ? " " : ""}`,
      },
      ...interspersePathParts(summary.targets, {
        diffKind: summary.staged ? "staged" : "workdir",
      }),
    ];
  }
  if (summary.action === "show-file-search") {
    return [
      { kind: "text", text: "Search " },
      ...interspersePathParts(summary.targets),
      { kind: "text", text: ` from ${summary.rev ?? "git"} ` },
      {
        kind: "text",
        text: `for "${readableSearchPattern(summary.pattern ?? "")}"`,
      },
    ];
  }
  if (summary.action === "show-file") {
    return [
      { kind: "text", text: "Show " },
      ...interspersePathParts(summary.targets),
      { kind: "text", text: ` from ${summary.rev ?? "git"}` },
    ];
  }
  if (summary.action === "show") {
    return [
      {
        kind: "text",
        text: `Show ${summary.targets[0] ?? "HEAD"}`,
      },
    ];
  }
  if (summary.action === "ls-files") {
    return [
      { kind: "text", text: "List tracked files" },
      ...prefixedPathSuffixList(summary.targets, " in ", 2),
    ];
  }
  if (summary.action === "log") {
    return [{ kind: "text", text: "Show recent commits" }];
  }
  if (summary.action === "branch") {
    return [{ kind: "text", text: "Show current branch" }];
  }
  if (summary.action === "rev-parse") {
    return [{ kind: "text", text: "Show current commit" }];
  }
  if (summary.action === "rev-list-count") {
    return [
      {
        kind: "text",
        text: `Count commits${summary.targets.length ? ` ${summary.targets.join(", ")}` : ""}`,
      },
    ];
  }
  if (summary.action === "check-ignore") {
    return [
      { kind: "text", text: "Check git ignore" },
      ...prefixedPathList(summary.targets, " for "),
    ];
  }
  if (summary.action === "add") {
    return [
      { kind: "text", text: "Stage" },
      ...prefixedPathList(summary.targets),
    ];
  }
  if (summary.action === "commit") {
    return [{ kind: "text", text: "Commit changes" }];
  }
  if (summary.action === "clone") {
    const [source, destination] = summary.targets;
    return [
      { kind: "text", text: "Clone" },
      ...(source
        ? [{ kind: "text" as const, text: ` ${readableUrl(source)}` }]
        : []),
      ...(destination
        ? [
            { kind: "text" as const, text: " to " },
            ...interspersePathParts([destination]),
          ]
        : []),
    ];
  }
  if (summary.action === "grep") {
    return [
      { kind: "text", text: "Search git files" },
      {
        kind: "text",
        text: ` for "${readableSearchPattern(summary.pattern ?? "")}"`,
      },
      ...prefixedPathList(summary.targets, " in "),
    ];
  }
  const lessCommonLabels: Partial<Record<typeof summary.action, string>> = {
    restore: "Restore",
    checkout: "Check out",
    switch: "Switch branch",
    stash: "Manage stash",
    worktree: "Manage worktrees",
    fetch: "Fetch git refs",
    pull: "Pull changes",
    push: "Push changes",
    merge: "Merge",
    rebase: "Rebase",
    tag: "Manage tags",
    config: "Inspect git config",
    submodule: "Inspect git submodules",
    lfs: "Manage Git LFS",
    "symbolic-ref": "Inspect git symbolic ref",
    "cherry-pick": "Cherry-pick commit",
    "ls-tree": "Inspect git tree",
    "for-each-ref": "Inspect git refs",
    "ls-remote": "Inspect remote git refs",
  };
  const label = lessCommonLabels[summary.action];
  if (label) {
    if (summary.action === "config" || summary.action === "stash") {
      return [{ kind: "text", text: `${label}${summary.targets.length ? ` ${summary.targets.join(" ")}` : ""}` }];
    }
    if (["merge", "rebase", "switch", "cherry-pick", "tag", "symbolic-ref", "for-each-ref", "ls-tree", "ls-remote"].includes(summary.action)) {
      const [remote, ...refs] = summary.action === "ls-remote" ? summary.targets : [undefined, ...summary.targets];
      return [
        { kind: "text", text: `${label}${remote ? ` ${remote}` : ""}` },
        ...refs.flatMap((ref): VisualToolPreviewPart[] => ref ? [
          { kind: "text", text: " " }, { kind: "git-ref", text: ref, ref, operation: summary.action, ...(remote ? { remote } : {}) },
        ] : []),
      ];
    }
    return [
      { kind: "text", text: label },
      ...prefixedPathList(summary.targets),
    ];
  }
  return [];
}

function testSummaryParts(
  summary: Extract<VisualCommandSummary, { kind: "test" }>,
): VisualToolPreviewPart[] {
  const checkLabel =
    summary.runner === "TypeScript" && summary.check !== false
      ? "Run TypeScript check"
      : summary.runner === "Svelte"
        ? "Run Svelte check"
        : summary.runner === "Shell" && summary.check
          ? "Check shell syntax"
          : `Run ${summary.runner} tests`;
  return [
    { kind: "text", text: checkLabel },
    ...prefixedTestTargetList(summary.targets),
  ];
}

function prefixedTestTargetList(
  targets: readonly string[],
  prefix = " ",
): VisualToolPreviewPart[] {
  if (targets.length === 0) return [];
  const parts: VisualToolPreviewPart[] = [{ kind: "text", text: prefix }];
  targets.forEach((target, index) => {
    if (index > 0) parts.push({ kind: "text", text: ", " });
    if (looksLikePathTarget(target)) {
      parts.push(...interspersePathParts([target]));
    } else {
      parts.push({ kind: "text", text: target });
    }
  });
  return parts;
}

function browserSummaryParts(
  summary: Extract<VisualCommandSummary, { kind: "browser" }>,
  context?: VisualToolPreviewContext,
): VisualToolPreviewPart[] {
  if (summary.action === "open") {
    return [
      { kind: "text", text: "Open browser " },
      {
        kind: "text",
        text: summary.target ? readableUrl(summary.target) : "page",
      },
    ];
  }
  if (summary.action === "close") return textPreviewParts("Close browser");
  if (summary.action === "snapshot") {
    return textPreviewParts(
      summary.detail
        ? `Capture browser snapshot (${summary.detail})`
        : "Capture browser snapshot",
    );
  }
  if (summary.action === "screenshot") {
    const prefix = summary.detail
      ? `Capture browser screenshot (${summary.detail})`
      : "Capture browser screenshot";
    if (!summary.target) return textPreviewParts(prefix);
    return [
      { kind: "text", text: `${prefix} ` },
      ...interspersePathParts([summary.target]),
    ];
  }
  if (summary.action === "click") {
    const target = browserTargetLabel(summary, context);
    const targetKind = summary.targetLabel ? "" : " element";
    return textPreviewParts(
      `${summary.detail === "double" ? "Double-click" : "Click"} browser${targetKind}${
        target ? ` ${target}` : ""
      }`,
    );
  }
  if (summary.action === "hover") {
    const target = browserTargetLabel(summary, context);
    return textPreviewParts(
      target ? `Hover browser element ${target}` : "Hover browser element",
    );
  }
  if (summary.action === "find") {
    const target = browserTargetLabel(summary, context);
    return textPreviewParts(
      target ? `Find browser ${target}` : "Find browser element",
    );
  }
  if (summary.action === "upload") {
    const target = browserTargetLabel(summary, context);
    const parts: VisualToolPreviewPart[] = [
      { kind: "text", text: "Upload " },
      ...(summary.detail
        ? interspersePathParts([summary.detail])
        : textPreviewParts("file")),
    ];
    if (target) {
      parts.push({ kind: "text", text: ` to ${target}` });
    }
    return parts;
  }
  if (summary.action === "download") {
    const parts: VisualToolPreviewPart[] = [
      { kind: "text", text: "Download from browser" },
    ];
    if (summary.detail) {
      parts.push(
        { kind: "text", text: " to " },
        ...interspersePathParts([summary.detail]),
      );
    } else if (summary.target) {
      parts.push({ kind: "text", text: ` ${summary.target}` });
    }
    return parts;
  }
  if (summary.action === "fill") {
    const target = browserTargetLabel(summary, context);
    const verb =
      summary.detail === "type"
        ? "Type into"
        : summary.detail === "select"
          ? "Select in"
          : "Fill";
    return textPreviewParts(
      `${verb} browser element${target ? ` ${target}` : ""}`,
    );
  }
  if (summary.action === "press") {
    return textPreviewParts(
      `Press browser key${summary.target ? ` ${summary.target}` : ""}`,
    );
  }
  if (summary.action === "wait") {
    return textPreviewParts(
      summary.target
        ? `Wait for browser ${summary.target}`
        : "Wait for browser",
    );
  }
  if (summary.action === "get") {
    return textPreviewParts(
      summary.target ? `Read browser ${summary.target}` : "Read browser",
    );
  }
  if (summary.action === "scroll") {
    return textPreviewParts(
      summary.detail === "into-view" && summary.target
        ? `Scroll browser element ${summary.target} into view`
        : summary.target
          ? `Scroll browser ${summary.target}`
          : "Scroll browser",
    );
  }
  if (summary.action === "mouse") {
    if (summary.detail === "move") {
      return textPreviewParts(
        summary.target
          ? `Move browser mouse to ${summary.target}`
          : "Move browser mouse",
      );
    }
    if (summary.detail === "drag") {
      return textPreviewParts(
        summary.target
          ? `Drag browser element ${summary.target}`
          : "Drag browser element",
      );
    }
    return textPreviewParts(
      summary.detail
        ? `Use browser mouse ${summary.detail}${
            summary.target ? ` ${summary.target}` : ""
          }`
        : "Use browser mouse",
    );
  }
  if (summary.action === "console") {
    return textPreviewParts("Check console messages");
  }
  if (summary.action === "network") {
    return textPreviewParts(
      summary.target === "requests"
        ? "Check network requests"
        : summary.target
          ? `Check network ${summary.target}`
          : "Check network",
    );
  }
  if (summary.action === "pages") return textPreviewParts("List browser pages");
  if (summary.action === "reload") return textPreviewParts("Reload page");
  if (summary.action === "tabs") {
    if (summary.detail === "new") return textPreviewParts("Open browser tab");
    if (summary.detail === "list") return textPreviewParts("List browser tabs");
    return textPreviewParts(
      summary.target
        ? `Switch to browser tab ${summary.target}`
        : "Switch browser tab",
    );
  }
  if (summary.action === "sessions") {
    return textPreviewParts("List browser sessions");
  }
  if (summary.action === "errors") {
    return textPreviewParts("Check browser errors");
  }
  if (summary.action === "doctor") {
    return textPreviewParts("Check browser setup");
  }
  if (summary.action === "install") return textPreviewParts("Install browser");
  if (summary.action === "help") return textPreviewParts("Show agent-browser help");
  if (summary.action === "init-script") {
    return [
      { kind: "text", text: "Load browser init script" },
      ...(summary.target
        ? [{ kind: "text" as const, text: " " }, ...interspersePathParts([summary.target])]
        : []),
    ];
  }
  if (
    summary.action === "record" ||
    summary.action === "trace" ||
    summary.action === "profile"
  ) {
    const noun =
      summary.action === "record"
        ? "recording"
        : summary.action === "profile"
          ? "profiler"
          : "trace";
    const verb = summary.detail === "stop" ? "Stop" : "Start";
    return [
      { kind: "text", text: `${verb} browser ${noun}` },
      ...(summary.target
        ? [{ kind: "text" as const, text: " to " }, ...interspersePathParts([summary.target])]
        : []),
    ];
  }
  if (summary.action === "emulate") {
    return textPreviewParts(
      summary.target ? `Emulate ${summary.target}` : "Emulate browser",
    );
  }
  if (summary.action === "script")
    return textPreviewParts("Run browser script");
  return textPreviewParts("Use browser");
}

function browserTargetLabel(
  summary: Extract<VisualCommandSummary, { kind: "browser" }>,
  context?: VisualToolPreviewContext,
): string | undefined {
  if (summary.targetLabel) return summary.targetLabel;
  if (!summary.target) return undefined;
  return context?.snapshotUidLabels?.get(summary.target) ?? summary.target;
}

function prefixedPathSuffixList(
  targets: readonly string[],
  prefix: string,
  minDepth: number,
): VisualToolPreviewPart[] {
  if (targets.length === 0) return [];
  const parts: VisualToolPreviewPart[] = [{ kind: "text", text: prefix }];
  targets.forEach((target, index) => {
    if (index > 0) parts.push({ kind: "text", text: ", " });
    const parsed = parsePathTarget(target);
    const segments = pathSegments(parsed.path);
    const depth = Math.min(Math.max(1, minDepth), segments.length);
    parts.push({
      kind: "path",
      text: `${segments.slice(-depth).join("/")}${parsed.range}`,
      path: parsed.path,
      range: parsed.range,
    });
  });
  return parts;
}

function looksLikePathTarget(target: string): boolean {
  return (
    target.includes("/") ||
    target.includes("\\") ||
    /(?:^|[.-])(?:test|spec)\./i.test(target) ||
    /\.(?:[cm]?[jt]sx?|svelte|py|rb|go|rs|java|cs|php|mjs|cjs)$/i.test(
      target,
    ) ||
    /\.(?:bash|sh|zsh|fish|ksh)$/i.test(target)
  );
}

function prefixedPathList(
  targets: readonly string[],
  prefix = " ",
): VisualToolPreviewPart[] {
  if (targets.length === 0) return [];
  return [{ kind: "text", text: prefix }, ...interspersePathParts(targets)];
}

function readableUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return url;
    return `${parsed.host}${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

function readableSearchPattern(pattern: string): string {
  return pattern.replace(/\\([(){}[\]|])/g, "$1");
}

function readableFindPattern(pattern: string): string {
  return pattern.replace(/\\([(){}[\]])/g, "$1");
}

function inlineScriptFromStructuredTool(
  toolName: string,
  input: unknown,
): VisualToolInlineScript | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }
  const name = toolName.toLowerCase();
  if (name === "computer_use") {
    const code = stringField(input as Record<string, unknown>, "code");
    return code ? { language: "js", title: "Computer Use script", code } : undefined;
  }
  if (!name.includes("evaluate_script")) return undefined;
  const fn = stringField(input as Record<string, unknown>, "function");
  return fn ? inlineScriptDisplay("node", fn) : undefined;
}

function inlineScriptFromCommandPreservingHeredoc(
  command: string,
): VisualToolInlineScript | undefined {
  const normalized = normalizeLaunchedCommand(command);
  const browserScript =
    agentBrowserEvalScriptFromCommand(command) ??
    agentBrowserEvalScriptFromCommand(normalized.command);
  if (browserScript) return browserScript;
  if (normalized.inlineScript) {
    // Only extract an inner runtime when it is the whole shell payload;
    // otherwise doing so would hide PowerShell setup/conditionals around it.
    return inlineScriptFromCommand(normalized.command, true) ?? normalized.inlineScript;
  }
  return (
    inlineScriptFromCommand(command) ??
    inlineScriptFromCommand(normalized.command)
  );
}

function agentBrowserEvalScriptFromCommand(
  command: string,
): VisualToolInlineScript | undefined {
  const browserCommand = agentBrowserCommand(shellTokens(command));
  if (!browserCommand) return undefined;
  if (
    browserCommand.command !== "eval" &&
    browserCommand.command !== "evaluate" &&
    browserCommand.command !== "evaluate_script"
  ) {
    return undefined;
  }
  const script = firstPositionalArg(browserCommand.args);
  return script ? inlineScriptDisplay("node", script) : undefined;
}

function directScriptCommand(
  command: string,
): Extract<VisualCommandSummary, { kind: "script-file" }> | undefined {
  const runtimeParts = runtimePartsOutsidePackageScripts(command);
  if (runtimeParts) {
    for (const part of runtimeParts) {
      const script = summarizeDirectScriptCommand(
        shellTokens(normalizeLaunchedCommand(part).command),
      );
      if (script) return script;
    }
    return undefined;
  }
  return summarizeDirectScriptCommand(shellTokens(command));
}

/** A package script owns its arguments. Other commands in the same shell
 * invocation are still candidates for source previews and language counts. */
function runtimePartsOutsidePackageScripts(command: string): string[] | undefined {
  if (!/\b(?:npm|pnpm|yarn|bun)\b/i.test(command)) return undefined;
  const parts = splitShellCommandChain(command).flatMap(splitShellPipeline);
  const runtimeParts = parts.filter((part) => {
    if (packageScriptCommandIndex(shellTokens(part)) !== undefined) return false;
    const unwrapped = normalizeLaunchedCommand(part).command;
    return unwrapped === part ||
      packageScriptCommandIndex(shellTokens(unwrapped)) === undefined;
  });
  return runtimeParts.length < parts.length ? runtimeParts : undefined;
}

function inlineScriptFromCommand(
  command: string,
  wholeCommandOnly = false,
): VisualToolInlineScript | undefined {
  const runtimeParts = runtimePartsOutsidePackageScripts(command);
  if (runtimeParts) {
    if (wholeCommandOnly) return undefined;
    for (const part of runtimeParts) {
      const script =
        inlineScriptFromCommand(part, true) ??
        inlineScriptFromCommand(normalizeLaunchedCommand(part).command, true);
      if (script) return script;
    }
    return undefined;
  }
  const heredoc = command.match(
    /(?:^|\s)((?:\S*[\\/])?(python3?|node|bun|deno|swift|ruby|perl))\b([^\r\n]*?)<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?(?:[ \t]*\r?\n|[ \t]+)([\s\S]*?)\r?\n\4\b/,
  );
  if (heredoc) {
    const invocation = `${heredoc[1]} ${heredoc[3] ?? ""}`.trim();
    if (directScriptCommand(invocation)) return undefined;
    return inlineScriptDisplay(heredoc[2]!, heredoc[5]!);
  }

  const tokens = shellTokens(command);
  if (tokens.length < 2) return undefined;
  const runtimeIndex = tokens.findIndex((token) => {
    const name = shellLauncherName(token);
    return (
      isPythonRuntime(name) || /^(?:node|bun|deno|swift|ruby|perl)$/.test(name)
    );
  });
  if (runtimeIndex < 0) return undefined;
  if (
    wholeCommandOnly &&
    (runtimeIndex !== 0 || splitShellCommandChain(command).length > 1)
  )
    return undefined;
  const runtime = shellLauncherName(tokens[runtimeIndex]!);
  if (isPythonRuntime(runtime)) {
    if (runtimeIndex !== 0) {
      const parts = splitShellCommandChain(command);
      if (parts.length < 2) return undefined;
      for (const part of parts) {
        const script = inlineScriptFromCommand(
          normalizeLaunchedCommand(part).command,
          true,
        );
        if (script) return script;
      }
      return undefined;
    }
    const invocation = parsePythonInvocation(tokens);
    return invocation?.kind === "eval"
      ? inlineScriptDisplay("python", invocation.value)
      : undefined;
  }
  for (let i = runtimeIndex + 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (
      token === "-c" ||
      token === "-e" ||
      token === "--eval" ||
      (runtime === "node" && token === "-p")
    ) {
      const code = tokens[i + 1];
      return code ? inlineScriptDisplay(runtime, code) : undefined;
    }
  }
  return undefined;
}

function inlineScriptDisplay(
  runtime: string,
  code: string,
): VisualToolInlineScript {
  const language = inlineScriptLanguage(runtime);
  return {
    language,
    title: inlineScriptTitle(language),
    code: language === "powershell" ? code.trim() : formatInlineScript(code),
  };
}

function inlineScriptLanguage(runtime: string): string {
  const lower = runtime.toLowerCase();
  if (lower === "python" || lower === "python3") return "python";
  if (lower === "node" || lower === "bun" || lower === "deno") return "js";
  if (lower === "swift") return "swift";
  if (lower === "ruby") return "ruby";
  if (lower === "perl") return "perl";
  if (lower === "powershell" || lower === "pwsh") return "powershell";
  return "text";
}

function inlineScriptTitle(language: string): string {
  return `${inlineScriptLanguageLabel(language)} script`;
}

function inlineScriptLanguageLabel(language: string): string {
  if (language === "js") return "JavaScript";
  if (language === "powershell") return "PowerShell";
  return `${language[0]!.toUpperCase()}${language.slice(1)}`;
}

function formatInlineScript(code: string): string {
  const trimmed = code.trim();
  if (trimmed.includes("\n")) return trimmed;
  return trimmed.replace(/;\s+/g, ";\n");
}

export function visualToolIsTestCommand(
  block: MessageBlock | undefined,
): boolean {
  return !!visualToolTestSummary(block);
}

function editActionLabel(action: VisualFileEdit["action"]): string {
  if (action === "added") return "Added";
  if (action === "written") return "Written";
  if (action === "deleted") return "Deleted";
  return "Edited";
}

function summarizeFileEdits(
  files: VisualFileEdit[],
): VisualFileEditSummary | undefined {
  if (files.length === 0) return undefined;
  const title =
    files.length === 1
      ? `${editActionLabel(files[0]!.action)} ${files[0]!.path.split("/").pop()}`
      : `Edited ${files.length} files`;
  return { title, files };
}

function estimateTextTokenCount(text: string): number {
  return Math.ceil(text.length / 4);
}

function parseApplyPatchEdits(
  patch: string,
): VisualFileEditSummary | undefined {
  const byPath = new Map<string, VisualFileEdit>();
  const rawByPath = new Map<string, string[]>();
  let current: VisualFileEdit | undefined;
  let currentPath: string | undefined;
  for (const line of patch.split(/\r?\n/)) {
    if (line === "*** Begin Patch" || line === "*** End Patch") continue;
    const fileMatch = line.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/);
    if (fileMatch) {
      const action =
        fileMatch[1] === "Add"
          ? "added"
          : fileMatch[1] === "Delete"
            ? "deleted"
            : "edited";
      const path = fileMatch[2]!.trim();
      currentPath = path;
      rawByPath.set(path, [line]);
      current = byPath.get(path);
      if (!current) {
        current = { path, action, additions: 0, deletions: 0 };
        byPath.set(path, current);
      } else if (current.action !== "added" && action !== "edited") {
        current.action = action;
      }
      continue;
    }
    if (currentPath) rawByPath.get(currentPath)?.push(line);
    if (!current) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      current.additions = (current.additions ?? 0) + 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      current.deletions = (current.deletions ?? 0) + 1;
    }
  }
  for (const file of byPath.values()) {
    file.raw = rawByPath.get(file.path)?.join("\n").trim();
    const writtenText = rawByPath
      .get(file.path)
      ?.filter((line) => line.startsWith("+") && !line.startsWith("+++"))
      .map((line) => line.slice(1))
      .join("\n");
    file.writtenTokenCountEstimate = writtenText
      ? estimateTextTokenCount(writtenText)
      : undefined;
  }
  return summarizeFileEdits([...byPath.values()]);
}

function filePathFromObject(
  input: Record<string, unknown>,
): string | undefined {
  const value =
    input.file_path ??
    input.filePath ??
    input.path ??
    input.target_file ??
    input.targetFile;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function changedLineCount(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  if (!value) return 0;
  return value.endsWith("\n")
    ? value.split("\n").length - 1
    : value.split("\n").length;
}

function fullFileContentDiff(
  content: string,
  action: "added" | "deleted",
): string {
  const lines = content ? content.split(/\r?\n/) : [];
  if (content.endsWith("\n")) lines.pop();
  const count = lines.length;
  const header =
    action === "added"
      ? `@@ -0,0 +1,${count} @@`
      : `@@ -1,${count} +0,0 @@`;
  const prefix = action === "added" ? "+" : "-";
  return [header, ...lines.map((line) => `${prefix}${line}`)].join("\n");
}

function countUnifiedDiffLines(
  diff: unknown,
): { additions: number; deletions: number } | undefined {
  if (typeof diff !== "string") return undefined;
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions };
}

function rawDiffFromChange(item: Record<string, unknown>): string | undefined {
  const raw = item.unified_diff ?? item.unifiedDiff ?? item.diff ?? item.patch;
  return typeof raw === "string" ? raw : undefined;
}

function actionFromChangeKind(kind: string): VisualFileEdit["action"] {
  if (
    kind.includes("add") ||
    kind.includes("create") ||
    kind === "new" ||
    kind === "write"
  ) {
    return "added";
  }
  if (kind.includes("delete") || kind.includes("remove")) return "deleted";
  return "edited";
}

function lineCountsFromChange(
  item: Record<string, unknown>,
  action: VisualFileEdit["action"],
): Pick<VisualFileEdit, "additions" | "deletions" | "raw" | "writtenTokenCountEstimate"> {
  const raw = rawDiffFromChange(item);
  const diffCounts = countUnifiedDiffLines(raw);
  if (diffCounts) {
    return {
      ...diffCounts,
      raw,
      writtenTokenCountEstimate: raw
        ? estimateTextTokenCount(
            raw
              .split(/\r?\n/)
              .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
              .map((line) => line.slice(1))
              .join("\n"),
          )
        : undefined,
    };
  }
  if (
    typeof item.content === "string" &&
    (action === "added" || action === "deleted")
  ) {
    const lineCount = changedLineCount(item.content) ?? 0;
    return {
      additions: action === "added" ? lineCount : 0,
      deletions: action === "deleted" ? lineCount : 0,
      raw: fullFileContentDiff(item.content, action),
      writtenTokenCountEstimate:
        action === "added" ? estimateTextTokenCount(item.content) : undefined,
    };
  }
  return {
    additions: numberField(item, "additions") ?? numberField(item, "added"),
    deletions: numberField(item, "deletions") ?? numberField(item, "deleted"),
    raw,
  };
}

function fileChangeFromRecord(
  item: Record<string, unknown>,
  fallbackPath?: string,
): VisualFileEdit | undefined {
  const path = filePathFromObject(item) ?? fallbackPath;
  if (!path) return undefined;
  const kind = String(item.type ?? item.action ?? "edited").toLowerCase();
  const action = actionFromChangeKind(kind);
  return {
    path,
    action,
    ...lineCountsFromChange(item, action),
  };
}

function fileChangesFromInput(input: unknown): VisualFileEdit[] {
  if (Array.isArray(input)) {
    return input
      .map((change): VisualFileEdit | undefined =>
        change && typeof change === "object"
          ? fileChangeFromRecord(change as Record<string, unknown>)
          : undefined,
      )
      .filter((file): file is VisualFileEdit => !!file);
  }
  if (!input || typeof input !== "object") return [];
  const obj = input as Record<string, unknown>;
  return Object.entries(obj)
    .map(([path, change]): VisualFileEdit | undefined =>
      change && typeof change === "object"
        ? fileChangeFromRecord(change as Record<string, unknown>, path)
        : undefined,
    )
    .filter((file): file is VisualFileEdit => !!file);
}

function claudeEditSummary(
  toolName: string,
  input: Record<string, unknown>,
): VisualFileEditSummary | undefined {
  const name = toolName.toLowerCase();
  if (name.includes("multiedit") && Array.isArray(input.edits)) {
    const path = filePathFromObject(input);
    if (!path) return undefined;
    let additions = 0;
    let deletions = 0;
    const writtenParts: string[] = [];
    for (const edit of input.edits) {
      if (!edit || typeof edit !== "object") continue;
      const obj = edit as Record<string, unknown>;
      additions += changedLineCount(obj.new_string) ?? 0;
      deletions += changedLineCount(obj.old_string) ?? 0;
      if (typeof obj.new_string === "string") writtenParts.push(obj.new_string);
    }
    return summarizeFileEdits([
      {
        path,
        action: "edited",
        additions: additions > 0 ? additions : undefined,
        deletions: deletions > 0 ? deletions : undefined,
        writtenTokenCountEstimate:
          writtenParts.length > 0
            ? estimateTextTokenCount(writtenParts.join("\n"))
            : undefined,
      },
    ]);
  }

  if (name === "edit" || name.endsWith("_edit")) {
    const path = filePathFromObject(input);
    if (!path) return undefined;
    return summarizeFileEdits([
      {
        path,
        action: "edited",
        additions: changedLineCount(input.new_string),
        deletions: changedLineCount(input.old_string),
        writtenTokenCountEstimate:
          typeof input.new_string === "string"
            ? estimateTextTokenCount(input.new_string)
            : undefined,
      },
    ]);
  }

  if (name === "write" || name.endsWith("_write")) {
    const path = filePathFromObject(input);
    if (!path) return undefined;
    return summarizeFileEdits([
      {
        path,
        action: "added",
        additions: changedLineCount(input.content),
        raw:
          typeof input.content === "string"
            ? fullFileContentDiff(input.content, "added")
            : undefined,
        writtenTokenCountEstimate:
          typeof input.content === "string"
            ? estimateTextTokenCount(input.content)
            : undefined,
      },
    ]);
  }

  return undefined;
}

function shellHeredocEditSummary(
  block: MessageBlock,
): VisualFileEditSummary | undefined {
  const command = commandTextFromToolInput(block.toolInput, block.toolName);
  if (!command) return undefined;
  const opener = /\b(?:cat|tee)\b[^\n]*?(>>?)\s*(['"]?)([^\s'"]+)\2[^\n]*?<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\4[^\n]*\n/.exec(command);
  if (!opener?.[1] || !opener[3] || !opener[5] || opener.index === undefined) {
    return undefined;
  }
  const rest = command.slice(opener.index + opener[0].length);
  const markerMatch = new RegExp(`(?:^|\\n)${opener[5]}(?:\\n|$)`).exec(rest);
  if (!markerMatch) return undefined;
  const body = rest.slice(0, markerMatch.index).replace(/\n$/, "");
  return summarizeFileEdits([
    {
      path: opener[3],
      action: opener[1] === ">>" ? "edited" : "added",
      additions: body ? body.split(/\r?\n/).length : 0,
      deletions: 0,
      raw:
        opener[1] === ">>"
          ? body
          : fullFileContentDiff(body, "added"),
      writtenTokenCountEstimate: estimateTextTokenCount(body),
    },
  ]);
}

function shellScriptEditSummary(
  block: MessageBlock,
): VisualFileEditSummary | undefined {
  const command = commandTextFromToolInput(block.toolInput, block.toolName);
  if (!command) return undefined;

  const literalPaths = new Map<string, string>();
  const assignmentPattern = /\b([A-Za-z_$][\w$]*)\s*=\s*(?:Path\s*\(\s*)?(['"])([^'"\n]+)\2\s*\)?/g;
  for (const match of command.matchAll(assignmentPattern)) {
    if (match[1] && match[3]) literalPaths.set(match[1], match[3]);
  }

  function resolvePath(expression: string | undefined): string | undefined {
    if (!expression) return undefined;
    const value = expression.trim();
    const quoted = /^(['"])([^'"\n]+)\1$/.exec(value)?.[2];
    if (quoted) return quoted;
    const pathCall = /^Path\s*\(\s*(['"])([^'"\n]+)\1\s*\)$/.exec(value)?.[2];
    if (pathCall) return pathCall;
    return literalPaths.get(value);
  }

  const writes: Array<{ index: number; file: VisualFileEdit }> = [];
  const replacements: Array<{ variable: string; startVariable: string; endVariable: string; index: number; end: number; content: string }> = [];
  const sliceAssignment = /\b([A-Za-z_]\w*)\s*=\s*\1\s*\[\s*:\s*([A-Za-z_]\w*)\s*\]\s*\+\s*/g;
  for (const match of command.matchAll(sliceAssignment)) {
    const literal = pythonStringLiteralSpanAt(command, match.index + match[0].length);
    if (!literal) continue;
    const suffix = new RegExp(`^\\s*\\+\\s*${escapeRegExp(match[1]!)}\\s*\\[\\s*([A-Za-z_]\\w*)\\s*:\\s*\\]`).exec(command.slice(literal.end));
    if (suffix) replacements.push({ variable: match[1]!, startVariable: match[2]!, endVariable: suffix[1]!, index: match.index, end: literal.end + suffix[0].length, content: literal.value });
  }
  const pathWritePattern = /\b(Path\s*\(\s*['"][^'"\n]+['"]\s*\)|[A-Za-z_$][\w$]*)\s*\.\s*write_(text|bytes)\s*\(/g;
  for (const match of command.matchAll(pathWritePattern)) {
    const path = resolvePath(match[1]);
    if (!path || match.index === undefined) continue;
    const content = match[2] === "text"
      ? pythonStringLiteralAt(command, match.index + match[0].length)
      : undefined;
    const writtenVariable = /^\s*([A-Za-z_]\w*)\s*\)/.exec(command.slice(match.index + match[0].length))?.[1];
    const replacement = match[2] === "text" && writtenVariable
      ? replacements.findLast((value) => value.variable === writtenVariable && value.end < match.index!
        && !new RegExp(`\\b${escapeRegExp(writtenVariable)}\\s*(?:[+*/%|&^-]?=|\\[)`).test(command.slice(value.end, match.index)))
      : undefined;
    let boundaries: VisualFileEdit["replacement"];
    if (replacement) {
      const prefix = command.slice(0, replacement.index);
      const variable = escapeRegExp(replacement.variable);
      const reads = [...prefix.matchAll(new RegExp(`\\b${variable}\\s*=\\s*(Path\\s*\\(\\s*['\"][^'\"\\n]+['\"]\\s*\\)|[A-Za-z_]\\w*)\\s*\\.read_text\\s*\\(\\s*\\)`, "g"))];
      const read = reads.at(-1);
      const unchanged = read && resolvePath(read[1]) === path
        && !new RegExp(`\\b${variable}\\s*(?:[+*/%|&^-]?=|\\[)`).test(prefix.slice(read.index! + read[0].length));
      const anchor = (name: string, startVariable?: string): string | undefined => {
        const assignments = [...prefix.matchAll(new RegExp(`\\b${escapeRegExp(name)}\\s*=\\s*${variable}\\.index\\s*\\(\\s*`, "g"))];
        const assignment = assignments.at(-1);
        if (!assignment) return undefined;
        const literal = pythonStringLiteralSpanAt(prefix, assignment.index! + assignment[0].length);
        const tail = startVariable ? `(?:,\\s*${escapeRegExp(startVariable)})?` : "";
        const ending = literal && new RegExp(`^\\s*${tail}\\s*\\)`).exec(prefix.slice(literal.end));
        if (!literal || !ending || new RegExp(`\\b${escapeRegExp(name)}\\s*(?:[+*/%|&^-]?=|\\[)`).test(prefix.slice(literal.end + ending[0].length))) return undefined;
        return literal.value;
      };
      const startAnchor = unchanged ? anchor(replacement.startVariable) : undefined;
      const endAnchor = unchanged ? anchor(replacement.endVariable, replacement.startVariable) : undefined;
      if (startAnchor && endAnchor) boundaries = { startAnchor, endAnchor };
    }
    writes.push({
      index: match.index,
      file: {
        path,
        action: "edited",
        ...(replacement ? {
          preview: replacement.content,
          previewTitle: "Captured replacement content (partial file)",
          writtenTokenCountEstimate: estimateTextTokenCount(replacement.content),
          ...(boundaries ? { replacement: boundaries } : {}),
        } : {}),
        ...(content === undefined ? {} : {
          raw: fullFileContentDiff(content, "added"),
          writtenTokenCountEstimate: estimateTextTokenCount(content),
        }),
      },
    });
  }
  const patterns = [
    /\bopen\s*\(\s*([^,\n]+)\s*,\s*(['"])[wa][+b]?\2/g,
    /\b(?:writeFileSync|appendFileSync|writeFile|appendFile|Bun\.write)\s*\(\s*([^,\n]+)/g,
  ];
  for (const pattern of patterns) {
    for (const match of command.matchAll(pattern)) {
      const path = resolvePath(match[1]);
      if (path && match.index !== undefined) {
        writes.push({ index: match.index, file: { path, action: "edited" } });
      }
    }
  }
  writes.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  const files = writes.flatMap(({ file }) => {
    if (seen.has(file.path)) return [];
    seen.add(file.path);
    return [file];
  });
  return files.length > 0 ? summarizeFileEdits(files) : undefined;
}

function pythonStringLiteralAt(source: string, start: number): string | undefined {
  return pythonStringLiteralSpanAt(source, start)?.value;
}

export interface VisualCapturedFileRead {
  body: string;
  startLine: number;
}

/** Reconstruct only the witnessed, line-aligned section; never read the filesystem. */
export function visualFileEditWithCapturedRead(file: VisualFileEdit, read: VisualCapturedFileRead | undefined): VisualFileEdit {
  if (!read || file.raw !== undefined || file.preview === undefined || !file.replacement) return file;
  if (/(?:\[[^\]\n]*(?:truncated|omitted)[^\]\n]*\]|Warning: truncated output|<[^>\n]*truncated[^>\n]*>)/i.test(read.body)
    || /^\s*\d+(?:\t|[|:]\s)/m.test(read.body)) return file;
  const { startAnchor, endAnchor } = file.replacement;
  const start = read.body.indexOf(startAnchor);
  const end = read.body.indexOf(endAnchor, start + startAnchor.length);
  if (start < 0 || end < 0 || read.body.indexOf(endAnchor) !== end || read.body.indexOf(startAnchor, start + startAnchor.length) >= 0
    || read.body.indexOf(endAnchor, end + endAnchor.length) >= 0
    || (start > 0 && read.body[start - 1] !== "\n") || read.body[end - 1] !== "\n"
    || (file.preview.length > 0 && !file.preview.endsWith("\n"))) return file;
  const removed = read.body.slice(start, end).split("\n").slice(0, -1);
  const added = file.preview.length ? file.preview.split("\n").slice(0, -1) : [];
  const line = read.startLine + read.body.slice(0, start).split("\n").length - 1;
  return {
    ...file,
    additions: added.length,
    deletions: removed.length,
    raw: [`@@ -${line},${removed.length} +${line},${added.length} @@`, ...removed.map(value => `-${value}`), ...added.map(value => `+${value}`)].join("\n"),
    preview: undefined,
    previewTitle: undefined,
  };
}

function pythonStringLiteralSpanAt(source: string, start: number): { value: string; end: number } | undefined {
  let index = start;
  while (/\s/.test(source[index] ?? "")) index += 1;
  const prefix = /^(?:r|u|ur|ru)?/i.exec(source.slice(index))?.[0] ?? "";
  index += prefix.length;
  const quote = source[index];
  if (quote !== "'" && quote !== '"') return undefined;
  const triple = source.slice(index, index + 3) === quote.repeat(3);
  const delimiter = triple ? quote.repeat(3) : quote;
  index += delimiter.length;
  let value = "";
  while (index < source.length) {
    if (source.slice(index, index + delimiter.length) === delimiter) return { value, end: index + delimiter.length };
    const char = source[index]!;
    if (char !== "\\" || prefix.toLowerCase().includes("r")) {
      value += char;
      index += 1;
      continue;
    }
    const escaped = source[index + 1];
    if (escaped === undefined) return undefined;
    const decoded = { n: "\n", r: "\r", t: "\t" }[escaped];
    value += decoded ?? (escaped === quote || escaped === "\\" ? escaped : `\\${escaped}`);
    index += 2;
  }
  return undefined;
}

function shellFilesystemEditSummary(
  block: MessageBlock,
): VisualFileEditSummary | undefined {
  const command = commandTextFromToolInput(block.toolInput, block.toolName);
  if (!command) return undefined;
  const writes: Array<{ index: number; file: VisualFileEdit }> = [];

  for (const output of shellOutputPaths(command)) {
    writes.push({
      index: output.index,
      file: { path: output.path, action: output.action },
    });
  }

  for (const match of command.matchAll(/\bsed\s+-i(?:\s+(?:''|""))?\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)\s+([^\s;&|]+)/g)) {
    if (match[1] && match.index !== undefined) {
      writes.push({ index: match.index, file: { path: match[1], action: "edited" } });
    }
  }
  for (const match of command.matchAll(/\b(?:cp|mv)\s+(?:-[^\s]+\s+)*(?:['"]?)([^\s'";&|]+)(?:['"]?)\s+(?:['"]?)([^\s'";&|]+)(?:['"]?)/g)) {
    if (match[2] && match.index !== undefined) {
      writes.push({ index: match.index, file: { path: match[2], action: "edited" } });
    }
  }
  writes.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  const files = writes.flatMap(({ file }) => {
    if (seen.has(file.path)) return [];
    seen.add(file.path);
    return [file];
  });
  return files.length > 0 ? summarizeFileEdits(files) : undefined;
}

function shellOutputPaths(
  command: string,
): Array<{ index: number; path: string; action: "edited" | "written" }> {
  const outputs: Array<{
    index: number;
    path: string;
    action: "edited" | "written";
  }> = [];
  let quote: "'" | '"' | null = null;
  let escaped = false;
  const heredocRanges = shellHeredocRanges(command);
  let rangeIndex = 0;
  for (let index = 0; index < command.length; index += 1) {
    const range = heredocRanges[rangeIndex];
    if (range && index === range.start) {
      index = range.end - 1;
      rangeIndex += 1;
      continue;
    }
    const ch = command[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch !== ">" || command[index - 1] === ">") continue;
    const append = command[index + 1] === ">";
    let targetStart = index + (append ? 2 : 1);
    if (command[targetStart] === "|") targetStart += 1;
    while (/\s/.test(command[targetStart] ?? "")) targetStart += 1;
    if (command[targetStart] === "&") continue;
    const target = shellWordAt(command, targetStart);
    if (target && isConcreteShellOutputPath(target)) {
      outputs.push({
        index,
        path: target,
        action: append ? "edited" : "written",
      });
    }
  }

  for (const commandPart of splitShellCommandChain(command)) {
    for (const pipelinePart of splitShellPipeline(commandPart)) {
      const tokens = shellTokens(pipelinePart);
      if (shellLauncherName(tokens[0] ?? "") !== "tee") continue;
      const append = tokens.includes("-a") || tokens.includes("--append");
      let positional = false;
      for (const token of tokens.slice(1)) {
        if (!positional && token === "--") {
          positional = true;
          continue;
        }
        if (!positional && token.startsWith("-")) continue;
        if (isConcreteShellOutputPath(token)) {
          outputs.push({
            index: command.indexOf(pipelinePart),
            path: token,
            action: append ? "edited" : "written",
          });
        }
      }
    }
  }
  return outputs;
}

function shellWordAt(
  command: string,
  start: number,
): string | undefined {
  let value = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let index = start;
  for (; index < command.length; index += 1) {
    const ch = command[index]!;
    if (escaped) {
      value += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else value += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch) || /[;&|<>]/.test(ch)) break;
    value += ch;
  }
  return value || undefined;
}

function isConcreteShellOutputPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  if (
    !normalized ||
    visualArtifactPathKind(normalized) !== "file" ||
    normalized === "-" ||
    /^\d+$/.test(normalized) ||
    /[$`]/.test(normalized) ||
    normalized.startsWith("(") ||
    ["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/fd"].some(
      (sink) => normalized === sink || normalized.startsWith(`${sink}/`),
    )
  ) {
    return false;
  }
  return (
    normalized.startsWith("/") ||
    normalized.startsWith("./") ||
    normalized.startsWith("../") ||
    normalized.startsWith("~/") ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.includes("/") ||
    /\.[A-Za-z0-9][A-Za-z0-9_-]{0,12}$/.test(normalized)
  );
}

function combinedShellEditSummary(block: MessageBlock): VisualFileEditSummary | undefined {
  const summaries = [
    shellHeredocEditSummary(block),
    shellScriptEditSummary(block),
    shellFilesystemEditSummary(block),
  ];
  const seen = new Set<string>();
  const files = summaries.flatMap((summary) =>
    (summary?.files ?? []).flatMap((file) => {
      if (seen.has(file.path)) return [];
      seen.add(file.path);
      return [file];
    }),
  );
  return files.length > 0 ? summarizeFileEdits(files) : undefined;
}

function computeVisualFileEditSummary(block: MessageBlock): VisualFileEditSummary | undefined {
  if (block.observedFileEdits?.length) {
    return summarizeFileEdits([...block.observedFileEdits]);
  }
  if (block.toolInvocations?.length) {
    return summarizeFileEdits(
      block.toolInvocations.flatMap(
        (invocation) =>
          visualFileEditSummaryForBlock({
            type: "tool_use",
            toolName: invocation.toolName,
            toolInput: invocation.toolInput,
          })?.files ?? [],
      ),
    );
  }
  const toolName = block.toolName ?? "";
  const lowerName = toolName.toLowerCase();
  const input = block.toolInput;

  if (lowerName === "apply_patch" || lowerName.includes("apply_patch")) {
    if (typeof input === "string") return parseApplyPatchEdits(input);
    if (input && typeof input === "object") {
      const obj = input as Record<string, unknown>;
      const patch = obj.patch ?? obj.input ?? obj.content;
      if (typeof patch === "string") return parseApplyPatchEdits(patch);
    }
  }

  if (lowerName.includes("file change") && input && typeof input === "object") {
    const obj = input as Record<string, unknown>;
    const rawChanges =
      Array.isArray(input) || filePathFromObject(obj)
        ? input
        : (obj.changes ?? obj.files ?? obj.edits ?? input);
    return summarizeFileEdits(fileChangesFromInput(rawChanges));
  }

  if (input && typeof input === "object") {
    const edit = claudeEditSummary(toolName, input as Record<string, unknown>);
    if (edit) return edit;
  }

  return combinedShellEditSummary(block);
}

const visualFileEditSummaries = new WeakMap<MessageBlock, VisualFileEditSummary | null>();

export function visualFileEditSummaryForBlock(
  block: MessageBlock | undefined,
): VisualFileEditSummary | undefined {
  if (!block || block.type !== "tool_use") return undefined;
  const cached = visualFileEditSummaries.get(block);
  if (cached !== undefined) return cached ?? undefined;
  const summary = computeVisualFileEditSummary(block);
  visualFileEditSummaries.set(block, summary ?? null);
  return summary;
}
