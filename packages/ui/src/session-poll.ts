/**
 * Shared session poller — Lever 1 of the renderer-CPU fix
 * (plans/performance.md "per-column session-poll storm").
 *
 * Before: every mounted `SessionView` ran its own `setInterval(2 s)` firing
 * `GET /api/session` + `GET /api/active-sends`. With ~27 columns open that's
 * ~27 timers and ~54 requests every 2 s, each with its own promise chain and
 * reactive flush — the dominant cost behind the 55 % renderer CPU.
 *
 * After: one timer for the whole dashboard. Each tick issues, per daemon, a
 * single `POST /api/sessions/batch` for every registered source and a single
 * `GET /api/active-sends` (no `sessionId`), then fans the results back out to
 * the columns. A source's body is dispatched only when it actually changes;
 * a column's active-sends slice only when its contents change — so unchanged
 * sessions cost nothing downstream.
 *
 * `createSessionPoller` is timer-free and dependency-injected so it can be
 * unit-tested by driving `tick()` directly; the module-level singleton wires
 * the real fetch + idle gate + a 2 s interval (see the bottom of this file).
 */

import { apiUrl, withRequestDeadline } from "./api";
import { isUiIdle, createResumeRefresh, onResume } from "./ui-idle";
import { record } from "./timings";

export interface InflightRec {
  id: string;
  sessionId: string;
  [k: string]: unknown;
}

export interface SessionPollReg {
  /** Absolute JSONL path identifying the session (the `?source=` value). */
  source: string;
  /** Remote daemon id, or undefined for the local daemon. */
  daemonId?: string;
  /** This column's current sessionId, for slicing the global active-sends
   *  list. May be undefined before the session has loaded. */
  getSessionId: () => string | undefined;
  /** Return false to skip this column's transcript body, including cached
   *  hydration on register, while still keeping active-sends state live. Live
   *  app-server sessions use their own app-server history/events as the sole
   *  message source. */
  shouldPollSession?: () => boolean;
  /** A visible reader still waiting for its first body must survive
   * an idle transition or timeout. Never bypass shouldPollSession. */
  needsInitialSession?: () => boolean;
  /** Minimum number of recent messages this column wants. Defaults to the
   *  daemon's normal lightweight tail; scroll-back can increase this for one
   *  column without widening every open session. */
  getMinMessages?: () => number | undefined;
  /** Called with the session JSON text whenever it changes (never for an
   *  unchanged 304), plus the ETag the daemon returned. */
  onSession: (bodyText: string, etag: string | null) => void;
  /** Called when the daemon can express a changed session as a tail
   *  replacement. Components that hold parsed session state can apply this
   *  without parsing/stringifying the previous full body. */
  onSessionPatch?: (patch: BatchSessionPatch, etag: string | null) => void;
  /** Called with this column's active-sends records whenever the slice
   *  changes (including transitions to/from empty). */
  onInflight: (list: InflightRec[]) => void;
}

export interface BatchSessionPatch {
  session: Record<string, unknown>;
  patch: {
    oldStart: number;
    oldEnd: number;
    messages: unknown[];
  };
}

export function applySessionMessagePatchToMessages<T>(
  messages: readonly T[],
  patch: BatchSessionPatch["patch"],
): T[] {
  if (
    !Number.isInteger(patch.oldEnd) ||
    patch.oldEnd < 0 ||
    patch.oldEnd > messages.length ||
    !Array.isArray(patch.messages)
  ) {
    return [...messages];
  }
  return messages.slice(0, patch.oldEnd).concat(patch.messages as T[]);
}

export function applySessionMessagePatch(
  body: string | undefined,
  result: BatchSessionPatch,
): string | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body) as { messages?: unknown[] };
    const prevMessages = Array.isArray(parsed.messages) ? parsed.messages : [];
    parsed.messages = applySessionMessagePatchToMessages(
      prevMessages,
      result.patch,
    );
    Object.assign(parsed, result.session);
    return JSON.stringify(parsed);
  } catch {
    return null;
  }
}

