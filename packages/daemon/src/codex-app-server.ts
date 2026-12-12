import type {
  NativeAgentAdapter,
  NativeAgentRun,
  NativeAgentStartedSession,
  NativeAgentStartRequest,
  NativeAgentTurnRequest,
} from "./native-agent-adapters";
import { withTreetopMcp } from "./mcp";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createServer, createConnection, type Socket } from "node:net";
import type { PtyBackend, SpawnOptions, TerminalHandle } from "./terminals/types";

/** Private transport for one CLI. Observe its startup replies, never start a second thread. */
export async function createCodexCliIdentityProxy(options: {
  connect?: () => Promise<CodexAppServerProcess>;
  onSession: (id:string) => void | Promise<void>;
}) {
  const upstream = await (options.connect ?? connectCodexCliEventProcess)();
  const startup = new Set<string | number>();
  let client: import("bun").ServerWebSocket<null> | undefined;
  let accepted = false, closed = false;
  const reader = upstream.stdout.getReader();
  const close = () => {
    if (closed) return;
    closed = true;
    client?.close();
    upstream.kill();
    void reader.cancel().catch(() => {});
    server.stop(true);
  };
  const server = Bun.serve<null>({
    hostname:"127.0.0.1", port:0,
    fetch(request,server) {
      if (new URL(request.url).pathname !== "/" || accepted) return new Response(null,{status:404});
      if (server.upgrade(request,{data:null})) { accepted = true; return; }
      return new Response(null,{status:400});
    },
    websocket: {
      open(ws) { client = ws; },
      message(_ws,data) {
        const text = String(data);
        try {
          const message = JSON.parse(text);
          if (["thread/start","thread/resume","thread/fork"].includes(message.method) &&
              (typeof message.id === "string" || typeof message.id === "number")) startup.add(message.id);
        } catch { /* Pass opaque frames through; Codex owns protocol validation. */ }
        upstream.stdin.write(`${text}\n`);
      },
      close() { close(); },
    },
  });
  void (async () => {
    const decoder = new TextDecoder();
    let pending = "";
    try {
      while (!closed) {
        const chunk = await reader.read();
        if (chunk.done) break;
        pending += decoder.decode(chunk.value,{stream:true});
        let end: number;
        while ((end = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0,end); pending = pending.slice(end+1);
          if (!line.trim()) continue;
          try {
            const message = JSON.parse(line);
            if (startup.delete(message.id)) {
              const id = message.result?.thread?.id;
              if (typeof id === "string" && id.length > 0 && id.length <= 256)
                void Promise.resolve(options.onSession(id)).catch(error => console.warn("Codex CLI identity binding failed",error));
            }
          } catch { /* Preserve transport frames even if they are not JSON. */ }
          client?.send(line);
        }
      }
    } catch (error) { if (!closed) console.warn("Codex CLI identity transport failed",error); }
    finally { close(); }
  })();
  void upstream.exited.then(close,close);
  return {url:`ws://127.0.0.1:${server.port}`,close};
}

/** Keep the private connection with the terminal owner (the persistent broker in production). */
export async function spawnCodexTerminalWithIdentity(
  backend: Pick<PtyBackend,"spawn">, options: SpawnOptions,
  onBound: (handle:TerminalHandle,id:string) => void = () => {},
  connect?: () => Promise<CodexAppServerProcess>,
): Promise<TerminalHandle> {
  const remote = options.cmd.indexOf("--remote");
  if (options.agent !== "codex" || !options.ownerId?.startsWith("__new__:codex:") || remote < 0 || options.cmd[remote+1] !== "unix://")
    return backend.spawn(options);
  const ready = Promise.withResolvers<TerminalHandle | undefined>();
  const proxy = await createCodexCliIdentityProxy({connect,onSession: async id => {
    const handle = await ready.promise;
    if (!handle?.isAlive()) return;
    await handle.bindSessionOwner?.(id);
    onBound(handle,id);
  }});
  try {
    const cmd = options.cmd.slice(); cmd[remote+1] = proxy.url;
    const handle = await backend.spawn({...options,cmd,resumeCmd:options.resumeCmd ?? options.cmd});
    ready.resolve(handle);
    let unsubscribe: (()=>void) | undefined;
    unsubscribe = handle.subscribe({onData() {},onExit() {proxy.close();unsubscribe?.();}});
    if (!handle.isAlive()) { proxy.close(); unsubscribe(); }
    return handle;
  } catch (error) { ready.resolve(undefined); proxy.close(); throw error; }
}

