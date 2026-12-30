/**
 * Detect active AI agent sessions (Claude Code, OpenAI Codex CLI, VSCode
 * Copilot Chat) by scanning each agent's known filesystem layout. Each
 * scanner is independent and best-effort — a missing or unreadable dir
 * just yields zero sessions, no error propagates.
 *
 * The daemon does not start agents; this is observation only.
 */

import { claudePromptExcerpt } from "@treetop/nicifier";
import type { Stats } from "node:fs";
import { readdir, stat, readFile, open } from "node:fs/promises";
import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createLimiter } from "./concurrency";

export type AgentKind = "claude" | "codex" | "copilot" | "ollama";

export interface SessionTokenUsageSegment {
  model?: string;
  at?: string;
  standardOnly?: boolean;
  usage: {
    input: number;
    cachedInput: number;
    cacheWriteInput: number;
    cacheWriteInput1h?: number;
    output: number;
    reasoningOutput: number;
    total: number;
  };
}

export interface AgentSession {
  agent: AgentKind;
  /** Resolved absolute path of the cwd the agent was working in. */
  cwd: string;
  /** Set when the session was imported from another machine via the
   *  session-share flow. Carries the originating machine's friendly
   *  label so the UI can render an "↓ from <machine>" chip without
   *  needing a second fetch. Absent for native sessions. */
  importedFrom?: string;
  /** ISO timestamp of when the session was imported (from the sidecar
   *  manifest's `importedAt`). Pairs with `importedFrom` to render an
   *  "imported from <machine> at <date>" tooltip. Absent for native
   *  sessions and for legacy sidecars that predate the field. */
  importedAt?: string;
  /** ISO timestamp; we use the session file mtime. */
  lastActive: string;
  /** Per-agent session id where available (used for resume). */
  sessionId?: string;
  /** File path the session was discovered at. Useful for debugging. */
  source: string;
  /** Current on-disk transcript size. Cheap stat metadata used by the UI to
   *  make unusually large sessions visible before the user resumes them. */
  fileSizeBytes?: number;
  /** Cumulative provider-reported session usage, including cached input. */
  totalTokens?: number;
  /** Short human-readable title: Claude's auto-summary or the first user
   *  prompt, capped to ~80 chars. Undefined when nothing usable was found. */
  title?: string;
  /** The most recent *user* message in the session (capped). Surfaced on
   *  hover in the session picker so you can tell sessions apart even when
   *  the title's identical or generic. */
  lastUserMessage?: string;
  /** User-provided title for this session (stored in the workspace,
   *  keyed by `source`). When set, the UI prefers it over `title`. */
  manualTitle?: string;
  /** Short AI-generated label produced alongside the Ollama summary
   *  (stored in `<workspace>/summaries/<key>.md`). Shown as the session
   *  name when there's no `manualTitle`, and as the rename placeholder. */
  aiTitle?: string;
  /** First user prompt, cleaned. Surfaced in the session popover so the
   *  reader can recall what kicked the session off, independently of
   *  `title` (which may have come from a `summary` line). */
  firstUserMessage?: string;
  /** Up to the last 3 user prompts, oldest-first. The most recent one
   *  is also available as `lastUserMessage`. */
  lastUserMessages?: string[];
  /** Total number of non-empty user prompts in the session. Used to
   *  render "[… N more messages …]" between the first and the last 3
   *  in the tooltip. */
  userMessageCount?: number;
  /** Total messages in the session — both user and assistant turns
   *  for Claude; both user-role and assistant-role response_items for
   *  Codex. Surfaced as a cell in the agents popover so the user can
   *  tell at a glance how much conversation each session contains. */
  messageCount?: number;
  /** User + assistant turns with timestamps in the last 4 hours.
   *  Rough activity indicator for the dock's "hot session" badge. */
  recentMessageCount?: number;
  /** ISO timestamp of the last actual user/assistant message in the
   *  JSONL. Use this for "when was this session last touched by a
   *  human/AI" rather than `lastActive` (file mtime), which is
   *  inflated by `claude --resume` and other side writes. */
  lastMessageTs?: string;
  /** Estimated tokens currently in the agent's context window before
   *  the next prompt. For Claude this is exact (last assistant turn's
   *  `usage.input + cache_read + cache_creation`). For Codex 0.130+
   *  it's also exact when a `token_count` event is present
   *  (`last_token_usage.input_tokens`); otherwise it falls back to a
   *  chars/4 estimate. The UI surfaces this in the session header so
   *  the user can eyeball how close they are to the model's context
   *  cap. */
  contextTokens?: number;
  /** True when `contextTokens` came from an authoritative usage block
   *  (Claude `message.usage` / Codex `token_count` event), false when
   *  it's a chars/4 estimate. The UI prefixes estimates with `~`. */
  contextTokensExact?: boolean;
  /** Model context window in tokens, when the JSONL ships it. Codex
   *  0.130+ writes `info.model_context_window` in every `token_count`
   *  event — using that is more accurate than guessing from the
   *  model id, especially for OpenAI's per-deployment cap variations.
   *  The UI prefers this over its model-id heuristic when present. */
  contextWindow?: number;
  /** Model id (e.g. `claude-sonnet-4-6`, `claude-opus-4-7-20250101`,
   *  `gpt-5.5`). Used by the UI for display and, when `contextWindow`
   *  isn't shipped, as the fallback heuristic for the context cap. */
  model?: string;
  /** Compact whole-session usage, grouped by model and UTC day so the UI
   *  can apply historical/model-specific prices without loading the JSONL. */
  pricingUsage?: SessionTokenUsageSegment[];
  /** False while a large Claude transcript is only represented by its tail. */
  pricingUsageExact?: boolean;
}

/** Recover only exact Codex process/session evidence; never guess by newest cwd. */
export async function resolveCodexTerminalOwners(
  terminals: readonly {id:string;agent?:string;ownerId?:string;pid:number;cwd:string;createdAt:string;exitedAt?:string}[],
  sessions: readonly AgentSession[],
  databasePath = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "logs_2.sqlite"),
): Promise<Map<string,string>> {
  const owners = new Map<string,string>();
  const unresolved = terminals.filter(t => t.agent === "codex" && !t.exitedAt && t.ownerId?.startsWith("__new__:codex:") && Number.isSafeInteger(t.pid) && t.pid > 0);
  if (!unresolved.length) return owners;
  try { await stat(databasePath); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return owners; throw error; }
  const database = new Database(databasePath, {readonly:true,create:false});
  try {
    const cwdKey = (cwd:string) => process.platform === "win32" ? resolve(cwd).toLowerCase() : resolve(cwd);
    for (const terminal of unresolved) {
      const ids = [...new Set(sessions.filter(s => s.agent === "codex" && s.sessionId).map(s => s.sessionId!))];
      const since = Math.floor(Date.parse(terminal.createdAt)/1000);
      if (!ids.length || !Number.isFinite(since)) continue;
      // thread_id is indexed. Read only matching session IDs, not log bodies.
      const rows = database.query(`SELECT DISTINCT thread_id,process_uuid FROM logs WHERE thread_id IN (${ids.map(()=>"?").join(",")}) AND process_uuid GLOB ? AND ts >= ? LIMIT 2`)
        .all(...ids, `pid:${terminal.pid}:*`, since) as {thread_id:string;process_uuid:string}[];
      if (rows.length === 1 && sessions.some(s => s.agent === "codex" && s.sessionId === rows[0]!.thread_id && cwdKey(s.cwd) === cwdKey(terminal.cwd)))
        owners.set(terminal.id,rows[0]!.thread_id);
    }
  } finally { database.close(); }
  return owners;
}

export const CLAUDE_ROOT = () => join(homedir(), ".claude", "projects");

/** Claude Code encodes a session's cwd into a flat dir name under
 *  `~/.claude/projects/` by replacing any path/non-identifier
 *  character with `-`. Verified by inspecting real Claude project
 *  dirs: `/.git/` → `--git-`, `~` → `-`, `.` → `-`. Our previous
 *  implementation only replaced `/`, `\`, `:` and skipped `.`/`~`,
 *  which broke `claude --resume` on cwds containing those characters
 *  (e.g. a folder literally named `package~` — we landed the JSONL
 *  in `<...>js-package~` but Claude looked in `<...>js-package-`).
 *
 *  The filesystem is case-insensitive on Windows + macOS (default
 *  APFS) but case-preserving — the first invocation in a given cwd
 *  locks the casing, and subsequent invocations (potentially with a
 *  differently-cased cwd string) keep appending into the same dir.
 *  We mirror that: encode literally, but if a case-insensitive
 *  sibling already exists, reuse its exact casing so we land in the
 *  same dir Claude itself would write to. */
export async function claudeProjectDirForCwd(
  cwd: string,
  projectsRoot: string = CLAUDE_ROOT(),
): Promise<string> {
  // Strip a single trailing slash/backslash before encoding, otherwise
  // `/p` and `/p/` produce different dirs (`-p` vs `-p-`) and a synced
  // session whose cwd happened to carry a trailing separator becomes
  // invisible to `claude --resume` from the canonical no-trailing form.
  const normalized = cwd.replace(/[/\\]+$/, "") || cwd;
  // Anything not [A-Za-z0-9-] becomes a dash. This matches Claude's
  // own encoder — keep this in sync if Claude's behaviour ever
  // changes (e.g. starts preserving underscores).
  const encoded = normalized.replace(/[^A-Za-z0-9-]/g, "-");
  let entries: string[];
  try {
    entries = await readdir(projectsRoot);
  } catch {
    return join(projectsRoot, encoded);
  }
  const lower = encoded.toLowerCase();
  for (const e of entries) {
    if (e.toLowerCase() === lower) return join(projectsRoot, e);
  }
  return join(projectsRoot, encoded);
}

const CODEX_ROOTS = () => [
  join(homedir(), ".codex", "sessions"),
  join(homedir(), ".config", "openai-codex", "sessions"),
];

