/**
 * Pure, dependency-free request/string helpers extracted from server.ts.
 *
 * Every function here is a pure transformation: it reads only its arguments
 * (plus Node/Bun builtins like `process.env`, `process.platform`, and `URL`)
 * and has no side-effects on module-level mutable state.
 *
 * Behaviour is pinned by `packages/daemon/test/server-helpers.test.ts` (real
 * input→output assertions added as part of the extraction PR).
 */

import { Buffer } from "node:buffer";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AttachmentKind, LinkTarget } from "./notes";

/** Send usable summary data immediately while optional Git work continues.
 * Blank heartbeats keep Bun's HTTP idle timeout from cutting off slow reads. */
export function progressiveJsonResponse(
  load: (publish: (value: unknown) => void) => Promise<unknown>,
  headers: Record<string, string> = {},
): Response {
  const encoder = new TextEncoder();
  let cancelled = false;
  let heartbeat: ReturnType<typeof setInterval>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const publish = (value: unknown) => {
        if (!cancelled) controller.enqueue(encoder.encode(JSON.stringify(value) + "\n"));
      };
      heartbeat = setInterval(() => {
        if (!cancelled) controller.enqueue(encoder.encode("\n"));
      }, 10_000);
      heartbeat.unref?.();
      void Promise.resolve().then(() => load(publish)).then(publish, error => {
        publish({ error: error instanceof Error ? error.message : String(error) });
      }).finally(() => {
        clearInterval(heartbeat);
        if (!cancelled) { controller.close(); cancelled = true; }
      });
    },
    cancel() { cancelled = true; clearInterval(heartbeat); },
  });
  return new Response(body, { headers: { ...headers, "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" } });
}

const READONLY_POST_ALLOWLIST = new Set([
  "/api/command/run",
  "/api/command/stop",
  "/api/errors",
  "/api/ui-context",
  "/api/ui-action-result",
  "/api/exists",
  "/api/sessions/batch",
  "/api/terminals",
  "/api/terminals/persisted/remove",
]);

export interface ReadonlyRouteDecision {
  allowed: boolean;
  reason?: string;
}

export interface DebugAnalyzeInstance {
  workspace: string;
  port: number;
  temporaryWorkspace: boolean;
  sourceWorkspace: string | null;
  readonly: boolean;
  sideInstance: boolean;
  workspaceLabel?: string | null;
}

export function serverTimingHeaders(elapsedMs: number): Record<string, string> {
  const safe = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  const value = String(Math.round(safe * 1_000) / 1_000);
  return {
    "Server-Timing": `supergit;dur=${value}`,
    "X-Supergit-Server-Ms": value,
  };
}

export function debugAnalyzeInstance(args: {
  workspace: string;
  port: number;
  temporaryWorkspace: boolean;
  sourceWorkspace: string | null;
  readonly: boolean;
  sideInstance?: boolean;
  workspaceLabel?: string | null;
}): DebugAnalyzeInstance {
  return {
    workspace: args.workspace,
    port: args.port,
    temporaryWorkspace: args.temporaryWorkspace,
    sourceWorkspace: args.sourceWorkspace,
    readonly: args.readonly,
    sideInstance: args.sideInstance ?? (args.temporaryWorkspace || args.readonly),
    workspaceLabel: args.workspaceLabel,
  };
}

function trimTrailingPathSeparators(path: string): string {
  return path.replace(/[\\/]+$/, "");
}

