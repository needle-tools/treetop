import { expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "../src/workspace";
import { EventLog } from "../src/events";
import { handleMcp } from "../src/mcp";
import { scanClaude } from "../src/agents";
import {
  recentSessionMessages,
  sendTerminalSessionMessage,
  openCodexMessageTarget,
  TerminalMessageDrafts,
} from "../src/session-tools";

test("native sends require one open, non-stopped Codex column and retain its execution settings", () => {
  const session = {
    agent: "codex",
    sessionId: "target",
    source: "target.jsonl",
  } as any;
  const entry = {
    agent: "codex",
    source: "__codex_app__:target",
    codexApproval: "on-request",
    codexSandbox: "workspaceWrite",
    codexModel: "chosen-model",
  };
  const prefs = (entries: object[]) => ({
    "supergit:openSessions": JSON.stringify({ project: entries }),
  });
  expect(openCodexMessageTarget(prefs([entry]), session)).toEqual(entry);
  expect(() => openCodexMessageTarget(prefs([]), session)).toThrow("open");
  expect(() => openCodexMessageTarget(prefs([entry, entry]), session)).toThrow(
    "exactly one",
  );
  expect(() =>
    openCodexMessageTarget(
      prefs([{ ...entry, visualAppStopped: true }]),
      session,
    ),
  ).toThrow();
  expect(() =>
    openCodexMessageTarget(prefs([{ ...entry, mode: "terminal" }]), session),
  ).toThrow("terminal");
  expect(() =>
    openCodexMessageTarget(prefs([{ ...entry, agent: "claude" }]), session),
  ).toThrow();
});

test("recent messages are compact, chronological, paginated and bounded; verbose adds tool summaries", () => {
  const messages = [
    { role: "user", blocks: [{ type: "text", text: "first" }] },
    {
      role: "assistant",
      blocks: [
        { type: "thinking", text: "private reasoning" },
        {
          type: "tool_use",
          toolName: "exec",
          input: { huge: "x".repeat(1000) },
        },
      ],
    },
    { role: "assistant", blocks: [{ type: "text", text: "last response" }] },
    { role: "user", blocks: [{ type: "text", text: "next request" }] },
  ] as any;
  const compact = recentSessionMessages(messages, {
    limit: 2,
    offset: 0,
    maxChars: 100,
    verbose: false,
  });
  expect(compact.messages.map((m) => m.text)).toEqual([
    "last response",
    "next request",
  ]);
  expect(compact.hasMore).toBe(true);
  expect(
    recentSessionMessages(messages, {
      limit: 2,
      offset: 2,
      maxChars: 100,
      verbose: false,
    }).messages.map((m) => m.text),
  ).toEqual(["first"]);
  const verbose = recentSessionMessages(messages, {
    limit: 4,
    offset: 0,
    maxChars: 20,
    verbose: true,
  });
  expect(
    verbose.messages.reduce((n, m) => n + m.text.length, 0),
  ).toBeLessThanOrEqual(20);
  expect(verbose.truncated).toBe(true);
  expect(JSON.stringify(verbose)).not.toContain("private reasoning");
  const details = recentSessionMessages(messages, {
    limit: 4,
    offset: 0,
    maxChars: 500,
    verbose: true,
  });
  expect(details.messages.some((m) => m.text.includes("exec"))).toBe(true);
});

test("MCP reads a discovered transcript and sends only to an explicit registered session", async () => {
  const root = await mkdtemp(join(tmpdir(), "treetop-session-tools-"));
  const workspace = await Workspace.open(join(root, "workspace"));
  const events = await EventLog.open(workspace.path);
  const project = join(root, "project");
  expect(
    await Bun.spawn(["git", "init", project], {
      stdout: "ignore",
      stderr: "ignore",
    }).exited,
  ).toBe(0);
  const repo = await workspace.addRepo(project);
  const projects = join(root, "projects");
  await mkdir(join(projects, "example"), { recursive: true });
  const source = join(projects, "example", "target.jsonl");
  await writeFile(
    source,
    [
      {
        type: "user",
        sessionId: "target",
        cwd: repo.path,
        message: { role: "user", content: "hello" },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "world" }],
        },
      },
    ]
      .map((x) => JSON.stringify(x))
      .join("\n"),
  );
  const discovered = await scanClaude(projects);
  expect(discovered).toMatchObject([
    { agent: "claude", source, sessionId: "target", cwd: repo.path },
  ]);
  const session = discovered[0]!;
  const sent: unknown[] = [];
  const inspected: unknown[] = [];
  let terminalInput: Record<string, unknown> | undefined;
  const ctx = {
    workspace,
    events,
    sessions: async () => [session],
    readSessionInput: async () => terminalInput,
    uiAction: async (action: unknown) => { inspected.push(action); return { result: { inputState: "empty", queue: [] } }; },
    sendSessionMessage: async (
      target: unknown,
      text: string,
      action?: string,
      draftId?: string,
    ) => {
      sent.push({ target, text, action, draftId });
      return { delivery: "terminal" } as Record<string, unknown>;
    },
  };
  const call = async (name: string, args: object) =>
    (await handleMcp(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      },
      ctx,
    )) as any;
  const input = await call("read_session_input", { source, max_chars: 100 });
  expect(input.error).toBeUndefined();
  expect(JSON.parse(input.result.content[0].text)).toMatchObject({ source, inputState: "empty", queue: [] });
  expect(inspected).toEqual([{ action: "session_input", operation: "inspect", source, sessionId: "target", maxChars: 100 }]);
  expect((await call("read_session_input", { source, max_chars: 99 })).error).toBeDefined();
  expect((await call("read_session_input", { source: "unregistered" })).error).toBeDefined();
  expect(inspected).toHaveLength(1);
  terminalInput = { inputState: "unknown", queueState: "unknown", injectedDraft: { text: "CLI draft", author: "ai" } };
  const cliInput = await call("read_session_input", { source });
  expect(JSON.parse(cliInput.result.content[0].text)).toMatchObject(terminalInput);
  expect(inspected).toHaveLength(1);
  terminalInput = undefined;
  const read = await call("read_session_messages", {
    session_id: "target",
    repo_id: repo.id,
  });
  expect(read.error).toBeUndefined();
  expect(
    JSON.parse(read.result.content[0].text).messages.map((m: any) => m.text),
  ).toEqual(["hello", "world"]);
  const send = await call("send_session_message", {
    source,
    text: "Check the tests",
  });
  expect(send.error).toBeUndefined();
  expect(sent).toEqual([
    {
      target: session,
      text: "Check the tests",
      action: "stage",
      draftId: undefined,
    },
  ]);
  expect(JSON.parse(send.result.content[0].text)).toMatchObject({
    delivery: "terminal",
    sessionId: "target",
  });
  for (const args of [
    {},
    { source, text: " " },
    { source: "unknown", text: "hello" },
    { source, text: "\u001b[A" },
    { source, text: "hello", action: "bad" },
    { source, text: "hello", action: "submit" },
  ]) {
    expect((await call("send_session_message", args)).error).toBeDefined();
  }
  for (const args of [
    { source, limit: 0 },
    { source, max_chars: 999999 },
    { source, verbosity: "invalid" },
    { source: join(root, "secret") },
  ]) {
    expect((await call("read_session_messages", args)).error).toBeDefined();
  }
  expect(sent).toHaveLength(1);
  expect(
    (
      await call("send_session_message", {
        source,
        session_id: "other",
        text: "hello",
      })
    ).error,
  ).toBeDefined();
  ctx.sessions = async () => [session, { ...session, source: "other.jsonl" }];
  expect(
    (
      await call("send_session_message", {
        session_id: "target",
        text: "hello",
      })
    ).error,
  ).toBeDefined();
  ctx.sessions = async () => [{ ...session, cwd: root }];
  expect(
    (await call("send_session_message", { source, text: "hello" })).error,
  ).toBeDefined();
  expect(sent).toHaveLength(1);
  ctx.sessions = async () => [session];
  ctx.sendSessionMessage = async () => ({ status: "draft_exists", draft: { text: "PRIVATE_UNSENT_DRAFT" } });
  const refused = await call("send_session_message", { source, text: "hello" });
  expect(JSON.parse(refused.result.content[0].text)).toMatchObject({ ok: false, status: "draft_exists" });
  expect(JSON.stringify(await events.list())).not.toContain("PRIVATE_UNSENT_DRAFT");
});