const COPILOT_WS_ROOT = () => {
  if (process.platform === "darwin") {
    return join(
      homedir(),
      "Library",
      "Application Support",
      "Code",
      "User",
      "workspaceStorage",
    );
  }
  if (process.platform === "linux") {
    return join(homedir(), ".config", "Code", "User", "workspaceStorage");
  }
  if (process.platform === "win32") {
    return join(
      homedir(),
      "AppData",
      "Roaming",
      "Code",
      "User",
      "workspaceStorage",
    );
  }
  return "";
};

/** Read a session file line by line and return the value of the first
 *  occurrence of `field`. Returns null if not found or not a string. */
export async function readJsonlField(
  path: string,
  field: string,
): Promise<string | null> {
  let content: string;
  try {
    content = await readFile(path, "utf-8");
  } catch {
    return null;
  }
  for (const line of content.split("\n")) {
    if (!line) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const val = obj[field];
      if (typeof val === "string") return val;
    } catch {
      // not JSON or partial line — skip
    }
  }
  return null;
}

/** Read at most `bytes` bytes from the start of `path`. Avoids slurping
 *  multi-megabyte session files when we only need the first few events. */
async function readHead(path: string, bytes = 64 * 1024): Promise<string> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(path, "r");
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString("utf-8");
  } catch {
    return "";
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

function firstTextFromMessageContent(content: unknown, user = false): string | undefined {
  if (typeof content === "string") return user ? claudePromptExcerpt(content) : content;
  if (Array.isArray(content)) {
    for (const raw of content) {
      if (typeof raw !== "object" || raw === null) continue;
      const b = raw as Record<string, unknown>;
      if (b.type !== "text" || typeof b.text !== "string") continue;
      const text = user ? claudePromptExcerpt(b.text) : b.text;
      if (text) return text;
    }
  }
  return undefined;
}

function cleanForTitle(txt: string): string {
  // Strip Claude's injected wrapper blocks before considering the text
  // as a candidate title.
  const stripped = txt.replace(
    /<(ide_[a-z_]+|system-reminder|command-[a-z_]+|local-command-stdout|local-command-stderr|turn_aborted|task-notification)>[\s\S]*?<\/\1>/g,
    "",
  );
  return stripped.replace(/\s+/g, " ").trim();
}

/** Read at most `bytes` from the END of `path`. Used to find the most
 *  recent user message in long session files where the head doesn't
 *  contain it. The first line of the slice may be a partial line; we
 *  drop it. */
async function readTail(path: string, bytes = 64 * 1024): Promise<string> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(path, "r");
    const stats = await fh.stat();
    const fileSize = stats.size;
    const length = Math.min(bytes, fileSize);
    const start = Math.max(0, fileSize - length);
    const buf = Buffer.alloc(length);
    await fh.read(buf, 0, length, start);
    const text = buf.toString("utf-8");
    // If we didn't start at byte 0, the first line is likely a fragment.
    if (start === 0) return text;
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(nl + 1) : "";
  } catch {
    return "";
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/** Pull cwd + a short human title + last-user-message out of a Claude
 *  session JSONL. Title fallback chain: explicit `summary` → first user
 *  prompt → most recent user prompt → first assistant text. Reads the
 *  first 256KB for title material, plus the last 64KB so the most-recent
 *  user message is accurate even when the head and tail of a long
 *  session don't overlap. */
export async function readClaudeSessionMeta(
  path: string,
  mtimeMs?: number,
  snapshot?: Stats,
): Promise<{ cwd?: string; title?: string; lastUserMessage?: string }> {
  if (mtimeMs !== undefined) {
    const cached = claudeMetaCache.get(path);
    if (cached && cached.mtimeMs === mtimeMs &&
        (!snapshot || sameClaudeSnapshot(cached.snapshot, snapshot))) {
      claudeMetaCache.delete(path);
      claudeMetaCache.set(path, cached);
      return cached.result;
    }
  }
  const head = await readHead(path, 256 * 1024);
  if (!head) return {};
  let cwd: string | undefined;
  let summary: string | undefined;
  let firstUserText: string | undefined;
  let lastUserText: string | undefined;
  let firstAssistantText: string | undefined;

  const ingestUser = (raw: string | undefined) => {
    if (!raw) return;
    const cleaned = cleanForTitle(raw);
    if (!cleaned) return;
    if (!firstUserText) firstUserText = cleaned;
    lastUserText = cleaned;
  };

  for (const line of head.split("\n")) {
    if (!line) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof obj.cwd === "string" && !cwd) cwd = obj.cwd;
    if (obj.type === "summary" && typeof obj.summary === "string" && !summary) {
      summary = obj.summary;
    }
    if (obj.type === "user") {
      const msg = obj.message as { content?: unknown } | undefined;
      ingestUser(firstTextFromMessageContent(msg?.content, true));
    } else if (obj.type === "assistant" && !firstAssistantText) {
      const msg = obj.message as { content?: unknown } | undefined;
      const raw = firstTextFromMessageContent(msg?.content);
      if (raw) {
        const cleaned = cleanForTitle(raw);
        if (cleaned) firstAssistantText = cleaned;
      }
    }
  }

  // Long-session correction: also scan the file's tail for any newer user
  // messages we missed in the head.
  const tail = await readTail(path, 64 * 1024);
  if (tail) {
    for (const line of tail.split("\n")) {
      if (!line) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (obj.type === "user") {
        const msg = obj.message as { content?: unknown } | undefined;
        ingestUser(firstTextFromMessageContent(msg?.content, true));
      }
    }
  }

  let title = summary ?? firstUserText ?? lastUserText ?? firstAssistantText;
  if (title) {
    if (title.length > 120) title = title.slice(0, 119) + "…";
  }
  let lastUserMessage = lastUserText;
  if (lastUserMessage && lastUserMessage.length > 600) {
    lastUserMessage = lastUserMessage.slice(0, 599) + "…";
  }
  const result = { cwd, title, lastUserMessage };
  if (mtimeMs !== undefined) {
    claudeMetaCache.set(path, { mtimeMs, snapshot, result });
    if (claudeMetaCache.size > MAX_CLAUDE_META_CACHE) {
      const oldest = claudeMetaCache.keys().next().value;
      if (oldest !== undefined) claudeMetaCache.delete(oldest);
    }
  }
  return result;
}

/** Per-prompt cap for the tooltip-friendly user-message snapshot. The
 *  popover renders 4 messages plus a separator inside a native browser
 *  tooltip; each one needs to stay readable but compact. 360 chars is
 *  enough for a paragraph; longer messages get ellipsized. */
const USER_MESSAGE_CAP = 360;

function capForTooltip(s: string): string {
  if (s.length <= USER_MESSAGE_CAP) return s;
  return s.slice(0, USER_MESSAGE_CAP - 1) + "…";
}

/** Stream the whole session file and collect just the user-message
 *  shape used by the session popover tooltip: the first user prompt,
 *  the last 3, and the total count. Lines that don't contain
 *  `"type":"user"` are skipped without parsing; matching lines are
 *  JSON-parsed and their text content extracted via the same
 *  cleanForTitle pipeline that produces titles, so wrapper junk
 *  (`<command-name>`, `<ide_opened_file>`, etc.) is excluded.
 *
 *  Returns zeroed stats on read failure, so a missing or unreadable
 *  file just leaves the popover with the title and nothing else —
 *  no error propagates. */
interface ClaudeUserScanResult {
  firstUserMessage?: string;
  lastUserMessages: string[];
  userMessageCount: number;
  /** Total user + assistant turns. Tool-result-only "user" entries
   *  (Anthropic's API convention; the parser relabels these as role
   *  "tool" elsewhere) are excluded from this count. */
  totalMessageCount: number;
  /** Sum of `input_tokens + cache_read_input_tokens +
   *  cache_creation_input_tokens` on the most recent assistant turn
   *  that carried a `message.usage` block. Treated as "context size
   *  the model saw on its last turn" — a close proxy for what the
   *  next prompt will be carrying in. Undefined if no assistant turn
   *  carried usage (fresh sessions / old logs). */
  lastContextTokens?: number;
  /** `message.model` from the same most-recent-usage assistant turn.
   *  The UI uses this to pick a context-window cap (200k vs 1M). */
  model?: string;
  /** User + assistant turns whose `timestamp` falls within the last
   *  RECENT_WINDOW_MS. Rough activity indicator — the count is fresh
   *  whenever the JSONL changes (active sessions) but goes stale for
   *  idle sessions whose file hasn't been touched since the last scan. */
  recentMessageCount: number;
  /** ISO timestamp of the most recent user/assistant message in the
   *  JSONL. Distinct from the file mtime because operations like
   *  `claude --resume` touch the file without appending new
   *  messages, which would inflate the file mtime past the actual
   *  last conversation activity. */
  lastMessageTs?: string;
  pricingUsage?: SessionTokenUsageSegment[];
  pricingUsageExact?: boolean;
}

function addSessionPricingUsage(
  result: { pricingUsage?: SessionTokenUsageSegment[] },
  segment: SessionTokenUsageSegment,
): void {
  const day = segment.at?.slice(0, 10) ?? "";
  const existing = result.pricingUsage?.find(
    (candidate) =>
      candidate.model === segment.model &&
      candidate.standardOnly === segment.standardOnly &&
      (candidate.at?.slice(0, 10) ?? "") === day,
  );
  if (!existing) {
    (result.pricingUsage ??= []).push(segment);
    return;
  }
  existing.at = segment.at ?? existing.at;
  existing.usage.input += segment.usage.input;
  existing.usage.cachedInput += segment.usage.cachedInput;
  existing.usage.cacheWriteInput += segment.usage.cacheWriteInput;
  existing.usage.cacheWriteInput1h =
    (existing.usage.cacheWriteInput1h ?? 0) +
    (segment.usage.cacheWriteInput1h ?? 0);
  existing.usage.output += segment.usage.output;
  existing.usage.reasoningOutput += segment.usage.reasoningOutput;
  existing.usage.total += segment.usage.total;
}

