import { codexAppSource, isLiveCodexAppSource } from "./storage";
import type { SessionMessageSource, CommandTermEntry } from "./storage";
import type { VisualSubagentMeta } from "./last-user-message";

/** Navigation context, not a fabricated child history message. */
export interface SubagentParentContext {
  sourceKind: SessionMessageSource["kind"];
  subagent: VisualSubagentMeta;
}

export function visibleSubagentParentContext(
  context: SubagentParentContext | undefined,
  childId: string,
  sourceKind: SessionMessageSource["kind"],
): VisualSubagentMeta | undefined {
  return context?.sourceKind === sourceKind && context.subagent.id === childId && !context.subagent.isParent
    ? context.subagent
    : undefined;
}

/**
 * Pure session-source routing helpers extracted from App.svelte.
 * Behaviour pinned by packages/ui/test/session-source-routing.test.ts.
 *
 * None of the functions here perform side effects. All reactive state that
 * was previously closed over in App.svelte is passed as an explicit parameter.
 */

// ---------------------------------------------------------------------------
// Local type definitions
// (mirrors the inline interfaces declared in App.svelte's <script>)
// ---------------------------------------------------------------------------

export interface AgentSession {
  agent: "claude" | "codex" | "copilot" | "ollama" | "antigravity" | "shell";
  cwd: string;
  lastActive: string;
  sessionId?: string;
  source: string;
  title?: string;
  lastUserMessage?: string;
  manualTitle?: string;
  aiTitle?: string;
  firstUserMessage?: string;
  lastUserMessages?: string[];
  userMessageCount?: number;
  messageCount?: number;
  recentMessageCount?: number;
  lastMessageTs?: string;
  contextTokens?: number;
  contextTokensExact?: boolean;
  contextWindow?: number;
  model?: string;
}

export interface ShellRecord {
  termId: string;
  wt: string;
  spawnCwd: string;
  currentCwd?: string;
  createdAt: string;
  alive: boolean;
  cmdCount?: number;
  lastCmd?: string;
  lastCmdTs?: string;
  manualTitle?: string;
}

export function isInspectorSessionSource(source: string): boolean {
  return (
    source.startsWith("__artifacts__:") ||
    source.startsWith("__context_view__:")
  );
}

export interface OpenSession {
  agent:
    | AgentSession["agent"]
    | "shell"
    | "files"
    | "history"
    | "artifacts"
    | "context";
  source: string;
  resumeSessionId?: string;
  transcriptSource?: string;
  preassignedSessionId?: string;
  mode?: "terminal";
  ollamaModel?: string;
  contextFilePath?: string;
  attachTermId?: string;
  /** Claude model/effort overrides picked from the session header; passed
   *  through to a `claude --resume … --model/--effort` spawn. */
  claudeModel?: string;
  claudeEffort?: string;
  /** Codex model/effort/service overrides picked from the session header. */
  codexModel?: string;
  codexEffort?: string;
  codexServiceTier?: string;
  codexReviewer?: string;
  /** Explicit shell command for a plain terminal column, stamped by the
   *  new-session picker when the box offers >1 shell (Windows: PowerShell
   *  vs CMD). Overrides the daemon's default shell in cmdForOpenSession. */
  shellCmd?: string[];
}

export function subagentSessionTarget(options: {
  parentSource: string;
  childId: string;
  resolvedChildId?: string;
  transcriptSource?: string;
  parentTaskContext?: SubagentParentContext;
}): {
  source: string;
  resumeSessionId: string;
  transcriptSource?: string;
  returnSource: string;
  parentTaskContext?: SubagentParentContext;
} | undefined {
  const childId = options.resolvedChildId ?? options.childId;
  const context = options.parentTaskContext
    ? {
        parentTaskContext: {
          ...options.parentTaskContext,
          subagent: { ...options.parentTaskContext.subagent, id: childId },
        },
      }
    : {};
  if (isLiveCodexAppSource(options.parentSource)) {
    return {
      source: codexAppSource(childId),
      resumeSessionId: childId,
      transcriptSource: options.transcriptSource,
      returnSource: options.parentSource,
      ...context,
    };
  }
  if (!options.transcriptSource) return undefined;
  return {
    source: options.transcriptSource,
    resumeSessionId: childId,
    returnSource: options.parentSource,
    ...context,
  };
}

export interface Worktree {
  path: string;
  agents?: AgentSession[];
}

