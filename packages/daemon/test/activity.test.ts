import { test, expect, describe } from "bun:test";
import { appendFile, mkdtemp, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  summarize,
  ActivityLineBuffer,
  readTailChunk,
  onActivity,
  startActivityTail,
  codexCliWorkingFromEntry,
  markCodexCliInterrupted,
  getCodexCliStates,
  onCodexCliState,
  type ActivityEvent,
} from "../src/activity";
import type { AgentSession } from "../src/agents";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Codex CLI turn state", () => {
  test("a quiet open turn remains working after ten minutes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-quiet-turn-"));
    const source = join(dir, "quiet.jsonl");
    await writeFile(source, JSON.stringify({type: "event_msg", payload: {type: "task_started"}}) + "\n");
    const old = new Date(Date.now() - 11 * 60_000);
    await utimes(source, old, old);
    const stop = await startActivityTail({detectAgents: async () => [{
      agent: "codex", cwd: dir, source, sessionId: "quiet", lastActive: old.toISOString(),
    }], rediscoverIntervalMs: 60_000});
    try {
      const deadline = Date.now() + 2000;
      while (!getCodexCliStates().length && Date.now() < deadline) await delay(10);
      await delay(50);
      expect(getCodexCliStates()).toEqual([{source, sessionId: "quiet", working: true}]);
    } finally { stop(); }
  });
  test("discovers a fresh CLI even when its first turn precedes the watcher", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-codex-discovery-"));
    const source = join(dir, "fresh.jsonl");
    let sessions: AgentSession[] = [];
    const events: ActivityEvent[] = [];
    const unsubscribe = onActivity((ev) => events.push(ev));
    const stop = await startActivityTail({
      detectAgents: async () => sessions,
      rediscoverIntervalMs: 20,
    });
    try {
      await delay(30);
      await writeFile(
        source,
        JSON.stringify({
          type: "event_msg",
          payload: { type: "task_started" },
        }) + "\n",
      );
      sessions = [
        {
          agent: "codex",
          cwd: dir,
          source,
          sessionId: "fresh",
          lastActive: new Date().toISOString(),
        },
      ];
      const deadline = Date.now() + 2000;
      while (!events.length && Date.now() < deadline) await delay(10);
      expect(events.map((e) => e.sessionId)).toEqual(["fresh"]);
      expect(getCodexCliStates()).toEqual([
        { source, sessionId: "fresh", working: true },
      ]);
    } finally {
      stop();
      unsubscribe();
    }
  });

  test("only lifecycle events change working, not repaint or message traffic", () => {
    const event = (type: string) => ({ type: "event_msg", payload: { type } });
    expect(codexCliWorkingFromEntry(event("task_started"))).toBe(true);
    expect(codexCliWorkingFromEntry(event("task_complete"))).toBe(false);
    expect(codexCliWorkingFromEntry(event("turn_aborted"))).toBe(false);
    expect(codexCliWorkingFromEntry(event("token_count"))).toBeUndefined();
    expect(codexCliWorkingFromEntry({ type: "response_item" })).toBeUndefined();
    expect(codexCliWorkingFromEntry("\x1b[31manimation")).toBeUndefined();
  });

  test("restores state at discovery and follows split lifecycle lines", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-codex-state-"));
    const source = join(dir, "session.jsonl");
    const line = (type: string) =>
      JSON.stringify({ type: "event_msg", payload: { type } }) + "\n";
    await writeFile(source, line("task_started"));
    const snapshots: boolean[] = [];
    const unsubscribe = onCodexCliState(() => {
      const state = getCodexCliStates().find((s) => s.source === source);
      if (state) snapshots.push(state.working);
    });
    const stop = await startActivityTail({
      detectAgents: async () => [
        {
          agent: "codex",
          cwd: dir,
          source,
          sessionId: "cli",
          lastActive: new Date().toISOString(),
        },
      ],
      rediscoverIntervalMs: 60_000,
    });
    const waitFor = async (working: boolean) => {
      const deadline = Date.now() + 2000;
      while (
        getCodexCliStates().find((s) => s.source === source)?.working !==
          working &&
        Date.now() < deadline
      )
        await delay(10);
      expect(
        getCodexCliStates().find((s) => s.source === source)?.working,
      ).toBe(working);
    };
    try {
      await waitFor(true);
      const complete = line("task_complete");
      await appendFile(source, complete.slice(0, 23));
      await delay(40);
      expect(getCodexCliStates()[0]?.working).toBe(true);
      await appendFile(source, complete.slice(23));
      await waitFor(false);
      await appendFile(source, line("token_count"));
      await delay(40);
      expect(getCodexCliStates()[0]?.working).toBe(false);
      await appendFile(source, line("task_started"));
      await waitFor(true);
      await appendFile(source, line("turn_aborted"));
      await waitFor(false);
      await appendFile(source, line("task_started"));
      await waitFor(true);
      await appendFile(source, line("token_count"));
      await waitFor(true);
      markCodexCliInterrupted("other-session");
      expect(getCodexCliStates().find(state => state.source === source)?.working).toBe(true);
      markCodexCliInterrupted("cli");
      await waitFor(false);
      await appendFile(source, line("token_count"));
      await delay(40);
      expect(getCodexCliStates().find(state => state.source === source)?.working).toBe(false);
      await appendFile(source, line("task_started"));
      await waitFor(true);
      await appendFile(source, line("task_complete"));
      await waitFor(false);
      expect(snapshots).toEqual([true, false, true, false, true, false, true, false]);
    } finally {
      stop();
      unsubscribe();
    }
    expect(getCodexCliStates()).toEqual([]);
  });
});