/** (path, mtimeMs) → previous scan result. JSONL session files don't change
 *  after a session closes, so most scans across a single /api/agents call
 *  hit the cache and skip a full readFile. A 2,000-file home directory
 *  without this cache reads gigabytes of JSONL every time /api/repos polls
 *  — which is exactly the wedge we observed. Keyed on mtimeMs (not size)
 *  because some agents rewrite files in place; mtime catches that. */
const claudeMetaCache = new Map<
  string,
  {
    mtimeMs: number;
    snapshot?: Stats;
    result: { cwd?: string; title?: string; lastUserMessage?: string };
  }
>();
const MAX_CLAUDE_META_CACHE = 5000;

export function clearClaudeMetaCache(): void {
  claudeMetaCache.clear();
}

export function sameClaudeSnapshot(a: Stats | undefined, b: Stats): boolean {
  return !!a && a.size === b.size && a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs && a.dev === b.dev && a.ino === b.ino;
}

interface UserScanCacheEntry {
  snapshot: Stats;
  result: ClaudeUserScanResult;
  fullScanDone: boolean;
  daily?: Map<string, number>;
  pending?: { start: number; before: ClaudeUserScanResult; daily: Map<string, number> };
  suffix?: Buffer;
  backfill?: Promise<void>;
}

const claudeUserScanCache = new Map<string, UserScanCacheEntry>();

const MAX_CLAUDE_USER_SCAN_CACHE = 5000;

export function clearClaudeUserScanCache(): void {
  claudeUserScanCache.clear();
}

/** Messages within this window from scan-time count toward
 *  `recentMessageCount`. 4 hours matches the dock's "recent activity"
 *  indicator granularity. */
const RECENT_WINDOW_MS = 4 * 60 * 60 * 1000;

/** A live file can grow faster than we read. Stop at the opening size,
 * decode only whole records, and keep the final unterminated line separate
 * so the next append can replay it (including a split UTF-8 character).
 * Memory is proportional to the read buffer plus the longest record. */
export async function scanClaudeJsonl(
  path: string,
  visit: (batch: string, unterminatedAt?: number) => void,
  range?: { start: number; end: number; snapshot?: Stats; onBytes?: (chunk: Buffer) => void },
): Promise<number | null> {
  const file = await open(path, "r").catch(() => null);
  if (!file) return null;
  try {
    let offset = range?.start ?? 0;
    const opened = await file.stat().catch(() => null);
    if (!opened) return null;
    const end = range?.end ?? opened.size;
    if (offset > end || end > opened.size) return null;
    if (range?.snapshot && !sameClaudeSnapshot(range.snapshot, opened) &&
        !isClaudeGrowth(range.snapshot, opened)) return null;
    const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, end - offset));
    let fragments: Buffer[] = [];
    let lineStart = offset;
    while (offset < end) {
      const read = await file
        .read(buffer, 0, Math.min(buffer.length, end - offset), offset)
        .catch(() => null);
      if (!read?.bytesRead) return null; // truncated or unreadable
      const chunk = buffer.subarray(0, read.bytesRead);
      range?.onBytes?.(chunk);
      const lf = chunk.lastIndexOf(10);
      if (lf >= 0) {
        const batch = fragments.length
          ? Buffer.concat([...fragments, chunk.subarray(0, lf)])
          : chunk.subarray(0, lf);
        visit(batch.toString("utf8"));
        fragments = [];
        lineStart = offset + lf + 1;
      }
      if (lf + 1 < chunk.length) fragments.push(Buffer.from(chunk.subarray(lf + 1)));
      offset += read.bytesRead;
    }
    if (fragments.length) visit(Buffer.concat(fragments).toString("utf8"), lineStart);
    return offset;
  } finally {
    await file.close();
  }
}

/** Parse JSONL lines and update a running ClaudeUserScanResult in
 *  place. Shared by the full-scan, tail-scan, and incremental paths. */