function pathParent(path: string): string {
  const trimmed = trimTrailingPathSeparators(path);
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return slash > 0 ? trimmed.slice(0, slash) : "";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const ATTACHMENT_REF_RE = /supergit:\/\/attachment\/([A-Za-z0-9_-]+)/g;

function encodeBase64Url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function decodeBase64Url(value: string): string | null {
  try {
    return Buffer.from(value, "base64url").toString("utf8");
  } catch {
    return null;
  }
}

export function rewriteTempWorkspaceAttachmentRefs(
  content: string,
  sourceWorkspace: string,
  targetWorkspace: string,
): string {
  const source = trimTrailingPathSeparators(sourceWorkspace);
  const target = trimTrailingPathSeparators(targetWorkspace);
  const sourceBase = basename(source);
  const targetParent = pathParent(target);
  const sourceBackslash = `${source.replace(/\//g, "\\")}\\attachments\\`;
  const targetBackslash = `${target.replace(/\//g, "\\")}\\attachments\\`;
  const pairs = [
    [
      `${source.replace(/\\/g, "/")}/attachments/`,
      `${target.replace(/\\/g, "/")}/attachments/`,
    ],
    [sourceBackslash, targetBackslash],
    [
      sourceBackslash.replace(/\\/g, "\\\\"),
      targetBackslash.replace(/\\/g, "\\\\"),
    ],
  ] as const;
  let next = content;
  for (const [from, to] of pairs) {
    if (from !== to) next = next.split(from).join(to);
  }
  if (sourceBase && targetParent && target.startsWith(`${targetParent}/`)) {
    const previousTempAttachmentRe = new RegExp(
      `${escapeRegExp(targetParent.replace(/\\/g, "/"))}/${escapeRegExp(sourceBase)}-\\d+-\\d+/attachments/`,
      "g",
    );
    next = next.replace(
      previousTempAttachmentRe,
      `${target.replace(/\\/g, "/")}/attachments/`,
    );
  }
  next = next.replace(ATTACHMENT_REF_RE, (raw, payload: string) => {
    const decoded = decodeBase64Url(payload);
    if (!decoded) return raw;
    try {
      const attachment = JSON.parse(decoded) as { path?: unknown };
      if (typeof attachment.path !== "string") return raw;
      const rewrittenPath = rewriteTempWorkspaceAttachmentRefs(
        attachment.path,
        sourceWorkspace,
        targetWorkspace,
      );
      if (rewrittenPath === attachment.path) return raw;
      attachment.path = rewrittenPath;
      return `supergit://attachment/${encodeBase64Url(JSON.stringify(attachment))}`;
    } catch {
      return raw;
    }
  });
  return next;
}

export function envFlag(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return (
    normalized !== "" &&
    normalized !== "0" &&
    normalized !== "false" &&
    normalized !== "no" &&
    normalized !== "off"
  );
}

export function readonlyRouteDecision(
  method: string,
  pathname: string,
): ReadonlyRouteDecision {
  const normalizedMethod = method.toUpperCase();
  if (
    normalizedMethod === "GET" ||
    normalizedMethod === "HEAD" ||
    normalizedMethod === "OPTIONS"
  ) {
    return { allowed: true };
  }

  if (
    normalizedMethod === "DELETE" &&
    (pathname === "/api/terminals/persisted" ||
      /^\/api\/terminals\/[^/]+$/.test(pathname))
  ) {
    return { allowed: true };
  }

  if (normalizedMethod === "POST" && READONLY_POST_ALLOWLIST.has(pathname)) {
    return { allowed: true };
  }

  return {
    allowed: false,
    reason: `${normalizedMethod} ${pathname} is disabled in read-only mode`,
  };
}

// Worktree git details are invalidated by the fs watcher when a worktree
// changes. Time expiry is only a missed-watch safety net; keep it comfortably
// longer than the UI's 30s visible-fetch cadence so the heartbeat does not
// force a full git fan-out across every unchanged worktree.
const WORKTREE_DETAILS_CACHE_MS = 10 * 60_000;

export function shouldReuseWorktreeDetailsCache(args: {
  cachedAtMs: number;
  nowMs: number;
}): boolean {
  return args.nowMs - args.cachedAtMs <= WORKTREE_DETAILS_CACHE_MS;
}

const TEMP_WORKSPACE_EXCLUDED_NAMES = new Set([
  ".debugging",
  ".remote-cache",
  "active-terminals.json",
  "terminal-broker.json",
  "terminal-broker.lock",
  "terminal-broker.log",
  "terminal-broker.log.prev",
  "terminal-broker-launch.log",
  "terminal-broker-launch.log.prev",
  "background-snapshot.json",
  "daemon.log",
  "daemon.log.prev",
  "errors.jsonl",
  "keys",
  "peer-identity.json",
  "session-invites",
  "shells",
]);

export function shouldCopyTempWorkspaceRelativePath(path: string): boolean {
  if (!path || path === ".") return true;
  if (/^runtime[/\\]brokers(?:[/\\]|$)/.test(path)) return false;
  const first = path.split(/[\\/]/, 1)[0] ?? path;
  if (TEMP_WORKSPACE_EXCLUDED_NAMES.has(first)) return false;
  if (first.endsWith(".tmp")) return false;
  return true;
}

/** Strip model-specific thinking artifacts from Ollama output.
 *  Some models leak internal reasoning even with `think: false`:
 *  - gemma4 uses `<channel|>` as a separator (everything before is thinking)
 *  - deepseek/qwen use `<think>…</think>` XML blocks
 *  Keeps only the actual answer. */
export function stripThinkingArtifacts(raw: string): string {
  let s = raw;
  // gemma4's channel separator — take everything after the last occurrence
  const chIdx = s.lastIndexOf("<channel|>");
  if (chIdx !== -1) s = s.slice(chIdx + "<channel|>".length);
  // XML-style <think> blocks (deepseek, qwen, etc.)
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, "");
  return s.trim();
}