describe("summarize (claude)", () => {
  test("returns null for non-objects", () => {
    expect(summarize("claude", null)).toBeNull();
    expect(summarize("claude", "string")).toBeNull();
    expect(summarize("claude", 42)).toBeNull();
  });

  test("string user message → '← prompt'", () => {
    const r = summarize("claude", {
      type: "user",
      message: { content: "hello world" },
    });
    expect(r).toBe("← hello world");
  });

  test("truncates long user messages", () => {
    const long = "x".repeat(200);
    const r = summarize("claude", {
      type: "user",
      message: { content: long },
    });
    expect(r?.endsWith("…")).toBe(true);
    expect(r!.length).toBeLessThanOrEqual(82);
  });

  test("array content (user, text blocks) collapses to one line", () => {
    const r = summarize("claude", {
      type: "user",
      message: {
        content: [
          { type: "text", text: "first" },
          { type: "text", text: "second" },
        ],
      },
    });
    expect(r).toBe("← first second");
  });

  test("assistant tool_use returns 'name(target)'", () => {
    const r = summarize("claude", {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            name: "Edit",
            input: { file_path: "/Users/me/src/foo.ts" },
          },
        ],
      },
    });
    expect(r).toBe("Edit(/Users/me/src/foo.ts)");
  });

  test("assistant tool_use with `command` falls back to that", () => {
    const r = summarize("claude", {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", name: "Bash", input: { command: "bun test" } },
        ],
      },
    });
    expect(r).toBe("Bash(bun test)");
  });

  test("long file paths are tail-truncated", () => {
    const path = "/very/deep/nested/" + "x/".repeat(60) + "file.ts";
    const r = summarize("claude", {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", name: "Read", input: { file_path: path } },
        ],
      },
    });
    expect(r?.startsWith("Read(…")).toBe(true);
    expect(r?.endsWith("file.ts)")).toBe(true);
  });

  test("assistant text-only response → '→ ...'", () => {
    const r = summarize("claude", {
      type: "assistant",
      message: {
        content: [{ type: "text", text: "Sure, here's the plan" }],
      },
    });
    expect(r).toBe("→ Sure, here's the plan");
  });

  test("returns null for unknown entry types", () => {
    expect(summarize("claude", { type: "summary", summary: "x" })).toBeNull();
    expect(summarize("claude", { type: "tool_result" })).toBeNull();
  });
});

describe("summarize (codex)", () => {
  test("live summaries show the operation without streaming tool output or token counts", () => {
    const event = (type: string, payload: object) => summarize("codex", { type, payload });
    expect(event("event_msg", { type: "user_message", message: "fix layout" })).toBe("← fix layout");
    expect(event("event_msg", { type: "token_count" })).toBeNull();
    expect(event("response_item", { type: "function_call_output", output: "raw" })).toBeNull();
    expect(event("response_item", { type: "function_call", name: "exec_command",
      arguments: JSON.stringify({ cmd: "git status" }) })).toBe("exec_command(git status)");
    expect(event("event_msg", { type: "task_complete" })).toBe("Round completed");
  });

  test("role + content → arrowed line", () => {
    expect(summarize("codex", { role: "user", content: "hi" })).toBe("← hi");
    expect(summarize("codex", { role: "assistant", content: "ok" })).toBe(
      "→ ok",
    );
  });

  test("falls back to type for other events", () => {
    expect(summarize("codex", { type: "tool_call" })).toBe("tool_call");
  });

  test("returns null when nothing matches", () => {
    expect(summarize("codex", { foo: 1 })).toBeNull();
  });
});

describe("readTailChunk", () => {
  async function tempFile(content: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "supergit-activity-"));
    const path = join(dir, "session.jsonl");
    await writeFile(path, content);
    return path;
  }

  test("returns null for a missing file", async () => {
    expect(await readTailChunk("/no/such/file.jsonl", 0)).toBeNull();
  });

  test("reads new bytes appended after offset", async () => {
    const path = await tempFile("line1\nline2\n");
    const r = await readTailChunk(path, 6); // skip "line1\n"
    expect(r).not.toBeNull();
    expect(r!.text).toBe("line2\n");
    expect(r!.newOffset).toBe(12);
  });

  test("returns empty text when file has not grown", async () => {
    const path = await tempFile("hello\n");
    const r = await readTailChunk(path, 6);
    expect(r).not.toBeNull();
    expect(r!.text).toBe("");
    expect(r!.newOffset).toBe(6);
  });

  test("handles file truncation (offset > current size)", async () => {
    const path = await tempFile("short");
    const r = await readTailChunk(path, 9999);
    expect(r).not.toBeNull();
    expect(r!.text).toBe("");
    expect(r!.newOffset).toBe(5);
  });

  test("does not crash with negative length (the race scenario)", async () => {
    const path = await tempFile("ab");
    // Simulate: offset was bumped past file size by a concurrent call.
    // readTailChunk must not crash — it should return a reset offset.
    const r = await readTailChunk(path, 5000);
    expect(r).not.toBeNull();
    expect(r!.text).toBe("");
    expect(r!.newOffset).toBe(2);
  });
});