function ingestUserScanLines(
  lines: string,
  result: ClaudeUserScanResult,
  daily?: Map<string, number>,
): void {
  const countLines = !!daily;
  function countDay(timestamp: unknown) {
    if (!daily || typeof timestamp !== "string" || timestamp.length < 10) return;
    const date = timestamp.slice(0, 10);
    daily.set(date, (daily.get(date) ?? 0) + 1);
  }
  const recentCutoff = Date.now() - RECENT_WINDOW_MS;
  for (const line of lines.split("\n")) {
    if (!line) continue;
    if (
      !line.includes('"type":"user"') &&
      !line.includes('"type":"assistant"') &&
      !line.includes('"compact_boundary"')
    ) {
      continue;
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    // Recent-message counter: bump for any user/assistant turn whose
    // timestamp falls within the window. Checked before the
    // tool-result / isMeta filters so pure tool-result entries
    // (which aren't real user turns) still count for the "raw
    // throughput" indicator. isMeta records aren't counted because
    // they're system-injected, not user activity.
    const isRecent =
      typeof obj.timestamp === "string" &&
      Date.parse(obj.timestamp) >= recentCutoff;
    if (obj.type === "user") {
      const msg = obj.message as { content?: unknown } | undefined;
      const content = msg?.content;
      const isToolResultOnly = (() => {
        if (!Array.isArray(content)) return false;
        if (content.length === 0) return false;
        return content.every(
          (b) =>
            typeof b === "object" &&
            b !== null &&
            (b as { type?: unknown }).type === "tool_result",
        );
      })();
      if (isToolResultOnly) continue;
      // Preserve the usage report's historical definition. It includes
      // metadata turns, whereas the transcript index excludes them.
      countDay(obj.timestamp);
      if (obj.isMeta === true) continue;
      if (countLines) result.totalMessageCount++;
      if (isRecent) result.recentMessageCount++;
      if (typeof obj.timestamp === "string") {
        if (!result.lastMessageTs || obj.timestamp > result.lastMessageTs) {
          result.lastMessageTs = obj.timestamp;
        }
      }
      const raw = firstTextFromMessageContent(content, true);
      if (!raw) continue;
      const cleaned = cleanForTitle(raw);
      if (!cleaned) continue;
      const capped = capForTooltip(cleaned);
      if (!result.firstUserMessage) result.firstUserMessage = capped;
      result.lastUserMessages.push(capped);
      if (result.lastUserMessages.length > 3) result.lastUserMessages.shift();
      if (countLines) result.userMessageCount++;
    } else if (obj.type === "assistant") {
      countDay(obj.timestamp);
      if (countLines) result.totalMessageCount++;
      if (isRecent) result.recentMessageCount++;
      if (typeof obj.timestamp === "string") {
        if (!result.lastMessageTs || obj.timestamp > result.lastMessageTs) {
          result.lastMessageTs = obj.timestamp;
        }
      }
      const msg = obj.message as
        | { model?: unknown; usage?: unknown }
        | undefined;
      const usage = msg?.usage as
        | {
            input_tokens?: unknown;
            cache_read_input_tokens?: unknown;
            cache_creation_input_tokens?: unknown;
            output_tokens?: unknown;
            cache_creation?: unknown;
          }
        | undefined;
      if (usage && typeof usage === "object") {
        const inp =
          typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
        const cr =
          typeof usage.cache_read_input_tokens === "number"
            ? usage.cache_read_input_tokens
            : 0;
        const cc =
          typeof usage.cache_creation_input_tokens === "number"
            ? usage.cache_creation_input_tokens
            : 0;
        result.lastContextTokens = inp + cr + cc;
        result.model = typeof msg?.model === "string" ? msg.model : undefined;
        const output =
          typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
        const cacheCreation =
          usage.cache_creation && typeof usage.cache_creation === "object"
            ? (usage.cache_creation as Record<string, unknown>)
            : undefined;
        const cacheWrite1h =
          typeof cacheCreation?.ephemeral_1h_input_tokens === "number"
            ? cacheCreation.ephemeral_1h_input_tokens
            : 0;
        addSessionPricingUsage(result, {
          model: typeof msg?.model === "string" ? msg.model : undefined,
          at: typeof obj.timestamp === "string" ? obj.timestamp : undefined,
          standardOnly: inp + cr + cc <= 200_000,
          usage: {
            input: inp + cr + cc,
            cachedInput: cr,
            cacheWriteInput: cc,
            ...(cacheWrite1h > 0 ? { cacheWriteInput1h: cacheWrite1h } : {}),
            output,
            reasoningOutput: 0,
            total: inp + cr + cc + output,
          },
        });
      }
    } else if (obj.type === "system" && obj.subtype === "compact_boundary") {
      result.lastContextTokens = undefined;
    }
  }
}

function emptyUserScan(): ClaudeUserScanResult {
  return { lastUserMessages: [], userMessageCount: 0, totalMessageCount: 0, recentMessageCount: 0 };
}

function cacheUserScan(path: string, entry: UserScanCacheEntry): void {
  claudeUserScanCache.delete(path);
  claudeUserScanCache.set(path, entry);
  if (claudeUserScanCache.size > MAX_CLAUDE_USER_SCAN_CACHE) {
    const oldest = claudeUserScanCache.keys().next().value;
    if (oldest !== undefined) claudeUserScanCache.delete(oldest);
  }
}

// Never mutate objects already handed to a session list. A concurrent reader
// starts from the same immutable prefix, so it cannot count an append twice.
async function fullUserScan(
  path: string,
  snapshot: Stats,
  prefix?: UserScanCacheEntry,
): Promise<UserScanCacheEntry | null> {
  const result = prefix
    ? structuredClone(prefix.pending?.before ?? prefix.result)
    : emptyUserScan();
  const daily = new Map(prefix?.pending?.daily ?? prefix?.daily);
  const start = prefix?.pending?.start ?? prefix?.snapshot.size ?? 0;
  let pending: UserScanCacheEntry["pending"];
  // Verify raw bytes across the append boundary, including the preceding
  // record when the unfinished line is short. UTF-8 can split at any byte.
  const oldSuffix = prefix?.suffix;
  let suffix: Buffer = oldSuffix
    ? oldSuffix.subarray(0, Math.max(0, oldSuffix.length - (prefix!.snapshot.size - start)))
    : Buffer.alloc(0);
  const offset = await scanClaudeJsonl(path, (lines, unterminatedAt) => {
    if (unterminatedAt !== undefined) {
      pending = { start: unterminatedAt, before: structuredClone(result), daily: new Map(daily) };
    }
    ingestUserScanLines(lines, result, daily);
  }, {
    start, end: snapshot.size, snapshot,
    onBytes(chunk) {
      suffix = chunk.length >= 256
        ? Buffer.from(chunk.subarray(-256))
        : Buffer.concat([suffix.subarray(chunk.length - 256), chunk]);
    },
  });
  if (offset === null) return null;
  if (result.pricingUsage) result.pricingUsageExact = true;
  return { snapshot, result, fullScanDone: true, pending, suffix, daily };
}

const backfill = createLimiter(5);
async function queueBackgroundScan(path: string, owner: UserScanCacheEntry): Promise<void> {
  // Keep the job across tail refreshes, but revoke it on replacement,
  // truncation, invalidation or eviction. A completed prefix can catch up
  // incrementally even if another append arrived during the full scan.
  const ownsJob = () => claudeUserScanCache.get(path)?.backfill === owner.backfill;
  await Bun.sleep(50);
  await backfill(async () => {
    if (!ownsJob()) return;
    const full = await fullUserScan(path, owner.snapshot);
    if (!ownsJob()) return;
    if (full) cacheUserScan(path, full);
    else claudeUserScanCache.delete(path);
  });
}

function isClaudeGrowth(old: Stats, next: Stats): boolean {
  return next.size > old.size && old.ino === next.ino && old.dev === next.dev &&
    old.birthtimeMs === next.birthtimeMs;
}

async function canResumeUserScan(
  path: string, previous: UserScanCacheEntry, next: Stats,
): Promise<boolean> {
  const { snapshot, suffix } = previous;
  if (!previous.fullScanDone || !isClaudeGrowth(snapshot, next)) return false;
  if (!suffix?.length) return !snapshot.size;
  const start = snapshot.size - suffix.length;
  const current = await Bun.file(path).slice(start, snapshot.size).bytes().catch(() => null);
  return !!current && suffix.equals(current);
}

export async function scanClaudeUserMessages(
  path: string,
  mtimeMs?: number,
  snapshot?: Stats,
): Promise<ClaudeUserScanResult> {
  const current = snapshot ?? await stat(path).catch(() => null);
  if (!current) return emptyUserScan();
  // Read the cache after stat. A backfill can finish or lose its file during stat.
  const cached = mtimeMs === undefined ? undefined : claudeUserScanCache.get(path);
  if (cached && sameClaudeSnapshot(cached.snapshot, current)) {
    cacheUserScan(path, cached);
    return cached.result;
  }
  // Revoke the old job before awaiting the replacement read. Otherwise its
  // failed read can evict the cache slot and prevent the new scan publishing.
  let owner = cached;
  if (cached?.backfill && !isClaudeGrowth(cached.snapshot, current)) {
    claudeUserScanCache.delete(path);
    owner = undefined;
  }
  const prefix = cached && await canResumeUserScan(path, cached, current) ? cached : undefined;
  const tailBytes = 64 * 1024;
  let entry: UserScanCacheEntry;
  if (prefix || current.size <= tailBytes) {
    const full = await fullUserScan(path, current, prefix);
    if (!full) return cached?.result ?? emptyUserScan();
    entry = full;
  } else {
    const result = emptyUserScan();
    const tail = await readTail(path, tailBytes);
    ingestUserScanLines(tail, result);
    const running = cached && isClaudeGrowth(cached.snapshot, current) ? cached.backfill : undefined;
    entry = { snapshot: current, result, fullScanDone: false, backfill: running };
  }
  if (mtimeMs !== undefined && claudeUserScanCache.get(path) === owner) {
    cacheUserScan(path, entry);
    if (!entry.fullScanDone && !entry.backfill) entry.backfill = queueBackgroundScan(path, entry);
  }
  return entry.result;
}

/** Join the indexer's cold scan. A busy session can grow while that job
 * runs, so catch up to the requested snapshot from its verified prefix.
 * Never publish the tail-only estimate as a daily total. */
export async function claudeDailyMessageCounts(
  path: string, snapshot: Stats, cache: boolean,
): Promise<ReadonlyMap<string, number> | undefined> {
  const initial = cache ? claudeUserScanCache.get(path) : undefined;
  if (initial?.backfill && (sameClaudeSnapshot(initial.snapshot, snapshot) ||
      isClaudeGrowth(initial.snapshot, snapshot))) {
    await initial.backfill;
  }
  const current = cache ? claudeUserScanCache.get(path) : undefined;
  if (current?.daily && sameClaudeSnapshot(current.snapshot, snapshot)) return current.daily;
  const prefix = current && await canResumeUserScan(path, current, snapshot) ? current : undefined;
  const full = await fullUserScan(path, snapshot, prefix);
  if (full && cache && (!current || prefix) && claudeUserScanCache.get(path) === current) {
    cacheUserScan(path, full);
  }
  return full?.daily;
}

// ---------------------------------------------------------------------------
// Codex scan cache — mirrors Claude's mtime-keyed LRU so unchanged session
// files never get re-read.  All four per-file Codex helpers write into this
// combined cache entry so a single mtime check guards all of them.
// ---------------------------------------------------------------------------

export interface CodexTokenUsage {
  lastInputTokens?: number;
  modelContextWindow?: number;
  model?: string;
  pricingUsage?: SessionTokenUsageSegment["usage"];
}

interface CodexScanCacheEntry {
  mtimeMs: number;
  messageCount: number;
  contextChars: number;
  usage: CodexTokenUsage;
  meta: { cwd?: string; id?: string };
  firstUserMessage?: string;
  lastUserMessages: string[];
}

const codexScanCache = new Map<string, CodexScanCacheEntry>();
const MAX_CODEX_SCAN_CACHE = 5000;

export function clearCodexScanCache(): void {
  codexScanCache.clear();
}

/** Head bytes for session_meta (Codex 0.130+ embeds 20KB+ system prompt). */
const CODEX_HEAD_BYTES = 64 * 1024;
/** Tail bytes for token_count / turn_context. */
const CODEX_TAIL_BYTES = 64 * 1024;
const CODEX_SCAN_CONCURRENCY = 8;
const codexScanLimit = createLimiter(CODEX_SCAN_CONCURRENCY);

export interface CodexSessionOverview {
  meta: { cwd?: string; id?: string; isGuardian?: boolean };
  usage: CodexTokenUsage;
  firstUserMessage?: string;
  hasHistoryReplay: boolean;
  lastUserMessages: string[];
  messageCount?: number;
  contextTokens?: number;
  contextTokensExact?: boolean;
  lastMessageTs?: string;
}

function isCodexGuardianSource(source: unknown): boolean {
  if (!source || typeof source !== "object") return false;
  const subagent = (source as Record<string, unknown>).subagent;
  return (
    !!subagent &&
    typeof subagent === "object" &&
    (subagent as Record<string, unknown>).other === "guardian"
  );
}

function isCodexSystemInjected(text: string): boolean {
  const t = text.trimStart();
  if (t.startsWith("<")) return true;
  if (t.startsWith("# AGENTS.md") || t.startsWith("# CLAUDE.md")) return true;
  if (/^#\s+(Instructions|Context|System)\b/i.test(t)) return true;
  if (isCodexHistoryReplay(t)) return true;
  return false;
}

function isCodexHistoryReplay(text: string): boolean {
  return /^The following is the Codex agent history\b/i.test(text.trimStart());
}

function extractCodexUserText(line: string): string | undefined {
  const MSG_CAP = 200;
  try {
    const obj = JSON.parse(line) as Record<string, unknown>;
    // 0.130+
    if (
      obj.type === "response_item" &&
      typeof obj.payload === "object" &&
      obj.payload
    ) {
      const p = obj.payload as Record<string, unknown>;
      if (
        p.type === "message" &&
        p.role === "user" &&
        Array.isArray(p.content)
      ) {
        for (const block of p.content) {
          if (typeof block === "object" && block !== null) {
            const t = (block as { text?: unknown }).text;
            if (
              typeof t === "string" &&
              t.length > 0 &&
              !isCodexSystemInjected(t)
            ) {
              return t.length > MSG_CAP ? t.slice(0, MSG_CAP) + "…" : t;
            }
          }
        }
      }
    }
    // Pre-0.130
    if (
      obj.role === "user" &&
      typeof obj.content === "string" &&
      obj.content.length > 0 &&
      !isCodexSystemInjected(obj.content)
    ) {
      return obj.content.length > MSG_CAP
        ? obj.content.slice(0, MSG_CAP) + "…"
        : obj.content;
    }
  } catch {
    /* skip */
  }
  return undefined;
}

function codexLastContextTokens(value: unknown): number | undefined {
  if (!value || typeof value !== "object") return undefined;
  const usage = value as Record<string, unknown>;
  const input = usage.input_tokens;
  if (typeof input !== "number" || !Number.isFinite(input)) return undefined;
  if (input > 0) return input;

  const total = usage.total_tokens;
  const cached = usage.cached_input_tokens;
  const output = usage.output_tokens;
  const reasoning = usage.reasoning_output_tokens;
  const isCompactedContextSnapshot =
    input === 0 &&
    (cached === undefined || cached === 0) &&
    (output === undefined || output === 0) &&
    (reasoning === undefined || reasoning === 0) &&
    typeof total === "number" &&
    Number.isFinite(total) &&
    total > 0;
  return isCompactedContextSnapshot ? total : input;
}

function codexPricingUsage(
  value: unknown,
): SessionTokenUsageSegment["usage"] | undefined {
  if (!value || typeof value !== "object") return undefined;
  const usage = value as Record<string, unknown>;
  const number = (field: string): number => {
    const candidate = usage[field];
    return typeof candidate === "number" && Number.isFinite(candidate)
      ? Math.max(0, candidate)
      : 0;
  };
  const input = number("input_tokens");
  const cachedInput = number("cached_input_tokens");
  const output = number("output_tokens");
  const reasoningOutput = number("reasoning_output_tokens");
  const total = number("total_tokens") || input + output;
  if (total <= 0 && cachedInput <= 0 && reasoningOutput <= 0) return undefined;
  return {
    input,
    cachedInput,
    cacheWriteInput: 0,
    output,
    reasoningOutput,
    total,
  };
}

function ingestCodexOverviewLine(
  line: string,
  state: {
    meta: { cwd?: string; id?: string; isGuardian?: boolean };
    usage: CodexTokenUsage;
    firstUserMessage?: string;
    hasHistoryReplay: boolean;
    lastUserMessages: string[];
    messageCount: number;
    contextChars: number;
    countMessages: boolean;
    estimateContext: boolean;
    lastMessageTs?: string;
  },
): void {
  if (!line) return;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }

  if (
    !state.meta.cwd &&
    obj.type === "session_meta" &&
    typeof obj.payload === "object" &&
    obj.payload
  ) {
    const p = obj.payload as Record<string, unknown>;
    state.meta = {
      cwd: typeof p.cwd === "string" ? p.cwd : undefined,
      id: typeof p.id === "string" ? p.id : undefined,
      isGuardian: isCodexGuardianSource(p.source),
    };
  }
  if (!state.meta.cwd && typeof obj.cwd === "string") {
    state.meta = { cwd: obj.cwd };
  }
  if (
    obj.type === "turn_context" &&
    typeof obj.payload === "object" &&
    obj.payload
  ) {
    const p = obj.payload as Record<string, unknown>;
    if (typeof p.model === "string") state.usage.model = p.model;
  }
  if (
    obj.type === "event_msg" &&
    typeof obj.payload === "object" &&
    obj.payload
  ) {
    const p = obj.payload as Record<string, unknown>;
    if (p.type === "token_count") {
      const info = p.info;
      if (info && typeof info === "object") {
        const infoObj = info as Record<string, unknown>;
        const lastInputTokens = codexLastContextTokens(
          infoObj.last_token_usage,
        );
        if (lastInputTokens !== undefined) {
          state.usage.lastInputTokens = lastInputTokens;
        }
        if (typeof infoObj.model_context_window === "number") {
          state.usage.modelContextWindow = infoObj.model_context_window;
        }
        const pricingUsage = codexPricingUsage(infoObj.total_token_usage);
        if (pricingUsage) {
          state.usage.pricingUsage = pricingUsage;
          if (
            typeof obj.timestamp === "string" &&
            (!state.lastMessageTs || obj.timestamp > state.lastMessageTs)
          ) {
            state.lastMessageTs = obj.timestamp;
          }
        }
      }
    }
  }

  const isCodexMessage =
    obj.type === "response_item" &&
    typeof obj.payload === "object" &&
    obj.payload &&
    (obj.payload as Record<string, unknown>).type === "message";
  const isLegacyMessage =
    typeof obj.role === "string" &&
    (obj.role === "user" || obj.role === "assistant");

  if (isCodexMessage || isLegacyMessage) {
    const payload = isCodexMessage
      ? ((obj.payload as Record<string, unknown>) ?? {})
      : obj;
    const role = payload.role;
    if (role === "user" || role === "assistant") {
      if (typeof obj.timestamp === "string") {
        if (!state.lastMessageTs || obj.timestamp > state.lastMessageTs) {
          state.lastMessageTs = obj.timestamp;
        }
      }
      if (state.countMessages) state.messageCount++;
      if (state.estimateContext) {
        const content = payload.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (typeof block === "object" && block !== null) {
              const t = (block as { text?: unknown }).text;
              if (typeof t === "string") state.contextChars += t.length;
            }
          }
        } else if (typeof content === "string") {
          state.contextChars += content.length;
        }
      }
      if (role === "user") {
        const content = payload.content;
        if (
          Array.isArray(content) &&
          content.some(
            (block) =>
              typeof block === "object" &&
              block !== null &&
              typeof (block as { text?: unknown }).text === "string" &&
              isCodexHistoryReplay((block as { text: string }).text),
          )
        )
          state.hasHistoryReplay = true;
        if (typeof content === "string" && isCodexHistoryReplay(content)) {
          state.hasHistoryReplay = true;
        }
        const text = extractCodexUserText(line);
        if (text) {
          if (!state.firstUserMessage) state.firstUserMessage = text;
          state.lastUserMessages.push(text);
          if (state.lastUserMessages.length > 3) {
            state.lastUserMessages.shift();
          }
        }
      }
    }
  }
}