// GUI launchers can give the daemon a minimal system PATH. Sample the user's
// login shell once so Supergit-launched commands can still find npm/bun/node.
export async function readInteractiveShellPath(shell = process.env.SHELL || "/bin/zsh", timeoutMs = 2000): Promise<string | undefined> {
  if (process.platform === "win32") return undefined;
  try {
    const proc = Bun.spawn(
      [shell, "-lic", "printf '\\n__SUPERGIT_PATH__%s\\n' \"$PATH\""],
      {
        windowsHide: true,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        env: process.env,
      },
    );
    // Interactive shells can ignore TERM. An init script can also leave a
    // descendant holding stdout after the shell exits. Bound both waits.
    const reader = proc.stdout.getReader();
    const read = async () => {
      const decoder = new TextDecoder();
      let output = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return output + decoder.decode();
        output += decoder.decode(value, { stream: true });
      }
    };
    const deadline = Promise.withResolvers<undefined>();
    const timeout = setTimeout(() => deadline.resolve(undefined), timeoutMs);
    const result = await Promise.race([Promise.all([read(), proc.exited]), deadline.promise])
      .finally(() => clearTimeout(timeout));
    if (!result) {
      void reader.cancel();
      if (proc.exitCode === null) proc.kill("SIGKILL");
      return undefined;
    }
    const [stdout, code] = result;
    if (code !== 0) return undefined;
    const line = stdout
      .split("\n")
      .filter((x) => x.startsWith("__SUPERGIT_PATH__"))
      .at(-1);
    const path = line?.slice("__SUPERGIT_PATH__".length).trim();
    return path && path.includes(":") ? path : undefined;
  } catch {
    return undefined;
  }
}

/** The user's default interactive shell with appropriate flags.
 *  Used by /api/shell-default and cmdForOpenSession-equivalent logic. */
/** Pick a POSIX login shell that actually EXISTS on this box. The old
 *  hard-coded `/bin/zsh` fallback failed on minimal servers (e.g. a fresh
 *  Debian remote daemon) where zsh isn't installed — the spawned terminal
 *  died with "/bin/zsh: No such file or directory". Prefer bash (near-
 *  universal), then sh (POSIX-guaranteed), then zsh. `exists` is injected
 *  so the choice is unit-testable without touching the filesystem. */
export function firstExistingPosixShell(
  exists: (p: string) => boolean,
): string {
  for (const cand of ["/bin/bash", "/usr/bin/bash", "/bin/sh", "/bin/zsh"]) {
    if (exists(cand)) return cand;
  }
  return "/bin/sh"; // POSIX guarantees /bin/sh — last-resort even if stat lied
}