export function shouldStartSingleFlightPoll({
  hasTarget,
  idle,
  inFlight,
}: {
  hasTarget: boolean;
  idle: boolean;
  inFlight: boolean;
}): boolean {
  return hasTarget && !idle && !inFlight;
}

interface MessageCursorEntry {
  index: number;
  hash: string;
}

type BatchResult =
  | {
      source: string;
      status: 200;
      etag: string;
      body: string;
      messageHashes?: string[];
      pendingCompactionIndex?: number;
    }
  | {
      source: string;
      status: 206;
      etag: string;
      session: Record<string, unknown>;
      patch: {
        oldStart: number;
        oldEnd: number;
        messages: unknown[];
      };
      messageHashes: string[];
      pendingCompactionIndex?: number;
    }
  | { source: string; status: 304; etag: string }
  | { source: string; status: 403 };

interface RegState {
  reg: SessionPollReg;
  /** Last ETag we hold for this source — sent as the batch `etag` so the
   *  daemon can 304 us. */
  etag?: string;
  /** Last body text dispatched, to suppress duplicate onSession calls. */
  lastBody?: string;
  /** Hashes supplied by the daemon for the currently cached message array. */
  messageHashes?: string[];
  pendingCompactionIndex?: number;
  /** JSON of the last active-sends slice dispatched, for change detection. */
  lastInflightKey?: string;
}

interface CachedSessionBody {
  etag: string | null;
  body: string;
  messageHashes?: string[];
  pendingCompactionIndex?: number;
}

export interface SessionPollerDeps {
  fetchImpl: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
  isIdle: () => boolean;
  /** Maximum time for each batch or active-sends request, including JSON. */
  requestTimeoutMs?: number;
}

export interface SessionPoller {
  register: (reg: SessionPollReg) => () => void;
  /** Timer/resume polls all daemons. A column only needs its own daemon. */
  tick: (scope?: { daemonId: string | undefined }) => Promise<void>;
  /** Number of registered sources (for the singleton's timer lifecycle). */
  size: () => number;
}

const MAX_SESSION_CACHE_CHARS = 32 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

function sessionCacheKey(daemonId: string | undefined, source: string): string {
  return `${daemonId ?? ""}\0${source}`;
}