export interface Repo {
  worktrees?: Worktree[];
}

export interface SidebarDockRow {
  key: string;
  wt: { path: string } | null;
}

export function sidebarDockRows<Row extends SidebarDockRow>(
  rows: readonly Row[],
  rowFolded: Record<string, boolean>,
): Row[] {
  return rows.filter((row) => row.wt && !rowFolded[row.key]);
}

export interface LiveAgentTerminal {
  id: string;
  ownerId?: string;
  cwd: string;
  agent?: string;
  exitedAt?: string;
}

export function commandTerminalForSource<T extends { source: string }>(
  commands: ReadonlyMap<string, T>,
  source: string,
): { linkId: string; entry: T } | undefined {
  for (const [linkId, entry] of commands) {
    if (entry.source === source) return { linkId, entry };
  }
  return undefined;
}

export function shouldForgetCommandTerminalOnExit(
  command: { linkId: string } | undefined,
  exit: { code: number },
): boolean {
  return command !== undefined && exit.code === 0;
}

export function shouldMountTerminalView(args: {
  mode: "read" | "terminal";
  hasSessionId: boolean;
  hasCwd: boolean;
  nearViewport: boolean;
  spawnReady: boolean;
  /** Keep an opened terminal's xterm scrollback across visibility changes. */
  alreadyMounted?: boolean;
  /** Explicit output sharing must survive offscreen/Zen deferral. */
  outputShared?: boolean;
  /** Restored dormant (see `selectDormantTuiSources`). Scrolling such a
   *  column into view must NOT wake it: mounting TerminalView is what spawns
   *  `agent resume`, so a dormant session would come alive just by being
   *  looked at. It renders its transcript read-only until the user resumes. */
  dormant?: boolean;
}): boolean {
  return (
    args.mode === "terminal" &&
    !args.dormant &&
    args.hasSessionId &&
    args.hasCwd &&
    (args.nearViewport || args.alreadyMounted === true || args.outputShared === true) &&
    args.spawnReady
  );
}

export function shouldRenderSessionReadBody(args: {
  mode: "read" | "terminal";
  nearViewport: boolean;
  transcriptOverride: boolean;
  liveAppHistorySource: boolean;
  hasDeferredVisualEvents: boolean;
}): boolean {
  // A live pane may be catching up, but its last complete projection remains
  // valid content. Catch-up must update that projection, never remove it.
  return (
    args.mode !== "read" || args.nearViewport || args.transcriptOverride
  );
}

/** Transcript adapters publish immutable snapshots. Message count is not a
 * revision: replay/live normalization can replace the current tail while the
 * number of visible messages stays unchanged. */
export function shouldApplyTranscriptSessionOverride<T>(
  previous: T | undefined,
  next: T | undefined,
): next is T {
  return next !== undefined && next !== previous;
}

export function shouldMountNewSessionTerminal(args: {
  hasCwd: boolean;
  nearViewport: boolean;
  spawnReady: boolean;
  alreadyMounted?: boolean;
  /** Explicit output sharing must survive offscreen/Zen deferral. */
  outputShared?: boolean;
}): boolean {
  return (
    args.hasCwd &&
    (args.nearViewport || args.alreadyMounted === true || args.outputShared === true) &&
    args.spawnReady
  );
}

export function shouldHoldOffscreenAttachedTerminal(args: {
  attachTermId: string | undefined;
  terminalMounted: boolean;
}): boolean {
  return !!args.attachTermId && !args.terminalMounted;
}

// ---------------------------------------------------------------------------
// resolveTermId
//
// Resolve the daemon termId for a `__new__:` or `__attached__:` column.
// `__attached__:` sources carry it directly in the suffix;
// `__new__:` sources are looked up in `newTermIds`.
//
// Faithful copy of App.svelte `resolveTermId` (line ~970).
// Closed-over `newTermIds` is now an explicit parameter.
// ---------------------------------------------------------------------------

/** Resolve both ends at drop time; rendered columns may omit saved entries. */
export function reorderSessionColumns<T extends { source: string }>(
  sessions: T[], source: string, target: string, side: "left" | "right",
): T[] {
  const from = sessions.findIndex(session => session.source === source);
  const to = sessions.findIndex(session => session.source === target);
  if (from < 0 || to < 0 || from === to) return sessions;
  let insertAt = to + (side === "right" ? 1 : 0);
  if (insertAt > from) insertAt--;
  if (insertAt === from) return sessions;
  const next = [...sessions];
  const [item] = next.splice(from, 1);
  next.splice(insertAt, 0, item!);
  return next;
}