export function defaultLoginShell(deps?: {
  exists?: (p: string) => boolean;
  platform?: NodeJS.Platform;
}): { shell: string; args: string[] } {
  const exists = deps?.exists ?? ((p: string) => existsSync(p));
  const platform = deps?.platform ?? process.platform;
  const shell =
    process.env.SHELL ||
    process.env.COMSPEC ||
    (platform === "win32" ? "powershell.exe" : firstExistingPosixShell(exists));
  const base = shell.toLowerCase().replace(/\\/g, "/");
  if (base.includes("powershell") || base.includes("pwsh"))
    return { shell, args: ["-NoLogo"] };
  if (base.includes("cmd")) return { shell, args: [] };
  // /bin/sh is typically dash, which doesn't accept -l the same way; but
  // -l is harmless on sh/bash/zsh as a login flag, so keep it uniform.
  return { shell, args: ["-l"] };
}

export interface ShellOption {
  shell: string;
  args: string[];
  label: string;
}

export function selectedRemoteForRepo(opts: {
  selectedRemotes: Record<string, string>;
  repoId: string;
  remotes: { name: string }[];
}): string | null {
  const selected = opts.selectedRemotes[opts.repoId];
  if (selected && opts.remotes.some((r) => r.name === selected)) {
    return selected;
  }
  return (
    opts.remotes.find((r) => r.name === "origin")?.name ??
    opts.remotes[0]?.name ??
    null
  );
}

/** The interactive shells a user can pick for a plain terminal column on THIS
 *  box. On Windows we surface BOTH PowerShell and CMD (both ship with every
 *  install), so the new-session picker offers each as its own entry —
 *  PowerShell first, because its PSReadLine line editor gives working
 *  arrow-key history over SSH, whereas cmd.exe behind a ConPTY pipe has no
 *  console line editor and just echoes the raw `^[[A`. On POSIX there's a
 *  single login shell, so we return one entry and the picker shows today's
 *  single "Terminal". Env is injected so the choice is unit-testable. */
export function availableShells(deps?: {
  exists?: (p: string) => boolean;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
}): ShellOption[] {
  const platform = deps?.platform ?? process.platform;
  const env = deps?.env ?? process.env;
  if (platform === "win32") {
    const cmd = env.COMSPEC || "cmd.exe";
    return [
      { shell: "powershell.exe", args: ["-NoLogo"], label: "PowerShell" },
      { shell: cmd, args: [], label: "CMD" },
    ];
  }
  const def = defaultLoginShell({ exists: deps?.exists, platform });
  return [{ shell: def.shell, args: def.args, label: "Terminal" }];
}

export const URL_RE =
  /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[(?:::1|::)\]|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}):\d{1,5}[^\s'")}\]>]*/g;

export function urlPriority(url: string): number {
  try {
    const host = new URL(url).hostname;
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]")
      return 2;
    if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return 1;
  } catch {}
  return 0;
}

const COMMAND_PAGE_LIMIT = 12;
const COMMAND_LINE_LIMIT = 8192;

// Classify the words immediately before the URL. Vite's arrow and the
// [service] prefix used by multi-process launchers can precede these labels.
function commandUrlEvidence(prefix: string): number {
  if (
    /(?:^|[\]➜])\s*(?:local|frontend|web(?: app)?|dashboard|app url):\s*$/i.test(
      prefix,
    )
  )
    return 3;
  if (/(?:^|[\]➜])\s*network:\s*$/i.test(prefix)) return 1;
  if (
    /(?:^|[\]➜])\s*(?:api|backend|docs|preview|screenshots|cf worker|minio ui|logto):\s*$/i.test(
      prefix,
    ) ||
    /\b(?:listening (?:on|at)|ready (?:on|at)|running (?:on|at)|available (?:on|at)|started (?:on|at))\s*:?\s*$/i.test(
      prefix,
    )
  )
    return 2;
  return 0;
}

interface CommandPage {
  url: string;
  evidence: number;
  localPriority: number;
  root: boolean;
  order: number;
}

function compareCommandPages(a: CommandPage, b: CommandPage): number {
  return (
    b.evidence - a.evidence ||
    b.localPriority - a.localPriority ||
    (a.evidence === 3 ? b.order - a.order : a.order - b.order)
  );
}