export async function readCodexSessionOverview(
  path: string,
  fileSize: number,
): Promise<CodexSessionOverview> {
  const exact = fileSize <= CODEX_HEAD_BYTES + CODEX_TAIL_BYTES;
  const head = await readHead(path, exact ? fileSize : CODEX_HEAD_BYTES);
  const tail = !exact ? await readTail(path, CODEX_TAIL_BYTES) : "";
  const state = {
    meta: {} as { cwd?: string; id?: string; isGuardian?: boolean },
    usage: {
      lastInputTokens: undefined,
      modelContextWindow: undefined,
      model: undefined,
    } satisfies CodexTokenUsage,
    firstUserMessage: undefined as string | undefined,
    hasHistoryReplay: false,
    lastUserMessages: [] as string[],
    messageCount: 0,
    contextChars: 0,
    countMessages: exact,
    estimateContext: exact,
    lastMessageTs: undefined as string | undefined,
  };

  for (const line of head.split("\n")) {
    ingestCodexOverviewLine(line, state);
  }
  if (tail) {
    // Tail should update "latest" fields (model/token_count/last user
    // messages) without forcing a full transcript pass.
    state.lastUserMessages = [];
    for (const line of tail.split("\n")) {
      ingestCodexOverviewLine(line, state);
    }
  }

  let contextTokens: number | undefined;
  let contextTokensExact: boolean | undefined;
  if (
    state.usage.lastInputTokens !== undefined &&
    state.usage.lastInputTokens > 0
  ) {
    contextTokens = state.usage.lastInputTokens;
    contextTokensExact = true;
  } else if (exact && state.contextChars > 0) {
    contextTokens = Math.floor(state.contextChars / 4);
    contextTokensExact = false;
  }

  return {
    meta: state.meta,
    usage: state.usage,
    firstUserMessage: state.firstUserMessage,
    hasHistoryReplay: state.hasHistoryReplay,
    lastUserMessages: state.lastUserMessages,
    messageCount:
      exact && state.messageCount > 0 ? state.messageCount : undefined,
    contextTokens,
    contextTokensExact,
    lastMessageTs: state.lastMessageTs,
  };
}