let cliDaemonStartup: Promise<void> | undefined;
let cliDaemonRetryAfter = 0;
/** Start only Codex's own local daemon when a new event-capable CLI needs it. */
export async function ensureCodexCliEventDaemon(cmd: string[]): Promise<void> {
  if (!/^codex(?:\.exe|\.cmd|\.bat)?$/i.test((cmd[0] ?? "").split(/[/\\]/).pop()!)) return;
  const remote = cmd.indexOf("--remote");
  if (remote < 0 || cmd[remote + 1] !== "unix://") return;
  const socketPath = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "app-server-control", "app-server-control.sock");
  if (existsSync(socketPath)) {
    try {
      const connection = await connectCodexCliEventProcess({ socketPath });
      connection.kill();
      return;
    } catch { /* A socket left behind by a failed daemon is not usable. */ }
  }
  if (Date.now() < cliDaemonRetryAfter) throw new Error("Codex daemon startup recently failed");
  if (!cliDaemonStartup) {
    cliDaemonStartup = (async () => {
      const proc = Bun.spawn({ cmd: [cmd[0]!, "app-server", "daemon", "start"], windowsHide: true,
        stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      const timer = setTimeout(() => proc.kill(), 8000);
      try {
        if (await proc.exited !== 0) throw new Error("Could not start Codex's local daemon for CLI events; update Codex or use --no-daemon without live watching");
      } finally { clearTimeout(timer); }
    })().catch(error => {
      cliDaemonRetryAfter = Date.now() + 30_000;
      throw error;
    }).finally(() => { cliDaemonStartup = undefined; });
  }
  await cliDaemonStartup;
}

export function codexStandaloneCommand(cmd: string[]): string[] {
  const remote = cmd.indexOf("--remote");
  const args = remote >= 0 && cmd[remote + 1] === "unix://"
    ? [...cmd.slice(0, remote), ...cmd.slice(remote + 2)] : cmd;
  return args.includes("--no-daemon") ? args : [args[0]!, "--no-daemon", ...args.slice(1)];
}

/** Fall back before spawning a PTY, so only one copy of the session runs. */
export async function prepareCodexCliCommand(cmd: string[], ensure = ensureCodexCliEventDaemon): Promise<string[]> {
  const remote = cmd.indexOf("--remote");
  if (!/^codex(?:\.exe|\.cmd|\.bat)?$/i.test((cmd[0] ?? "").split(/[/\\]/).pop()!) || remote < 0 || cmd[remote + 1] !== "unix://") return cmd;
  try {
    await ensure(cmd);
    return cmd;
  } catch (error) {
    console.warn("Codex daemon unavailable; starting standalone CLI", error);
    return codexStandaloneCommand(cmd);
  }
}
/** Connect to the CLI's existing daemon. Never start/resume a second copy of a thread. */
export class CodexCliEventAdapter {
  private connection?: Promise<{ proc: CodexAppServerProcess; rpc: CodexAppServerRpc }>;
  constructor(private readonly options: {
    connect?: () => Promise<CodexAppServerProcess>;
    requestTimeoutMs?: number;
  } = {}) {}

  private connect() {
    if (!this.connection) {
      const pending = (async () => {
        const proc = await (this.options.connect ?? connectCodexCliEventProcess)();
        const rpc = new CodexAppServerRpc(proc, undefined, this.options.requestTimeoutMs ?? 5000);
        void proc.exited.then(() => { if (this.connection === pending) this.connection = undefined; });
        try {
          await rpc.request("initialize", {
            clientInfo: { name: "treetop_terminal_events", title: "Treetop terminal events", version: "0.0.0" },
            capabilities: { experimentalApi: true },
          });
          rpc.notify("initialized", {});
          return { proc, rpc };
        } catch (error) { rpc.close(); proc.kill(); throw error; }
      })();
      this.connection = pending;
      void pending.catch(() => { if (this.connection === pending) this.connection = undefined; });
    }
    return this.connection;
  }

  async canReceiveExternalEvents(threadId: string): Promise<boolean> {
    const { rpc } = await this.connect();
    let cursor: unknown;
    do {
      const page = await rpc.request("thread/loaded/list", cursor ? { cursor } : {});
      if (Array.isArray(page.data) && page.data.includes(threadId)) return true;
      cursor = page.nextCursor;
    } while (typeof cursor === "string" && cursor);
    return false;
  }

  async notifyExternalEvent(threadId: string, notification: Record<string, unknown>): Promise<void> {
    if (!await this.canReceiveExternalEvents(threadId))
      throw new Error("Codex CLI thread is not loaded in its shared daemon; reopen it with CLI event support enabled");
    const { rpc } = await this.connect();
    await rpc.request("turn/start", {
      threadId, input: [],
      toolOutput: { namespace: "treetop", name: "resource_notification", output: JSON.stringify(notification) },
    });
  }

  /** A remote TUI is only a client: closing its PTY does not stop the turn. */
  async interruptActiveTurn(threadId: string): Promise<void> {
    if (!await this.canReceiveExternalEvents(threadId)) return;
    const { rpc } = await this.connect();
    const page = await rpc.request("thread/turns/list", {
      threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded",
    });
    const turn = Array.isArray(page.data) ? page.data[0] : undefined;
    if (turn?.status === "inProgress" && typeof turn.id === "string") {
      await rpc.request("turn/interrupt", { threadId, turnId: turn.id });
    }
  }

  async stopTerminal(
    record: { agent?: string; ownerId?: string; cmd: string[] },
    kill: () => Promise<void>,
  ): Promise<void> {
    const remote = record.cmd.indexOf("--remote");
    const endpoint = record.cmd[remote + 1] ?? "";
    if (record.agent === "codex" && remote >= 0 && (endpoint === "unix://" || /^ws:\/\/127\.0\.0\.1:\d+(?:\/?|\/treetop-cli-[0-9a-f-]+)$/.test(endpoint))) {
      if (!record.ownerId || record.ownerId.startsWith("__")) {
        throw new Error("Cannot confirm Stop: this Codex terminal has no resolved conversation ID. Interrupt its turn in the terminal first.");
      }
      await this.interruptActiveTurn(record.ownerId);
    }
    await kill();
  }

  async close(): Promise<void> {
    const connection = this.connection;
    this.connection = undefined;
    await connection?.then(({ proc, rpc }) => { rpc.close(); proc.kill(); }, () => {});
  }
}

/** Bun's WebSocket client has no UDS option. A private one-use loopback bridge
 * preserves the standard WebSocket framing used by Codex's control socket. */
export async function connectCodexCliEventProcess(options: {
  socketPath?: string;
  upstream?: () => Socket;
  timeoutMs?: number;
} = {}): Promise<CodexAppServerProcess> {
  const sockets = new Set<Socket>();
  const token = crypto.randomUUID();
  const timeoutMs = options.timeoutMs ?? 5000;
  const server = createServer(client => {
    sockets.add(client);
    client.on("error", () => {});
    client.setTimeout(timeoutMs, () => client.destroy());
    let header = Buffer.alloc(0);
    const receive = (chunk: Buffer) => {
      header = Buffer.concat([header, chunk]);
      if (header.length > 8192) { client.destroy(); return; }
      if (!header.includes("\r\n\r\n")) return;
      client.off("data", receive);
      // No protocol access for another loopback client guessing the ephemeral port.
      if (!header.toString().startsWith(`GET /${token} HTTP/1.1\r\n`)) { client.destroy(); return; }
      server.close();
      const upstream = options.upstream?.() ?? createConnection({
        path: options.socketPath ?? join(process.env.CODEX_HOME || join(homedir(), ".codex"), "app-server-control", "app-server-control.sock"),
      });
      sockets.add(upstream);
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
      upstream.write(header);
      client.pipe(upstream).pipe(client);
    };
    client.on("data", receive);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const address = server.address() as { port: number };
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/${token}`);
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const exited = Promise.withResolvers<void>();
  const stdout = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    ws.terminate();
    sockets.forEach(socket => socket.destroy());
    server.close();
    controller.close();
    exited.resolve();
  };
  ws.onmessage = event => controller.enqueue(new TextEncoder().encode(`${String(event.data)}\n`));
  ws.onclose = close;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Codex CLI control socket connection timed out")), timeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        sockets.forEach(socket => socket.setTimeout(0));
        resolve();
      };
      ws.onerror = () => { clearTimeout(timer); reject(new Error("Cannot connect to Codex CLI's shared daemon")); close(); };
    });
  } catch (error) { close(); throw error; }
  return { pid: 0, stdin: { write: chunk => ws.send(chunk.trimEnd()) }, stdout, exited: exited.promise, kill: close };
}

export interface CodexAppServerProcess {
  pid: number;
  stdin: { write(chunk: string): unknown };
  stdout: ReadableStream<Uint8Array>;
  exited: Promise<unknown>;
  kill(signal?: string): void;
}

export interface CodexClientInfo {
  name: string;
  title: string;
  version: string;
}

export const NATIVE_CODEX_CLIENT: CodexClientInfo = {
  name: "supergit",
  title: "supergit",
  version: "0.0.0",
};

export interface CodexAppServerAdapterOptions {
  spawn?: (cwd: string) => CodexAppServerProcess;
  clientInfo?: CodexClientInfo;
  mcpUrl?: () => string;
  requestTimeoutMs?: number;
  scheduleRequestTimeout?: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  autoRecord?: boolean;
  recordingFrameLimit?: number;
  recordingDir?: string;
  recordingMaxBytes?: number;
  recordingSegmentMaxBytes?: number;
}

type JsonObject = Record<string, unknown>;

const DEFAULT_RECORDING_FRAME_LIMIT = 10_000;
const DEFAULT_RECORDING_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_RECORDING_SEGMENT_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_RPC_REQUEST_TIMEOUT_MS = 30_000;

interface PendingRequest {
  resolve(value: JsonObject): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export type CodexAppServerEvent =
  | {
      kind: "notification";
      method: string;
      params: JsonObject;
      threadId?: string;
      turnId?: string;
      receivedAt: string;
      seq?: number;
    }
  | {
      kind: "request";
      id: string | number;
      method: string;
      params: JsonObject;
      threadId?: string;
      turnId?: string;
      receivedAt: string;
      seq?: number;
    };

export type CodexAppServerListener = (event: CodexAppServerEvent) => void;

/**
 * Groups adjacent app-server events for transport without interpreting or
 * rewriting them. This keeps the SSE boundary cheap while preserving the
 * canonical event sequence consumed by every client.
 */
export class CodexAppEventTransportBatcher {
  private events: CodexAppServerEvent[] = [];

  constructor(private readonly maxEvents = 256) {}

  push(event: CodexAppServerEvent): CodexAppServerEvent[] | undefined {
    const flushed =
      this.events.length >= this.maxEvents ? this.drain() : undefined;
    this.events.push(event);
    return flushed;
  }

  drain(): CodexAppServerEvent[] {
    const events = this.events;
    this.events = [];
    return events;
  }
}

export interface CodexAppServerRecordedFrame {
  seq: number;
  at: string;
  direction: "client" | "server";
  raw: string;
  message: JsonObject;
}

export interface CodexAppServerRecording {
  id: string;
  startedAt: string;
  endedAt?: string;
  path?: string;
  frames: CodexAppServerRecordedFrame[];
}

export type CodexAppServerRpcRecorder = (
  frame: Omit<CodexAppServerRecordedFrame, "seq" | "at">,
) => void;

export interface CodexTurnStart {
  threadId: string;
  turnId: string;
  completed: Promise<void>;
}

export interface CodexAppServerRequestResponse {
  result?: JsonObject;
  error?: { code?: number; message: string; data?: unknown };
}

export interface CodexModelInfo {
  id: string;
  model?: string;
  displayName?: string;
  description?: string;
  isDefault?: boolean;
  hidden?: boolean;
  supportedReasoningEfforts?: string[];
  defaultReasoningEffort?: string;
  serviceTiers?: { id: string; name?: string; description?: string }[];
  defaultServiceTier?: string;
  additionalSpeedTiers?: string[];
}

export interface CodexTurnOverrides {
  model?: string;
  approvalPolicy?: unknown;
  approvalsReviewer?: "user" | "auto_review";
  sandboxPolicy?: JsonObject;
  effort?: string;
  serviceTier?: string;
  summary?: string;
}

export type CodexGoalStatus =
  | "active"
  | "paused"
  | "blocked"
  | "usageLimited"
  | "budgetLimited"
  | "complete";

export interface CodexThreadGoal {
  threadId?: string;
  goalId?: string;
  objective?: string;
  status?: CodexGoalStatus | string;
  tokenBudget?: number | null;
  tokensUsed?: number;
  timeUsedSeconds?: number;
  createdAt?: number;
  updatedAt?: number;
}

export interface CodexThreadReadResult {
  thread: JsonObject;
  model?: string;
  turns?: JsonObject[];
  nextCursor?: string | null;
  backwardsCursor?: string | null;
}

export interface CodexRealtimeVoiceStart {
  threadId: string;
  sdp: string;
}

export const DEFAULT_REALTIME_VOICE = "sol";
const DEFAULT_REALTIME_MODEL = "gpt-live-1-codex";

const VOICE_INSTRUCTIONS =
  "You are Treetop's global voice assistant. Reply briefly, usually in one short sentence. " +
  "Use get_context whenever the current project, session, notes, or Zen mode matters. " +
  "Only focus projects or sessions and change Zen mode when the user asks. " +
  "Use scroll_to when the user asks to show, jump to, or scroll to a session, note, project, worktree, or lane. " +
  "Use read_session_messages to inspect recent session prompts and read_recent_completions to inspect recently completed sessions. " +
  "When the user asks you to tell, ask, reply, continue, or send instructions to an existing agent session, use send_session_message. " +
  "Only create, update, or move notes and stickers when the user explicitly asks for a note, reminder, sticker, or persistent workspace artifact. " +
  "Use move_note to move notes or stickers between semantic areas such as the top area, active project, session, lane, worktree, or workspace; use attachToNoteId only when putting a sticker into a note. " +
  "Do not run shell commands or edit files from voice mode. " +
  "Never claim a UI action succeeded unless its tool response says it did.";

const VOICE_TOOLS: JsonObject[] = [
  {
    type: "function",
    name: "get_context",
    description:
      "Read the current UI context, including active project, active/latest session, Zen mode, projects, open sessions, and recent notes.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    type: "function",
    name: "focus_project",
    description: "Bring an existing project into view.",
    inputSchema: {
      type: "object",
      properties: { repoId: { type: "string" } },
      required: ["repoId"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "focus_session",
    description:
      "Bring an existing session column into view by source or session id.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string" },
        sessionId: { type: "string" },
        id: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "scroll_to",
    description:
      "Scroll to a session, note, project, worktree, or lane. Use sessionId/id when the user gives a session id.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["session", "note", "project", "worktree", "lane"],
        },
        id: { type: "string" },
        source: { type: "string" },
        sessionId: { type: "string" },
        title: { type: "string" },
        repoId: { type: "string" },
        worktreePath: { type: "string" },
        path: { type: "string" },
      },
      required: ["kind"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "read_session_messages",
    description:
      "Read recent messages and status metadata for an existing session.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string" },
        sessionId: { type: "string" },
        title: { type: "string" },
        limit: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "read_recent_completions",
    description:
      "Read sessions that recently completed a turn and are waiting for the user to notice.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    type: "function",
    name: "send_session_message",
    description:
      "Send a user message into an existing agent session. Omit source to use the active/focused session.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string" },
        text: { type: "string" },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "set_zen_mode",
    description:
      "Turn Zen mode on or off, optionally focusing a specific project when enabling it.",
    inputSchema: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        repoId: { type: "string" },
      },
      required: ["enabled"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "create_note",
    description:
      "Create a markdown note. When anchors are omitted, it is pinned to the active worktree or project.",
    inputSchema: {
      type: "object",
      properties: {
        body: { type: "string" },
        anchors: { type: "array", items: { type: "string" } },
      },
      required: ["body"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "read_note",
    description: "Read a full note body by note id.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "update_note",
    description: "Update an existing note body, anchors, or tags by note id.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        body: { type: "string" },
        anchors: { type: "array", items: { type: "string" } },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "create_sticker",
    description:
      "Create a sticker note. Use a visible emoji, app-icon token, or sticker token as body.",
    inputSchema: {
      type: "object",
      properties: {
        body: { type: "string" },
        anchor: { type: "string" },
      },
      required: ["body"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "move_note",
    description:
      "Move an existing note or sticker by note id to another semantic anchor/top area, or attach a sticker into another note. Use area:'top' for the global top area.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        anchor: { type: "string" },
        anchors: { type: "array", items: { type: "string" } },
        area: {
          type: "string",
          enum: ["top", "top area", "global", "workspace", "active"],
        },
        destination: { type: "string" },
        attachToNoteId: { type: "string" },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "move_sticker",
    description:
      "Compatibility alias for moving an existing sticker by note id. Prefer move_note unless the user specifically says sticker.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        anchor: { type: "string" },
        anchors: { type: "array", items: { type: "string" } },
        attachToNoteId: { type: "string" },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
];

function defaultSpawn(cwd: string, mcpUrl?: string): CodexAppServerProcess {
  const proc = Bun.spawn({
    windowsHide: true,
    cmd: mcpUrl
      ? withTreetopMcp(codexAppServerCommand(), mcpUrl)
      : codexAppServerCommand(),
    cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  return {
    pid: proc.pid,
    stdin: proc.stdin,
    stdout: proc.stdout,
    exited: proc.exited,
    kill: (signal?: string) =>
      proc.kill(signal as Parameters<typeof proc.kill>[0]),
  };
}

export function codexAppServerCommand(binary = resolveCodexBinary()): string[] {
  return [binary, "app-server", "--enable", "realtime_conversation"];
}

export function classifyRealtimeVoiceError(
  message: string,
): { status: 403 | 501; error: string } | null {
  if (
    /method not found|experimentalApi|realtime.*(?:unsupported|not available)|does not support realtime conversation/i.test(
      message,
    )
  ) {
    return {
      status: 501,
      error: "Voice mode is unavailable in this Codex App Server version.",
    };
  }
  if (/voice session access denied/i.test(message)) {
    return {
      status: 403,
      error: "Codex App Server denied this voice session.",
    };
  }
  return null;
}

export function realtimeVoiceStartParams(req: {
  threadId: string;
  sdp: string;
  prompt?: string;
  voice?: string;
}): JsonObject {
  return cleanObject({
    threadId: req.threadId,
    outputModality: "audio",
    includeStartupContext: true,
    model: DEFAULT_REALTIME_MODEL,
    prompt: cleanString(req.prompt),
    version: "v3",
    voice: cleanString(req.voice) ?? DEFAULT_REALTIME_VOICE,
    transport: { type: "webrtc", sdp: req.sdp },
  });
}

export function voiceContextPrompt(context: unknown): string {
  return (
    "This is the initial Treetop UI snapshot. Use get_context for fresh state " +
    `before acting:\n${JSON.stringify(context).slice(0, 30_000)}`
  );
}

export class CodexAppServerAdapter implements NativeAgentAdapter {
  readonly agent = "codex" as const;

  private readonly spawnProc: (cwd: string) => CodexAppServerProcess;
  private readonly clientInfo: CodexClientInfo;
  private readonly requestTimeoutMs: number;
  private readonly scheduleRequestTimeout: NonNullable<
    CodexAppServerAdapterOptions["scheduleRequestTimeout"]
  >;
  private proc: CodexAppServerProcess | null = null;
  private processGeneration = 0;
  private rpc: CodexAppServerRpc | null = null;
  private closing: Promise<void> | null = null;
  private initializePromise: Promise<void> | null = null;
  private readonly loadedThreads = new Set<string>();
  private readonly activeTurns = new Map<string, string>();
  private readonly listeners = new Set<CodexAppServerListener>();
  private readonly history = new Map<string, CodexAppServerEvent[]>();
  private readonly globalHistory: CodexAppServerEvent[] = [];
  private readonly historyLimit = 300;
  private readonly autoRecord: boolean;
  private readonly recordingFrameLimit: number;
  private readonly recordingDir: string | undefined;
  private readonly recordingMaxBytes: number;
  private readonly recordingSegmentMaxBytes: number;
  private recording: CodexAppServerRecording | null = null;
  private recordingSeq = 0;
  private recordingFileSeq = 0;
  private recordingPathBytes = 0;
  private recordingDiskBytes = 0;

  constructor(opts: CodexAppServerAdapterOptions = {}) {
    this.spawnProc =
      opts.spawn ?? ((cwd) => defaultSpawn(cwd, opts.mcpUrl?.()));
    this.clientInfo = opts.clientInfo ?? NATIVE_CODEX_CLIENT;
    this.requestTimeoutMs =
      opts.requestTimeoutMs ?? DEFAULT_RPC_REQUEST_TIMEOUT_MS;
    this.scheduleRequestTimeout = opts.scheduleRequestTimeout ?? setTimeout;
    this.autoRecord = opts.autoRecord !== false;
    this.recordingFrameLimit =
      opts.recordingFrameLimit ?? DEFAULT_RECORDING_FRAME_LIMIT;
    this.recordingDir = opts.recordingDir;
    this.recordingMaxBytes = Math.max(
      1,
      Math.floor(opts.recordingMaxBytes ?? DEFAULT_RECORDING_MAX_BYTES),
    );
    this.recordingSegmentMaxBytes = Math.min(
      this.recordingMaxBytes,
      Math.max(
        1,
        Math.floor(
          opts.recordingSegmentMaxBytes ??
            DEFAULT_RECORDING_SEGMENT_MAX_BYTES,
        ),
      ),
    );
    if (this.autoRecord) this.startRecording();
  }

  async startSession(
    req: NativeAgentStartRequest,
  ): Promise<NativeAgentStartedSession> {
    const rpc = await this.ensureRpc(req.cwd);
    const result = await rpc.request("thread/start", {
      cwd: req.cwd,
      serviceName: "supergit",
      ...(req.model ? { model: req.model } : {}),
    });
    const sessionId =
      nestedString(result, ["thread", "id"]) ??
      nestedString(result, ["thread", "sessionId"]);
    if (!sessionId) throw new Error("codex app-server did not return thread.id");
    this.loadedThreads.add(sessionId);
    return {
      agent: "codex",
      sessionId,
      cwd: nestedString(result, ["thread", "cwd"]) ?? req.cwd,
      source: nestedString(result, ["thread", "path"]),
      model:
        nestedString(result, ["model"]) ??
        nestedString(result, ["thread", "settings", "model"]) ??
        req.model,
    };
  }

  async startRealtimeVoice(req: {
    cwd: string;
    sdp: string;
    prompt?: string;
    voice?: string;
    speechOnly?: boolean;
  }): Promise<CodexRealtimeVoiceStart> {
    const rpc = await this.ensureRpc(req.cwd);
    const thread = await rpc.request("thread/start", {
      cwd: req.cwd,
      ephemeral: true,
      serviceName: "voice",
      developerInstructions: req.speechOnly ? "Read supplied speech aloud. Do not start a conversation or call tools." : VOICE_INSTRUCTIONS,
      dynamicTools: req.speechOnly ? [] : VOICE_TOOLS,
    });
    const threadId = nestedString(thread, ["thread", "id"]);
    if (!threadId) {
      throw new Error("codex app-server did not return voice thread.id");
    }
    this.loadedThreads.add(threadId);

    let unsubscribe = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = new Promise<string>((resolve, reject) => {
      unsubscribe = this.subscribe(threadId, (event) => {
        if (event.method === "thread/realtime/sdp") {
          const sdp = cleanString(event.params.sdp);
          if (sdp) resolve(sdp);
        } else if (event.method === "thread/realtime/error") {
          reject(
            new Error(
              cleanString(event.params.message) ??
                "Codex realtime voice failed to start",
            ),
          );
        }
      });
      timer = setTimeout(
        () => reject(new Error("timed out waiting for realtime SDP answer")),
        15_000,
      );
    });

    try {
      const [, sdp] = await Promise.all([
        rpc.request(
          "thread/realtime/start",
          { ...realtimeVoiceStartParams({
            threadId,
            prompt: cleanString(req.prompt),
            sdp: req.sdp,
            voice: cleanString(req.voice),
          }), ...(req.speechOnly ? { includeStartupContext: false } : {}) },
        ),
        answer,
      ]);
      return { threadId, sdp };
    } finally {
      if (timer) clearTimeout(timer);
      unsubscribe();
    }
  }

  async appendRealtimeSpeech(threadId: string, text: string): Promise<void> {
    const rpc = await this.ensureRpc(process.cwd());
    await rpc.request("thread/realtime/appendText", { threadId, role: "user", text: "Please say exactly this message aloud now, without adding any words: " + text });
  }

  async stopRealtimeVoice(threadId: string): Promise<void> {
    const rpc = await this.ensureRpc(process.cwd());
    await rpc.request("thread/realtime/stop", { threadId });
  }

  sendTurn(req: NativeAgentTurnRequest): NativeAgentRun {
    const started = this.startTurn({
      threadId: req.sessionId,
      cwd: req.cwd,
      text: req.text,
    });
    let turnId: string | undefined;
    const exited = started.then((turn) => {
      turnId = turn.turnId;
      return turn.completed;
    });
    return {
      pid: this.proc?.pid ?? 0,
      exited,
      kill: () => {
        const sid = req.sessionId;
        if (sid && turnId) {
          void this.interruptTurn(sid, turnId);
        } else {
          void started.then((turn) =>
            this.interruptTurn(turn.threadId, turn.turnId),
          );
        }
      },
    };
  }

  async startTurn(req: {
    threadId?: string;
    cwd: string;
    text?: string;
    input?: JsonObject[];
    overrides?: CodexTurnOverrides;
  }): Promise<CodexTurnStart> {
    const rpc = await this.ensureRpc(req.cwd);
    const threadId = req.threadId
      ? await this.ensureThreadLoaded(rpc, req.threadId, req.cwd)
      : await this.startThread(rpc, req.cwd);
    const turn = await rpc.request("turn/start", cleanObject({
      threadId,
      cwd: req.cwd,
      input: req.input ?? textInput(req.text ?? ""),
      model: cleanString(req.overrides?.model),
      approvalPolicy: req.overrides?.approvalPolicy,
      approvalsReviewer: req.overrides?.approvalsReviewer,
      sandboxPolicy: req.overrides?.sandboxPolicy,
      effort: cleanString(req.overrides?.effort),
      serviceTier: cleanString(req.overrides?.serviceTier),
      summary: cleanString(req.overrides?.summary),
    }));
    const turnId = nestedString(turn, ["turn", "id"]);
    if (!turnId) throw new Error("codex app-server did not return turn.id");
    this.activeTurns.set(threadId, turnId);
    this.emit({
      kind: "notification",
      method: "turn/started",
      params: { threadId, turnId, turn: { id: turnId } },
      threadId,
      turnId,
      receivedAt: new Date().toISOString(),
    });
    const completed = rpc.waitForTurnCompleted(turnId).finally(() => {
      if (this.activeTurns.get(threadId) === turnId) {
        this.activeTurns.delete(threadId);
      }
    });
    return { threadId, turnId, completed };
  }

  canReceiveExternalEvents(threadId: string): boolean {
    return !!this.rpc && this.loadedThreads.has(threadId);
  }

  /** External context stays functionCallOutput, never text/user input or turn/steer. */
  async notifyExternalEvent(threadId: string, notification: Record<string, unknown>): Promise<void> {
    if (!this.rpc || !this.loadedThreads.has(threadId))
      throw new Error("Event delivery requires a loaded native Codex session; CLI terminals are unsupported");
    await this.rpc.request("turn/start", {
      threadId,
      input: [],
      toolOutput: { namespace: "treetop", name: "resource_notification", output: JSON.stringify(notification) },
    });
  }

  async steerTurn(req: {
    threadId: string;
    expectedTurnId: string;
    text?: string;
    input?: JsonObject[];
  }): Promise<{ turnId?: string }> {
    const rpc = await this.ensureRpc(process.cwd());
    const result = await rpc.request("turn/steer", {
      threadId: req.threadId,
      expectedTurnId: req.expectedTurnId,
      input: req.input ?? textInput(req.text ?? ""),
    });
    return { turnId: nestedString(result, ["turnId"]) };
  }

  async listModels(cwd: string): Promise<CodexModelInfo[]> {
    const rpc = await this.ensureRpc(cwd);
    const models: CodexModelInfo[] = [];
    let cursor: string | null | undefined = undefined;
    for (let page = 0; page < 10; page++) {
      const result = await rpc.request(
        "model/list",
        cleanObject({ cursor, limit: 100 }),
      );
      const data = Array.isArray(result.data) ? result.data : [];
      for (const raw of data) {
        if (!raw || typeof raw !== "object") continue;
        const obj = raw as Record<string, unknown>;
        const id = cleanString(obj.id);
        if (!id) continue;
        const supportedReasoningEfforts = Array.isArray(
          obj.supportedReasoningEfforts,
        )
          ? obj.supportedReasoningEfforts
              .map(codexReasoningEffortId)
              .filter((effort): effort is string => !!effort)
          : undefined;
        const serviceTiers = Array.isArray(obj.serviceTiers)
          ? obj.serviceTiers
              .map(codexServiceTier)
              .filter(
                (
                  tier,
                ): tier is {
                  id: string;
                  name?: string;
                  description?: string;
                } => !!tier,
              )
          : undefined;
        const additionalSpeedTiers = Array.isArray(obj.additionalSpeedTiers)
          ? obj.additionalSpeedTiers
              .map(cleanString)
              .filter((tier): tier is string => !!tier)
          : undefined;
        models.push({
          id,
          model: cleanString(obj.model),
          displayName: cleanString(obj.displayName),
          description: cleanString(obj.description),
          isDefault: obj.isDefault === true,
          ...(obj.hidden === true ? { hidden: true } : {}),
          ...(supportedReasoningEfforts
            ? { supportedReasoningEfforts }
            : {}),
          defaultReasoningEffort: cleanString(obj.defaultReasoningEffort),
          ...(serviceTiers ? { serviceTiers } : {}),
          ...(cleanString(obj.defaultServiceTier)
            ? { defaultServiceTier: cleanString(obj.defaultServiceTier) }
            : {}),
          ...(additionalSpeedTiers ? { additionalSpeedTiers } : {}),
        });
      }
      cursor = cleanString(result.nextCursor) ?? null;
      if (!cursor) break;
    }
    return models;
  }

  async interruptTurn(threadId: string, turnId?: string): Promise<void> {
    const rpc = await this.ensureRpc(process.cwd());
    const activeTurnId = turnId ?? this.activeTurns.get(threadId);
    if (!activeTurnId) throw new Error("codex turn id required");
    await rpc.request("turn/interrupt", { threadId, turnId: activeTurnId });
  }

  async getGoal(threadId: string, cwd: string): Promise<CodexThreadGoal | null> {
    const rpc = await this.ensureRpc(cwd);
    const result = await rpc.request("thread/goal/get", { threadId });
    return codexGoalFromResult(result);
  }

  async setGoal(req: {
    threadId: string;
    cwd: string;
    objective?: string | null;
    status?: CodexGoalStatus | string | null;
    tokenBudget?: number | null;
  }): Promise<CodexThreadGoal | null> {
    const rpc = await this.ensureRpc(req.cwd);
    const result = await rpc.request(
      "thread/goal/set",
      cleanObject({
        threadId: req.threadId,
        objective:
          typeof req.objective === "string" ? req.objective : req.objective,
        status: typeof req.status === "string" ? req.status : req.status,
        tokenBudget:
          typeof req.tokenBudget === "number" ? req.tokenBudget : req.tokenBudget,
      }),
    );
    return codexGoalFromResult(result);
  }

  async clearGoal(threadId: string, cwd: string): Promise<void> {
    const rpc = await this.ensureRpc(cwd);
    await rpc.request("thread/goal/clear", { threadId });
  }

  async archiveThread(threadId: string, cwd: string): Promise<void> {
    const rpc = await this.ensureRpc(cwd);
    await rpc.request("thread/archive", { threadId });
    this.loadedThreads.delete(threadId);
    this.activeTurns.delete(threadId);
  }

  async readThread(req: {
    threadId: string;
    cwd: string;
    includeTurns?: boolean;
    turnsLimit?: number;
    turnsCursor?: string;
  }): Promise<CodexThreadReadResult> {
    const rpc = await this.ensureRpc(req.cwd);
    const wantsTurnsPage = !!req.turnsLimit && req.turnsLimit > 0;
    let thread: JsonObject | undefined;
    let initialTurnsPage: JsonObject | undefined;
    if (!this.loadedThreads.has(req.threadId)) {
      const resumeResult = await this.resumeThread(rpc, req.threadId, req.cwd, {
        excludeTurns: true,
        initialTurnsPage:
          wantsTurnsPage && !req.turnsCursor
            ? {
                limit: req.turnsLimit,
                sortDirection: "desc",
                itemsView: "full",
              }
            : undefined,
      });
      thread = resumeResult.thread;
      initialTurnsPage = resumeResult.initialTurnsPage;
    }
    if (!wantsTurnsPage || req.turnsCursor || !initialTurnsPage) {
      const result = await rpc.request("thread/read", {
        threadId: req.threadId,
        includeTurns: req.includeTurns === true,
      });
      thread = nestedObject(result, ["thread"]);
    }
    if (!thread) throw new Error("codex app-server did not return thread");
    const model = codexThreadModel(thread);
    if (!wantsTurnsPage) {
      return cleanObject({ thread, model }) as CodexThreadReadResult;
    }
    if (initialTurnsPage && !req.turnsCursor) {
      const turns = Array.isArray(initialTurnsPage.data)
        ? (initialTurnsPage.data.filter(
            (turn): turn is JsonObject => !!turn && typeof turn === "object",
          ) as JsonObject[])
        : [];
      return cleanObject({
        thread,
        model,
        turns,
        nextCursor:
          typeof initialTurnsPage.nextCursor === "string"
            ? initialTurnsPage.nextCursor
            : null,
        backwardsCursor:
          typeof initialTurnsPage.backwardsCursor === "string"
            ? initialTurnsPage.backwardsCursor
            : null,
      }) as CodexThreadReadResult;
    }
    let turnsResult: JsonObject;
    try {
      turnsResult = await rpc.request("thread/turns/list", {
        threadId: req.threadId,
        cursor: req.turnsCursor ?? null,
        limit: req.turnsLimit,
        sortDirection: "desc",
        itemsView: "full",
      });
    } catch (error) {
      if (!req.turnsCursor && isUnmaterializedThreadTurnsError(error)) {
        return cleanObject({ thread, model, turns: [] }) as CodexThreadReadResult;
      }
      throw error;
    }
    const turns = Array.isArray(turnsResult.data)
      ? (turnsResult.data.filter(
          (turn): turn is JsonObject => !!turn && typeof turn === "object",
        ) as JsonObject[])
      : [];
    return cleanObject({
      thread,
      model,
      turns,
      nextCursor:
        typeof turnsResult.nextCursor === "string"
          ? turnsResult.nextCursor
          : null,
      backwardsCursor:
        typeof turnsResult.backwardsCursor === "string"
          ? turnsResult.backwardsCursor
          : null,
    }) as CodexThreadReadResult;
  }

  respondToRequest(
    id: string | number,
    response: CodexAppServerRequestResponse,
  ): void {
    const rpc = this.rpc;
    if (!rpc) throw new Error("codex app-server is not running");
    rpc.respond(id, response);
  }

  subscribe(
    threadId: string | undefined,
    listener: CodexAppServerListener,
    options: { replay?: boolean } = {},
  ): () => void {
    const filtered = (event: CodexAppServerEvent) => {
      if (!threadId || event.threadId === threadId) {
        listener(event);
      }
    };
    const replay = threadId ? this.history.get(threadId) : this.globalHistory;
    if (options.replay !== false) {
      for (const event of replay ?? []) filtered(event);
    }
    this.listeners.add(filtered);
    return () => {
      this.listeners.delete(filtered);
    };
  }

  backgroundState() { return { pid: this.proc?.pid, processGeneration: this.processGeneration, activeTurns: [...this.activeTurns] }; }

  activeTurn(threadId: string): string | undefined {
    return this.activeTurns.get(threadId);
  }

  startRecording(): CodexAppServerRecording {
    const startedAt = new Date().toISOString();
    const dir = this.recordingDir;
    let id = `codex-app-${startedAt.replace(/[:.]/g, "-")}`;
    let path: string | undefined;
    if (dir) {
      try {
        mkdirSync(dir, { recursive: true });
        this.recordingDiskBytes = this.pruneRecordingFiles();
        while (true) {
          const suffix = this.recordingFileSeq++;
          const candidateId = suffix === 0 ? id : `${id}-${suffix}`;
          const candidatePath = join(dir, `${candidateId}.jsonl`);
          if (!existsSync(candidatePath)) {
            id = candidateId;
            path = candidatePath;
            break;
          }
        }
        writeFileSync(path, "");
      } catch (error) {
        this.warnRecordingDiskFailure(path ?? dir, error);
        path = undefined;
        this.recordingDiskBytes = 0;
      }
    }
    this.recordingPathBytes = 0;
    this.recording = {
      id,
      startedAt,
      path,
      frames: [],
    };
    this.recordingSeq = 0;
    return this.recordingSnapshot()!;
  }

  recordingSnapshot(): CodexAppServerRecording | null {
    if (!this.recording) return null;
    return {
      ...this.recording,
      frames: this.recording.frames.map((frame) => ({
        ...frame,
        raw: frame.raw,
        message: cloneJsonObject(frame.message),
      })),
    };
  }

  stopRecording(): CodexAppServerRecording | null {
    if (!this.recording) return null;
    const stopped: CodexAppServerRecording = {
      ...this.recordingSnapshot()!,
      endedAt: new Date().toISOString(),
    };
    this.recording = null;
    if (this.autoRecord) this.startRecording();
    return stopped;
  }

  enforceRecordingRetention(): void {
    this.recordingDiskBytes = this.pruneRecordingFiles(
      0,
      this.recording?.path,
    );
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    const proc = this.proc;
    if (!proc) return;
    this.rpc?.close();
    this.rpc = null;
    this.initializePromise = null;
    const closing = (async () => {
      const confirmed = async (delay: number) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try { return await Promise.race([proc.exited.then(() => true, () => true), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), delay); })]); }
        finally { if (timer) clearTimeout(timer); }
      };
      proc.kill("SIGTERM");
      if (!await confirmed(2000)) {
        proc.kill("SIGKILL");
        if (!await confirmed(3000)) throw new Error("Codex app-server exit was not confirmed");
      }
      if (this.proc === proc) this.proc = null;
      this.loadedThreads.clear();
      this.activeTurns.clear();
    })();
    this.closing = closing;
    try { await closing; } finally { if (this.closing === closing) this.closing = null; }
  }

  private markActiveTurnsStopped(): void {
    for (const [threadId, turnId] of this.activeTurns) {
      this.emit({ kind: "notification", method: "turn/status", threadId, turnId,
        params: {threadId, turnId, active: false}, receivedAt: new Date().toISOString() });
    }
    this.activeTurns.clear();
  }

  private observeTurnLifecycle(event: CodexAppServerEvent): void {
    const threadId = event.threadId;
    if (!threadId) return;

    if (event.method === "turn/started") {
      if (event.turnId) this.activeTurns.set(threadId, event.turnId);
      return;
    }

    if (event.method === "turn/status") {
      if (event.params.active === true && event.turnId) {
        this.activeTurns.set(threadId, event.turnId);
      } else if (event.params.active === false) {
        const currentTurnId = this.activeTurns.get(threadId);
        if (!event.turnId || currentTurnId === event.turnId) {
          this.activeTurns.delete(threadId);
        }
      }
      return;
    }

    if (event.method === "turn/completed") {
      const currentTurnId = this.activeTurns.get(threadId);
      if (!event.turnId || currentTurnId === event.turnId) {
        this.activeTurns.delete(threadId);
      }
    }
  }

  private async ensureRpc(cwd: string): Promise<CodexAppServerRpc> {
    if (this.closing) await this.closing;
    if (this.proc && !this.rpc) throw new Error("Previous Codex app-server exit is unconfirmed; no replacement started");
    if (this.rpc && this.proc) return this.rpc;
    const proc = this.spawnProc(cwd);
    this.processGeneration++;
    const rpc = new CodexAppServerRpc(
      proc,
      (frame) => this.recordRpcFrame(frame),
      this.requestTimeoutMs,
      (error) => this.resetUnresponsiveRpc(proc, rpc, error),
      this.scheduleRequestTimeout,
    );
    this.proc = proc;
    this.rpc = rpc;
    rpc.onEvent((event) => this.emit(event));
    this.initializePromise = this.initialize(rpc);
    void proc.exited.finally(() => {
      if (this.proc === proc) {
        this.proc = null;
        this.rpc = null;
        this.initializePromise = null;
        this.loadedThreads.clear();
        this.markActiveTurnsStopped();
      }
    });
    await this.initializePromise;
    return rpc;
  }

  private resetUnresponsiveRpc(
    proc: CodexAppServerProcess,
    rpc: CodexAppServerRpc,
    error: Error,
  ): void {
    if (this.proc !== proc || this.rpc !== rpc) return;
    console.warn(
      `treetop daemon: ${error.message}; restarting the unresponsive Codex app-server`,
    );
    this.proc = null;
    this.rpc = null;
    this.initializePromise = null;
    this.loadedThreads.clear();
    this.markActiveTurnsStopped();
    rpc.close(error);
    proc.kill("SIGTERM");
  }

  private async initialize(rpc: CodexAppServerRpc): Promise<void> {
    await rpc.request("initialize", {
      clientInfo: this.clientInfo,
      capabilities: { experimentalApi: true },
    });
    rpc.notify("initialized", {});
  }

  private async ensureThreadLoaded(
    rpc: CodexAppServerRpc,
    threadId: string,
    cwd: string,
  ): Promise<string> {
    return (
      await this.resumeThread(rpc, threadId, cwd, { excludeTurns: true })
    ).threadId;
  }

  private async resumeThread(
    rpc: CodexAppServerRpc,
    threadId: string,
    cwd: string,
    options: JsonObject = {},
  ): Promise<{
    threadId: string;
    thread?: JsonObject;
    initialTurnsPage?: JsonObject;
  }> {
    if (this.loadedThreads.has(threadId)) return { threadId };
    const result = await rpc.request(
      "thread/resume",
      cleanObject({ threadId, cwd, ...options }),
    );
    const id = nestedString(result, ["thread", "id"]) ?? threadId;
    this.loadedThreads.add(id);
    return {
      threadId: id,
      thread: nestedObject(result, ["thread"]),
      initialTurnsPage: nestedObject(result, ["initialTurnsPage"]),
    };
  }

  private async startThread(
    rpc: CodexAppServerRpc,
    cwd: string,
  ): Promise<string> {
    const result = await rpc.request("thread/start", {
      cwd,
      serviceName: "supergit",
    });
    const threadId = nestedString(result, ["thread", "id"]);
    if (!threadId) throw new Error("codex app-server did not return thread.id");
    this.loadedThreads.add(threadId);
    return threadId;
  }

  private emit(event: CodexAppServerEvent): void {
    this.observeTurnLifecycle(event);
    this.globalHistory.push(event);
    trim(this.globalHistory, this.historyLimit);
    if (event.threadId) {
      const events = this.history.get(event.threadId) ?? [];
      events.push(event);
      trim(events, this.historyLimit);
      this.history.set(event.threadId, events);
    }
    for (const listener of this.listeners) listener(event);
  }

  private recordRpcFrame(
    frame: Omit<CodexAppServerRecordedFrame, "seq" | "at">,
  ): void {
    if (!this.recording) {
      if (!this.autoRecord) return;
      this.startRecording();
    }
    let recording = this.recording;
    if (!recording) return;
    const makeRecordedFrame = (): CodexAppServerRecordedFrame => ({
      seq: ++this.recordingSeq,
      at: new Date().toISOString(),
      direction: frame.direction,
      raw: frame.raw,
      message: cloneJsonObject(frame.message),
    });
    let recorded = makeRecordedFrame();
    let line = `${JSON.stringify(recorded)}\n`;
    let lineBytes = Buffer.byteLength(line);
    if (
      recording.path &&
      this.recordingPathBytes > 0 &&
      this.recordingPathBytes + lineBytes > this.recordingSegmentMaxBytes
    ) {
      this.startRecording();
      recording = this.recording;
      if (!recording) return;
      recorded = makeRecordedFrame();
      line = `${JSON.stringify(recorded)}\n`;
      lineBytes = Buffer.byteLength(line);
    }
    recording.frames.push(recorded);
    trim(recording.frames, this.recordingFrameLimit);
    if (recording.path) {
      try {
        if (lineBytes > this.recordingMaxBytes) return;
        if (this.recordingDiskBytes + lineBytes > this.recordingMaxBytes) {
          this.recordingDiskBytes = this.pruneRecordingFiles(
            lineBytes,
            recording.path,
          );
        }
        appendFileSync(recording.path, line);
        this.recordingPathBytes += lineBytes;
        this.recordingDiskBytes += lineBytes;
      } catch (error) {
        this.warnRecordingDiskFailure(recording.path, error);
        recording.path = undefined;
      }
    }
  }

  private warnRecordingDiskFailure(path: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `treetop daemon: Codex app-server recording disabled after disk write failed path=${path} — ${message}`,
    );
  }

  private pruneRecordingFiles(
    requiredBytes = 0,
    preservePath?: string,
  ): number {
    const dir = this.recordingDir;
    if (!dir) return 0;
    const files = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(jsonl|json)$/i.test(entry.name))
      .map((entry) => {
        const path = join(dir, entry.name);
        const stats = statSync(path);
        return { path, size: stats.size, mtimeMs: stats.mtimeMs };
      });
    let totalBytes = files.reduce((total, file) => total + file.size, 0);
    for (const file of files.sort(
      (a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path),
    )) {
      if (totalBytes + requiredBytes <= this.recordingMaxBytes) break;
      if (file.path === preservePath) continue;
      unlinkSync(file.path);
      totalBytes -= file.size;
    }
    return totalBytes;
  }
}

/**
 * Read the catalog for a new CLI launch. Visual conversations use their
 * existing app-server's catalog and can compare it against this fresh probe
 * without interrupting active turns.
 */
export async function listCodexModelsFresh(
  cwd: string,
  options: CodexAppServerAdapterOptions = {},
): Promise<CodexModelInfo[]> {
  const adapter = new CodexAppServerAdapter({
    ...options,
    autoRecord: false,
    clientInfo: options.clientInfo ?? {
      name: "treetop",
      title: "Treetop",
      version: "0.0.0",
    },
  });
  try {
    return await adapter.listModels(cwd);
  } finally {
    await adapter.close();
  }
}

function codexCatalogHasModel(models: readonly CodexModelInfo[], model: string): boolean {
  return models.some(entry => entry.id === model || entry.model === model);
}

export function codexModelsAwaitingRestart(
  running: readonly CodexModelInfo[],
  installed: readonly CodexModelInfo[],
): string[] {
  return installed
    .filter(model => !model.hidden && !codexCatalogHasModel(running, model.id) &&
      (!model.model || !codexCatalogHasModel(running, model.model)))
    .flatMap(model => model.model && model.model !== model.id ? [model.id, model.model] : [model.id]);
}

export class CodexModelUpdateRequired extends Error {
  constructor(model: string) {
    super(`The running Codex app-server does not have ${model} yet. Restart Treetop’s background broker after active work finishes to use the updated Codex CLI.`);
  }
}

export async function assertCodexTurnModelReady(
  model: string | undefined,
  listRunning: () => Promise<CodexModelInfo[]>,
  listInstalled: () => Promise<CodexModelInfo[]>,
): Promise<void> {
  if (!model) return;
  const running = await listRunning();
  if (codexCatalogHasModel(running, model)) return;
  if (codexModelsAwaitingRestart(running, await listInstalled()).includes(model)) {
    throw new CodexModelUpdateRequired(model);
  }
}

export function resolveCodexBinary(
  options: {
    env?: Record<string, string | undefined>;
    homeDir?: string;
    findOnPath?: (name: string) => string | null;
    bundledPath?: string;
    exists?: (path: string) => boolean;
  } = {},
): string {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const bundledPath =
    options.bundledPath ??
    "/Applications/ChatGPT.app/Contents/Resources/codex";
  const envPath = cleanString(env.CODEX_CLI_PATH);
  if (envPath && exists(envPath)) return envPath;
  const bunCli = join(options.homeDir ?? homedir(), ".bun", "bin", "codex");
  if (exists(bunCli)) return bunCli;
  const standaloneCli = (options.findOnPath ?? Bun.which)("codex");
  if (standaloneCli && standaloneCli !== bundledPath) return standaloneCli;
  if (exists(bundledPath)) return bundledPath;
  return "codex";
}

function nestedString(obj: unknown, path: string[]): string | undefined {
  let cur: unknown = obj;
  for (const key of path) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return typeof cur === "string" ? cur : undefined;
}

function nestedObject(obj: unknown, path: string[]): JsonObject | undefined {
  let cur: unknown = obj;
  for (const key of path) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur && typeof cur === "object" ? (cur as JsonObject) : undefined;
}

function nestedNumber(obj: unknown, path: string[]): number | undefined {
  let cur: unknown = obj;
  for (const key of path) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return typeof cur === "number" && Number.isFinite(cur) ? cur : undefined;
}

function textInput(text: string): JsonObject[] {
  return [{ type: "text", text, text_elements: [] }];
}

function codexThreadModel(thread: JsonObject): string | undefined {
  return (
    nestedString(thread, ["settings", "model"]) ??
    nestedString(thread, ["model"])
  );
}

function cleanString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function isUnmaterializedThreadTurnsError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message.includes("is not materialized yet") &&
    error.message.includes(
      "thread/turns/list is unavailable before first user message",
    )
  );
}

function cleanObject(obj: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

function cloneJsonObject(obj: JsonObject): JsonObject {
  return JSON.parse(JSON.stringify(obj)) as JsonObject;
}

function codexReasoningEffortId(effort: unknown): string | undefined {
  if (typeof effort === "string") return cleanString(effort);
  if (!effort || typeof effort !== "object") return undefined;
  const obj = effort as Record<string, unknown>;
  return cleanString(obj.reasoningEffort) ?? cleanString(obj.effort);
}

function codexServiceTier(
  tier: unknown,
): { id: string; name?: string; description?: string } | undefined {
  if (typeof tier === "string") {
    const id = cleanString(tier);
    return id ? { id } : undefined;
  }
  if (!tier || typeof tier !== "object") return undefined;
  const obj = tier as Record<string, unknown>;
  const id = cleanString(obj.id) ?? cleanString(obj.serviceTier);
  if (!id) return undefined;
  return {
    id,
    name: cleanString(obj.name) ?? cleanString(obj.displayName),
    description: cleanString(obj.description),
  };
}

function codexGoalFromResult(result: JsonObject): CodexThreadGoal | null {
  const goal =
    nestedObject(result, ["goal"]) ??
    nestedObject(result, ["threadGoal"]) ??
    nestedObject(result, ["thread", "goal"]);
  if (!goal) return null;
  const tokenBudget =
    typeof goal.tokenBudget === "number" || goal.tokenBudget === null
      ? goal.tokenBudget
      : undefined;
  return {
    threadId: cleanString(goal.threadId),
    goalId: cleanString(goal.goalId),
    objective: cleanString(goal.objective),
    status: cleanString(goal.status),
    tokenBudget,
    tokensUsed:
      nestedNumber(goal, ["tokensUsed"]) ?? nestedNumber(goal, ["tokens_used"]),
    timeUsedSeconds:
      nestedNumber(goal, ["timeUsedSeconds"]) ??
      nestedNumber(goal, ["time_used_seconds"]),
    createdAt:
      nestedNumber(goal, ["createdAt"]) ?? nestedNumber(goal, ["createdAtMs"]),
    updatedAt:
      nestedNumber(goal, ["updatedAt"]) ?? nestedNumber(goal, ["updatedAtMs"]),
  };
}

function trim<T>(arr: T[], limit: number): void {
  if (arr.length > limit) arr.splice(0, arr.length - limit);
}

function eventThreadId(msg: JsonObject): string | undefined {
  return (
    nestedString(msg, ["params", "threadId"]) ??
    nestedString(msg, ["params", "thread", "id"]) ??
    nestedString(msg, ["params", "conversationId"])
  );
}

function eventTurnId(msg: JsonObject): string | undefined {
  return (
    nestedString(msg, ["params", "turnId"]) ??
    nestedString(msg, ["params", "turn", "id"])
  );
}

export class CodexAppServerRpc {
  private nextId = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly eventListeners = new Set<CodexAppServerListener>();
  private eventSeq = 0;
  private readonly completedTurns: (string | undefined)[] = [];
  private readonly turnWaiters: {
    turnId?: string;
    resolve(): void;
    reject(err: Error): void;
  }[] = [];
  private closed = false;
  private serverFrameCount = 0;

  constructor(
    private readonly proc: CodexAppServerProcess,
    private readonly recorder?: CodexAppServerRpcRecorder,
    private readonly requestTimeoutMs = DEFAULT_RPC_REQUEST_TIMEOUT_MS,
    private readonly onUnresponsive?: (error: Error) => void,
    private readonly scheduleRequestTimeout = setTimeout,
  ) {
    void this.pump();
    void proc.exited.then(
      () => this.rejectAll(new Error("codex app-server exited")),
      () => this.rejectAll(new Error("codex app-server exited")),
    );
  }

  onEvent(listener: CodexAppServerListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  request(method: string, params: JsonObject): Promise<JsonObject> {
    if (this.closed)
      return Promise.reject(new Error("codex app-server closed"));
    const id = this.nextId++;
    const serverFrameCountAtStart = this.serverFrameCount;
    const promise = new Promise<JsonObject>((resolve, reject) => {
      const timer = this.scheduleRequestTimeout(() => {
        if (!this.pending.delete(id)) return;
        const error = new Error(
          `codex app-server ${method} timed out after ${this.requestTimeoutMs}ms`,
        );
        reject(error);
        if (this.serverFrameCount === serverFrameCountAtStart) {
          this.onUnresponsive?.(error);
        }
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    this.write({ id, method, params });
    return promise;
  }

  notify(method: string, params: JsonObject): void {
    if (this.closed) return;
    this.write({ method, params });
  }

  respond(
    id: string | number,
    response: CodexAppServerRequestResponse,
  ): void {
    if (this.closed) return;
    if (response.error) {
      this.write({ id, error: response.error });
    } else {
      this.write({ id, result: response.result ?? {} });
    }
  }

  waitForTurnCompleted(turnId?: string): Promise<void> {
    if (
      this.completedTurns.some((id) => turnId === undefined || id === turnId)
    ) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.turnWaiters.push({ turnId, resolve, reject });
    });
  }

  close(error = new Error("codex app-server closed")): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAll(error);
  }

  private write(message: JsonObject): void {
    const raw = JSON.stringify(message);
    this.recorder?.({ direction: "client", raw, message });
    this.proc.stdin.write(`${raw}\n`);
  }

  private async pump(): Promise<void> {
    const reader = this.proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    try {
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffered += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffered.indexOf("\n")) >= 0) {
          const line = buffered.slice(0, idx).trim();
          buffered = buffered.slice(idx + 1);
          if (line) {
            this.serverFrameCount += 1;
            this.handleLine(line);
          }
        }
      }
    } catch (e) {
      this.rejectAll(e instanceof Error ? e : new Error(String(e)));
    } finally {
      reader.releaseLock();
    }
  }

  private handleLine(line: string): void {
    let msg: JsonObject;
    try {
      msg = JSON.parse(line) as JsonObject;
    } catch {
      return;
    }
    this.recorder?.({ direction: "server", raw: line, message: msg });
    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : undefined;
    if ((typeof id === "number" || typeof id === "string") && method) {
      if (method === "currentTime/read") {
        this.respond(id, {
          result: { currentTimeAt: Math.floor(Date.now() / 1000) },
        });
        return;
      }
      this.emit({
        kind: "request",
        id,
        method,
        params:
          msg.params && typeof msg.params === "object"
            ? (msg.params as JsonObject)
            : {},
        threadId: eventThreadId(msg),
        turnId: eventTurnId(msg),
        receivedAt: new Date().toISOString(),
        seq: ++this.eventSeq,
      });
      return;
    }
    if (typeof id === "number") {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      const error = msg.error;
      if (error && typeof error === "object") {
        const message =
          typeof (error as JsonObject).message === "string"
            ? ((error as JsonObject).message as string)
            : `codex app-server request ${id} failed`;
        pending.reject(new Error(message));
      } else {
        const result = msg.result;
        pending.resolve(
          result && typeof result === "object" ? (result as JsonObject) : {},
        );
      }
      return;
    }

    if (method) {
      this.emit({
        kind: "notification",
        method,
        params:
          msg.params && typeof msg.params === "object"
            ? (msg.params as JsonObject)
            : {},
        threadId: eventThreadId(msg),
        turnId: eventTurnId(msg),
        receivedAt: new Date().toISOString(),
        seq: ++this.eventSeq,
      });
    }

    if (method === "turn/completed") {
      const turnId = nestedString(msg, ["params", "turn", "id"]);
      this.completedTurns.push(turnId);
      for (let i = this.turnWaiters.length - 1; i >= 0; i--) {
        const waiter = this.turnWaiters[i]!;
        if (waiter.turnId === undefined || waiter.turnId === turnId) {
          this.turnWaiters.splice(i, 1);
          waiter.resolve();
        }
      }
    }
  }

  private emit(event: CodexAppServerEvent): void {
    for (const listener of this.eventListeners) listener(event);
  }

  private rejectAll(err: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
    for (const waiter of this.turnWaiters.splice(0)) waiter.reject(err);
  }
}