export function resolveTermId(
  s: { source: string },
  newTermIds: Record<string, string>,
): string | undefined {
  if (s.source.startsWith("__attached__:")) return s.source.split(":").pop();
  if (s.source.startsWith("__new__:")) return newTermIds[s.source];
  return undefined;
}

/** Retain the last visible order even after active command mappings are removed. */
export function rememberCommandPositions<T extends { source: string }>(
  previous: Record<string, CommandTermEntry>,
  byWt: Record<string, T[]>,
  commands: ReadonlyMap<string, { wtPath: string; source: string }>,
  recovering = false,
): Record<string, CommandTermEntry> {
  let next = previous;
  for (const [id, entry] of commands) {
    const columns = byWt[entry.wtPath];
    if (!columns?.some((column) => column.source === entry.source)) continue;
    const columnOrder = columns.map((column) => column.source);
    const old = previous[id];
    if (recovering && old?.columnOrder) continue;
    if (
      old?.wtPath === entry.wtPath &&
      old.source === entry.source &&
      old.columnOrder?.length === columnOrder.length &&
      old.columnOrder.every((source, index) => source === columnOrder[index])
    )
      continue;
    if (next === previous) next = { ...previous };
    next[id] = { ...entry, columnOrder };
  }
  return next;
}

/** Apply only the broker's canonical selection. IDs can match across command
 * subdirectories; missing owner IDs must never match unrelated new sessions. */