async function ensureCodexScanCached(
  path: string,
  mtimeMs?: number,
): Promise<CodexScanCacheEntry> {
  if (mtimeMs !== undefined) {
    const cached = codexScanCache.get(path);
    if (cached && cached.mtimeMs === mtimeMs) {
      codexScanCache.delete(path);
      codexScanCache.set(path, cached);
      return cached;
    }
  }

  let fileSize = 0;
  try {
    const st = await stat(path);
    fileSize = st.size;
  } catch {
    const empty: CodexScanCacheEntry = {
      mtimeMs: mtimeMs ?? 0,
      messageCount: 0,
      contextChars: 0,
      usage: {
        lastInputTokens: undefined,
        modelContextWindow: undefined,
        model: undefined,
      },
      meta: {},
      lastUserMessages: [],
    };
    codexScanCache.set(path, empty);
    return empty;
  }

  const head = await readHead(path, CODEX_HEAD_BYTES);
  const tail =
    fileSize > CODEX_HEAD_BYTES ? await readTail(path, CODEX_TAIL_BYTES) : null;

  let meta: { cwd?: string; id?: string } = {};
  let lastInputTokens: number | undefined;
  let modelContextWindow: number | undefined;
  let model: string | undefined;
  let pricingUsage: SessionTokenUsageSegment["usage"] | undefined;

  function ingestMetaAndUsage(text: string): void {
    for (const line of text.split("\n")) {
      if (!line) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (
        !meta.cwd &&
        obj.type === "session_meta" &&
        typeof obj.payload === "object" &&
        obj.payload
      ) {
        const p = obj.payload as Record<string, unknown>;
        meta = {
          cwd: typeof p.cwd === "string" ? p.cwd : undefined,
          id: typeof p.id === "string" ? p.id : undefined,
        };
      }
      if (!meta.cwd && typeof obj.cwd === "string") {
        meta = { cwd: obj.cwd };
      }
      if (
        obj.type === "turn_context" &&
        typeof obj.payload === "object" &&
        obj.payload
      ) {
        const p = obj.payload as Record<string, unknown>;
        if (typeof p.model === "string") model = p.model;
      }
      if (
        obj.type === "event_msg" &&
        typeof obj.payload === "object" &&
        obj.payload
      ) {
        const p = obj.payload as Record<string, unknown>;
        if (p.type === "token_count") {
          const info = p.info;
          if (info && typeof info === "object") {
            const infoObj = info as Record<string, unknown>;
            const currentContextTokens = codexLastContextTokens(
              infoObj.last_token_usage,
            );
            if (currentContextTokens !== undefined) {
              lastInputTokens = currentContextTokens;
            }
            if (typeof infoObj.model_context_window === "number") {
              modelContextWindow = infoObj.model_context_window;
            }
            pricingUsage =
              codexPricingUsage(infoObj.total_token_usage) ?? pricingUsage;
          }
        }
      }
    }
  }

  ingestMetaAndUsage(head);
  if (tail) ingestMetaAndUsage(tail);

  // Streaming message count + context chars + user message extraction
  // via Bun.file().stream(). Extracts first user message and last 3
  // user messages for session previews.
  let messageCount = 0;
  let contextChars = 0;
  const needContextChars = lastInputTokens === undefined;
  let firstUserMessage: string | undefined;
  const lastUserMessages: string[] = [];
  const MAX_LAST_USER = 3;
  const MSG_CAP = 200;

  function trackUserMessage(line: string): void {
    if (!line.includes('"user"')) return;
    const text = extractCodexUserText(line);
    if (!text) return;
    if (!firstUserMessage) firstUserMessage = text;
    lastUserMessages.push(text);
    if (lastUserMessages.length > MAX_LAST_USER) lastUserMessages.shift();
  }

  try {
    const stream = Bun.file(path).stream();
    const decoder = new TextDecoder();
    let leftover = "";

    for await (const chunk of stream) {
      const text = leftover + decoder.decode(chunk, { stream: true });
      const lines = text.split("\n");
      leftover = lines.pop() ?? "";

      for (const line of lines) {
        if (!line) continue;
        if (line.includes('"response_item"')) {
          if (line.includes('"user"') || line.includes('"assistant"')) {
            messageCount++;
            if (line.includes('"user"')) trackUserMessage(line);
            if (needContextChars) {
              try {
                const obj = JSON.parse(line) as Record<string, unknown>;
                if (
                  obj.type === "response_item" &&
                  typeof obj.payload === "object" &&
                  obj.payload
                ) {
                  const p = obj.payload as Record<string, unknown>;
                  if (p.type === "message") {
                    if (Array.isArray(p.content)) {
                      for (const block of p.content) {
                        if (typeof block === "object" && block !== null) {
                          const t = (block as { text?: unknown }).text;
                          if (typeof t === "string") contextChars += t.length;
                        }
                      }
                    } else if (typeof p.content === "string") {
                      contextChars += (p.content as string).length;
                    }
                  }
                }
              } catch {
                /* count stands */
              }
            }
          }
          continue;
        }
        if (
          line.includes('"role"') &&
          (line.includes('"user"') || line.includes('"assistant"'))
        ) {
          messageCount++;
          if (line.includes('"user"')) trackUserMessage(line);
          if (needContextChars) {
            try {
              const obj = JSON.parse(line) as Record<string, unknown>;
              if (typeof obj.content === "string")
                contextChars += obj.content.length;
            } catch {
              /* skip */
            }
          }
        }
      }
    }
    if (
      leftover &&
      (leftover.includes('"response_item"') || leftover.includes('"role"'))
    ) {
      if (leftover.includes('"user"') || leftover.includes('"assistant"')) {
        messageCount++;
        if (leftover.includes('"user"')) trackUserMessage(leftover);
        if (needContextChars) {
          try {
            const obj = JSON.parse(leftover) as Record<string, unknown>;
            if (
              obj.type === "response_item" &&
              typeof obj.payload === "object" &&
              obj.payload
            ) {
              const p = obj.payload as Record<string, unknown>;
              if (p.type === "message") {
                if (Array.isArray(p.content)) {
                  for (const block of p.content) {
                    if (typeof block === "object" && block !== null) {
                      const t = (block as { text?: unknown }).text;
                      if (typeof t === "string") contextChars += t.length;
                    }
                  }
                } else if (typeof p.content === "string") {
                  contextChars += (p.content as string).length;
                }
              }
            } else if (typeof obj.content === "string") {
              contextChars += obj.content.length;
            }
          } catch {
            /* partial line */
          }
        }
      }
    }
  } catch {
    // File unreadable — keep whatever we got from head/tail.
  }

  const usage: CodexTokenUsage = {
    lastInputTokens,
    modelContextWindow,
    model,
    pricingUsage,
  };
  const entry: CodexScanCacheEntry = {
    mtimeMs: mtimeMs ?? 0,
    messageCount,
    contextChars,
    usage,
    meta,
    firstUserMessage,
    lastUserMessages,
  };

  codexScanCache.set(path, entry);
  if (codexScanCache.size > MAX_CODEX_SCAN_CACHE) {
    const oldest = codexScanCache.keys().next().value;
    if (oldest !== undefined) codexScanCache.delete(oldest);
  }

  return entry;
}

export async function scanCodexMessageCount(
  path: string,
  mtimeMs?: number,
): Promise<number> {
  const entry = await ensureCodexScanCached(path, mtimeMs);
  return entry.messageCount;
}

export async function scanCodexTokenUsage(
  path: string,
  mtimeMs?: number,
): Promise<CodexTokenUsage> {
  const entry = await ensureCodexScanCached(path, mtimeMs);
  return entry.usage;
}

export async function scanCodexContextTokens(
  path: string,
  mtimeMs?: number,
): Promise<number> {
  const entry = await ensureCodexScanCached(path, mtimeMs);
  return Math.floor(entry.contextChars / 4);
}

/** UUID pattern — Claude uses v4 UUIDs for session directories. */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** For a directory-based session (`<project>/<uuid>/`), find the most
 *  recently modified `.jsonl` inside `<uuid>/subagents/` and return its
 *  path + mtime. Returns null if nothing usable is found. */
async function bestSubagentFile(
  sessionDir: string,
): Promise<{ path: string; stats: Stats } | null> {
  const subDir = join(sessionDir, "subagents");
  let entries: string[];
  try {
    entries = await readdir(subDir);
  } catch {
    return null;
  }
  let best: { path: string; stats: Stats } | null = null;
  for (const e of entries) {
    if (!e.endsWith(".jsonl")) continue;
    const full = join(subDir, e);
    try {
      const st = await stat(full);
      if (!best || st.mtimeMs > best.stats.mtimeMs) best = { path: full, stats: st };
    } catch {
      // skip unreadable
    }
  }
  return best;
}

/** Build an AgentSession from a Claude JSONL file. Shared by both the
 *  flat-file and directory-based code paths. */
async function claudeSessionFromFile(
  sessionPath: string,
  sessionId: string,
  fileStat: Stats,
): Promise<AgentSession | null> {
  const meta = await readClaudeSessionMeta(sessionPath, fileStat.mtimeMs, fileStat);
  if (!meta.cwd) return null;
  const userStats = await scanClaudeUserMessages(sessionPath, fileStat.mtimeMs, fileStat);
  return {
    agent: "claude",
    cwd: resolve(meta.cwd),
    lastActive: fileStat.mtime.toISOString(),
    sessionId,
    source: sessionPath,
    fileSizeBytes: fileStat.size,
    title: meta.title,
    lastUserMessage: meta.lastUserMessage,
    firstUserMessage: userStats.firstUserMessage,
    lastUserMessages:
      userStats.lastUserMessages.length > 0
        ? userStats.lastUserMessages
        : undefined,
    userMessageCount:
      userStats.userMessageCount > 0 ? userStats.userMessageCount : undefined,
    messageCount:
      userStats.totalMessageCount > 0 ? userStats.totalMessageCount : undefined,
    recentMessageCount:
      userStats.recentMessageCount > 0
        ? userStats.recentMessageCount
        : undefined,
    lastMessageTs: userStats.lastMessageTs,
    contextTokens: userStats.lastContextTokens,
    contextTokensExact:
      userStats.lastContextTokens !== undefined ? true : undefined,
    model: userStats.model,
    pricingUsage: userStats.pricingUsage,
    pricingUsageExact: userStats.pricingUsageExact,
  };
}

export async function scanClaude(
  root: string = CLAUDE_ROOT(),
): Promise<AgentSession[]> {
  let projDirs: string[];
  try {
    projDirs = await readdir(root);
  } catch {
    return [];
  }
  const perProject = await Promise.all(
    projDirs.map(async (proj) => {
      const projPath = join(root, proj);
      let entries: import("node:fs").Dirent[];
      try {
        entries = await readdir(projPath, { withFileTypes: true });
      } catch {
        return [];
      }
      // Pass 1: flat .jsonl files (original format) — parallel.
      const flatEntries = entries.filter(
        (e) => e.isFile() && e.name.endsWith(".jsonl"),
      );
      const flatResults = await Promise.all(
        flatEntries.map(async (entry) => {
          const sessionPath = join(projPath, entry.name);
          const sessionId = entry.name.replace(/\.jsonl$/, "");
          try {
            const stats = await stat(sessionPath);
            const session = await claudeSessionFromFile(
              sessionPath,
              sessionId,
              stats,
            );
            return session ? { sessionId, session } : null;
          } catch {
            return null;
          }
        }),
      );
      const sessions: AgentSession[] = [];
      const seenIds = new Set<string>();
      for (const r of flatResults) {
        if (r) {
          sessions.push(r.session);
          seenIds.add(r.sessionId);
        }
      }
      // Pass 2: directory-based sessions (newer Claude format) — parallel.
      const dirEntries = entries.filter(
        (e) => e.isDirectory() && UUID_RE.test(e.name) && !seenIds.has(e.name),
      );
      const dirResults = await Promise.all(
        dirEntries.map(async (entry) => {
          const sessionDir = join(projPath, entry.name);
          try {
            const best = await bestSubagentFile(sessionDir);
            if (!best) return null;
            return await claudeSessionFromFile(best.path, entry.name, best.stats);
          } catch {
            return null;
          }
        }),
      );
      for (const s of dirResults) {
        if (s) sessions.push(s);
      }
      return sessions;
    }),
  );
  return perProject.flat();
}

/** Recursively collect `.jsonl` / `.json` files under `dir`. Codex
 *  0.130+ partitions sessions by date (`YYYY/MM/DD/rollout-...jsonl`),
 *  so a flat readdir misses everything. Bounded to a small max depth
 *  so a malformed root can't run away. */
async function collectCodexSessionFiles(
  dir: string,
  depth = 0,
): Promise<string[]> {
  if (depth > 5) return [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...(await collectCodexSessionFiles(full, depth + 1)));
    } else if (
      e.isFile() &&
      (e.name.endsWith(".jsonl") || e.name.endsWith(".json"))
    ) {
      // ~/.codex/history.jsonl is codex's shell-style global command
      // history, not a session file. Skip files named "history.*" at
      // the root so they don't show up as ghost sessions.
      if (depth === 0 && /^history\.(jsonl|json)$/.test(e.name)) continue;
      out.push(full);
    }
  }
  return out;
}