/** Read each completed PTY line once and keep a small ranked list of pages. */
export function watchCommandUrls(
  handle: {
    subscribe(sub: {
      onData(chunk: Uint8Array): void;
      onExit(): void;
    }): () => void;
  },
  publish: (urls: string[]) => void,
  excludedPort: number,
): () => void {
  const decoder = new TextDecoder();
  const announced = new Map<string, CommandPage>();
  const mentioned = new Map<string, CommandPage>();
  let order = 0;
  let hasServerAnnouncement = false;
  let lastPublished: string[] = [];
  let lineTail = "";
  let exited = false;
  let unsubscribe: (() => void) | undefined;

  function scan(line: string): boolean {
    const clean = line
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
    let changed = false;
    for (const match of clean.matchAll(URL_RE)) {
      const evidence = commandUrlEvidence(clean.slice(0, match.index));
      // Once there is a server announcement, health checks and request paths
      // printed afterwards should not add entries or trigger UI updates.
      if (!evidence && hasServerAnnouncement) continue;
      let url = match[0].replace(/[.,;:]+$/, "");
      const parsed = URL.parse(url);
      if (
        !parsed ||
        Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)) ===
          excludedPort
      )
        continue;
      if (parsed.hostname === "0.0.0.0" || parsed.hostname === "[::]") {
        parsed.hostname = "localhost";
        url = parsed.href;
      }
      if (evidence >= 2) hasServerAnnouncement = true;
      const root = parsed.pathname === "/" && !parsed.search && !parsed.hash;
      const pages = evidence ? announced : mentioned;
      const key = evidence ? parsed.href : parsed.origin;
      const existing = pages.get(key);
      if (
        existing &&
        (evidence ? existing.evidence >= evidence : existing.root || !root)
      )
        continue;
      pages.set(key, {
        url,
        evidence,
        localPriority: urlPriority(url),
        root,
        order: existing?.order ?? ++order,
      });
      if (pages.size > COMMAND_PAGE_LIMIT) {
        const worst = [...pages.entries()]
          .sort((a, b) => compareCommandPages(a[1], b[1]))
          .at(-1)!;
        pages.delete(worst[0]);
      }
      changed = true;
    }
    return changed;
  }

  unsubscribe = handle.subscribe({
    onData(chunk) {
      if (exited) return;
      const lines = (lineTail + decoder.decode(chunk, { stream: true })).split(
        /[\r\n]/,
      );
      // Keep an incomplete line for the next chunk. Publishing it now can
      // turn a split at :51|73 or /ap|p into a permanently bogus page.
      lineTail = lines.pop()!.slice(-COMMAND_LINE_LIMIT);
      let changed = false;
      for (const line of lines)
        if (scan(line.slice(-COMMAND_LINE_LIMIT))) changed = true;
      if (!changed) return;
      const known = [...announced.values()];
      const options = hasServerAnnouncement
        ? known
        : [...known, ...mentioned.values()];
      const unique = new Map<string, string>();
      for (const page of options.sort(compareCommandPages)) {
        const key = new URL(page.url).href;
        if (!unique.has(key)) unique.set(key, page.url);
        if (unique.size === COMMAND_PAGE_LIMIT) break;
      }
      const urls = [...unique.values()];
      if (
        urls.length === lastPublished.length &&
        urls.every((url, i) => url === lastPublished[i])
      )
        return;
      lastPublished = urls;
      publish(urls);
    },
    onExit() {
      exited = true;
      unsubscribe?.();
    },
  });
  if (exited) unsubscribe();
  return () => {
    exited = true;
    unsubscribe?.();
  };
}

export interface RequestRateSnapshot {
  windowMs: number;
  elapsedMs: number;
  total: number;
  perSec: number;
  top: Array<{ path: string; count: number }>;
}

export function summarizeRequestCounts(
  entries: Iterable<[string, number]>,
  opts: {
    windowStartedAt: number;
    now: number;
    windowMs: number;
    limit?: number;
  },
): RequestRateSnapshot {
  const rows = [...entries].filter(
    ([, count]) => Number.isFinite(count) && count > 0,
  );
  const total = rows.reduce((sum, [, count]) => sum + count, 0);
  const top = rows
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, opts.limit ?? 8)
    .map(([path, count]) => ({ path, count }));
  const elapsedMs = Math.max(0, opts.now - opts.windowStartedAt);
  return {
    windowMs: opts.windowMs,
    elapsedMs,
    total,
    perSec: elapsedMs > 0 ? total / (elapsedMs / 1000) : 0,
    top,
  };
}