export function applyBackgroundRestoreDecision<T extends OpenSession>(
  byWt: Record<string, T[]>,
  candidates: {
    id: string;
    cwd: string;
    ownerId?: string;
    terminalId?: string;
    kind?: "terminal" | "command";
    worktreePath?: string;
    commandId?: string;
  }[],
  results: { id: string; ok: boolean; termId?: string }[],
  newTermIds: Record<string, string>,
  liveTerminalIds: ReadonlySet<string> = new Set(),
  commandPositions: Record<string, CommandTermEntry> = {},
) {
  const restored = new Map(
    results.filter((result) => result.ok).map((result) => [result.id, result]),
  );
  const nextTermIds = { ...newTermIds };
  const sourceChanges: Record<string, string> = {};
  const nextByWt: Record<string, T[]> = {};
  const matched = new Set<string>();
  for (const [wtPath, sessions] of Object.entries(byWt)) {
    // Startup may already have announced the replacement at the end of the row.
    // Remove that provisional copy so the saved slot is authoritative below.
    const provisional = new Set(
      candidates
        .filter((row) => {
          const saved = row.commandId
            ? commandPositions[row.commandId]
            : undefined;
          return (
            row.kind === "command" &&
            saved?.wtPath === wtPath &&
            saved.columnOrder?.includes(saved.source)
          );
        })
        .flatMap((row) => {
          const result = restored.get(row.id);
          const source = result?.termId
            ? `__attached__:shell:${result.termId}`
            : undefined;
          return source && source !== commandPositions[row.commandId!]?.source
            ? [source]
            : [];
        }),
    );
    nextByWt[wtPath] = sessions
      .filter((session) => !provisional.has(session.source))
      .flatMap((session) => {
        const row = candidates.find(
          (row) =>
            (!!row.terminalId &&
              (row.terminalId === session.attachTermId ||
                row.terminalId === resolveTermId(session, newTermIds))) ||
            (row.kind === "command" &&
              !!row.commandId &&
              commandPositions[row.commandId]?.wtPath === wtPath &&
              (row.worktreePath ?? row.cwd) === wtPath &&
              commandPositions[row.commandId]?.source === session.source) ||
            (!!row.ownerId &&
              row.cwd === wtPath &&
              (row.ownerId === session.resumeSessionId ||
                row.ownerId === session.source)),
        );
        if (!row) {
          const terminalId =
            session.attachTermId ?? resolveTermId(session, newTermIds);
          if (terminalId && liveTerminalIds.has(terminalId)) return [session];
          // The broker's live manifest is authoritative, including on macOS.
          // Historical terminal columns must not launch beside its selection.
          if (
            session.source.startsWith("__new__:") &&
            (session.agent === "codex" || session.agent === "claude")
          ) {
            delete nextTermIds[session.source];
            return [];
          }
          if (
            (session.agent === "codex" || session.agent === "claude") &&
            session.mode === "terminal"
          ) {
            delete nextTermIds[session.source];
            return [
              {
                ...session,
                mode: undefined,
                attachTermId: undefined,
                visualAppStopped: true,
              },
            ];
          }
          return [session];
        }
        matched.add(row.id);
        delete nextTermIds[session.source];
        const result = restored.get(row.id);
        if (!result) return [];
        if (!result.termId) return [session];
        const source =
          session.agent === "shell" &&
          /^__(attached|new)__:shell:/.test(session.source)
            ? `__attached__:shell:${result.termId}`
            : session.source;
        if (source !== session.source) sourceChanges[session.source] = source;
        if (session.source.startsWith("__new__:"))
          nextTermIds[session.source] = result.termId;
        return [
          {
            ...session,
            source,
            attachTermId: result.termId,
            ...(session.agent === "codex" || session.agent === "claude"
              ? {
                  mode: "terminal" as const,
                  surface: "terminal" as const,
                  visualAppStopped: undefined,
                  renderKey: `restore:${result.termId}`,
                }
              : {}),
          },
        ];
      });
  }
  const restoredCommandSources = new Map<string, string>();
  for (const row of candidates) {
    const result = restored.get(row.id);
    const position = row.commandId
      ? commandPositions[row.commandId]
      : undefined;
    if (row.kind === "command" && result?.termId && position)
      restoredCommandSources.set(
        position.source,
        `__attached__:shell:${result.termId}`,
      );
  }
  for (const row of candidates) {
    const result = restored.get(row.id);
    if (row.kind !== "command" || matched.has(row.id) || !result?.termId)
      continue;
    const wtPath = row.worktreePath ?? row.cwd;
    const columns = (nextByWt[wtPath] ??= []);
    const position = row.commandId
      ? commandPositions[row.commandId]
      : undefined;
    const order =
      position?.wtPath === wtPath ? position.columnOrder : undefined;
    const oldIndex = position && order ? order.indexOf(position.source) : -1;
    let insertAt = columns.length;
    if (order && oldIndex >= 0) {
      const currentIndex = (source: string) =>
        columns.findIndex(
          (column) =>
            column.source ===
            (sourceChanges[source] ??
              restoredCommandSources.get(source) ??
              source),
        );
      const right = order
        .slice(oldIndex + 1)
        .map(currentIndex)
        .find((index) => index >= 0);
      const left = order
        .slice(0, oldIndex)
        .reverse()
        .map(currentIndex)
        .find((index) => index >= 0);
      insertAt =
        right ??
        (left === undefined ? Math.min(oldIndex, columns.length) : left + 1);
    }
    columns.splice(insertAt, 0, {
      agent: "shell",
      source: `__attached__:shell:${result.termId}`,
      attachTermId: result.termId,
    } as T);
  }
  return { byWt: nextByWt, newTermIds: nextTermIds, sourceChanges };
}
// ---------------------------------------------------------------------------
// isOpenInWt
//
// Returns true when `source` appears in the open-session list for `wtPath`.
//
// Faithful copy of App.svelte `isOpenInWt` (line ~2568).
// Closed-over `openSessionsByWt` is now an explicit parameter.
// ---------------------------------------------------------------------------

export function isOpenInWt(
  wtPath: string,
  source: string,
  openSessionsByWt: Record<string, OpenSession[]>,
): boolean {
  return (openSessionsByWt[wtPath] ?? []).some((s) => s.source === source);
}

// ---------------------------------------------------------------------------
// moveSessionStateKey
//
// Transient UI state (working / awaiting / exited / unread pulse timestamps)
// is keyed by the session source used in openSessionsByWt. When a live column
// is promoted from a synthetic source (`__new__:*`) to its canonical source
// (real JSONL path or `__attached__:shell:<termId>`), the state must move with
// it or the side dock reads a stale key and loses the real session state.
// ---------------------------------------------------------------------------

export function moveSessionStateKey<T>(
  state: Record<string, T>,
  from: string,
  to: string,
): Record<string, T> {
  if (from === to || !(from in state)) return state;
  const next = { ...state };
  if (!(to in next)) next[to] = next[from]!;
  delete next[from];
  return next;
}