/** Pull cwd + session id out of a codex JSONL. Codex 0.130+ stores
 *  these under a `session_meta` block (`payload.cwd`, `payload.id`);
 *  older codex versions and our flat fixtures put `cwd` at the top
 *  level. Returns whichever is found first; `id` defaults to null so
 *  callers can fall back to the filename basename. */
async function readCodexSessionMeta(
  path: string,
  mtimeMs?: number,
): Promise<{ cwd?: string; id?: string }> {
  const entry = await ensureCodexScanCached(path, mtimeMs);
  return entry.meta;
}

export async function scanCodex(
  roots: string[] = CODEX_ROOTS(),
): Promise<AgentSession[]> {
  // Use the first existing root only. Different Codex installs put their
  // sessions in different places; we don't want to merge stale data from
  // an old install with the current one.
  for (const root of roots) {
    let rootExists = true;
    try {
      await stat(root);
    } catch {
      rootExists = false;
    }
    if (!rootExists) continue;
    const tScan = performance.now();
    const indexedTitles = await readCodexSessionIndexTitles(
      join(dirname(root), "session_index.jsonl"),
    );
    const files = await collectCodexSessionFiles(root);
    const tCollect = performance.now() - tScan;
    const sessions: AgentSession[] = [];
    let slowestFile = "";
    let slowestMs = 0;
    const results = await Promise.all(
      files.map((sessionPath) =>
        codexScanLimit(async () => {
          try {
            const tFile = performance.now();
            const stats = await stat(sessionPath);
            const overview = await readCodexSessionOverview(
              sessionPath,
              stats.size,
            );
            const meta = overview.meta;
            if (!meta.cwd) return null;
            if (meta.isGuardian) return null;
            if (overview.hasHistoryReplay && !overview.firstUserMessage)
              return null;
            const fileMs = performance.now() - tFile;
            const lastMsgs = overview.lastUserMessages;
            return {
              ms: fileMs,
              path: sessionPath,
              session: {
                agent: "codex" as const,
                cwd: resolve(meta.cwd),
                lastActive: stats.mtime.toISOString(),
                sessionId:
                  meta.id ??
                  sessionPath
                    .split(/[/\\]/)
                    .pop()!
                    .replace(/\.(jsonl|json)$/, ""),
                source: sessionPath,
                fileSizeBytes: stats.size,
                title:
                  indexedTitles.get(meta.id ?? "") ?? overview.firstUserMessage,
                firstUserMessage: overview.firstUserMessage,
                lastUserMessage: lastMsgs[lastMsgs.length - 1],
                lastUserMessages: lastMsgs.length > 0 ? lastMsgs : undefined,
                userMessageCount:
                  overview.messageCount !== undefined
                    ? Math.ceil(overview.messageCount / 2)
                    : undefined,
                messageCount: overview.messageCount,
                totalTokens: overview.usage.pricingUsage?.total,
                contextTokens: overview.contextTokens,
                contextTokensExact: overview.contextTokensExact,
                contextWindow: overview.usage.modelContextWindow,
                model: overview.usage.model,
                lastMessageTs: overview.lastMessageTs,
              },
            };
          } catch {
            return null;
          }
        }),
      ),
    );
    for (const result of results) {
      if (!result) continue;
      if (result.ms > slowestMs) {
        slowestMs = result.ms;
        slowestFile = result.path;
      }
      sessions.push(result.session);
    }
    const totalMs = performance.now() - tScan;
    if (totalMs > 500) {
      console.log(
        `supergit daemon: scanCodex ${totalMs.toFixed(0)}ms — ` +
          `collect=${tCollect.toFixed(0)}ms files=${files.length} sessions=${sessions.length}` +
          (slowestFile
            ? ` slowest=${slowestMs.toFixed(0)}ms ${slowestFile.split("/").pop()}`
            : ""),
      );
    }
    // Detect Codex subagent batches: multiple sessions sharing the
    // same rollout timestamp were spawned together. Tag all but the
    // largest (by messageCount) so the UI can show a "subagent" hint.
    const rolloutRe = /rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-/;
    const byRollout = new Map<string, AgentSession[]>();
    for (const s of sessions) {
      const m = rolloutRe.exec(s.source);
      if (m) {
        const arr = byRollout.get(m[1]!);
        if (arr) arr.push(s);
        else byRollout.set(m[1]!, [s]);
      }
    }
    for (const group of byRollout.values()) {
      if (group.length <= 1) continue;
      group.sort((a, b) => (b.messageCount ?? 0) - (a.messageCount ?? 0));
      for (let i = 1; i < group.length; i++) {
        const s = group[i]!;
        if (!s.title) s.title = "subagent";
      }
    }
    return sessions;
  }
  return [];
}

async function readCodexSessionIndexTitles(
  path: string,
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    text = "";
  }
  if (text) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as {
          id?: unknown;
          thread_name?: unknown;
        };
        if (
          typeof entry.id === "string" &&
          typeof entry.thread_name === "string"
        ) {
          titles.set(entry.id, entry.thread_name);
        }
      } catch {
        // Codex appends this index; one interrupted row must not hide the rest.
      }
    }
  }

  // Current Codex builds keep user-facing thread names in state_5.sqlite;
  // session_index.jsonl may contain only ids and timestamps. Prefer the
  // explicit `name`, then Codex's generated `title`, over the legacy index.
  for (const databasePath of [
    join(dirname(path), "state_5.sqlite"),
    join(dirname(path), "sqlite", "state_5.sqlite"),
  ]) {
    let database: Database | undefined;
    try {
      database = new Database(databasePath, { readonly: true, create: false });
      const rows = database
        .query("select id, title, name from threads")
        .all() as Array<{ id?: unknown; title?: unknown; name?: unknown }>;
      for (const row of rows) {
        if (typeof row.id !== "string") continue;
        const title =
          typeof row.name === "string" && row.name.trim()
            ? row.name.trim()
            : typeof row.title === "string" && row.title.trim()
              ? row.title.trim()
              : undefined;
        if (title) titles.set(row.id, title);
      }
      break;
    } catch {
      // Older Codex installs have no state database; the JSONL index remains
      // authoritative there.
    } finally {
      database?.close();
    }
  }
  return titles;
}

export async function findCodexSessionSourceById(
  sessionId: string,
  roots: string[] = CODEX_ROOTS(),
): Promise<string | null> {
  const wanted = sessionId.trim();
  if (!wanted) return null;
  for (const root of roots) {
    try {
      await stat(root);
    } catch {
      continue;
    }
    const files = await collectCodexSessionFiles(root);
    const direct = files.find((file) => {
      const name = file.split(/[/\\]/).pop() ?? "";
      return (
        name === `${wanted}.jsonl` ||
        name === `${wanted}.json` ||
        name.endsWith(`-${wanted}.jsonl`) ||
        name.endsWith(`-${wanted}.json`)
      );
    });
    if (direct) return direct;
    for (const file of files) {
      try {
        const stats = await stat(file);
        const meta = await readCodexSessionMeta(file, stats.mtimeMs);
        if (meta.id === wanted) return file;
      } catch {
        // Ignore unreadable or malformed candidate files; discovery is
        // best-effort, same as scanCodex.
      }
    }
  }
  return null;
}

