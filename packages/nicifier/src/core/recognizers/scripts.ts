import type { VisualCommandSummary } from "../types.js";
import { lowerCommandName } from "./common.js";

export function summarizeDirectScriptCommand(
  tokens: readonly string[],
): Extract<VisualCommandSummary, { kind: "script-file" }> | undefined {
  if (tokens.length < 2) return undefined;
  const runtimeIndex = tokens.findIndex((token) =>
    /^(?:python(?:3(?:\.\d+)?)?|node|bun|deno|swift|ruby|perl|bash|dash|fish|ksh|sh|zsh)$/.test(
      lowerCommandName(token),
    ),
  );
  if (runtimeIndex < 0) return undefined;
  const runtime = lowerCommandName(tokens[runtimeIndex]);
  const python = runtimeIndex === 0 && runtime.startsWith("python");
  let positionalOnly = false;
  for (let index = runtimeIndex + 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (python && (token === "-" || isShellBoundaryToken(token)))
      return undefined;
    if (!positionalOnly) {
      if (
        token === "-c" ||
        token === "-e" ||
        token === "--eval" ||
        token === "-m"
      )
        return undefined;
      if (python && /^(-[cm]|-[hV]$|--(?:help|version))/.test(token))
        return undefined;
      if (optionTakesValue(runtime, token)) {
        index += 1;
        continue;
      }
      if (python && token === "--") positionalOnly = true;
      if (token.startsWith("-")) continue;
    }
    if (!python && !looksLikeScriptPath(token)) continue;
    const remaining = tokens.slice(index + 1);
    const boundary = remaining.findIndex(isShellBoundaryToken);
    return {
      kind: "script-file",
      language: scriptLanguage(runtime),
      script: token,
      args: boundary < 0 ? [...remaining] : remaining.slice(0, boundary),
    };
  }
  return undefined;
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
  if (runtime.startsWith("python")) {
    return /^(?:-W|-X)$/.test(token);
  }
  return false;
}

function looksLikeScriptPath(path: string): boolean {
  return /\.(?:[cm]?js|jsx|ts|tsx|mjs|cjs|py|rb|pl|swift|bash|sh|zsh|fish|ksh)$/i.test(
    path,
  );
}