test("terminal delivery pastes into the identified live agent and never writes to shells, confirmation prompts or ambiguous targets", async () => {
  const writes: string[] = [];
  const record = {
    id: "pty",
    ownerId: "target",
    cwd: "project",
    agent: "claude",
  } as any;
  let working = false;
  const backend = {
    list: () => [record],
    get: () => ({
      isAlive: () => true,
      write: (s: string) => writes.push(s),
      subscribe: (sub: any) => {
        sub.onData(new TextEncoder().encode("\u001b[?2004h"));
        sub.onState?.({ working: false, awaitingInput: working });
        return () => {};
      },
    }),
  };
  const target = {
    sessionId: "target",
    agent: "claude",
    cwd: "project",
  } as any;
  await sendTerminalSessionMessage(backend as any, target, "one\ntwo");
  expect(writes).toEqual(["\u001b[200~one\ntwo\u001b[201~", "\r"]);
  const staged = await sendTerminalSessionMessage(
    backend as any,
    target,
    "review me",
    false,
  );
  expect(staged).toMatchObject({
    status: "staged",
    confirmed: false,
    terminalId: "pty",
  });
  expect(writes.at(-1)).toBe("\u001b[200~review me\u001b[201~");
  working = true;
  await expect(
    sendTerminalSessionMessage(backend as any, target, "hello"),
  ).rejects.toThrow("confirmation");
  working = false;
  record.agent = "shell";
  expect(
    await sendTerminalSessionMessage(backend as any, target, "hello"),
  ).toBeUndefined();
  record.agent = "claude";
  backend.list = () => [record, { ...record, id: "second" }];
  await expect(
    sendTerminalSessionMessage(backend as any, target, "hello"),
  ).rejects.toThrow("multiple");
  expect(writes).toHaveLength(3);
});