export function openSessionHasLiveTerminal(
  session: Pick<OpenSession, "source" | "mode" | "attachTermId">,
  options: {
    liveTerminalIds: ReadonlySet<string>;
    newTermIds: Record<string, string>;
    transientExited?: Record<string, boolean>;
  },
): boolean {
  if (options.transientExited?.[session.source]) return false;

  if (session.source.startsWith("__new__:")) {
    const termId = options.newTermIds[session.source];
    return termId ? options.liveTerminalIds.has(termId) : true;
  }

  if (session.source.startsWith("__attached__:")) {
    const termId = resolveTermId(session, options.newTermIds);
    return !!termId && options.liveTerminalIds.has(termId);
  }

  if (session.mode !== "terminal") return false;
  return (
    !!session.attachTermId && options.liveTerminalIds.has(session.attachTermId)
  );
}

export function openSessionHasDockActivity(
  session: Pick<OpenSession, "agent" | "source" | "mode" | "attachTermId">,
  options: {
    liveTerminalIds: ReadonlySet<string>;
    newTermIds: Record<string, string>;
    transientExited?: Record<string, boolean>;
    transientWorking?: Record<string, boolean>;
    transientAwaiting?: Record<string, boolean>;
  },
): boolean {
  if (
    openSessionHasLiveTerminal(session, {
      liveTerminalIds: options.liveTerminalIds,
      newTermIds: options.newTermIds,
      transientExited: options.transientExited,
    })
  ) {
    return true;
  }
  if (
    session.agent === "shell" ||
    session.agent === "files" ||
    session.agent === "history" ||
    options.transientExited?.[session.source]
  ) {
    return false;
  }
  if (session.agent === "codex" && isLiveCodexAppSource(session.source)) {
    return true;
  }
  return (
    options.transientWorking?.[session.source] === true ||
    options.transientAwaiting?.[session.source] === true
  );
}

export function canResumeVisualSurface(options: {
  agent: string;
  liveAppSurface: boolean;
  sessionId: string | undefined | null;
  hasVisualResume: boolean;
}): boolean {
  if (options.agent !== "codex") return false;
  if (options.liveAppSurface) return false;
  return !!options.sessionId && options.hasVisualResume;
}

/** Pick the actual surface the shared Resume button will open. Claude has
 * no visual app-server surface, so a stopped Claude transcript always resumes
 * in its terminal even while the transcript itself is displayed in read mode. */
export function resumeTargetForSessionSurface(options: {
  agent: string;
  transcriptSurface: "read" | "terminal";
  sessionId: string | undefined | null;
  hasCustomResume: boolean;
  liveAppSurface: boolean;
  hasVisualResume: boolean;
}): "terminal" | "visual" | null {
  const terminalResume =
    options.hasCustomResume ||
    (!!options.sessionId &&
      (options.agent === "claude" || options.agent === "codex"));
  if (
    options.transcriptSurface === "terminal" ||
    options.agent === "claude"
  ) {
    return terminalResume ? "terminal" : null;
  }
  return canResumeVisualSurface(options) ? "visual" : null;
}

export function reconcileLiveAgentTerminals(
  byWt: Record<string, OpenSession[]>,
  repos: readonly Repo[],
  terminals: readonly LiveAgentTerminal[],
): Record<string, OpenSession[]> {
  const liveByOwner = new Map<string, LiveAgentTerminal>();
  const liveById = new Map<string, LiveAgentTerminal>();
  for (const t of terminals) {
    if (!t.ownerId || t.exitedAt || t.agent === "shell") continue;
    liveByOwner.set(t.ownerId, t);
    liveById.set(t.id, t);
  }
  if (liveByOwner.size === 0) return byWt;

  const sessionIdByWtAndSource = new Map<string, string>();
  for (const repo of repos) {
    for (const wt of repo.worktrees ?? []) {
      for (const agent of wt.agents ?? []) {
        if (!agent.sessionId) continue;
        sessionIdByWtAndSource.set(
          `${wt.path}\0${agent.source}`,
          agent.sessionId,
        );
      }
    }
  }

  let changed = false;
  const next: Record<string, OpenSession[]> = { ...byWt };
  for (const [wtPath, sessions] of Object.entries(byWt)) {
    let nextSessions: OpenSession[] | null = null;
    sessions.forEach((s, index) => {
      if (s.agent === "shell" || s.agent === "files" || s.agent === "history")
        return;
      const ownerIds = [
        s.resumeSessionId,
        s.preassignedSessionId,
        sessionIdByWtAndSource.get(`${wtPath}\0${s.source}`),
        s.source.startsWith("__new__:") ? s.source : undefined,
      ].filter((id): id is string => typeof id === "string" && id.length > 0);
      const attached = s.attachTermId ? liveById.get(s.attachTermId) : undefined;
      const discoveredOwner = attached && s.source.startsWith(`__new__:${s.agent}:`) &&
        !s.resumeSessionId && !s.preassignedSessionId && !attached.ownerId?.startsWith("__")
        ? attached.ownerId : undefined;
      const verifiedAttachment = attached && attached.cwd === wtPath && attached.agent === s.agent &&
        (ownerIds.includes(attached.ownerId!) || attached.ownerId?.startsWith(`__new__:${s.agent}:`) || !!discoveredOwner);
      const live = verifiedAttachment ? attached : ownerIds.map((id) => liveByOwner.get(id)).find(Boolean);
      if (!live || live.cwd !== wtPath) return;
      if (live.agent !== s.agent) return;
      if (s.attachTermId === live.id && s.mode === "terminal" && !discoveredOwner) return;
      if (!nextSessions) nextSessions = sessions.slice();
      nextSessions[index] = {
        ...s,
        mode: "terminal",
        attachTermId: live.id,
        ...(discoveredOwner ? {resumeSessionId:discoveredOwner} : {}),
      };
      changed = true;
    });
    if (nextSessions) next[wtPath] = nextSessions;
  }
  return changed ? next : byWt;
}