/** Strip a hostname down to a path-safe identifier — used as a
 *  directory name on the receiver's filesystem when an imported
 *  session lands. Keeps letters, digits, dot, dash, underscore. Any
 *  other character becomes a single dash, and the result is lowercased
 *  + truncated so collisions across casing or pathological hostnames
 *  don't blow up the file system. */
export function sanitiseMachineId(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "unknown";
}

/** Coerce an untyped /api/notes payload field into the AttachmentKind
 *  the store expects. Anything other than the two known values
 *  returns undefined — the store then treats it as "leave the existing
 *  kind alone" on PUT, and "default to note" on POST. */
export function parseKind(v: unknown): AttachmentKind | undefined {
  return v === "note" || v === "link" || v === "emoji" ? v : undefined;
}

/** Same posture for `target`. The whole object is dropped if any field
 *  is malformed; we don't half-accept (a note with a recognised type
 *  but an empty value would render as a broken chip in the UI). */
export function parseTarget(v: unknown): LinkTarget | undefined {
  if (!v || typeof v !== "object") return undefined;
  const obj = v as {
    type?: unknown;
    value?: unknown;
    label?: unknown;
    subtitle?: unknown;
    meta?: unknown;
  };
  if (typeof obj.value !== "string" || obj.value.length === 0) return undefined;
  if (
    obj.type === "url" ||
    obj.type === "commit" ||
    obj.type === "session" ||
    obj.type === "file" ||
    obj.type === "command"
  ) {
    const target: LinkTarget = { type: obj.type, value: obj.value };
    // Display-snapshot fields are pass-through with a string + length
    // guard — empty strings would write empty frontmatter keys we'd
    // then re-parse as empty values, which is fine but pointless.
    if (typeof obj.label === "string" && obj.label.length > 0) {
      target.label = obj.label;
    }
    if (typeof obj.subtitle === "string" && obj.subtitle.length > 0) {
      target.subtitle = obj.subtitle;
    }
    if (typeof obj.meta === "string" && obj.meta.length > 0) {
      target.meta = obj.meta;
    }
    if (
      typeof (obj as { agent?: unknown }).agent === "string" &&
      (obj as { agent: string }).agent.length > 0
    ) {
      target.agent = (obj as { agent: string }).agent;
    }
    if (
      typeof (obj as { provider?: unknown }).provider === "string" &&
      (obj as { provider: string }).provider.length > 0
    ) {
      target.provider = (obj as { provider: string }).provider;
    }
    if (
      typeof (obj as { repoId?: unknown }).repoId === "string" &&
      (obj as { repoId: string }).repoId.length > 0
    ) {
      target.repoId = (obj as { repoId: string }).repoId;
    }
    if (
      typeof (obj as { cwd?: unknown }).cwd === "string" &&
      (obj as { cwd: string }).cwd.length > 0
    ) {
      target.cwd = (obj as { cwd: string }).cwd;
    }
    if (
      typeof (obj as { command?: unknown }).command === "string" &&
      (obj as { command: string }).command.length > 0
    ) {
      target.command = (obj as { command: string }).command;
    }
    const runMode = (obj as { runMode?: unknown }).runMode;
    if (
      runMode === "internal" ||
      runMode === "external" ||
      runMode === "shell"
    ) {
      target.runMode = runMode;
    }
    return target;
  }
  return undefined;
}

/** Minimal HTML-entity decoder for &amp; / &lt; / &gt; / &quot; /
 *  &#NN; / &#xNN; — enough to make `<title>` text human-readable
 *  without pulling in a full HTML parser. Unknown named entities are
 *  left untouched. */
export function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) =>
      String.fromCodePoint(parseInt(h, 16)),
    )
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/** Run a dashboard command in a PTY that closes on success, but keeps its
 * output visible and becomes an interactive shell after failure. */