export function createSessionPoller(deps: SessionPollerDeps): SessionPoller {
  const byDaemon = new Map<string | undefined, Set<RegState>>();
  const sessionCache = new Map<string, CachedSessionBody>();
  let sessionCacheChars = 0;
  // Per-daemon active-sends cache so a 304 (nothing in flight) still lets us
  // recompute slices for newly-registered columns without a re-fetch.
  const activeSendsEtag = new Map<string | undefined, string>();
  const activeSendsList = new Map<string | undefined, InflightRec[]>();

  function cachedSession(key: string): CachedSessionBody | undefined {
    const cached = sessionCache.get(key);
    if (!cached) return undefined;
    // Map insertion order is our LRU list.
    sessionCache.delete(key);
    sessionCache.set(key, cached);
    return cached;
  }

  function rememberSessionBody(
    key: string,
    body: string,
    etag: string | null,
    messageHashes?: string[],
    pendingCompactionIndex?: number,
  ): void {
    const prev = sessionCache.get(key);
    if (prev) sessionCacheChars -= prev.body.length;
    sessionCache.delete(key);
    sessionCache.set(key, { body, etag, messageHashes, pendingCompactionIndex });
    sessionCacheChars += body.length;
    while (
      sessionCacheChars > MAX_SESSION_CACHE_CHARS &&
      sessionCache.size > 1
    ) {
      const oldest = sessionCache.keys().next().value;
      if (oldest === undefined) break;
      const evicted = sessionCache.get(oldest);
      if (evicted) sessionCacheChars -= evicted.body.length;
      sessionCache.delete(oldest);
    }
  }

  function forgetSessionBody(key: string): void {
    const prev = sessionCache.get(key);
    if (!prev) return;
    sessionCacheChars -= prev.body.length;
    sessionCache.delete(key);
  }

  function register(reg: SessionPollReg): () => void {
    const group = byDaemon.get(reg.daemonId) ?? new Set<RegState>();
    byDaemon.set(reg.daemonId, group);
    const cacheKey = sessionCacheKey(reg.daemonId, reg.source);
    const allowSessionBody = reg.shouldPollSession?.() !== false;
    const cached = allowSessionBody ? cachedSession(cacheKey) : undefined;
    const state: RegState = {
      reg,
      etag: cached?.etag ?? undefined,
      lastBody: cached?.body,
      messageHashes: cached?.messageHashes,
      pendingCompactionIndex: cached?.pendingCompactionIndex,
    };
    group.add(state);
    if (cached) {
      queueMicrotask(() => {
        if (group.has(state)) reg.onSession(cached.body, cached.etag);
      });
    }
    return () => {
      if (group.delete(state) && !group.size) byDaemon.delete(reg.daemonId);
    };
  }

  function messageCursor(g: RegState): MessageCursorEntry[] | undefined {
    const hashes = g.messageHashes;
    if (!hashes || hashes.length === 0) return undefined;
    const out: MessageCursorEntry[] = [];
    const start = Math.max(0, hashes.length - 12);
    for (let index = hashes.length - 1; index >= start; index--) {
      const hash = hashes[index];
      if (hash) out.push({ index, hash });
    }
    // Include the mutable marker and its predecessor so the daemon
    // can replace it without resending the earlier history.
    const marker = g.pendingCompactionIndex;
    if (marker !== undefined) {
      for (const index of [marker, marker - 1]) {
        const hash = hashes[index];
        if (hash && index < start) out.push({ index, hash });
      }
    }
    return out;
  }

  function minMessages(g: RegState): number | undefined {
    const value = g.reg.getMinMessages?.();
    return Number.isInteger(value) && value && value > 0 ? value : undefined;
  }

  // A slow file from the previous viewport must not hold the next
  // landing behind the request deadline. Keep shared batches intact as
  // long as any of their subscribers still needs the result.
  const pendingBatches = new Map<string | undefined, {
    controller: AbortController;
    visible: () => boolean;
    checking: boolean;
  }>();

  function retireOffscreenBatch(daemonId: string | undefined) {
    const pending = pendingBatches.get(daemonId);
    if (!pending || pending.checking || pending.controller.signal.aborted) return;
    pending.checking = true;
    queueMicrotask(() => {
      pending.checking = false;
      if (pendingBatches.get(daemonId) === pending && !pending.visible()) {
        pending.controller.abort();
      }
    });
  }

  async function pollSessions(daemonId: string | undefined, group: Set<RegState>) {
    // 1) One batched session request for every source on this daemon.
    const idle = deps.isIdle();
    const sessionGroup = [...group].filter(
      (g) => (!idle || g.reg.needsInitialSession?.()) && g.reg.shouldPollSession?.() !== false,
    );
    if (sessionGroup.length > 0) {
      const controller = new AbortController();
      pendingBatches.set(daemonId, {
        controller, checking: false,
        visible: () => sessionGroup.some(g => group.has(g) && g.reg.shouldPollSession?.() !== false),
      });
      try {
        const response = await withRequestDeadline(
          deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
          async (signal) => {
            const res = await deps.fetchImpl(
              apiUrl("/api/sessions/batch", daemonId),
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  sources: sessionGroup.map((g) => ({
                    source: g.reg.source,
                    etag: g.etag,
                    messageCursor: messageCursor(g),
                    minMessages: minMessages(g),
                  })),
                }),
                signal: AbortSignal.any([signal, controller.signal]),
              },
            );
            const decodeStartedAt = performance.now();
            const payload = res.ok
              ? ((await res.json()) as { results: BatchResult[] })
              : undefined;
            record(
              "session-poll.batch-decode",
              performance.now() - decodeStartedAt,
            );
            return {
              results: payload?.results,
            };
          },
        );
        if (response.results) {
          const dispatchStartedAt = performance.now();
          const { results } = response;
          const bySource = new Map(sessionGroup.map((g) => [g.reg.source, g]));
          for (const result of results) {
            const g = bySource.get(result.source);
            if (!g || !group.has(g)) continue;
            if (result.status === 200) {
              g.etag = result.etag;
              g.messageHashes = result.messageHashes;
              g.pendingCompactionIndex = result.pendingCompactionIndex;
              rememberSessionBody(
                sessionCacheKey(daemonId, result.source),
                result.body,
                result.etag,
                g.messageHashes,
                g.pendingCompactionIndex,
              );
              if (result.body !== g.lastBody) {
                g.lastBody = result.body;
                g.reg.onSession(result.body, result.etag);
              }
            } else if (result.status === 206) {
              g.etag = result.etag;
              // The component retains scrollback before the daemon's moving
              // tail. Cursor indexes must address that same retained history.
              g.messageHashes = (g.messageHashes ?? [])
                .slice(0, result.patch.oldStart)
                .concat(result.messageHashes);
              g.pendingCompactionIndex = result.pendingCompactionIndex === undefined
                ? undefined
                : result.patch.oldStart + result.pendingCompactionIndex;
              const cacheKey = sessionCacheKey(daemonId, result.source);
              if (g.reg.onSessionPatch) {
                g.lastBody = undefined;
                forgetSessionBody(cacheKey);
                g.reg.onSessionPatch(
                  { session: result.session, patch: result.patch },
                  result.etag,
                );
              } else {
                const patchedBody = applySessionMessagePatch(
                  g.lastBody,
                  result,
                );
                if (patchedBody) {
                  g.lastBody = patchedBody;
                  rememberSessionBody(
                    cacheKey,
                    patchedBody,
                    result.etag,
                    g.messageHashes,
                    g.pendingCompactionIndex,
                  );
                  g.reg.onSession(patchedBody, result.etag);
                } else {
                  g.messageHashes = undefined;
                }
              }
            } else if (result.status === 304) {
              g.etag = result.etag;
            }
            // 403: source no longer allowed — leave the column's last state.
          }
          record(
            "session-poll.batch-dispatch",
            performance.now() - dispatchStartedAt,
          );
        }
      } catch {
        // Cancelled or offline. Keep the last good body and cursor.
      } finally {
        pendingBatches.delete(daemonId);
      }
    }
  }

  async function pollActiveSends(daemonId: string | undefined, group: Set<RegState>) {
    if (deps.isIdle()) return;
    // 2) One global active-sends poll for this daemon, sliced per column.
    let list = activeSendsList.get(daemonId) ?? [];
    try {
      const headers: Record<string, string> = {};
      const prev = activeSendsEtag.get(daemonId);
      if (prev) headers["If-None-Match"] = prev;
      const response = await withRequestDeadline(
        deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        async (signal) => {
          const res = await deps.fetchImpl(
            apiUrl("/api/active-sends", daemonId),
            { headers, signal },
          );
          const decodeStartedAt = performance.now();
          const body =
            res.status !== 304 && res.ok
              ? ((await res.json()) as InflightRec[])
              : undefined;
          record(
            "session-poll.active-sends-decode",
            performance.now() - decodeStartedAt,
          );
          return {
            res,
            body,
          };
        },
      );
      const { res } = response;
      if (response.body) {
        const etag = res.headers.get("ETag");
        if (etag) activeSendsEtag.set(daemonId, etag);
        list = response.body;
        activeSendsList.set(daemonId, list);
      }
    } catch {
      // Best-effort indicator; keep the cached list.
    }
    const inflightDispatchStartedAt = performance.now();
    for (const g of group) {
      const sid = g.reg.getSessionId();
      const slice = sid ? list.filter((r) => r.sessionId === sid) : [];
      const key = JSON.stringify(slice);
      if (key !== g.lastInflightKey) {
        g.lastInflightKey = key;
        g.reg.onInflight(slice);
      }
    }
    record(
      "session-poll.inflight-dispatch",
      performance.now() - inflightDispatchStartedAt,
    );
  }

  // One pending refresh per endpoint and daemon. A slow peer or send
  // indicator must not block a newly visible transcript. Re-read the
  // registrations at dispatch time so a queued request uses the latest
  // viewport, cursors and requested history window.
  function coalesce(
    poll: typeof pollSessions,
    after?: (daemonId: string | undefined) => Promise<void>,
    queued?: (daemonId: string | undefined) => void,
  ) {
    type Flight = { request: Promise<void>; next?: Promise<void> };
    const running = new Map<string | undefined, Flight>();
    function request(daemonId: string | undefined): Promise<void> {
      const group = byDaemon.get(daemonId);
      if (!group) return Promise.resolve();
      const active = running.get(daemonId);
      if (active) {
        queued?.(daemonId);
        return active.next ??= active.request.then(() => request(daemonId));
      }
      const pending = poll(daemonId, group).finally(() => running.delete(daemonId));
      running.set(daemonId, { request: pending });
      // Run the follow-up once per actual batch, outside the batch lock.
      // The first body may supply the session ID used for send indicators.
      return after ? pending.then(() => after(daemonId)) : pending;
    }
    return request;
  }

  const sends = coalesce(pollActiveSends);
  const sessions = coalesce(pollSessions, sends, retireOffscreenBatch);
  async function tick(scope?: { daemonId: string | undefined }): Promise<void> {
    if (scope) return sessions(scope.daemonId);
    await Promise.all([...byDaemon.keys()].map(sessions));
  }

  function size(): number {
    let count = 0;
    for (const group of byDaemon.values()) count += group.size;
    return count;
  }

  return { register, tick, size };
}