// ---------------------------------------------------------------------------
// selectSessionsForBackgroundSpawn
//
// After a daemon restart the helper dies with the daemon, so every
// persisted `mode:"terminal"` agent session loses its PTY. Their columns
// stay mounted (`.row-body` is `display:none`, not unmounted) but the
// xterm/TerminalView is deferred until the column scrolls into view —
// so the dock dot only lights once the user reaches the column, which
// re-spawns `claude --resume`. To make live TUIs active at startup we
// eagerly re-spawn those PTYs in the background (caller staggers them),
// then stamp `attachTermId` so the mounted SessionView's hold socket
// keeps each one alive.
//
// This is the pure selection half: which restorable sessions still need a
// background spawn right now. A session qualifies when it's a resumable
// agent (claude/codex) in terminal mode with a `resumeSessionId`, and it
// has NO live PTY yet — neither an `attachTermId` that's currently live,
// nor a column-spawned PTY (`newTermIds[source]`), nor an in-flight
// background spawn (`inFlight`). As spawns land (attachTermId set +
// liveTerminalIds grows) candidates drop out, so calling this each tick
// converges without double-spawning.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// selectDormantTuiSources
//
// Which restorable TUI sessions should come back *dormant* — listed in the
// session list and rendered read-only from their transcript, with NO PTY and
// no new state — instead of being re-spawned live.
//
// Why: on restart the UI restores every persisted `mode:"terminal"` column and
// eagerly re-spawns `claude --resume` for each (see
// `selectSessionsForBackgroundSpawn`). On a long-lived workspace that is a
// thundering herd of real agent processes for sessions the user hasn't touched
// in weeks — one observed launch restored 30 of them, and 24 were still
// resident and untouched 17 days later, each holding its own RSS.
//
// Policy, in order:
//   1. The `alwaysLiveCount` most-recently-active restorable TUIs are ALWAYS
//      live, no matter how long since the last interaction. Recency decides,
//      not age — the sessions you actually work in stay warm indefinitely.
//   2. Everything else goes dormant once idle for `idleMs`. A Friday-to-Monday
//      gap must NOT put a session to sleep, hence a 3-day default.
//   3. Unknown-age sessions are never put to sleep: we can't judge them, and
//      guessing wrong costs the user a live session. (Same "un-judgeable"
//      convention as the daemon's `prunePersistedTerminals`.)
//
// Ranked over the FULL restorable set — every `mode:"terminal"` session with a
// `resumeSessionId`, whether or not it currently has a PTY. That set is stable
// across the spawn drain, so the top-N exemption can't drift. Ranking over
// only the not-yet-spawned candidates would re-qualify the next N on every
// tick and eventually wake everything — the bug this whole gate exists to fix.
// ---------------------------------------------------------------------------

export interface TuiRestorePolicy {
  /** Now, epoch ms. */
  now: number;
  /** Idle longer than this -> dormant. `<= 0` disables dormancy entirely. */
  idleMs: number;
  /** The N most-recently-active sessions stay live regardless of idle age. */
  alwaysLiveCount: number;
  /** Existing broker processes must remain attachable regardless of file age. */
  liveSources?: ReadonlySet<string>;
}