describe("startActivityTail", () => {
  test("does not wait for the initial agent scan before returning", async () => {
    let detectStarted = false;
    let resolveDetect: ((sessions: AgentSession[]) => void) | null = null;
    const detectAgents = () => {
      detectStarted = true;
      return new Promise<AgentSession[]>((resolve) => {
        resolveDetect = resolve;
      });
    };

    const stopOrTimeout = await Promise.race([
      startActivityTail({ detectAgents, rediscoverIntervalMs: 60_000 }),
      delay(20).then(() => "timeout" as const),
    ]);

    expect(stopOrTimeout).not.toBe("timeout");
    expect(detectStarted).toBe(true);

    if (typeof stopOrTimeout === "function") stopOrTimeout();
    resolveDetect?.([]);
  });

  test("does not attach watchers after being stopped during the initial scan", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-activity-"));
    const source = join(dir, "session.jsonl");
    await writeFile(source, "");

    let resolveDetect: ((sessions: AgentSession[]) => void) | null = null;
    const detectAgents = () =>
      new Promise<AgentSession[]>((resolve) => {
        resolveDetect = resolve;
      });

    const events: ActivityEvent[] = [];
    const unsubscribe = onActivity((event) => events.push(event));
    const stop = await startActivityTail({
      detectAgents,
      rediscoverIntervalMs: 60_000,
    });

    stop();
    resolveDetect?.([
      {
        agent: "codex",
        cwd: dir,
        lastActive: new Date().toISOString(),
        sessionId: "session",
        source,
      },
    ]);

    await delay(20);
    await appendFile(
      source,
      JSON.stringify({ role: "user", content: "hello after stop" }) + "\n",
    );
    await delay(30);

    unsubscribe();
    expect(events).toEqual([]);
  });
});

describe("bounded activity records", () => {
 test("discards oversized fragmented records and recovers following lifecycle events", () => {
  const decoder = new ActivityLineBuffer(1024);
  const rows: string[] = [];
  const push = (text: string) => decoder.push(text, row => rows.push(row));
  push('{"type":"response_item","payload":"');
  for(let i=0;i<1000;i++) {
    push("x".repeat(256));
    expect(decoder.bufferedChars).toBeLessThanOrEqual(1024);
  }
  push('"}\n{"type":"event_msg","payload":{"type":"task_started"}}\n');
  push('{"type":"event_msg","payload":{"type":"task_');
  push('complete"}}\n');
  expect(rows.map(row => codexCliWorkingFromEntry(JSON.parse(row)))).toEqual([true,false]);
 });
 test("preserves complete small records and resets an incomplete discarded line after truncation", () => {
  const decoder = new ActivityLineBuffer(8);
  const rows: string[] = [];
  decoder.push("one\ntw", row => rows.push(row));
  decoder.push("o\n" + "x".repeat(16), row => rows.push(row));
  decoder.reset();
  decoder.push("three\n", row => rows.push(row));
  expect(rows).toEqual(["one","two","three"]);
 });
});

test("activity catch-up reads bounded chunks without splitting UTF-8 characters", async () => {
 const {rm} = await import("node:fs/promises");
 const dir = await mkdtemp(join(tmpdir(), "treetop-activity-chunks-"));
 const source = join(dir, "large.jsonl");
 const text = "x".repeat(1024 * 1024 - 1) + String.fromCodePoint(0x1f600) + "\nlast\n";
 try {
  await writeFile(source, text);
  const first = await readTailChunk(source, 0);
  expect(first!.newOffset).toBeLessThanOrEqual(1024 * 1024);
  expect(first!.hasMore).toBe(true);
  const second = await readTailChunk(source, first!.newOffset);
  expect(first!.text + second!.text).toBe(text);
 } finally {await rm(dir, {recursive: true, force: true});}
});

test("large completion messages preserve lifecycle without parsing their oversized text", () => {
 const decoder = new ActivityLineBuffer(128);
 const states: unknown[] = [];
 const emit = (line: string) => states.push(codexCliWorkingFromEntry(JSON.parse(line)));
 decoder.push('{"timestamp":"2026-12-18T00:00:00Z","type":"event_msg","payload":{"type":"task_complete","last_agent_message":"', emit);
 for(let i=0;i<100;i++)decoder.push("x".repeat(100),emit);
 expect(states).toEqual([]);
 decoder.push('"}}\n',emit);
 expect(states).toEqual([false]);
 decoder.push(JSON.stringify({type: "response_item", payload: {type: "message", role: "user", content: "task_complete".repeat(100)}}) + "\n",emit);
 expect(states).toEqual([false]);
});