// --- Module singleton: real fetch + idle gate + a single 2 s interval -------

const POLL_INTERVAL_MS = 2_000;
const INITIAL_TICK_GRACE_MS = 50;

const singleton = createSessionPoller({
  fetchImpl: (...args) => fetch(...args),
  isIdle: isUiIdle,
});

const resumePoll = createResumeRefresh(() => {void singleton.tick();});

let timer: ReturnType<typeof setInterval> | null = null;
let resumeOff: (() => void) | null = null;
let immediateTickTimer: ReturnType<typeof setTimeout> | null = null;

function ensureTimer() {
  if (timer !== null) return;
  timer = setInterval(() => void singleton.tick(), POLL_INTERVAL_MS);
  // One immediate catch-up when the user returns after an idle stretch.
  resumeOff = onResume(() => resumePoll.schedule());
}

function maybeStopTimer() {
  if (singleton.size() > 0) return;
  resumePoll.cancel();
  if (immediateTickTimer !== null) {
    clearTimeout(immediateTickTimer);
    immediateTickTimer = null;
  }
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
  if (resumeOff) {
    resumeOff();
    resumeOff = null;
  }
}

function queueImmediateTick() {
  if (immediateTickTimer !== null) return;
  immediateTickTimer = setTimeout(() => {
    immediateTickTimer = null;
    void singleton.tick();
  }, INITIAL_TICK_GRACE_MS);
}

export function requestSessionPollNow(scope?: { daemonId: string | undefined }): Promise<void> {
  return singleton.tick(scope);
}

/**
 * Register a SessionView with the shared poller. Returns an unregister fn that
 * the caller MUST invoke on destroy. The 2 s timer starts on the first
 * registration and stops when the last column unregisters.
 */
export function registerSessionPoll(reg: SessionPollReg): () => void {
  const off = singleton.register(reg);
  ensureTimer();
  queueImmediateTick();
  return () => {
    off();
    maybeStopTimer();
  };
}