/** Epoch-ms of each source's last activity — the agent session file's mtime,
 *  i.e. `AgentSession.lastActive`. A missing entry means "unknown age". */
export type LastActiveBySource = ReadonlyMap<string, number>;

export function selectDormantTuiSources(
  byWt: Record<string, OpenSession[]>,
  lastActiveBySource: LastActiveBySource,
  policy: TuiRestorePolicy,
): Set<string> {
  const dormant = new Set<string>();
  if (policy.idleMs <= 0) return dormant;

  // The full restorable universe — independent of current PTY state.
  const restorable: string[] = [];
  const seen = new Set<string>();
  for (const sessions of Object.values(byWt)) {
    for (const s of sessions) {
      if (s.agent !== "claude" && s.agent !== "codex") continue;
      if (s.mode !== "terminal") continue;
      if (!s.resumeSessionId) continue;
      if (seen.has(s.source)) continue; // one column can be filed under 2 wts
      seen.add(s.source);
      restorable.push(s.source);
    }
  }

  const at = (source: string): number | null =>
    lastActiveBySource.get(source) ?? null;

  // Newest first; unknown-age ranks below every known-age session so genuinely
  // recent sessions win the always-live slots.
  const ranked = [...restorable].sort((a, b) => {
    const ta = at(a);
    const tb = at(b);
    if (ta !== null && tb !== null) return tb - ta;
    if (ta !== null) return -1;
    if (tb !== null) return 1;
    return 0;
  });

  for (let i = Math.max(0, policy.alwaysLiveCount); i < ranked.length; i++) {
    const source = ranked[i]!;
    if (policy.liveSources?.has(source)) continue;
    const t = at(source);
    if (t === null) continue; // un-judgeable -> leave it live
    if (policy.now - t > policy.idleMs) dormant.add(source);
  }
  return dormant;
}

export interface BackgroundSpawnCandidate {
  wtPath: string;
  source: string;
  agent: "claude" | "codex";
  resumeSessionId: string;
  claudeModel?: string;
  claudeEffort?: string;
  codexModel?: string;
  codexEffort?: string;
  codexServiceTier?: string;
  codexReviewer?: string;
}

export function selectSessionsForBackgroundSpawn(
  byWt: Record<string, OpenSession[]>,
  options: {
    liveTerminalIds: ReadonlySet<string>;
    inFlight: ReadonlySet<string>;
    newTermIds: Record<string, string>;
    /** Sources classified dormant by `selectDormantTuiSources` — restored
     *  read-only, never background-spawned. Omit to disable the gate. */
    dormantSources?: ReadonlySet<string>;
    /** Mounted visible terminals own their foreground spawn. */
    visibleSources?: ReadonlySet<string>;
  },
): BackgroundSpawnCandidate[] {
  const out: BackgroundSpawnCandidate[] = [];
  for (const [wtPath, sessions] of Object.entries(byWt)) {
    for (const s of sessions) {
      if (s.agent !== "claude" && s.agent !== "codex") continue;
      if (s.mode !== "terminal") continue;
      if (!s.resumeSessionId) continue;
      // Already (or about to be) backed by a PTY — skip.
      if (s.attachTermId && options.liveTerminalIds.has(s.attachTermId))
        continue;
      if (options.newTermIds[s.source]) continue;
      if (options.inFlight.has(s.source)) continue;
      // Dormant: stays listed and read-only until the user resumes it.
      if (options.dormantSources?.has(s.source)) continue;
      out.push({
        wtPath,
        source: s.source,
        agent: s.agent,
        resumeSessionId: s.resumeSessionId,
        ...(s.claudeModel ? { claudeModel: s.claudeModel } : {}),
        ...(s.claudeEffort ? { claudeEffort: s.claudeEffort } : {}),
        ...(s.codexModel ? { codexModel: s.codexModel } : {}),
        ...(s.codexEffort ? { codexEffort: s.codexEffort } : {}),
        ...(s.codexReviewer ? { codexReviewer: s.codexReviewer } : {}),
        ...(s.codexServiceTier
          ? { codexServiceTier: s.codexServiceTier }
          : {}),
      });
    }
  }
  if (out.some((candidate) => options.visibleSources?.has(candidate.source)))
    return [];
  return out;
}