export function internalCommandTerminalArgs(
  command: string,
  platform: "win32" | "linux" | "darwin" | string,
  interactiveShell = "/bin/sh",
  commandShell = "cmd.exe",
): string[] {
  if (platform === "win32") {
    return [
      commandShell,
      "/d",
      "/v:on",
      "/s",
      "/c",
      `${command}\r\nset "_TREETOP_EXIT=!errorlevel!"\r\nif not "!_TREETOP_EXIT!"=="0" (echo. & echo Treetop: Command failed with exit code !_TREETOP_EXIT!. Shell remains open. & "%COMSPEC%" /d /k & exit /b 0)`,
    ];
  }
  return [
    "sh",
    "-c",
    'sh -c "$1"\n_treetop_exit=$?\nif [ "$_treetop_exit" -ne 0 ]; then\n  printf "\\nTreetop: Command failed with exit code %s. Shell remains open.\\n" "$_treetop_exit" >&2\n  if [ ! -x "$2" ]; then\n    printf "Treetop: Interactive shell %s is unavailable.\\n" "$2" >&2\n    exit 127\n  fi\n  "$2" -i\nfi\nexit 0',
    "treetop-command",
    command,
    interactiveShell,
  ];
}

/**
 * Patch one worktree's freshly-recomputed git details into a cached
 * `/api/repos` payload array, IN PLACE. Returns true if a matching
 * worktree was found and updated.
 *
 * The fs watcher recomputes a single worktree's `getWorktreeDetails`
 * (fileStatus / branchStatus / lastCommit) after a change. The route's
 * full-payload `reposCache` short-circuits before any rebuild, so just
 * deleting the per-worktree details cache is invisible until that payload
 * TTL expires AND a later cache-missing fetch happens — leaving push/pull/
 * dirty badges stale for an unbounded time. Splicing the new details into
 * the cached row keeps the badges live without forcing a full rebuild (and
 * its expensive `detectAgents` JSONL scan). Non-detail fields the enrich
 * adds — `agents`, `branch`, `path`, … — are preserved by spreading the
 * existing row first.
 */
export function patchWorktreeDetailsInRepos(
  repos: Array<{ worktrees?: unknown }>,
  wtPath: string,
  details: Record<string, unknown>,
): boolean {
  for (const repo of repos) {
    const wts = repo.worktrees;
    if (!Array.isArray(wts)) continue;
    const idx = wts.findIndex(
      (w) => w && (w as { path?: unknown }).path === wtPath,
    );
    if (idx >= 0) {
      wts[idx] = { ...wts[idx], ...details };
      return true;
    }
  }
  return false;
}

/** Watchers also fire for git bookkeeping writes such as FETCH_HEAD. Only a
 * semantic detail change is useful to renderer subscribers. */
export function worktreeDetailsChanged(
  previous: unknown,
  next: unknown,
): boolean {
  return previous === undefined || !isDeepStrictEqual(previous, next);
}

export function invalidateReposCacheRuntime<TInflight, TCache>({
  cache,
  inflight,
  generation,
  preserveSnapshot = false,
}: {
  cache: TCache | null;
  inflight: TInflight | null;
  generation: number;
  preserveSnapshot?: boolean;
}): { cache: TCache | null; inflight: TInflight | null; generation: number } {
  return {
    cache: preserveSnapshot ? cache : null,
    inflight,
    generation: generation + 1,
  };
}

export function codexThreadIdFromTitleSource(source: string): string | undefined {
  const livePrefix = "__codex_app__:";
  if (source.startsWith(livePrefix)) return source.slice(livePrefix.length);
  const m = basename(source).match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.jsonl)?$/i,
  );
  return m?.[1];
}