test("staged terminal drafts require explicit submission and reject edited or reused drafts", async () => {
  const writes: string[] = [];
  let revision = 0;
  const handle = {
    subscribe: (sub: any) => {
      sub.onData(new TextEncoder().encode("\u001b[?2004h"));
      return () => {};
    },
    isAlive: () => true,
    inputRevision: () => revision,
    write: (text: string) => {
      writes.push(text);
      revision++;
    },
  };
  const drafts = new TerminalMessageDrafts();
  const first = drafts.stage("source", "terminal", handle as any);
  expect(() =>
    drafts.assertCanStage("source", { get: () => handle } as any),
  ).toThrow("already has a staged draft");
  expect(writes).toEqual([]);
  expect(drafts.submit(first, "source", handle as any).status).toBe(
    "submitted",
  );
  expect(writes).toEqual(["\r"]);
  expect(() => drafts.submit(first, "source", handle as any)).toThrow();
  const second = drafts.stage("source", "terminal", handle as any);
  handle.write("user edit");
  expect(() => drafts.submit(second, "source", handle as any)).toThrow(
    "changed",
  );
  expect(writes).toEqual(["\r", "user edit"]);
});


test("CLI drafts inject while working, expose tracked AI text, and submit only unchanged receipts", async () => {
  let revision = 0, awaiting = false;
  const writes: string[] = [];
  const handle = {
    isAlive: () => true, inputRevision: () => revision,
    write: (text: string) => { writes.push(text); revision++; },
    subscribe: (sub: any) => {
      sub.onData(new TextEncoder().encode("\x1b[?2004h"));
      sub.onState?.({ working: true, awaitingInput: awaiting });
      return () => {};
    },
  };
  const backend = { list: () => [{ id: "pty", ownerId: "target", agent: "codex", cwd: "project" }], get: () => handle } as any;
  const session = { source: "source", sessionId: "target", agent: "codex", cwd: "project" } as any;
  const drafts = new TerminalMessageDrafts();
  const staged = await drafts.deliver(backend, session, "follow up", "stage");
  expect(writes).toEqual(["\x1b[200~follow up\x1b[201~"]);
  expect(drafts.inspect(backend, session, 100)).toMatchObject({ inputState: "unknown", queueState: "unknown", injectedDraft: { text: "follow up", author: "ai", inputChanged: false } });
  await expect(drafts.deliver(backend, session, "duplicate", "stage")).rejects.toThrow("staged draft");
  await expect(drafts.deliver(backend, session, "different", "submit", staged!.draftId as string)).rejects.toThrow("text");
  await drafts.deliver(backend, session, "follow up", "submit", staged!.draftId as string);
  expect(writes.at(-1)).toBe("\r");
  const next = await drafts.deliver(backend, session, "second", "stage");
  handle.write("edited");
  expect(drafts.inspect(backend, session, 100)).toMatchObject({ injectedDraft: { inputChanged: true } });
  await expect(drafts.deliver(backend, session, "second", "submit", next!.draftId as string)).rejects.toThrow("changed");
  awaiting = true;
  const before = writes.length;
  await expect(drafts.deliver(backend, session, "do not answer approval", "send")).rejects.toThrow("confirmation");
  expect(writes).toHaveLength(before);
});


test("CLI immediate sends serialize injection and recheck confirmation before Enter", async () => {
  let revision = 0, awaiting = false;
  const writes: string[] = [];
  const handle = {
    isAlive: () => true, inputRevision: () => revision,
    write: (text: string) => { writes.push(text); revision++; },
    subscribe: (sub: any) => {
      sub.onData(new TextEncoder().encode("\x1b[?2004h"));
      sub.onState?.({ working: true, awaitingInput: awaiting });
      return () => {};
    },
  };
  const backend = { list: () => [{ id: "pty", ownerId: "target", agent: "claude", cwd: "project" }], get: () => handle } as any;
  const session = { source: "source", sessionId: "target", agent: "claude", cwd: "project" } as any;
  const drafts = new TerminalMessageDrafts();
  const first = drafts.deliver(backend, session, "follow up", "send");
  await expect(drafts.deliver(backend, session, "duplicate", "send")).rejects.toThrow("already being injected");
  expect((await first)?.status).toBe("submitted");
  expect(writes).toEqual(["\x1b[200~follow up\x1b[201~", "\r"]);
  const second = drafts.deliver(backend, session, "wait for review", "send");
  awaiting = true;
  await expect(second).rejects.toThrow("confirmation");
  expect(writes).toHaveLength(3);
  expect(writes.at(-1)).toBe("\x1b[200~wait for review\x1b[201~");
});