export async function scanCopilot(
  root: string = COPILOT_WS_ROOT(),
): Promise<AgentSession[]> {
  if (!root) return [];
  let workspaces: string[];
  try {
    workspaces = await readdir(root);
  } catch {
    return [];
  }
  const sessions: AgentSession[] = [];
  for (const ws of workspaces) {
    const wsPath = join(root, ws);
    let folder: string | null = null;
    try {
      const content = await readFile(join(wsPath, "workspace.json"), "utf-8");
      const obj = JSON.parse(content) as { folder?: string };
      if (typeof obj.folder === "string" && obj.folder.startsWith("file://")) {
        folder = decodeURIComponent(obj.folder.replace(/^file:\/\//, ""));
      }
    } catch {
      continue;
    }
    if (!folder) continue;

    const copilotPath = join(wsPath, "github.copilot-chat");
    try {
      const stats = await stat(copilotPath);
      sessions.push({
        agent: "copilot",
        cwd: resolve(folder),
        lastActive: stats.mtime.toISOString(),
        sessionId: ws,
        source: copilotPath,
      });
    } catch {
      // this workspace has no copilot data; skip
    }
  }
  return sessions;
}

/** Read the workspace's `ollama/` directory of session headers and lift
 *  them into the AgentSession shape. Ollama doesn't write transcripts
 *  to disk, so the entries carry only what the daemon recorded at spawn:
 *  the picked model (used as the title), worktree, cwd, and the file's
 *  mtime as lastActive. `sessionId` is the termId — unique per spawn —
 *  so the UI's per-worktree picker can deduplicate against live PTYs. */
export async function scanOllama(
  workspacePath: string,
): Promise<AgentSession[]> {
  const dir = join(workspacePath, "ollama");
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const sessions: AgentSession[] = [];
  for (const name of entries) {
    if (!name.endsWith(".jsonl")) continue;
    const path = join(dir, name);
    try {
      const text = await readFile(path, "utf-8");
      const firstLine = text.split("\n", 1)[0];
      if (!firstLine) continue;
      const obj = JSON.parse(firstLine) as {
        kind?: string;
        termId?: string;
        wt?: string;
        spawnCwd?: string;
        model?: string;
        createdAt?: string;
      };
      if (
        obj.kind !== "header" ||
        typeof obj.termId !== "string" ||
        typeof obj.spawnCwd !== "string" ||
        typeof obj.model !== "string"
      ) {
        continue;
      }
      const st = await stat(path);
      sessions.push({
        agent: "ollama",
        cwd: resolve(obj.spawnCwd),
        lastActive: st.mtime.toISOString(),
        sessionId: obj.termId,
        source: path,
        fileSizeBytes: st.size,
        // Use the model tag as the title — every UI surface that
        // displays an Ollama session row keys identification off it.
        title: obj.model,
        model: obj.model,
      });
    } catch {
      // skip malformed entries
    }
  }
  return sessions;
}

/** Walk `<workspace>/imported-sessions/<machine>/<agent>/` and surface
 *  every import as an AgentSession. Two layouts coexist:
 *
 *   - **New (claude):** sidecar `.manifest.json` lives here, but the
 *     rewritten JSONL itself lives under `~/.claude/projects/...`. The
 *     sidecar's `importedJsonlPath` points at the real file. These
 *     entries' `source` matches what `scanClaude` would return, so
 *     `detectAgents` dedupes them and just attaches the `importedFrom`
 *     annotation onto the native entry.
 *
 *   - **Legacy / codex:** the JSONL sits next to the sidecar under
 *     `imported-sessions/...` and `source` points there. These show up
 *     as standalone entries with no native counterpart.
 *
 *  Orphans (a `.jsonl` with no sidecar) get a best-effort entry so the
 *  file isn't invisible. */
export async function scanImported(
  workspacePath: string,
): Promise<AgentSession[]> {
  const root = join(workspacePath, "imported-sessions");
  let machines: string[];
  try {
    machines = await readdir(root);
  } catch {
    return [];
  }
  const out: AgentSession[] = [];
  for (const machine of machines) {
    let agentDirs: string[];
    try {
      agentDirs = await readdir(join(root, machine));
    } catch {
      continue;
    }
    for (const agentDir of agentDirs) {
      if (
        agentDir !== "claude" &&
        agentDir !== "codex" &&
        agentDir !== "ollama"
      )
        continue;
      const dir = join(root, machine, agentDir);
      let entries: string[];
      try {
        entries = await readdir(dir);
      } catch {
        continue;
      }
      const sidecarBySid = new Map<string, string>();
      const jsonlBySid = new Map<string, string>();
      for (const name of entries) {
        if (name.endsWith(".manifest.json")) {
          sidecarBySid.set(name.replace(/\.manifest\.json$/, ""), name);
        } else if (name.endsWith(".jsonl")) {
          const sid = name.replace(/\.jsonl$/, "").replace(/\.from-\d+$/, "");
          jsonlBySid.set(sid, name);
        }
      }
      // Pass 1: each sidecar surfaces an import. The JSONL might be at
      // sidecar.importedJsonlPath (new layout) or sibling (legacy).
      for (const [sid, sidecarName] of sidecarBySid) {
        const sidecarPath = join(dir, sidecarName);
        let sidecar: {
          sid?: string;
          title?: string;
          originMachineLabel?: string;
          importedAt?: string;
          localRepoPath?: string;
          localWorktreePath?: string;
          importedJsonlPath?: string;
        };
        try {
          sidecar = JSON.parse(await readFile(sidecarPath, "utf-8"));
        } catch {
          continue;
        }
        const cwd = sidecar.localWorktreePath || sidecar.localRepoPath || "";
        if (!cwd) continue;
        const siblingJsonl = jsonlBySid.get(sid);
        const jsonlPath =
          sidecar.importedJsonlPath ??
          (siblingJsonl ? join(dir, siblingJsonl) : null);
        if (!jsonlPath) continue;
        let st;
        try {
          st = await stat(jsonlPath);
        } catch {
          // JSONL missing (file deleted, moved, perm issue) — drop
          // the listing so we don't surface a dead source. The
          // sidecar can be cleaned up by hand or by the next accept.
          continue;
        }
        out.push({
          agent: agentDir as "claude" | "codex" | "ollama",
          cwd: resolve(cwd),
          lastActive: st.mtime.toISOString(),
          sessionId: sidecar.sid ?? sid,
          source: jsonlPath,
          fileSizeBytes: st.size,
          title: sidecar.title,
          importedFrom: sidecar.originMachineLabel ?? machine,
          importedAt: sidecar.importedAt,
        });
        jsonlBySid.delete(sid);
      }
      // Pass 2: orphan JSONLs (no sidecar). Best-effort metadata so
      // the user sees the file rather than nothing.
      for (const [sid, name] of jsonlBySid) {
        const jsonlPath = join(dir, name);
        try {
          const st = await stat(jsonlPath);
          out.push({
            agent: agentDir as "claude" | "codex" | "ollama",
            cwd: "",
            lastActive: st.mtime.toISOString(),
            sessionId: sid,
            source: jsonlPath,
            fileSizeBytes: st.size,
            importedFrom: machine,
          });
        } catch {
          // skip
        }
      }
    }
  }
  return out;
}

export async function detectAgents(
  workspacePath?: string,
): Promise<AgentSession[]> {
  const t0 = performance.now();
  const [claude, codex, copilot, ollama, imported] = await Promise.all([
    scanClaude().catch(() => []),
    scanCodex().catch(() => []),
    scanCopilot().catch(() => []),
    workspacePath
      ? scanOllama(workspacePath).catch(() => [])
      : Promise.resolve([] as AgentSession[]),
    workspacePath
      ? scanImported(workspacePath).catch(() => [])
      : Promise.resolve([] as AgentSession[]),
  ]);
  const elapsed = performance.now() - t0;
  if (elapsed > 500) {
    console.log(
      `supergit daemon: detectAgents ${elapsed.toFixed(0)}ms — ` +
        `claude=${claude.length} codex=${codex.length} copilot=${copilot.length} ` +
        `ollama=${ollama.length} imported=${imported.length}`,
    );
  }
  // Imported claude sessions live under `~/.claude/projects/...` and so
  // also show up in `scanClaude` results. Dedupe by source: keep the
  // native entry (richer stats) and attach the sidecar's
  // `importedFrom` (+ title fallback) so the UI can still badge it as
  // "↓ from <machine>". Imports with no native counterpart (codex,
  // legacy, or a JSONL that no longer exists in claude-projects) are
  // appended as-is.
  const bySource = new Map<string, AgentSession>();
  for (const s of [...claude, ...codex, ...copilot, ...ollama]) {
    bySource.set(s.source, s);
  }
  for (const s of imported) {
    const existing = bySource.get(s.source);
    if (existing) {
      if (s.importedFrom && !existing.importedFrom) {
        existing.importedFrom = s.importedFrom;
        // Keep the pair together so the UI tooltip has both halves.
        if (s.importedAt) existing.importedAt = s.importedAt;
      }
      if (s.title && !existing.title) existing.title = s.title;
    } else {
      bySource.set(s.source, s);
    }
  }
  return [...bySource.values()];
}

/**
 * Filter agents whose cwd equals or sits under `worktreePath`. Returned
 * sorted newest-first so callers can show the most recent at the top.
 */
// On Windows, drive letters can differ in case (c:\ vs C:\) and the
// filesystem is case-insensitive, so all path comparisons must be
// case-insensitive. On Unix, paths are case-sensitive.
const normCase =
  process.platform === "win32"
    ? (s: string) => s.toLowerCase()
    : (s: string) => s;

export function agentsForWorktree(
  worktreePath: string,
  sessions: AgentSession[],
  registeredRoots: string[] = [],
): AgentSession[] {
  const wt = normCase(resolve(worktreePath));
  const wtWithSep = wt.endsWith(sep) ? wt : wt + sep;
  const nestedRoots = registeredRoots
    .map((path) => normCase(resolve(path)))
    .filter((path) => path.startsWith(wtWithSep));
  return sessions
    .filter((s) => {
      const c = normCase(s.cwd);
      return (
        (c === wt || c.startsWith(wtWithSep)) &&
        !nestedRoots.some((root) => c === root || c.startsWith(root + sep))
      );
    })
    .sort((a, b) => Date.parse(b.lastActive) - Date.parse(a.lastActive));
}

/**
 * A folder the user might want to add to the dashboard, derived from the
 * cwd of a detected agent session. Groups every session that ran in the
 * same cwd into a single suggestion with the rolled-up count of sessions
 * and the most recent activity timestamp.
 *
 * `repoUrl` and `alreadyRegistered` are NOT computed here — they're a
 * job for the route handler that has access to git + the workspace's
 * repo list. This helper stays pure for testability.
 */
export interface FolderSuggestion {
  path: string;
  name: string;
  sessionCount: number;
  lastActive: string;
  agents: AgentKind[];
}

/**
 * Group sessions by their resolved cwd and produce one suggestion per
 * distinct folder. Sessions with no cwd are skipped. Folders whose
 * normalised path is in `suppress` (already-registered repos and their
 * worktrees) are filtered out. Result is sorted newest-active first.
 *
 * Case-insensitive comparison on Windows; case-sensitive on Unix.
 */
export function groupSessionsByFolder(
  sessions: AgentSession[],
  suppress: Set<string> = new Set(),
): FolderSuggestion[] {
  // Group by normalised path so windows c:\ === C:\.
  const byKey = new Map<
    string,
    {
      path: string;
      sessions: AgentSession[];
      agents: Set<AgentKind>;
      lastActive: string;
    }
  >();
  for (const s of sessions) {
    if (!s.cwd) continue;
    const resolved = resolve(s.cwd);
    const key = normCase(resolved);
    if (suppress.has(key)) continue;
    let entry = byKey.get(key);
    if (!entry) {
      entry = {
        path: resolved,
        sessions: [],
        agents: new Set(),
        lastActive: s.lastActive,
      };
      byKey.set(key, entry);
    }
    entry.sessions.push(s);
    entry.agents.add(s.agent);
    if (Date.parse(s.lastActive) > Date.parse(entry.lastActive)) {
      entry.lastActive = s.lastActive;
    }
  }
  const out: FolderSuggestion[] = [];
  for (const e of byKey.values()) {
    out.push({
      path: e.path,
      name: e.path.split(sep).filter(Boolean).pop() ?? e.path,
      sessionCount: e.sessions.length,
      lastActive: e.lastActive,
      agents: [...e.agents].sort(),
    });
  }
  out.sort((a, b) => Date.parse(b.lastActive) - Date.parse(a.lastActive));
  return out;
}