export function applyCodexThreadTitleIndex(
  raw: string,
  source: string,
  title: string,
  updatedAt: string,
): { raw: string; changed: boolean; matched: number; appended: boolean } {
  const threadId = codexThreadIdFromTitleSource(source);
  if (!threadId) return { raw, changed: false, matched: 0, appended: false };

  const trimmed = title.trim();
  if (!trimmed && !raw.trim()) {
    return { raw, changed: false, matched: 0, appended: false };
  }

  const lines = raw.trimEnd() ? raw.trimEnd().split(/\n/) : [];
  const nextLines: string[] = [];
  let insertAt: number | undefined;
  let retained: Record<string, unknown> | undefined;
  let matched = 0;

  for (const line of lines) {
    if (!line.trim()) {
      nextLines.push(line);
      continue;
    }
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj.id !== threadId) {
        nextLines.push(line);
        continue;
      }
      matched += 1;
      insertAt ??= nextLines.length;
      retained = obj;
    } catch {
      nextLines.push(line);
    }
  }

  if (!retained && !trimmed) {
    return { raw, changed: false, matched, appended: false };
  }

  const row: Record<string, unknown> = retained ? { ...retained } : { id: threadId };
  if (trimmed) row.thread_name = trimmed;
  else delete row.thread_name;
  row.updated_at = updatedAt;

  const nextLine = JSON.stringify(row);
  if (insertAt === undefined) nextLines.push(nextLine);
  else nextLines.splice(insertAt, 0, nextLine);

  const nextRaw = nextLines.length ? `${nextLines.join("\n")}\n` : "";
  return {
    raw: nextRaw,
    changed: nextRaw !== raw,
    matched,
    appended: matched === 0,
  };
}

export function extractIconHrefs(html: string): string[] {
  const out: string[] = [];
  // <link rel="icon" ...>, <link rel="shortcut icon" ...>, apple-touch-icon
  const linkRe = /<link\b([^>]*)>/gi;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) !== null) {
    const attrs = m[1] ?? "";
    if (!/rel\s*=\s*["']?[^"'>]*icon/i.test(attrs)) continue;
    const hrefMatch = attrs.match(/href\s*=\s*["']([^"']+)["']/i);
    if (hrefMatch?.[1]) out.push(hrefMatch[1]);
  }
  return out;
}
/** Keep a slow shared repo scan from leaving reloads without headers or timing out. */
export function createReplayNDJSONStream() {
  const latest=new Map<string,string>();
  const subscribers=new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder=new TextEncoder();
  let closed=false, failure: unknown;
  return {
    publish(value:string,key?:string) {
      if(closed) return;
      if(key!==undefined) latest.set(key,value);
      for(const subscriber of subscribers) {
        try {subscriber.enqueue(encoder.encode(value));}
        catch {subscribers.delete(subscriber);} // A disconnected client must not end another client's scan.
      }
    },
    subscribe() {
      let subscriber: ReadableStreamDefaultController<Uint8Array>;
      return new ReadableStream<Uint8Array>({
        start(controller) {
          subscriber=controller;
          for(const value of latest.values()) controller.enqueue(encoder.encode(value));
          if(closed) {if(failure) controller.error(failure);else controller.close();}
          else subscribers.add(controller);
        },
        cancel() {subscribers.delete(subscriber);},
      });
    },
    close(error?:unknown) {
      if(closed) return;
      closed=true;failure=error;
      for(const subscriber of subscribers) {
        try {if(error) subscriber.error(error);else subscriber.close();}
        catch { /* This client disconnected before completion. */ }
      }
      subscribers.clear();
    },
  };
}

export function pendingNDJSONStream(initial: Promise<string>, pending: Promise<string>, heartbeatMs = 10_000): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => { stopped = true; clearInterval(timer); };
  // Observe rejection immediately, even while the initial manifest is loading.
  const completion = pending.then(value => ({value}), error => ({error}));
  return new ReadableStream({
    start(controller) {
      const emit = (value: string) => { if (!stopped) controller.enqueue(encoder.encode(value)); };
      timer = setInterval(() => emit("\n"), heartbeatMs);
      void (async () => {
        try {
          emit(await initial);
          const result = await completion;
          if ("error" in result) throw result.error;
          emit(result.value);
          if (!stopped) controller.close();
        } catch (error) { if (!stopped) controller.error(error); }
        finally { stop(); }
      })();
    },
    cancel: stop,
  });
}