// ---------------------------------------------------------------------------
// normalizeSessionForOpen
//
// Rewrite a picker-supplied OpenSession when needed. Ollama sessions
// surface from `/api/agents` with `source` set to the JSONL header
// path under `<workspace>/ollama/`; opening one directly would land
// it in the SessionView render branch (which only parses Claude/
// Codex JSONLs and would render blank). Translate to a
// `__transcript__:ollama:<termId>` source — that's the shape
// OllamaTranscriptView mounts on — and stash the model from the
// matching AgentSession so the read-only view knows what to label
// the pill and what to Resume into.
//
// Faithful copy of App.svelte `normalizeSessionForOpen` (line ~2580).
// Closed-over `repos` is now an explicit parameter.
// ---------------------------------------------------------------------------

export function normalizeSessionForOpen(
  wtPath: string,
  s: OpenSession,
  repos: Repo[],
): OpenSession {
  const wt = repos
    .flatMap((r) => r.worktrees ?? [])
    .find((w) => w.path === wtPath);
  const agents = wt?.agents ?? [];
  if (!s.resumeSessionId && (s.agent === "claude" || s.agent === "codex")) {
    const match = agents.find(
      (a) => a.agent === s.agent && a.source === s.source && a.sessionId,
    );
    if (match?.sessionId) return { ...s, resumeSessionId: match.sessionId };
  }
  if (
    s.agent !== "ollama" ||
    s.source.startsWith("__transcript__:") ||
    s.source.startsWith("__new__:") ||
    s.source.startsWith("__attached__:")
  ) {
    return s;
  }
  // Header path is `<workspace>/ollama/<termId>.jsonl`. The termId is
  // the basename without the extension.
  const base = s.source.split(/[\\/]/).pop() ?? "";
  const termId = base.endsWith(".jsonl")
    ? base.slice(0, -".jsonl".length)
    : base;
  if (!termId) return s;
  const match = agents.find(
    (a) =>
      a.agent === "ollama" && (a.sessionId === termId || a.source === s.source),
  );
  return {
    agent: "ollama",
    source: `__transcript__:ollama:${termId}`,
    ollamaModel: match?.model ?? match?.title,
  };
}

// ---------------------------------------------------------------------------
// shellToSession
//
// Map shell records into the same shape as AgentSession so the picker
// can iterate one merged list. The `source` is the synthetic
// attached/transcript token openSessionsByWt expects, so clicking a
// picker row routes through `toggleOpenSessionInWt` unchanged.
//
// Faithful copy of App.svelte `shellToSession` (line ~5310).
// No closed-over state — fully pure.
// ---------------------------------------------------------------------------

export function shellToSession(sh: ShellRecord): AgentSession {
  return {
    agent: "shell",
    cwd: sh.wt,
    // Age by most recent activity, not spawn time, so a shell the
    // user touched five minutes ago ranks above one they spawned an
    // hour ago and abandoned.
    lastActive: sh.lastCmdTs ?? sh.createdAt,
    source: sh.alive
      ? `__attached__:shell:${sh.termId}`
      : `__transcript__:shell:${sh.termId}`,
    title: sh.currentCwd ?? sh.spawnCwd,
    sessionId: sh.termId,
    // Feed the last command through `lastUserMessage` so it both
    // renders inline on the row and participates in fuzzy search
    // ("which shell did I run `bun test` in?").
    lastUserMessage: sh.lastCmd,
    messageCount: sh.cmdCount,
    manualTitle: sh.manualTitle,
  };
}

// ---------------------------------------------------------------------------
// shellSourceToDismiss
//
// Returns the source string that should be passed to `dismissShellSource`,
// or null if this session should NOT be dismissed (non-shell, or unknown form).
//
// This is the PURE DECISION part of App.svelte `dismissIfShell` (line ~2647).
// The side effect (calling dismissShellSource) remains in App.svelte's thin
// wrapper. Closed-over `newTermIds` is now an explicit parameter.
// ---------------------------------------------------------------------------

export function shellSourceToDismiss(
  source: string,
  newTermIds: Record<string, string>,
): string | null {
  if (
    source.startsWith("__attached__:shell:") ||
    source.startsWith("__transcript__:shell:")
  ) {
    return source;
  } else if (source.startsWith("__new__:shell:")) {
    const termId = newTermIds[source];
    if (termId) return `__attached__:shell:${termId}`;
  }
  return null;
}
