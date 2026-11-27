import type { VisualCommandSummary } from "../types.js";
import { lowerCommandName } from "./common.js";

type ScriptFileSummary = Extract<VisualCommandSummary, { kind: "script-file" }>;

type PythonInvocation =
  | ScriptFileSummary
  | { kind: "eval" | "module"; value: string; args: string[] }
  | { kind: "version" | "help" };

export function isPythonRuntime(name: string): boolean {
  return /^python(?:3(?:\.\d+)?)?$/.test(name);
}

export function parsePythonInvocation(
  tokens: readonly string[],
): PythonInvocation | undefined {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--") {
      const script = tokens[index + 1];
      if (script && script !== "-" && !isShellBoundaryToken(script))
        return scriptFileSummary("Python", script, tokens.slice(index + 2));
      return undefined;
    }
    if (token === "-" || isShellBoundaryToken(token)) return undefined;
    if (!token.startsWith("-")) {
      return scriptFileSummary("Python", token, tokens.slice(index + 1));
    }
    if (token === "--version") return { kind: "version" };
    if (/^--help(?:-all|-env|-xoptions)?$/.test(token)) return { kind: "help" };
    if (token === "--check-hash-based-pycs") {
      index += 1;
      continue;
    }
    // CPython permits clusters such as -Im and attached option values.
    const option = token.match(/^-[bBdEiIOPqRsSuvx]*([WVXcmh?])(.*)$/s);
    if (option) {
      const [, flag, attached] = option;
      if (flag === "V") return { kind: "version" };
      if (flag === "h" || flag === "?") return { kind: "help" };
      const value = attached || tokens[++index];
      if (!value) return undefined;
      if (flag === "c" || flag === "m") {
        return {
          kind: flag === "c" ? "eval" : "module",
          value,
          args: tokens.slice(index + 1),
        };
      }
      continue;
    }
    if (!/^-[bBdEiIOPqRsSuvx]+$/.test(token)) return undefined;
  }
  return undefined;
}

export function summarizeDirectScriptCommand(
  tokens: readonly string[],
): ScriptFileSummary | undefined {
  if (tokens.length < 2) return undefined;
  const runtimeIndex = tokens.findIndex((token) =>
    /^(?:python(?:3(?:\.\d+)?)?|node|bun|deno|swift|ruby|perl|bash|dash|fish|ksh|sh|zsh)$/.test(
      lowerCommandName(token),
    ),
  );
  if (runtimeIndex < 0) return undefined;
  const runtime = lowerCommandName(tokens[runtimeIndex]);
  if (isPythonRuntime(runtime)) {
    const invocation = parsePythonInvocation(tokens.slice(runtimeIndex));
    if (
      invocation?.kind === "script-file" &&
      (runtimeIndex === 0 || looksLikeScriptPath(invocation.script))
    )
      return invocation;
    return undefined;
  }
  for (let index = runtimeIndex + 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (
      token === "-c" ||
      token === "-e" ||
      token === "--eval" ||
      token === "-m"
    )
      return undefined;
    if (optionTakesValue(runtime, token)) {
      index += 1;
      continue;
    }
    if (token.startsWith("-") || !looksLikeScriptPath(token)) continue;
    return scriptFileSummary(
      scriptLanguage(runtime),
      token,
      tokens.slice(index + 1),
    );
  }
  return undefined;
}

function scriptFileSummary(
  language: string,
  script: string,
  args: string[],
): ScriptFileSummary {
  const boundary = args.findIndex(isShellBoundaryToken);
  return {
    kind: "script-file",
    language,
    script,
    args: boundary < 0 ? args : args.slice(0, boundary),
  };
}

function isShellBoundaryToken(token: string): boolean {
  return /^(?:\d*(?:>|<)|[|;&])/.test(token);
}

export function scriptLanguage(runtime: string): string {
  const lower = runtime.toLowerCase();
  if (lower === "node" || lower === "bun" || lower === "deno") {
    return "JavaScript";
  }
  if (lower.startsWith("python")) return "Python";
  if (lower === "swift") return "Swift";
  if (lower === "ruby") return "Ruby";
  if (lower === "perl") return "Perl";
  return "Shell";
}

function optionTakesValue(runtime: string, token: string): boolean {
  if (runtime === "node" || runtime === "bun" || runtime === "deno") {
    return /^(?:--require|-r|--loader|--import|--env-file|--conditions)$/.test(
      token,
    );
  }
  return false;
}

function looksLikeScriptPath(path: string): boolean {
  return /\.(?:[cm]?js|jsx|ts|tsx|mjs|cjs|py|rb|pl|swift|bash|sh|zsh|fish|ksh)$/i.test(
    path,
  );
}
